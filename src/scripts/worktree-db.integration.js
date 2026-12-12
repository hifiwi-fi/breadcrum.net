import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { parseEnv } from 'node:util'
import { Client, escapeIdentifier } from 'pg'

const migrate = fileURLToPath(new URL('migrate.js', import.meta.url))
const worktreeDb = fileURLToPath(new URL('worktree-db.js', import.meta.url))

test('worktree database lifecycle uses a master snapshot and refuses an unowned clone', { timeout: 60_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'breadcrum-worktree-db-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const main = join(dir, 'main')
  const target = join(dir, 'linked checkout')
  const pathEnv = { PATH: process.env['PATH'] }
  const git = /** @param {...string} args */ (...args) => execFileSync('git', args, { cwd: main, env: pathEnv, encoding: 'utf8' })
  const db = /** @param {'create' | 'drop'} action */ action => spawnSync(process.execPath, [worktreeDb, action, target, main], {
    env: pathEnv, encoding: 'utf8', timeout: 15_000,
  })
  await mkdir(join(main, 'migrations'), { recursive: true })
  await writeFile(join(main, 'migrations', '001.do.sql'), 'create table example (id integer);\ninsert into example values (42);\n')
  git('init', '--quiet', '-b', 'master')
  git('add', 'migrations')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--quiet', '--no-gpg-sign', '-m', 'Baseline')
  git('worktree', 'add', '--quiet', '--detach', target)

  // Only touch fresh, uniquely named databases, never the configured development database itself.
  const endpoint = process.env['WORKTREE_TEST_DATABASE_URL']
  assert.ok(endpoint, 'Set WORKTREE_TEST_DATABASE_URL to a disposable local PostgreSQL server')
  const server = new URL(endpoint)
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(server.hostname) && !server.search && !server.hash, 'Tests require a local PostgreSQL URL without query parameters or a fragment')
  const source = `breadcrum_template_test_${randomUUID().replaceAll('-', '')}`
  const id = createHash('sha256').update(await realpath(target)).digest('hex').slice(0, 32)
  const clone = `breadcrum_worktree_${id}`
  server.pathname = '/postgres'
  const admin = new Client({ connectionString: server.href, connectionTimeoutMillis: 2000 })
  await admin.connect()
  t.after(async () => {
    try {
      await admin.query(`drop database if exists ${escapeIdentifier(clone)} with (force)`)
      await admin.query(`drop database if exists ${escapeIdentifier(source)} with (force)`)
    } finally {
      await admin.end()
    }
  })
  await admin.query(`create database ${escapeIdentifier(source)}`)
  server.pathname = `/${source}`
  const sourceEnv = {
    DATABASE_URL: server.href,
    PGHOST: server.hostname.replace(/^\[|\]$/g, ''),
    PGPORT: server.port || '5432',
    PGUSER: decodeURIComponent(server.username),
    PGPASSWORD: decodeURIComponent(server.password),
    PGDATABASE: source,
  }
  await writeFile(join(main, '.env'), Object.entries(sourceEnv).map(([key, value]) => `${key}=${JSON.stringify(value)}\n`).join(''))
  const migrated = spawnSync(process.execPath, [migrate], { cwd: main, env: pathEnv, encoding: 'utf8', timeout: 10_000 })
  assert.equal(migrated.status, 0, migrated.stdout + migrated.stderr)

  const sourceClient = new Client({ connectionString: server.href, connectionTimeoutMillis: 2000 })
  await sourceClient.connect()
  try {
    await sourceClient.query('create schema pgboss_v11; create table pgboss_v11.job (id integer); insert into pgboss_v11.job values (1)')
    await sourceClient.query("update schemaversion set md5 = 'wrong' where version = 1")
    assert.match(db('create').stderr, /close source database connections/)
  } finally {
    await sourceClient.end()
  }
  const rejected = db('create')
  assert.equal(rejected.status, 1)
  assert.match(rejected.stderr, /migration history does not match master/)
  const envPath = join(target, '.env')
  await assert.rejects(stat(envPath), { code: 'ENOENT' })
  assert.equal((await admin.query('select 1 from pg_database where datname = $1', [clone])).rowCount, 0)

  const reset = new Client({ connectionString: server.href, connectionTimeoutMillis: 2000 })
  await reset.connect()
  try {
    const migration = await readFile(join(main, 'migrations', '001.do.sql'))
    await reset.query('update schemaversion set md5 = $1 where version = 1', [createHash('md5').update(migration).digest('hex')])
  } finally {
    await reset.end()
  }
  const created = db('create')
  assert.equal(created.status, 0, created.stderr)
  assert.equal((await stat(envPath)).mode & 0o777, 0o600)
  const env = parseEnv(await readFile(envPath, 'utf8'))
  assert.equal(env['PGDATABASE'], clone)
  const url = new URL(env['DATABASE_URL'] ?? '')
  assert.equal(url.pathname, `/${clone}`)
  assert.equal(url.port, sourceEnv.PGPORT)
  assert.match(db('create').stdout, /no new database cloned/)

  await writeFile(join(target, 'migrations', '002.do.sql'), 'update example set id = 99;\n')
  const updated = spawnSync(process.execPath, [migrate], { cwd: target, env: pathEnv, encoding: 'utf8', timeout: 10_000 })
  assert.equal(updated.status, 0, updated.stdout + updated.stderr)
  const cloned = new Client({ connectionString: url.href, connectionTimeoutMillis: 2000 })
  await cloned.connect()
  try {
    assert.equal((await cloned.query('select id from example')).rows[0]?.id, 99)
    assert.equal((await cloned.query("select to_regnamespace('pgboss_v11') as schema")).rows[0]?.schema, null)
  } finally {
    await cloned.end()
  }
  const original = new Client({ connectionString: server.href, connectionTimeoutMillis: 2000 })
  await original.connect()
  try {
    assert.equal((await original.query('select id from example')).rows[0]?.id, 42)
    assert.equal((await original.query('select id from pgboss_v11.job')).rows[0]?.id, 1)
  } finally {
    await original.end()
  }

  const dropped = db('drop')
  assert.equal(dropped.status, 0, dropped.stderr)
  assert.equal((await admin.query('select 1 from pg_database where datname = $1', [clone])).rowCount, 0)
  assert.equal(db('drop').status, 0)
  await admin.query(`create database ${escapeIdentifier(clone)}`)
  const refused = db('drop')
  assert.equal(refused.status, 1)
  assert.match(refused.stderr, /not marked as owned/)
  assert.equal((await admin.query('select 1 from pg_database where datname = $1', [clone])).rowCount, 1)
})
