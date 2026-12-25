/**
 * @import { PostgresDb } from '@fastify/postgres'
 * @import { PoolClient, QueryConfig, QueryResult, QueryResultRow } from 'pg'
 */

/**
 * Bind a verified principal to one backend transaction. PgBouncer may reuse
 * that backend after either commit or rollback.
 * @template T
 * @param {Pick<PostgresDb, 'transact'>} pg
 * @param {string} userId
 * @param {(client: PoolClient) => Promise<T>} run
 * @returns {Promise<T>}
 */
export function withTenant (pg, userId, run) {
  return pg.transact(async client => {
    await client.query("select set_config('app.current_user_id', $1, true)", [userId])
    return run(client)
  })
}

/**
 * A query-only client for operations that don't share a transaction. In
 * workers this avoids holding a connection while calling external services.
 * @param {Pick<PostgresDb, 'transact'>} pg
 * @param {string} userId
 */
export function tenantDb (pg, userId) {
  return {
    /**
     * @template {QueryResultRow} [Row=QueryResultRow]
     * @param {string | QueryConfig} query
     * @param {unknown[]} [values]
     * @returns {Promise<QueryResult<Row>>}
     */
    query (query, values) {
      return withTenant(pg, userId, client => typeof query === 'string'
        ? client.query(query, values)
        : client.query(query))
    },
  }
}
