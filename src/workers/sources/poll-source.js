import SQL from '@nearform/sql'
import { maxFeedBytes, parseFeed } from '#resources/sources/parse-feed.js'
import { prepareEntryIdentities, persistSourceEntries } from '#resources/sources/resolve-entry-identities.js'
import { createFeedFetcher, fingerprintFeed } from '#resources/sources/safe-fetch.js'
import { finalizePollAnomalies } from './reconcile-source-poll-fanout.js'

/** @import { FastifyInstance } from 'fastify' */
/** @import { QueryResult } from 'pg' */

/**
 * @typedef {Record<
 *   'SOURCE_POLL_INTERVAL_SECONDS' | 'SOURCE_MAX_PARSED_ENTRIES' | 'SOURCE_MAX_NEW_ENTRIES' |
 *   'SOURCE_MAX_DELIVERIES_PER_POLL' | 'SOURCE_ROLLING_BOOKMARK_LIMIT' | 'SOURCE_QUARANTINE_AFTER_POLLS' |
 *   'SOURCE_QUARANTINE_SECONDS' | 'SOURCE_FETCH_HEADER_TIMEOUT_MS' | 'SOURCE_FETCH_BODY_TIMEOUT_MS' |
 *   'SOURCE_FETCH_MAX_BYTES', number>} PollConfig
 */
/** @typedef {Pick<FastifyInstance, 'pg' | 'log'> & { config: PollConfig }} PollApp */
/** @typedef {ReturnType<typeof createFeedFetcher>} FeedFetcher */
/** @typedef {Awaited<ReturnType<FeedFetcher>>} FeedResponse */
/**
 * @typedef {object} PollSnapshot
 * @property {string} feed_url
 * @property {string | null} etag
 * @property {string | null} last_modified
 * @property {string | null} last_warning
 * @property {string | null} response_fingerprint
 * @property {boolean} pending_baselines
 * @property {string} follow_snapshot
 */

/** @type {WeakMap<PollApp['config'], FeedFetcher>} */
const fetchers = new WeakMap()
const daySeconds = 86_400
const maxHintSeconds = 7 * daySeconds

/** @param {PollApp['config']} config */
function sourceFetcher (config) {
  let fetch = fetchers.get(config)
  if (!fetch) {
    fetch = createFeedFetcher({
      headerMs: config.SOURCE_FETCH_HEADER_TIMEOUT_MS,
      bodyMs: config.SOURCE_FETCH_BODY_TIMEOUT_MS,
      maxBytes: config.SOURCE_FETCH_MAX_BYTES,
    })
    fetchers.set(config, fetch)
  }
  return fetch
}

/**
 * @param {PollApp} fastify
 * @param {string} sourceId
 * @param {string} leaseToken
 * @param {string} error
 * @param {{ retryAfter?: number | null, resetValidators?: boolean, warning?: string | null }} [options]
 */
async function recordFailure (fastify, sourceId, leaseToken, error, { retryAfter = null, resetValidators = false, warning = null } = {}) {
  const base = Math.max(900, fastify.config.SOURCE_POLL_INTERVAL_SECONDS)
  const result = await fastify.pg.query(SQL`
    update sources set
      last_polled_at = now(), last_error = ${error},
      etag = case when ${resetValidators} then null else etag end,
      last_modified = case when ${resetValidators} then null else last_modified end,
      consecutive_failures = least(consecutive_failures, 2147483646) + 1,
      last_warning = coalesce(${warning}, last_warning),
      consecutive_anomalous_polls = case when ${warning}::text is null then consecutive_anomalous_polls
        else least(consecutive_anomalous_polls, 2147483646) + 1 end,
      quarantined_until = case when ${warning}::text is not null
        and least(consecutive_anomalous_polls, 2147483646) + 1 >= ${fastify.config.SOURCE_QUARANTINE_AFTER_POLLS}
        then now() + make_interval(secs => ${fastify.config.SOURCE_QUARANTINE_SECONDS}) else quarantined_until end,
      next_poll_at = now() + make_interval(secs => greatest(
        least(${daySeconds}::double precision, ${base} * power(2.0, least(consecutive_failures, 16))),
        ${Math.min(maxHintSeconds, retryAfter ?? 0)}::double precision
      )),
      dispatch_token = null
    where id = ${sourceId} and dispatch_token = ${leaseToken} and not disabled
      and next_poll_at > clock_timestamp()
  `)
  if (result.rowCount) {
    fastify.log.warn({ sourceId, error }, 'Source poll failed')
    return { failed: true }
  }
}

