/**
 * @import { FastifyBaseLogger } from 'fastify'
 * @import { PostgresDb } from '@fastify/postgres'
 * @import { QueryResult } from 'pg'
 */

import SQL from '@nearform/sql'

/**
 * @typedef {Object} SyncCleanupResult
 * @property {number} prunedTombstones

 * @property {number} updatedAccounts
 */

/**
 * Prune expired tombstones and advance the cursor floor only for pruned bookmark deletes.
 * Receipts remain available for the account's lifetime so an old retry cannot repeat a write.
 *
 * @param {Object} params
 * @param {Pick<PostgresDb, 'transact'>} params.pg
 * @param {FastifyBaseLogger} params.logger
 * @param {number} [params.retentionDays=90]
 * @returns {Promise<SyncCleanupResult>}
 */
export async function cleanupSyncState ({ pg, logger, retentionDays = 90 }) {
  if (!Number.isInteger(retentionDays) || retentionDays <= 0) {
    throw new TypeError('retentionDays must be a positive integer')
  }

  logger.info({ retentionDays }, 'Running sync state retention cleanup')

  const result = await pg.transact(async client => {
    /** @type {QueryResult<{ owner_id: string }>} */
    const expiredAccounts = await client.query(SQL`
      select distinct owner_id
      from sync_tombstones
      where deleted_at < now() - make_interval(days => ${retentionDays})

      order by owner_id
    `)

    let prunedTombstones = 0
    let updatedAccounts = 0

    for (const { owner_id: ownerId } of expiredAccounts.rows) {
      // Use the publisher's lock order and derive the floor from the rows actually removed.
      const head = await client.query(SQL`
        select owner_id from sync_heads where owner_id = ${ownerId} for no key update
      `)
      if (!head.rowCount) continue

      /** @type {QueryResult<{ count: number, bookmark_revision: string | null }>} */
      const deleted = await client.query(SQL`
        with expired as (
          delete from sync_tombstones
          where owner_id = ${ownerId}
            and deleted_at < now() - make_interval(days => ${retentionDays})
          returning resource_type, revision
        )
        select count(*)::integer as count,
          (max(revision) filter (where resource_type = 'bookmark'))::text as bookmark_revision
        from expired
      `)
      const summary = deleted.rows[0]
      if (!summary) throw new Error('Missing sync cleanup summary.')
      prunedTombstones += summary.count
      if (summary.bookmark_revision !== null) {
        const updated = await client.query(SQL`
          update sync_heads set min_revision = ${summary.bookmark_revision}::bigint
          where owner_id = ${ownerId} and min_revision < ${summary.bookmark_revision}::bigint
        `)
        updatedAccounts += updated.rowCount ?? 0
      }
    }

    return { prunedTombstones, updatedAccounts }
  })

  logger.info(result, 'Sync state retention cleanup completed')
  return result
}
