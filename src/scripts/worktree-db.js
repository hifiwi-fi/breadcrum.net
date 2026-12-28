import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, readFile, realpath, unlink, writeFile } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { join } from 'node:path'
import { parseEnv } from 'node:util'
import { Client, escapeIdentifier } from 'pg'

import { pgEnvSchema } from '#plugins/shared/pg.env-schema.js'

/** @import { QueryResult } from 'pg' */

const prefix = 'breadcrum_worktree_'
const marker = 'BREADCRUM_WORKTREE_DATABASE'

/**
 * Require a loopback PostgreSQL endpoint with an explicit database name.
 * Reject query parameters because node-postgres can use them to override connection fields.
 * @param {string} value - Database URL read from a local `.env` file.
 * @returns {URL} The validated URL.
 */
function localDatabaseUrl (value) {
  const url = URL.parse(value)
  if (!url || !['postgres:', 'postgresql:'].includes(url.protocol) ||
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
    !/^\/[^/]+$/.test(url.pathname) || url.search || url.hash) {
    throw new Error('Worktree databases require a local PostgreSQL URL with an explicit database and no query parameters or fragment.')
  }
  return url
}

/**
 * Decode the connection settings shared by the maintenance client and Postgrator.
 * @param {URL} url - Validated local PostgreSQL URL.
 */
function connectionFields (url) {
  return {
    host: url.hostname.replace(/^\[|\]$/g, ''),
    port: Number(url.port || 5432),
    user: decodeURIComponent(url.username) || userInfo().username,
    password: decodeURIComponent(url.password),
    database: decodeURIComponent(url.pathname.slice(1)),
  }
}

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
 * This checks the Git commit, not whether the database has the matching migrations applied.
 * @param {string} main - Absolute path to the main checkout.
 */
function assertMaster (main) {
  const [head, master] = execFileSync('git', ['rev-parse', 'HEAD', 'refs/heads/master'], {
    cwd: main,
    encoding: 'utf8',
  }).trim().split('\n')
  if (head !== master) throw new Error('Check out master in the main worktree before cloning its database.')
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
  let replaceSharedEnvLink = false
  if (stat?.isSymbolicLink()) {
    try {
      replaceSharedEnvLink = await realpath(envPath) === await realpath(join(main, '.env'))
    } catch (error) {
      if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error
    }
  }
  const id = createHash('sha256').update(target).digest('hex').slice(0, 32)
  const name = `${prefix}${id}`
  const identifier = escapeIdentifier(name)
  const owner = `breadcrum worktree ${id}`

  if (action === 'drop') {
    if (!stat?.isFile()) {
      console.log('No managed worktree .env; no database dropped.')
      return
    }
    const env = parseEnv(await readFile(envPath, 'utf8'))
    if (env[marker] !== name) {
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
      await client.query(`drop database ${identifier}`)
    })
    console.log(`Worktree database ${name} cleaned up.`)
    return
  }

  if (stat && !replaceSharedEnvLink) {
    console.log('Preserving existing .env file or symlink; no new database cloned.')
    return
  }
  assertMaster(main)
  const source = await readFile(join(main, '.env'), 'utf8')
  const env = parseEnv(source)
  if ([env['ENV'], env['NODE_ENV'], process.env['ENV'], process.env['NODE_ENV']].includes('production')) {
    throw new Error('Refusing to clone a database using production configuration.')
  }
  const url = localDatabaseUrl(env['DATABASE_URL'] ?? pgEnvSchema.properties.DATABASE_URL.default)
  const { host, port, user, password, database } = connectionFields(url)
  if (database.startsWith(prefix)) throw new Error('Refusing to use another worktree clone as the source database.')
  url.pathname = `/${name}`
  const config = worktreeEnv(source, {
    [marker]: name,
    DATABASE_URL: url.toString(),
    PGHOST: host,
    PGPORT: String(port),
    PGUSER: user,
    PGPASSWORD: password,
    PGDATABASE: name,
    PGSSLMODE: 'disable',
  })
  await withAdmin(url, async client => {
    console.log(`Disconnecting clients from local source database ${database} before cloning.`)
    await client.query('select pg_terminate_backend(pid) from pg_stat_activity where datname = $1 and pid <> pg_backend_pid()', [database])
    await client.query(`create database ${identifier} template ${escapeIdentifier(database)}`)
    try {
      await client.query(`comment on database ${identifier} is '${owner}'`)
      if (replaceSharedEnvLink) await unlink(envPath)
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