/** @param {PollApp['config']} config @param {FeedResponse} response */
function successfulInterval (config, response) {
  const minimum = Math.max(900, config.SOURCE_POLL_INTERVAL_SECONDS)
  return Math.max(minimum + Math.floor(Math.random() * minimum * 0.1), Math.min(maxHintSeconds, response.cacheMaxAge ?? 0))
}

/**
 * Fetch outside the transaction. The lease fences retries; the fetch-start snapshot
 * fences baseline and delivery eligibility when followers are processed later.
 * @param {PollApp} fastify
 * @param {string} sourceId
 * @param {string} leaseToken
 * @param {FeedFetcher} [fetch]
 */
export async function pollSource (fastify, sourceId, leaseToken, fetch = sourceFetcher(fastify.config)) {
  const { config, pg, log } = fastify
  /** @type {QueryResult<PollSnapshot>} */
  const snapshot = await pg.query(SQL`
    select s.feed_url, s.etag, s.last_modified, s.last_warning, s.response_fingerprint,
      exists (select 1 from source_follows f where f.source_id = s.id and f.enabled
        and f.baseline_completed_at is null) as pending_baselines,
      pg_current_snapshot()::text as follow_snapshot
    from sources s where s.id = ${sourceId} and s.dispatch_token = ${leaseToken} and not s.disabled
      and s.next_poll_at > clock_timestamp()
      and (s.quarantined_until is null or s.quarantined_until <= now())
      and not exists (select 1 from source_poll_fanout j where j.source_id = s.id)
      and exists (select 1 from source_follows f where f.source_id = s.id and f.enabled)
  `)
  const source = snapshot.rows[0]
  if (!source) return
  const started = new Date()
  const conditional = Boolean(source.response_fingerprint && !source.last_warning && !source.pending_baselines &&
    (source.etag || source.last_modified))
  /** @type {FeedResponse} */
  let response
  try {
    response = await fetch(source.feed_url, conditional ? { etag: source.etag, lastModified: source.last_modified } : {})
  } catch {
    return recordFailure(fastify, sourceId, leaseToken, 'Feed request failed')
  }
  // Redirect targets can reuse validators from entirely different representations.
  const direct = response.url === source.feed_url
  if (response.status === 304 && (!conditional || !direct)) {
    return recordFailure(fastify, sourceId, leaseToken, 'Unexpected not-modified response', { resetValidators: true })
  }
  if (response.status !== 200 && response.status !== 304) {
    const failure = await recordFailure(fastify, sourceId, leaseToken, `Feed returned HTTP ${response.status}`, { retryAfter: response.retryAfter })
    if (failure) return { ...failure, status: response.status }
    return
  }

  /** @type {ReturnType<typeof parseFeed> | undefined} */
  let parsed
  /** @type {ReturnType<typeof prepareEntryIdentities> | undefined} */
  let prepared
  /** @type {string | undefined} */
  let fingerprint
  let repeatedSnapshot = false
  if (response.status === 200) {
    try {
      if (Buffer.byteLength(response.body) > Math.min(maxFeedBytes, config.SOURCE_FETCH_MAX_BYTES)) throw new Error('Feed too large')
      parsed = parseFeed(response.body, response.url, { maxEntries: config.SOURCE_MAX_PARSED_ENTRIES, observedAt: started })
      prepared = prepareEntryIdentities(parsed.entries)
      const bodyHash = fingerprintFeed(response.body)
      const entrySetHash = fingerprintFeed(prepared.candidates.map(candidate => candidate.urlHash).join('\n'))
      const [previousBody, previousEntrySet] = source.response_fingerprint?.split(':') ?? []
      repeatedSnapshot = bodyHash === previousBody || entrySetHash === previousEntrySet
      fingerprint = `${bodyHash}:${entrySetHash}`
    } catch {
      return recordFailure(fastify, sourceId, leaseToken, 'Invalid or oversized feed')
    }
    if ((!source.response_fingerprint || parsed.invalid) && !parsed.entries.length) {
      return recordFailure(fastify, sourceId, leaseToken, 'Feed has no usable entries')
    }
    if (!source.response_fingerprint && !prepared.candidates.length) {
      return recordFailure(fastify, sourceId, leaseToken, 'Feed has no unambiguous entries', {
        warning: `urlConflicts=${prepared.urlConflicts}, guidConflicts=${prepared.guidConflicts}`,
      })
    }
  }

  const result = await pg.transact(async client => {
    const locked = await client.query(SQL`
      select id from sources where id = ${sourceId} and dispatch_token = ${leaseToken} and not disabled
        and next_poll_at > clock_timestamp() and feed_url = ${source.feed_url}
        and (quarantined_until is null or quarantined_until <= now())
      for update
    `)
    if (!locked.rowCount) return
    /** @type {QueryResult<{ last_follow_id: string | null, pending_baselines: boolean, has_fanout: boolean }>} */
    const followers = await client.query(SQL`
      select (select id from source_follows where source_id = ${sourceId} and enabled
        order by id desc fetch first 1 row only) as last_follow_id,
      exists (select 1 from source_follows where source_id = ${sourceId} and enabled
        and baseline_completed_at is null) as pending_baselines,
      exists (select 1 from source_poll_fanout where source_id = ${sourceId}) as has_fanout
    `)
    const current = followers.rows[0]
    if (!current || current.has_fanout) return
    if (!current.last_follow_id) {
      await client.query(SQL`update sources set dispatch_token = null, next_poll_at = now()
        where id = ${sourceId} and dispatch_token = ${leaseToken}`)
      return
    }
    const interval = successfulInterval(config, response)
    if (!parsed || !prepared || !fingerprint) {
      // A follow may have started or resumed after the conditional request began.
      const delay = current.pending_baselines ? 0 : interval
      await client.query(SQL`
        update sources set last_polled_at = now(), last_success_at = now(), last_error = null, consecutive_failures = 0,
          etag = coalesce(${response.etag}, etag), last_modified = coalesce(${response.lastModified}, last_modified),
          next_poll_at = now() + make_interval(secs => ${delay}), dispatch_token = null
        where id = ${sourceId} and dispatch_token = ${leaseToken}
      `)
      return { status: response.status }
    }

    // Reparse for baselines and redirects, but neither identical bytes nor the same
    // entry set in a different order may unlock another insert budget.
    const maxNew = repeatedSnapshot ? 0 : config.SOURCE_MAX_NEW_ENTRIES
    const entries = await persistSourceEntries(client, sourceId, prepared.candidates, maxNew)
    const completeBaselines = !parsed.truncated && (prepared.candidates.length > 0 || !parsed.entries.length)
    const fanout = entries.inserted.length > 0 || (completeBaselines && current.pending_baselines)
    if (fanout) {
      await client.query(SQL`
        insert into source_poll_fanout (source_id, follow_snapshot, last_follow_id, entry_ids,
          complete_baselines, max_deliveries, rolling_limit)
        values (${sourceId}, ${source.follow_snapshot}::pg_snapshot, ${current.last_follow_id}, ${entries.inserted}::uuid[],
          ${completeBaselines}, ${config.SOURCE_MAX_DELIVERIES_PER_POLL}, ${config.SOURCE_ROLLING_BOOKMARK_LIMIT})
      `)
    }

    const counts = {
      truncated: parsed.truncated,
      invalid: parsed.invalid,
      guidConflicts: prepared.guidConflicts + entries.guidConflicts,
      urlConflicts: prepared.urlConflicts,
      skippedNew: entries.skipped,
    }
    const warning = Object.entries(counts).filter(([, count]) => count > 0).map(([key, count]) => `${key}=${count}`).join(', ') || null
    await client.query(SQL`
      update sources set title = ${parsed.title}, description = ${parsed.description}, site_url = ${parsed.site_url}, format = ${parsed.format},
        etag = ${direct ? response.etag : null}, last_modified = ${direct ? response.lastModified : null},
        response_fingerprint = ${fingerprint}, last_polled_at = now(), last_success_at = now(),
        last_error = null, consecutive_failures = 0, last_warning = ${warning},
        next_poll_at = now() + make_interval(secs => ${interval}), dispatch_token = null
      where id = ${sourceId} and dispatch_token = ${leaseToken}
    `)
    const quarantined = !fanout && await finalizePollAnomalies(client, sourceId, config)
    return {
      status: response.status,
      counts,
      parsedEntries: parsed.entries.length,
      newEntries: entries.inserted.length,
      metadataUpdates: entries.metadataUpdates,
      quarantined,
    }
  })
  if (result) log.debug({ sourceId, durationMs: Date.now() - started.getTime(), ...result }, 'Source poll completed')
  return result
}
