import SQL from '@nearform/sql'

/** @import { FastifyInstance } from 'fastify' */
/** @import { PoolClient, QueryResult } from 'pg' */
/** @typedef {{ SOURCE_QUARANTINE_AFTER_POLLS: number, SOURCE_QUARANTINE_SECONDS: number }} AnomalyConfig */
/** @typedef {Pick<FastifyInstance, 'pg' | 'log'> & { config: AnomalyConfig & { SOURCE_POLL_BATCH_SIZE: number } }} FanoutContext */
/** @typedef {{ entry_ids: string[], complete_baselines: boolean, max_deliveries: number, rolling_limit: number }} FanoutJob */

const maxFollowsPerPage = 50
const maxDeliveriesPerPage = 1000

/** @param {PoolClient} client @param {string} sourceId @param {AnomalyConfig} config @param {number} [suppressed] */
export async function finalizePollAnomalies (client, sourceId, config, suppressed = 0) {
  /** @type {QueryResult<{ quarantined: boolean }>} */
  const result = await client.query(SQL`
    update sources set
      last_warning = nullif(concat_ws(', ', last_warning, 'suppressed=' || nullif(${suppressed}::bigint, 0)), ''),
      consecutive_anomalous_polls = case when last_warning is null and ${suppressed}::bigint = 0
        then 0 else least(consecutive_anomalous_polls, 2147483646) + 1 end,
      quarantined_until = case when (last_warning is not null or ${suppressed}::bigint > 0)
        and least(consecutive_anomalous_polls, 2147483646) + 1 >= ${config.SOURCE_QUARANTINE_AFTER_POLLS}
        then clock_timestamp() + make_interval(secs => ${config.SOURCE_QUARANTINE_SECONDS}) else null end
    where id = ${sourceId}
    returning quarantined_until is not null as quarantined
  `)
  return result.rows[0]?.quarantined === true
}

/** @param {PoolClient} client @param {string[]} followIds @param {FanoutJob} job */
async function createDeliveries (client, followIds, job) {
  /** @type {QueryResult<{ pending: number, suppressed: number }>} */
  const result = await client.query(SQL`
    with eligible as (
      select f.id, ${job.rolling_limit}::bigint - (
        select count(*) from (
          select 1 from source_deliveries d where d.source_follow_id = f.id and d.status = 'pending'
          union all
          select 1 from source_deliveries d where d.source_follow_id = f.id and d.status = 'bookmarked'
            and d.processed_at >= now() - interval '24 hours'
          fetch first ${job.rolling_limit} rows only
        ) spent
      ) as remaining
      from unnest(${followIds}::uuid[]) as f(id)
    ), inserted as (
      insert into source_deliveries (source_follow_id, source_entry_id, status, error, processed_at, created_at)
      select f.id, e.id,
        case when e.position <= least(f.remaining, ${job.max_deliveries}::bigint) then 'pending' else 'suppressed' end,
        case when e.position > ${job.max_deliveries}::bigint then 'Poll delivery limit reached'
             when e.position > f.remaining then 'Rolling bookmark limit reached' end,
        case when e.position > least(f.remaining, ${job.max_deliveries}::bigint) then now() end,
        clock_timestamp()
      from eligible f cross join unnest(${job.entry_ids}::uuid[]) with ordinality as e(id, position)
      on conflict (source_follow_id, source_entry_id) do nothing
      returning status
    )
    select count(*) filter (where status = 'pending')::int as pending,
           count(*) filter (where status = 'suppressed')::int as suppressed from inserted
  `)
  return result.rows[0] ?? { pending: 0, suppressed: 0 }
}

/** @param {PoolClient} client @param {AnomalyConfig} config */
async function processPage (client, config) {
  await client.query("set local lock_timeout = '250ms'")
  // Lock the source first, like polling and source cleanup. Read the job again after taking the lock.
  /** @type {QueryResult<{ id: string }>} */
  const sources = await client.query(SQL`
    select s.id from source_poll_fanout j join sources s on s.id = j.source_id
    where j.ready_at <= statement_timestamp()
    order by j.ready_at, j.source_id fetch first 1 row only for no key update of s skip locked
  `)
  const sourceId = sources.rows[0]?.id
  if (!sourceId) return

  // Keep the source lock on rollback, so another reconciler cannot claim the page before we defer it.
  await client.query('savepoint fanout_page')
  try {
    return await applyPage(client, sourceId, config) ?? 'skipped'
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === '55P03')) throw error
    await client.query('rollback to savepoint fanout_page')
    await client.query(SQL`
      update source_poll_fanout set ready_at = clock_timestamp() + interval '30 seconds' where source_id = ${sourceId}
    `)
    return 'deferred'
  }
}

