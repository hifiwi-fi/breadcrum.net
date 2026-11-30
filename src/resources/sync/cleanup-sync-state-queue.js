/**
 * @import { PgBoss, Queue } from 'pg-boss'
 */

import { defaultQueueOptions } from '../pgboss/default-job-options.js'

export const cleanupSyncStateQName = 'cleanup-sync-state'

/**
 * @typedef {{
 *   name: string
 * }} CleanupSyncStatePgBossQ
 */

/**
 * @typedef {string} CleanupSyncStatePgBossW
 */

/**
 * Create the pg-boss queue for scheduled sync tombstone and receipt pruning.
 *
 * @param {Object} params
 * @param {PgBoss} params.boss
 * @param {Omit<Queue, 'name'>} [params.queueOptions]
 * @returns {Promise<CleanupSyncStatePgBossQ>}
 */
export async function createCleanupSyncStateQ ({
  boss,
  queueOptions = defaultQueueOptions,
}) {
  await boss.createQueue(cleanupSyncStateQName, {
    ...defaultQueueOptions,
    ...queueOptions,
  })

  return {
    name: cleanupSyncStateQName,
  }
}
