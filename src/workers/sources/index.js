import {
  cleanupOrphanSourcesQName,
  createSourceQueues,
  dispatchSourcePollsQName,
  pollSourceQName,
  processSourceDeliveryQName,
  reconcileSourcePollFanoutQName,
} from '#resources/sources/source-queues.js'
import { cleanupOrphanSources } from './cleanup-orphan-sources.js'
import { dispatchSourcePolls } from './dispatch-source-polls.js'
import { pollSource } from './poll-source.js'
import { processSourceDelivery } from './process-source-delivery.js'
import { reconcileSourceDeliveries } from './reconcile-source-deliveries.js'
import { reconcileSourcePollFanout } from './reconcile-source-poll-fanout.js'

/** @import { FastifyInstance } from 'fastify' */
/** @import { WorkHandler } from '#resources/pgboss/types.js' */
/** @import { SourcePollJob, SourceDeliveryJob } from '#resources/sources/source-queues.js' */

/** @param {FastifyInstance} fastify @param {<T>(name: string, handler: WorkHandler<T>) => WorkHandler<T>} wrap */
export async function registerSourceWorkers (fastify, wrap) {
  const { boss, workers, track, queues } = fastify.pgboss
  const { pollSourceQ, processSourceDeliveryQ } = await createSourceQueues(boss)
  const context = {
    config: fastify.config,
    pg: fastify.pg,
    log: fastify.log,
    otel: fastify.otel,
    pgboss: { queues },
    pollSourceQ,
    processSourceDeliveryQ,
  }

  await boss.schedule(dispatchSourcePollsQName, '* * * * *', undefined, { tz: 'UTC' })
  await boss.schedule(reconcileSourcePollFanoutQName, '* * * * *', undefined, { tz: 'UTC' })
  await boss.schedule(cleanupOrphanSourcesQName, '*/15 * * * *', undefined, { tz: 'UTC' })

  /** @template T @param {string} name @param {WorkHandler<T>} handler @param {number} [localConcurrency] */
  async function work (name, handler, localConcurrency = 1) {
    workers[name] = [await boss.work(name, { localConcurrency }, track(wrap(name, handler)))]
  }

  const events = fastify.otel.meter.createCounter('breadcrum_source_events_total', { description: 'Following source events by kind' })
  const pollSeconds = fastify.otel.meter.createHistogram('breadcrum_source_poll_seconds', { unit: 's' })

  await work(dispatchSourcePollsQName, async () => {
    events.add(1, { event: 'dispatch' })
    const result = await dispatchSourcePolls(context)
    events.add(result.claimed, { event: 'due_source' })
    events.add(result.errors, { event: 'dispatch_error' })
    await reconcileSourceDeliveries(context)
  })
  await work(reconcileSourcePollFanoutQName, async ([job]) => {
    if (!job) return
    const fanout = await reconcileSourcePollFanout(context, job.signal)
    events.add(fanout.deferredPages, { event: 'fanout_deferred' })
    events.add(fanout.pendingDeliveries, { event: 'pending_delivery' })
    events.add(fanout.suppressedDeliveries, { event: 'suppressed_delivery' })
    events.add(fanout.completedBaselines, { event: 'completed_baseline' })
    events.add(fanout.quarantined, { event: 'quarantine' })
  })
  await work(cleanupOrphanSourcesQName, async () => {
    const result = await cleanupOrphanSources(context)
    if (result.marked || result.deleted) fastify.log.info(result, 'Cleaned up orphaned sources')
  })
  /** @type {WorkHandler<SourcePollJob>} */
  const poll = async jobs => {
    for (const { id: jobId, data: { sourceId, leaseToken } } of jobs) {
      const startedAt = performance.now()
      try {
        const result = await pollSource({ ...context, log: context.log.child({ jobId }) }, sourceId, leaseToken)
        if (!result) continue
        const status = 'status' in result ? `${Math.floor(result.status / 100)}xx` : 'none'
        const outcome = 'failed' in result ? 'failed' : 'success'
        pollSeconds.record((performance.now() - startedAt) / 1000, { status, outcome })
        events.add(1, { event: 'poll', status, outcome })
        if ('counts' in result && result.counts) {
          for (const [event, value] of Object.entries(result.counts)) events.add(value, { event })
          events.add(result.parsedEntries, { event: 'parsed_entry' })
          events.add(result.newEntries, { event: 'new_entry' })
          events.add(result.metadataUpdates, { event: 'metadata_update' })

          if (result.quarantined) events.add(1, { event: 'quarantine' })
        }
      } catch (error) {
        events.add(1, { event: 'poll_job_error' })
        throw error
      }
    }
  }
  /** @type {WorkHandler<SourceDeliveryJob>} */
  const deliver = async jobs => {
    for (const { id: jobId, data } of jobs) {
      try {
        const outcome = await processSourceDelivery(context, data)
        if (outcome) {
          events.add(1, { event: 'delivery', outcome })
          context.log.debug({ jobId, ...data, outcome }, 'Processed source delivery')
        }
      } catch (error) {
        events.add(1, { event: 'delivery_job_error' })
        context.log.warn({ jobId, ...data }, 'Source delivery job failed')
        throw error
      }
    }
  }
  await work(pollSourceQName, poll, fastify.config.SOURCE_POLL_WORKER_CONCURRENCY)
  await work(processSourceDeliveryQName, deliver, fastify.config.SOURCE_DELIVERY_WORKER_CONCURRENCY)
}
