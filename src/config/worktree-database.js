import { lstatSync } from 'node:fs'
import { userInfo } from 'node:os'
import { dirname, join } from 'node:path'

export const worktreeDatabaseMarker = 'BREADCRUM_WORKTREE_DATABASE'
export const worktreeDatabasePrefix = 'breadcrum_worktree_'
const connectionKeys = ['DATABASE_URL', 'PGHOST', 'PGPORT', 'PGUSER', 'PGPASSWORD', 'PGDATABASE', 'PGSSLMODE']

/**
 * Require a loopback PostgreSQL endpoint with an explicit database name.
 * Reject query parameters because node-postgres can use them to override connection fields.
 * @param {string} value - Database URL read from a local `.env` file.
 * @returns {URL} The validated URL.
 */
export function localDatabaseUrl (value) {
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
export function connectionFields (url) {
  return {
    host: url.hostname.replace(/^\[|\]$/g, ''),
    port: Number(url.port || 5432),
    user: decodeURIComponent(url.username) || userInfo().username,
    password: decodeURIComponent(url.password),
    database: decodeURIComponent(url.pathname.slice(1)),
  }
}

/**
 * Prevent local app startup or migrations from silently falling back to a shared database.
 * Require private settings or an explicit shared-database opt-in for unmanaged linked checkouts.
 * @param {string} envPath - Path to the root dotenv file.
 * @param {NodeJS.ProcessEnv} local - Settings read from the dotenv file.
 * @param {NodeJS.ProcessEnv} inherited - Process environment before loading dotenv.
 * @param {'app' | 'migration'} command - Determines which settings explicitly select a database.
 */
export function assertWorktreeDatabase (envPath, local, inherited, command) {
  const marker = local[worktreeDatabaseMarker]
  if (marker) {
    if (!lstatSync(envPath, { throwIfNoEntry: false })?.isFile()) {
      throw new Error('A managed worktree must use its own .env file, not a symlink.')
    }
    const { host, port, user, password, database } = connectionFields(localDatabaseUrl(local['DATABASE_URL'] ?? ''))
    if (!marker.startsWith(worktreeDatabasePrefix) || marker !== database || local['PGDATABASE'] !== database ||
      local['PGHOST'] !== host || local['PGPORT'] !== String(port) || local['PGUSER'] !== user ||
      local['PGPASSWORD'] !== password || local['PGSSLMODE'] !== 'disable') {
      throw new Error('The managed worktree database settings disagree. Restore the generated .env before continuing.')
    }
    const conflict = connectionKeys.find(key => inherited[key] !== undefined && inherited[key] !== local[key])
    if (conflict) throw new Error(`Unset ${conflict} to use this worktree's managed database.`)
    return
  }

  // Normal checkouts have a .git directory; linked worktrees have a .git file.
  if (!lstatSync(join(dirname(envPath), '.git'), { throwIfNoEntry: false })?.isFile()) return
  const key = command === 'app' ? 'DATABASE_URL' : 'PGDATABASE'
  if (inherited['BREADCRUM_ALLOW_SHARED_DATABASE'] === '1') return
  const privateEnv = lstatSync(envPath, { throwIfNoEntry: false })?.isFile()
  if (!privateEnv || !local[key] || (inherited[key] !== undefined && inherited[key] !== local[key])) {
    throw new Error(`No explicit ${key} for this worktree. Run setup worktree with no existing .env, configure a private .env, or explicitly opt in with BREADCRUM_ALLOW_SHARED_DATABASE=1.`)
  }
}
