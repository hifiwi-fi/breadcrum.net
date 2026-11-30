/**
 * @import { FastifyInstance } from 'fastify'
 * @import { WorkHandler } from '#resources/pgboss/types.js'
 */
import { cleanupSyncState } from './cleanup-sync-state.js'

/**
 * pg-boss processor for scheduled sync tombstone and receipt pruning.
 *
 * @param {object} params
 * @param {FastifyInstance} params.fastify
 * @returns {WorkHandler<Record<string, never>>}
 */
export function makeSyncStateCleanupP ({ fastify }) {
  const logger = fastify.log

  /** @type {WorkHandler<Record<string, never>>} */
  return async function syncStateCleanupP (jobs) {
    for (const job of jobs) {
      const log = logger.child({ jobId: job.id })
      const retentionDays = fastify.config.SYNC_RETENTION_DAYS
      await cleanupSyncState({
        pg: fastify.pg,
        logger: log,
        retentionDays,
      })
    }
  }
}
