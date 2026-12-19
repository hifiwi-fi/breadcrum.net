import SQL from '@nearform/sql'
import { createOrGetBookmark } from '#resources/bookmarks/create-or-get-bookmark.js'
import { normalizeURL } from '#resources/bookmarks/normalize-url.js'
import { publicLink } from '#resources/sources/feed-url.js'

/**
 * @import { FastifyInstance } from 'fastify'
 * @import { PoolClient, QueryResult } from 'pg'
 * @import { ResolveBookmarkData } from '#resources/bookmarks/resolve-bookmark-queue.js'
 * @typedef {{ sourceFollowId: string, sourceEntryId: string }} SourceDeliveryIds
 * @typedef {Pick<FastifyInstance, 'pg' | 'log'> & {
 *   config: { SOURCE_ROLLING_BOOKMARK_LIMIT: number },
 *   pgboss: { queues: Pick<FastifyInstance['pgboss']['queues'], 'resolveBookmarkQ'> },
 *   otel: Pick<FastifyInstance['otel'], 'bookmarkCreatedCounter'>,
 * }} SourceDeliveryContext
 * @typedef {{ status: string, bookmarkId: string | null, enqueued: boolean, suppression: string | null, url: string, title: string | null, summary: string | null }} DeliveryRow
 */

export const maxSourceDeliveryAttempts = 5

/** @param {SourceDeliveryContext} fastify @param {SourceDeliveryIds} ids */
export async function processSourceDelivery (fastify, { sourceFollowId, sourceEntryId }) {
  const result = await fastify.pg.transact(async client => {
    // User deletion cascades into follows. Lock in that order, without waiting on a source
    // held by a poll that may be about to update this follow's baseline.
    /** @type {QueryResult<{ id: string, disabled: boolean }>} */
    const owners = await client.query(SQL`
      select u.id, u.disabled
      from users u join source_follows f on f.owner_id = u.id
      where f.id = ${sourceFollowId}
      for no key update of u
    `)
    const owner = owners.rows[0]
    if (!owner) return

    const follow = await client.query(SQL`
      select id from source_follows
      where id = ${sourceFollowId} and owner_id = ${owner.id}
      for no key update
    `)
    if (!follow.rowCount) return

    const deliveryKey = SQL`source_follow_id = ${sourceFollowId} and source_entry_id = ${sourceEntryId}`
    // Keep the owner and follow locks through failure settlement. Roll back only
    // the attempted bookmark and resolver changes before recording retry state.
    await client.query('savepoint attempt_source_delivery')
    try {
      const outcome = await attemptSourceDelivery(fastify, client, owner, { sourceFollowId, sourceEntryId }, deliveryKey)
      await client.query('release savepoint attempt_source_delivery')
      return { outcome }
    } catch (error) {
      await client.query('rollback to savepoint attempt_source_delivery')
      await client.query(SQL`
        update source_deliveries set
          retry_attempts = retry_attempts + 1,
          retry_after = case when retry_attempts + 1 < ${maxSourceDeliveryAttempts}
            then statement_timestamp() + make_interval(secs => 300 * power(2.0, retry_attempts)) end,
          status = case when status = 'pending' and retry_attempts + 1 >= ${maxSourceDeliveryAttempts} then 'failed' else status end,
          processed_at = case when status = 'pending' and retry_attempts + 1 >= ${maxSourceDeliveryAttempts}
            then statement_timestamp() else processed_at end,
          error = case when retry_attempts + 1 >= ${maxSourceDeliveryAttempts} then 'retry_exhausted' else 'retry_pending' end
        where ${deliveryKey} and enqueued_at is null
          and (status = 'pending' or (status = 'bookmarked' and bookmark_id is not null))
          and retry_attempts < ${maxSourceDeliveryAttempts}
          and (retry_after is null or retry_after <= statement_timestamp())
      `)
      return { error }
    }
  })
  if (!result) return
  if ('error' in result) throw result.error
  if (result.outcome === 'bookmarked') fastify.otel.bookmarkCreatedCounter.add(1)
  return result.outcome
}

/**
 * @param {SourceDeliveryContext} fastify
 * @param {PoolClient} client
 * @param {{ id: string, disabled: boolean }} owner
 * @param {SourceDeliveryIds} ids
 * @param {ReturnType<typeof SQL>} deliveryKey
 */
