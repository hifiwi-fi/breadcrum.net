/**
 * @import { FastifyBaseLogger } from 'fastify'
 * @import { PostgresDb } from '@fastify/postgres'
 * @import { QueryResult } from 'pg'
 */

import SQL from '@nearform/sql'

/**
 * @typedef {Object} SyncCleanupResult
 * @property {number} prunedTombstones
 * @property {number} prunedReceipts
 * @property {number} updatedAccounts
 */

/**
 * Prune expired sync tombstones and mutation receipts older than `retentionDays`,
 * advancing each affected account's `sync_heads.min_revision` so older cursors
 * receive `410 sync_reset_required` instead of silently missing deletes.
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
    /** @type {QueryResult<{ owner_id: string, max_revision: string }>} */
    const expiredAccounts = await client.query(SQL`
      select owner_id, max(revision)::text as max_revision
      from sync_tombstones
      where deleted_at < now() - make_interval(days => ${retentionDays})
      group by owner_id
      order by owner_id
    `)

    let prunedTombstones = 0
    let updatedAccounts = 0

    for (const { owner_id: ownerId, max_revision: maxRevision } of expiredAccounts.rows) {
      // Lock sync_heads in ascending owner_id order, matching sync_publish_changes().
      const head = await client.query(SQL`
        update sync_heads
        set min_revision = greatest(min_revision, ${maxRevision}::bigint)
        where owner_id = ${ownerId}
        returning owner_id
      `)
      if (head.rowCount) updatedAccounts += head.rowCount

      const deleted = await client.query(SQL`
        delete from sync_tombstones
        where owner_id = ${ownerId}
          and deleted_at < now() - make_interval(days => ${retentionDays})
          and revision <= ${maxRevision}::bigint
      `)
      prunedTombstones += deleted.rowCount ?? 0
    }

    const deletedReceipts = await client.query(SQL`
      delete from sync_mutation_receipts
      where created_at < now() - make_interval(days => ${retentionDays})
    `)
    const prunedReceipts = deletedReceipts.rowCount ?? 0

    return { prunedTombstones, prunedReceipts, updatedAccounts }
  })

  logger.info(result, 'Sync state retention cleanup completed')
  return result
}
