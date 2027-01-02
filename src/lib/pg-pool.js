import { Pool, Client } from 'pg'

/**
 * @import { FastifyInstance } from 'fastify'
 * @import { PostgresDb } from '@fastify/postgres'
 * @import { PoolClient } from 'pg'
 */

/**
 * Create a PostgreSQL pool registered for graceful shutdown on Fastify close.
 * Matches `@fastify/postgres` transaction semantics without attaching request hooks.
 * @param {FastifyInstance} fastify
 * @param {object} options
 * @param {string} options.connectionString
 * @param {number} options.connectionTimeoutMillis
 * @param {number} options.keepAliveInitialDelayMillis
 * @returns {PostgresDb}
 */
export function createPgPool (fastify, {
  connectionString,
  connectionTimeoutMillis,
  keepAliveInitialDelayMillis,
}) {
  const pool = new Pool({
    connectionString,
    connectionTimeoutMillis,
    // pg default: false; detect stale app-to-PgBouncer sockets
    keepAlive: true,
    keepAliveInitialDelayMillis,
    pipeline: true,
  })

  fastify.addHook('onClose', async () => {
    await pool.end()
  })

  /**
   * @template T
   * @param {(client: PoolClient, commit: (err?: Error | null, res?: T) => void) => Promise<T> | void} fn
   * @param {(err: Error | null, res?: T) => void} [cb]
   */
  function transact (fn, cb) {
    /** @type {(callback: (err: Error | null, res?: T) => void) => void} */
    const run = callback => {
      pool.connect((connectErr, client, done) => {
        if (connectErr) return callback(connectErr)
        if (!client) return callback(new Error('Failed to acquire PostgreSQL client'))

        /** @param {Error | null | undefined} err */
        const shouldAbort = err => {
          if (err) {
            client.query('ROLLBACK', done)
          }
          return Boolean(err)
        }

        /**
         * @param {Error | null | undefined} err
         * @param {T} [res]
         */
        const commit = (err, res) => {
          if (shouldAbort(err)) return callback(err ?? new Error('Transaction aborted'))
          client.query('COMMIT', commitErr => {
            done()
            if (commitErr) return callback(commitErr)
            return callback(null, res)
          })
        }

        client.query('BEGIN', beginErr => {
          if (shouldAbort(beginErr)) return callback(beginErr ?? new Error('Failed to begin transaction'))
          const promise = fn(client, commit)
          if (promise && typeof promise.then === 'function') {
            promise.then(res => commit(null, res), err => commit(err))
          }
        })
      })
    }

    if (typeof cb === 'function') {
      run(cb)
      return
    }
    return new Promise((resolve, reject) => {
      run((err, res) => {
        if (err) reject(err)
        else resolve(res)
      })
    })
  }

  return /** @type {PostgresDb} */ ({
    pool,
    Client,
    connect: pool.connect.bind(pool),
    query: pool.query.bind(pool),
    transact: /** @type {PostgresDb['transact']} */ (transact),
  })
}