/** @param {PoolClient} client @param {string} sourceId @param {AnomalyConfig} config */
async function applyPage (client, sourceId, config) {
  /** @type {QueryResult<FanoutJob>} */
  const jobs = await client.query(SQL`
    select entry_ids, complete_baselines, max_deliveries, rolling_limit from source_poll_fanout
    where source_id = ${sourceId} and ready_at <= statement_timestamp()
  `)
  const job = jobs.rows[0]
  if (!job) return

  const pageSize = Math.min(maxFollowsPerPage, Math.floor(maxDeliveriesPerPage / Math.max(1, job.entry_ids.length)))
  /** @type {QueryResult<{ id: string, eligible: boolean, needs_baseline: boolean }>} */
  const follows = await client.query(SQL`
    select f.id, pg_visible_in_snapshot(f.eligibility_xid, j.follow_snapshot) as eligible,
      f.baseline_completed_at is null as needs_baseline
    from source_poll_fanout j join source_follows f on f.source_id = j.source_id
    where j.source_id = ${sourceId} and f.enabled
      and f.id >= coalesce(j.cursor_follow_id, '00000000-0000-0000-0000-000000000000'::uuid)
      and f.id is distinct from j.cursor_follow_id and f.id <= j.last_follow_id
    order by f.id fetch first ${pageSize} rows only for no key update of f nowait
  `)
  const eligible = follows.rows.filter(follow => follow.eligible)
  const initialized = eligible.filter(follow => !follow.needs_baseline).map(follow => follow.id)
  const deliveries = initialized.length && job.entry_ids.length
    ? await createDeliveries(client, initialized, job)
    : { pending: 0, suppressed: 0 }
  const baselines = job.complete_baselines ? eligible.filter(follow => follow.needs_baseline).map(follow => follow.id) : []
  if (baselines.length) {
    await client.query(SQL`
      update source_follows set baseline_completed_at = clock_timestamp() where id = any(${baselines}::uuid[])
    `)
  }

  const cursor = follows.rows.at(-1)?.id
  let quarantined = false
  if (cursor && follows.rows.length === pageSize) {
    await client.query(SQL`
      update source_poll_fanout set cursor_follow_id = ${cursor}, suppressed = suppressed + ${deliveries.suppressed},
        ready_at = clock_timestamp() where source_id = ${sourceId}
    `)
  } else {
    /** @type {QueryResult<{ suppressed: string }>} */
    const finished = await client.query(SQL`
      delete from source_poll_fanout where source_id = ${sourceId} returning suppressed
    `)
    quarantined = await finalizePollAnomalies(client, sourceId, config, Number(finished.rows[0]?.suppressed ?? 0) + deliveries.suppressed)
    if (job.complete_baselines) {
      // Follows that started or resumed after fetch start need a separate full observation.
      await client.query(SQL`
        update sources set next_poll_at = clock_timestamp() where id = ${sourceId} and next_poll_at > clock_timestamp()
          and exists (select 1 from source_follows where source_id = ${sourceId} and enabled and baseline_completed_at is null)
      `)
    }
  }
  return { pendingDeliveries: deliveries.pending, suppressedDeliveries: deliveries.suppressed, completedBaselines: baselines.length, quarantined }
}

/** @param {FanoutContext} fastify @param {AbortSignal} [signal] */
export async function reconcileSourcePollFanout (fastify, signal) {
  const counts = { pages: 0, deferredPages: 0, pendingDeliveries: 0, suppressedDeliveries: 0, completedBaselines: 0, quarantined: 0 }
  for (let i = 0; i < fastify.config.SOURCE_POLL_BATCH_SIZE && !signal?.aborted; i++) {
    const page = await fastify.pg.transact(client => processPage(client, fastify.config))
    if (!page) break
    if (page === 'skipped') continue
    if (page === 'deferred') {
      counts.deferredPages++
      continue
    }
    counts.pages++
    counts.pendingDeliveries += page.pendingDeliveries
    counts.suppressedDeliveries += page.suppressedDeliveries
    counts.completedBaselines += page.completedBaselines
    counts.quarantined += Number(page.quarantined)
  }
  if (counts.pages || counts.deferredPages) fastify.log.debug(counts, 'Reconciled source poll fan-out')
  return counts
}
