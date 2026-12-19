import SQL from '@nearform/sql'

/**
 * @import { FastifyInstance } from 'fastify'
 * @import { QueryResult } from 'pg'
 * @typedef {Pick<FastifyInstance, 'pg'> & {
 *   config: { SOURCE_POLL_BATCH_SIZE: number, SOURCE_ORPHAN_RETENTION_SECONDS: number },
 * }} OrphanCleanupContext
 */

/** @param {OrphanCleanupContext} fastify */
export async function cleanupOrphanSources (fastify) {
  const { SOURCE_POLL_BATCH_SIZE: batchSize, SOURCE_ORPHAN_RETENTION_SECONDS: retention } = fastify.config
  return fastify.pg.transact(async client => {
    const cutoff = SQL`statement_timestamp() - ${retention} * interval '1 second'`
    /** @type {QueryResult<{ id: string }>} */
    const candidates = await client.query(SQL`
      select s.id from sources s
      where (s.orphaned_at is null or s.orphaned_at <= ${cutoff})
        and not exists (select 1 from source_follows f where f.source_id = s.id)
      order by coalesce(s.orphaned_at, s.created_at), s.id
      fetch first ${batchSize} rows only
      for update of s skip locked
    `)
    const ids = candidates.rows.map(({ id }) => id)
    if (!ids.length) return { marked: 0, deleted: 0 }

    // The source lock prevents new FK references. Use a fresh snapshot to see follows
    // whose insert committed between the initial snapshot and lock acquisition.
    const deleted = await client.query(SQL`
      delete from sources s where s.id = any(${ids}::uuid[]) and s.orphaned_at <= ${cutoff}
        and not exists (select 1 from source_follows f where f.source_id = s.id)
    `)
    // Start retention when first observed without any follows, not when first created.
    const marked = await client.query(SQL`
      update sources s set orphaned_at = statement_timestamp()
      where s.id = any(${ids}::uuid[]) and s.orphaned_at is null
        and not exists (select 1 from source_follows f where f.source_id = s.id)
    `)
    return { marked: marked.rowCount ?? 0, deleted: deleted.rowCount ?? 0 }
  })
}
