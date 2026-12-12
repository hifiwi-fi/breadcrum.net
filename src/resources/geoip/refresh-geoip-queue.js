/** @import { PgBoss } from 'pg-boss' */
import { defaultQueueOptions } from '#resources/pgboss/default-job-options.js'

export const refreshGeoipQName = 'refresh-geoip'

/** @param {PgBoss} boss */
export async function createRefreshGeoipQueue (boss) {
  await boss.createQueue(refreshGeoipQName, {
    ...defaultQueueOptions,
    // Share a single queued/active slot across all worker machines.
    policy: 'exclusive',
    expireInSeconds: 300,
    retryLimit: 3,
  })
}
