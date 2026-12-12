import SQL from '@nearform/sql'
import { maxSourceDeliveryAttempts, processSourceDelivery } from './process-source-delivery.js'

/**

 * @import { QueryResult } from 'pg'
 * @import { SendOptions } from 'pg-boss'
 * @import { SourceDeliveryContext, SourceDeliveryIds } from './process-source-delivery.js'
 * @typedef {SourceDeliveryContext & {
 *   config: { SOURCE_POLL_BATCH_SIZE: number },
 *   processSourceDeliveryQ: { send: (data: SourceDeliveryIds, options?: SendOptions) => Promise<string | null> },
 * }} ReconciliationContext
 */

/** @param {SourceDeliveryIds} ids */
export function sourceDeliveryKey ({ sourceFollowId, sourceEntryId }) {
  return `${sourceFollowId}:${sourceEntryId}`
}

/** @param {ReconciliationContext} fastify */
export async function reconcileSourceDeliveries (fastify) {
  // Advance a lease even if the queue already has the job or the attempt fails. This
  // lets later batches reach fresh deliveries instead of scanning the same jobs.
  /** @type {QueryResult<SourceDeliveryIds & { status: 'pending' | 'bookmarked' }>} */
  const due = await fastify.pg.query(SQL`
    with due as (
      select d.source_follow_id, d.source_entry_id
      from source_deliveries d
      where d.enqueued_at is null and d.retry_attempts < ${maxSourceDeliveryAttempts}
        and (d.retry_after is null or d.retry_after <= statement_timestamp())
        and (d.queued_at is null or d.queued_at <= statement_timestamp() - interval '5 minutes')
        and (
          d.status = 'pending'
          or (d.status = 'bookmarked' and d.bookmark_id is not null
            and exists (
              select 1 from source_follows f join users u on u.id = f.owner_id
              where f.id = d.source_follow_id and not u.disabled
            ))
        )
      order by coalesce(d.queued_at, d.created_at), d.source_follow_id, d.source_entry_id
      fetch first ${fastify.config.SOURCE_POLL_BATCH_SIZE} rows only
      for no key update of d skip locked
    )
    update source_deliveries d set queued_at = statement_timestamp()
    from due
    where d.source_follow_id = due.source_follow_id and d.source_entry_id = due.source_entry_id
    returning d.source_follow_id as "sourceFollowId", d.source_entry_id as "sourceEntryId", d.status
  `)

  const errors = []
  for (const { status, ...ids } of due.rows) {
    try {
      if (status === 'pending') {
        // The exclusive queue returns null if an outstanding job already owns this key.
        await fastify.processSourceDeliveryQ.send(ids, { singletonKey: sourceDeliveryKey(ids) })
      } else {
        await processSourceDelivery(fastify, ids)
      }
    } catch (error) {
      errors.push(error)
    }
  }
  if (errors.length) throw new AggregateError(errors, 'Source delivery reconciliation failed')
}
