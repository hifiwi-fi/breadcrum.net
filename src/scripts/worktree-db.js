import { createHash } from 'node:crypto'
import { lstat, readFile, realpath, unlink, writeFile } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { join } from 'node:path'
import { parseEnv } from 'node:util'
import { Client, escapeIdentifier } from 'pg'

import { apiPgEnvSchema } from '#plugins/api/pg.env-schema.js'
import { devRoleUrls, ownerDatabaseUrlFromEnv, provisionDevDatabaseRoles } from '#lib/dev-db-roles.js'
import { worktreeEnv } from './worktree-env.js'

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
    const ownerUrl = localDatabaseUrl(ownerDatabaseUrlFromEnv(env, name).toString())
    await withAdmin(ownerUrl, async client => {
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
  const source = await readFile(join(main, '.env'), 'utf8')
  const env = parseEnv(source)
  if ([env['ENV'], process.env['ENV']].includes('production')) {
    throw new Error('Refusing to clone a database using production configuration.')
  }
  const url = localDatabaseUrl(env['DATABASE_URL'] ?? apiPgEnvSchema.properties.DATABASE_URL.default)
  const { database } = connectionFields(url)
  if (database.startsWith(prefix)) throw new Error('Refusing to use another worktree clone as the source database.')
  const ownerUrl = localDatabaseUrl(ownerDatabaseUrlFromEnv(env, database).toString())
  const { host, port, user, password } = connectionFields(ownerUrl)
  const cloneOwnerUrl = new URL(ownerUrl)
  cloneOwnerUrl.pathname = `/${name}`
  const roleUrls = devRoleUrls(cloneOwnerUrl)
  const config = worktreeEnv(source, {
    [marker]: name,
    DATABASE_URL: roleUrls.databaseUrl,
    WORKER_DATABASE_URL: roleUrls.workerDatabaseUrl,
    MAINTENANCE_DATABASE_URL: roleUrls.maintenanceDatabaseUrl,
    PGBOSS_DATABASE_URL: roleUrls.pgbossDatabaseUrl,
    PGHOST: host,
    PGPORT: String(port),
    PGUSER: user,
    PGPASSWORD: password,
    PGDATABASE: name,
    PGSSLMODE: 'disable',
  })
  await withAdmin(ownerUrl, async client => {
    console.log(`Disconnecting clients from local source database ${database} before cloning.`)
    await client.query('select pg_terminate_backend(pid) from pg_stat_activity where datname = $1 and pid <> pg_backend_pid()', [database])
    await client.query(`create database ${identifier} template ${escapeIdentifier(database)}`)
    try {
      await client.query(`comment on database ${identifier} is '${owner}'`)
      const cloneClient = new Client({ ...connectionFields(cloneOwnerUrl), ssl: false, connectionTimeoutMillis: 5000 })
      await cloneClient.connect()
      try {
        await provisionDevDatabaseRoles(cloneClient, { databaseName: name })
      } finally {
        await cloneClient.end()
      }
      if (replaceSharedEnvLink) await unlink(envPath)
      await writeFile(envPath, config, { flag: 'wx', mode: 0o600 })
    } catch (error) {
      await client.query(`drop database ${identifier}`)
      throw error
    }
  })
  console.log(`Cloned the source database into ${name}.`)
}

try {
  await main()
} catch (error) {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
}