async function attemptSourceDelivery (fastify, client, owner, { sourceFollowId, sourceEntryId }, deliveryKey) {
  /** @type {QueryResult<DeliveryRow>} */
  const deliveries = await client.query(SQL`
      select d.status, d.bookmark_id as "bookmarkId", d.enqueued_at is not null as enqueued,
        e.url, e.title, e.summary,
        case
          when ${owner.disabled}::boolean then 'owner_disabled'
          when not f.enabled then 'follow_paused'
          when f.baseline_completed_at is null then 'baseline_incomplete'
          when d.created_at <= f.baseline_completed_at then 'stale_baseline'
        end as suppression
      from source_deliveries d
      join source_follows f on f.id = d.source_follow_id
      join source_entries e on e.id = d.source_entry_id and e.source_id = f.source_id
      where d.source_follow_id = ${sourceFollowId} and d.source_entry_id = ${sourceEntryId}
        and d.retry_attempts < ${maxSourceDeliveryAttempts}
        and (d.retry_after is null or d.retry_after <= statement_timestamp())
    `)
  const delivery = deliveries.rows[0]
  if (!delivery) return false

  /** @type {ResolveBookmarkData['userProvidedMeta']} */
  const userProvidedMeta = { title: delivery.title ?? undefined, summary: delivery.summary ?? undefined, tags: [] }

  if (delivery.status === 'bookmarked' && !delivery.enqueued && delivery.bookmarkId && !owner.disabled) {
    // A bookmark delete locks the bookmark before clearing the delivery's foreign key.
    // Take the same order, and never recreate a deleted bookmark during repair.
    /** @type {QueryResult<{ id: string, url: string }>} */
    const bookmarks = await client.query(SQL`
        select id, url from bookmarks where id = ${delivery.bookmarkId} and owner_id = ${owner.id} for key share
      `)
    const bookmark = bookmarks.rows[0]
    if (bookmark) await enqueueResolution(fastify, client, deliveryKey, owner.id, bookmark, userProvidedMeta)
    return false
  }
  if (delivery.status !== 'pending') return false

  /** @param {string} reason @param {'suppressed' | 'failed'} [status] */
  async function stopDelivery (reason, status = 'suppressed') {
    await client.query(SQL`
        update source_deliveries set status = ${status}, error = ${reason}, processed_at = statement_timestamp()
        where ${deliveryKey}
      `)
    return status
  }

  if (delivery.suppression) return stopDelivery(delivery.suppression)

  const budget = fastify.config.SOURCE_ROLLING_BOOKMARK_LIMIT
  if (!budget) return stopDelivery('rolling_bookmark_limit')
  const spent = await client.query(SQL`
      select 1 from source_deliveries
      where source_follow_id = ${sourceFollowId} and status = 'bookmarked'
        and processed_at > statement_timestamp() - interval '24 hours'
      offset ${budget - 1} fetch first 1 row only
    `)
  if (spent.rowCount) return stopDelivery('rolling_bookmark_limit')

  const entryUrl = publicLink(delivery.url)
  if (!entryUrl) return stopDelivery('invalid_entry_url', 'failed')
  const url = (await normalizeURL(entryUrl, { followShorteners: false, logger: fastify.log })).href
  const { bookmark, created } = await createOrGetBookmark(client, {
    ownerId: owner.id,
    url,
    title: delivery.title,
    summary: delivery.summary,
    originalUrl: url !== delivery.url ? delivery.url : null,
  })
  await client.query(SQL`
      update source_deliveries
      set bookmark_id = ${bookmark.id}, status = ${created ? 'bookmarked' : 'existing_bookmark'},
          error = null, processed_at = statement_timestamp()
      where ${deliveryKey}
    `)
  if (created) await enqueueResolution(fastify, client, deliveryKey, owner.id, bookmark, userProvidedMeta)
  return created ? 'bookmarked' : 'existing_bookmark'
}

/**
 * Commit the pg-boss insert and delivery acknowledgement together. A resolver cannot
 * see the job before the bookmark commits, and a retry cannot enqueue it twice.
 * @param {SourceDeliveryContext} fastify
 * @param {PoolClient} client
 * @param {ReturnType<typeof SQL>} deliveryKey
 * @param {string} userId
 * @param {{ id: string, url: string }} bookmark
 * @param {ResolveBookmarkData['userProvidedMeta']} userProvidedMeta
 */
async function enqueueResolution (fastify, client, deliveryKey, userId, bookmark, userProvidedMeta) {
  const sent = await fastify.pgboss.queues.resolveBookmarkQ.send({
    data: {
      userId,
      bookmarkId: bookmark.id,
      url: bookmark.url,
      userProvidedMeta,
      resolveBookmark: true,
      resolveArchive: true,
      resolveEpisode: true,
      fromFollowedSource: true,
    },
    options: { id: bookmark.id, db: { executeSql: (text, values) => client.query(text, values) } },
  })
  if (!sent) throw new Error('Source bookmark resolution job was not queued')
  await client.query(SQL`
    update source_deliveries set enqueued_at = statement_timestamp(), retry_after = null, error = null
    where ${deliveryKey}
  `)
}
