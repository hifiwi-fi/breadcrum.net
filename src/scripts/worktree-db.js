import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, readFile, realpath, writeFile } from 'node:fs/promises'

import { join } from 'node:path'
import { parseEnv } from 'node:util'
import { Client, escapeIdentifier } from 'pg'

import { connectionFields, localDatabaseUrl, worktreeDatabaseMarker, worktreeDatabasePrefix } from '#config/worktree-database.js'
import { defaultBossOptions } from '#resources/pgboss/default-job-options.js'

/** @import { QueryResult } from 'pg' */

/**
 * Run database-level commands on the same server without connecting to the source or clone.
 * @param {URL} url - Validated local URL used to select the server and credentials.
 * @param {(client: Client) => Promise<void>} run - Operation to run against the `postgres` maintenance database.
 */
async function withAdmin (url, run) {
  const client = new Client({ ...connectionFields(url), database: 'postgres', ssl: false, connectionTimeoutMillis: 5000 })
  try {
    await client.connect()
    await run(client)
  } finally {
    await client.end()
  }
}

/**
 * Inspect a worktree's `.env` without following symlinks, including dangling ones.
 * @param {string} path - Absolute path to the worktree's `.env`.
 */
async function envStat (path) {
  try {
    return await lstat(path)
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error
  }
}

/**
 * Require the main checkout to match local `master` before using its database as a template.
 * @param {string} main - Absolute path to the main checkout.
 * @returns {string} The verified commit to read migration files from.
 */
function assertMaster (main) {
  const [head, master] = execFileSync('git', ['rev-parse', 'HEAD', 'refs/heads/master'], {
    cwd: main,
    encoding: 'utf8',
  }).trim().split('\n')
  if (!head || head !== master) throw new Error('Check out master in the main worktree before cloning its database.')
  return head
}

/**
 * Verify the clone's Postgrator history against the committed SQL on master, not the working directory.
 * @param {Client} client - Connection to the new clone.
 * @param {string} main - Absolute path to the main checkout.
 * @param {string} commit - Verified master commit.
 */
async function assertMasterMigrations (client, main, commit) {
  const git = /** @param {string[]} args */ (args) => execFileSync('git', args, { cwd: main, encoding: 'utf8' })
  const files = git(['ls-tree', '-z', '--name-only', `${commit}:migrations`]).split('\0')
  const expected = new Map()
  for (const file of files) {
    const match = /^(\d+)\.do\.(?:.*\.)?sql$/.exec(file)
    if (match) {
      const version = String(BigInt(match[1] ?? '0'))
      // Postgrator records the MD5 of each applied SQL file in schemaversion.
      expected.set(version, createHash('md5').update(git(['show', `${commit}:migrations/${file}`])).digest('hex'))
    }
  }
  /** @type {QueryResult<{ version: string, md5: string | null }>} */
  const result = await client.query('select version::text, md5 from public.schemaversion where version <> 0')
  if (result.rows.length !== expected.size || result.rows.some(row => expected.get(row.version) !== row.md5)) {
    throw new Error('The source database migration history does not match master. Prepare the master database and rerun worktree setup.')
  }
}

/**
 * Connect to a new clone to verify its schema and discard copied jobs and schedules.
 * @param {URL} url - URL of the new clone, not the source or maintenance database.
 * @param {string} main - Absolute path to the main checkout.
 * @param {string} commit - Verified master commit.
 */
async function prepareClone (url, main, commit) {
  const client = new Client({ ...connectionFields(url), ssl: false, connectionTimeoutMillis: 5000 })
  try {
    await client.connect()
    await assertMasterMigrations(client, main, commit)
    const schema = defaultBossOptions.schema
    if (schema) await client.query(`drop schema if exists ${escapeIdentifier(schema)} cascade`)
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === '42P01') {
      throw new Error('The source database has no Postgrator migration history. Migrate the master database and rerun worktree setup.', { cause: error })
    }
    throw error
  } finally {
    await client.end()
  }
}

/**
 * Preserve the source dotenv text and append overrides for both the app and Postgrator.
 * Verify the appended values round-trip before creating the database.
 * @param {string} source - Contents of the main checkout's `.env`.
 * @param {Record<string, string>} overrides - Worktree-specific connection and ownership settings.
 * @returns {string} Contents for the new worktree's `.env`.
 */
