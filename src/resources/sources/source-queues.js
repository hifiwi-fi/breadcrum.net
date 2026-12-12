import { defaultQueueOptions } from '#resources/pgboss/default-job-options.js'

/** @import { PgBoss, SendOptions } from 'pg-boss' */
/** @typedef {{ sourceId: string, leaseToken: string }} SourcePollJob */
/** @typedef {{ sourceFollowId: string, sourceEntryId: string }} SourceDeliveryJob */

export const dispatchSourcePollsQName = 'dispatch-source-polls'
export const reconcileSourcePollFanoutQName = 'reconcile-source-poll-fanout'
export const pollSourceQName = 'poll-source'
export const processSourceDeliveryQName = 'process-source-delivery'
export const cleanupOrphanSourcesQName = 'cleanup-orphan-sources'

/** @param {PgBoss} boss */
export async function createSourceQueues (boss) {
  await Promise.all([
    boss.createQueue(dispatchSourcePollsQName, { ...defaultQueueOptions, policy: 'exclusive' }),
    boss.createQueue(reconcileSourcePollFanoutQName, { ...defaultQueueOptions, policy: 'exclusive' }),
    boss.createQueue(pollSourceQName, { ...defaultQueueOptions, expireInSeconds: 240 }),
    boss.createQueue(processSourceDeliveryQName, { ...defaultQueueOptions, policy: 'exclusive', retryLimit: 0 }),
    boss.createQueue(cleanupOrphanSourcesQName, { ...defaultQueueOptions, policy: 'exclusive' }),
  ])

  return {
    pollSourceQ: {
      /** @param {SourcePollJob} data */
      send: data => boss.send(pollSourceQName, data, { id: data.leaseToken }),
    },
    processSourceDeliveryQ: {
      /** @param {SourceDeliveryJob} data @param {SendOptions} [options] */
      send: (data, options) => boss.send(processSourceDeliveryQName, data, options),
    },
  }
}