function worktreeEnv (source, overrides) {
  let result = `${source}\n\n# Local worktree database (used by the app and Postgrator)\n`
  for (const [key, value] of Object.entries(overrides)) {
    const quote = ['"', "'", '`'].find(quote => !value.includes(quote))
    if (!quote) throw new Error(`Cannot quote ${key} in the worktree .env.`)
    result += `${key}=${quote}${value}${quote}\n`
  }
  const parsed = parseEnv(result)
  if (Object.entries(overrides).some(([key, value]) => parsed[key] !== value)) {
    throw new Error('Could not write database settings safely to the worktree .env.')
  }
  return result
}

/**
 * Create a PostgreSQL clone for a linked worktree or drop its existing clone.
 * Cleanup requires both the worktree's private `.env` marker and the matching PostgreSQL database comment.
 */
async function main () {
  const [action, targetPath, mainPath] = process.argv.slice(2)
  if (!targetPath || !mainPath || (action !== 'create' && action !== 'drop')) {
    throw new Error('Usage: node src/scripts/worktree-db.js create|drop <worktree> <main-worktree>')
  }
  const [target, main] = await Promise.all([realpath(targetPath), realpath(mainPath)])
  if (target === main) throw new Error('Worktree database tasks cannot run on the main checkout.')
  const envPath = join(target, '.env')
  const stat = await envStat(envPath)
  const id = createHash('sha256').update(target).digest('hex').slice(0, 32)
  const name = `${worktreeDatabasePrefix}${id}`
  const identifier = escapeIdentifier(name)
  const owner = `breadcrum worktree ${id}`

  if (action === 'drop') {
    if (!stat?.isFile()) {
      console.log('No managed worktree .env; no database dropped.')
      return
    }
    const env = parseEnv(await readFile(envPath, 'utf8'))
    if (env[worktreeDatabaseMarker] !== name) {
      console.log('No managed database recorded for this worktree; no database dropped.')
      return
    }
    const url = localDatabaseUrl(env['DATABASE_URL'] ?? '')
    if (connectionFields(url).database !== name) throw new Error('Worktree database settings do not match this worktree; no database dropped.')
    await withAdmin(url, async client => {
      /** @type {QueryResult<{ comment: string | null }>} */
      const result = await client.query("select shobj_description(oid, 'pg_database') as comment from pg_database where datname = $1", [name])
      if (!result.rows[0]) return
      if (result.rows[0].comment !== owner) throw new Error('The database is not marked as owned by this worktree; no database dropped.')
      try {
        await client.query(`drop database ${identifier}`)
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === '55006') {
          throw new Error('Stop the worktree app and close database connections before retrying cleanup.', { cause: error })
        }
        throw error
      }
    })
    console.log(`Worktree database ${name} cleaned up. Remove the worktree next; its .env was left untouched.`)
    return
  }

  if (stat) {
    console.log('Preserving existing .env file or symlink; no new database cloned. To start fresh, run the cleanup task before moving or unlinking the .env, then rerun setup.')
    return
  }
  const commit = assertMaster(main)
  const source = await readFile(join(main, '.env'), 'utf8')
  const env = parseEnv(source)
  if ([env['ENV'], env['NODE_ENV'], process.env['ENV'], process.env['NODE_ENV']].includes('production')) {
    throw new Error('Refusing to clone a database using production configuration.')
  }
  const url = localDatabaseUrl(env['DATABASE_URL'] ?? '')
  const { host, port, user, password, database } = connectionFields(url)
  if (database.startsWith(worktreeDatabasePrefix)) throw new Error('Refusing to use another worktree clone as the source database.')
  url.pathname = `/${name}`
  url.port = String(port)
  if (!url.username) url.username = encodeURIComponent(user)
  const config = worktreeEnv(source, {
    [worktreeDatabaseMarker]: name,
    DATABASE_URL: url.toString(),
    PGHOST: host,
    PGPORT: String(port),
    PGUSER: user,
    PGPASSWORD: password,
    PGDATABASE: name,
    PGSSLMODE: 'disable',
  })
  await withAdmin(url, async client => {
    try {
      await client.query(`create database ${identifier} template ${escapeIdentifier(database)}`)
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === '55006') {
        throw new Error('Stop the main app and close source database connections before retrying worktree setup.', { cause: error })
      }
      throw error
    }
    try {
      await prepareClone(url, main, commit)
      await client.query(`comment on database ${identifier} is '${owner}'`)
      await writeFile(envPath, config, { flag: 'wx', mode: 0o600 })
    } catch (error) {
      await client.query(`drop database ${identifier}`)
      throw error
    }
  })
  console.log(`Cloned the master database into ${name}.`)
}

try {
  await main()
} catch (error) {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
}
