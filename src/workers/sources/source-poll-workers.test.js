import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import Fastify from 'fastify'
import postgres from '@fastify/postgres'
import { integrationFixture } from '#test/integration-fixture.js'
import { dispatchSourcePolls } from './dispatch-source-polls.js'
import { pollSource } from './poll-source.js'
import { reconcileSourcePollFanout } from './reconcile-source-poll-fanout.js'

/** @import { FeedFetchOptions, FeedResponse } from '#resources/sources/safe-fetch.js' */

const config = {
  SOURCE_POLL_BATCH_SIZE: 2,
  SOURCE_POLL_INTERVAL_SECONDS: 900,
  SOURCE_MAX_PARSED_ENTRIES: 10,
  SOURCE_MAX_NEW_ENTRIES: 3,
  SOURCE_MAX_DELIVERIES_PER_POLL: 2,
  SOURCE_ROLLING_BOOKMARK_LIMIT: 2,
  SOURCE_QUARANTINE_AFTER_POLLS: 2,
  SOURCE_QUARANTINE_SECONDS: 3600,
  SOURCE_FETCH_HEADER_TIMEOUT_MS: 5000,
  SOURCE_FETCH_BODY_TIMEOUT_MS: 10000,
  SOURCE_FETCH_MAX_BYTES: 100000,
}

/** @param {...[path: string, guid?: string, title?: string, date?: string]} items */
function rss (...items) {
  return `<rss version="2.0"><channel>${items.map(([path, guid, title, date]) => `<item><link>${path}</link>` +
    (guid ? `<guid>${guid}</guid>` : '') + (title ? `<title>${title}</title>` : '') +
    (date ? `<pubDate>${date}</pubDate>` : '') + '</item>').join('')}</channel></rss>`
}

/** @param {string} url @param {Partial<FeedResponse>} [overrides] @returns {FeedResponse} */
function response (url, overrides = {}) {
  return { url, body: '', status: 200, etag: '"validated"', lastModified: null, retryAfter: null, cacheMaxAge: null, ...overrides }
}

test('Following dispatcher and polls', { timeout: 30000 }, async t => {
  const app = Fastify()
  t.after(() => app.close())
  const { databaseUrl } = await integrationFixture(t)
  await app.register(postgres, { connectionString: databaseUrl, ssl: false })
  await app.ready()
  const { pg, log } = app
  const worker = { pg, log, config }

  async function source () {
    const id = randomUUID()
    const url = `https://publisher.com/${id}/rss`
    await pg.query('insert into sources (id, feed_url, format) values ($1, $2, $3)', [id, url, 'rss'])
    return { id, url }
  }

  /** @param {string} sourceId @param {boolean} [initialized] @param {string} [id] */
  async function follow (sourceId, initialized = false, id = randomUUID()) {
    const ownerId = randomUUID()
    await pg.query('insert into users (id, username, email, password) values ($1, $2, $3, $4)', [ownerId, ownerId, `${ownerId}@example.com`, 'not-a-password'])
    await pg.query(`insert into source_follows (id, owner_id, source_id, baseline_completed_at)
      values ($1, $2, $3, case when $4 then now() end)`, [id, ownerId, sourceId, initialized])
    return id
  }

  /** @param {string} id */
  async function lease (id) {
    const token = randomUUID()
    await pg.query("update sources set dispatch_token = $2, next_poll_at = now() + interval '2 minutes' where id = $1", [id, token])
    return token
  }

  await t.test('concurrent dispatchers claim eligible sources once and can recover a failed send after expiry', async t => {
    const sources = await Promise.all(Array.from({ length: 5 }, source))
    const [first, second, paused, quarantined, disabled] = sources
    assert.ok(first && second && paused && quarantined && disabled)
    t.after(async () => { await pg.query('delete from sources where id = any($1::uuid[])', [sources.map(s => s.id)]) })
    const pausedFollow = await follow(paused.id)
    await Promise.all([follow(first.id), follow(second.id), follow(quarantined.id), follow(disabled.id)])
    await pg.query('update source_follows set enabled = false where id = $1', [pausedFollow])
    await pg.query("update sources set quarantined_until = now() + interval '1 hour' where id = $1", [quarantined.id])
    await pg.query('update sources set disabled = true where id = $1', [disabled.id])
    /** @type {{ sourceId: string, leaseToken: string }[]} */
    const sent = []
    const dispatcher = {
      ...worker,
      pollSourceQ: {
        /** @param {{ sourceId: string, leaseToken: string }} job */
        async send (job) {
          sent.push(job)
          if (job.sourceId === first.id) throw new Error('Queue unavailable')
        },
      },
    }
    await Promise.all([dispatchSourcePolls(dispatcher), dispatchSourcePolls(dispatcher)])
    assert.deepEqual(sent.map(job => job.sourceId).sort(), [first.id, second.id].sort())
    const original = sent.find(job => job.sourceId === first.id)
    assert.ok(original)
    await pg.query('update sources set next_poll_at = now() where id = $1', [first.id])
    await dispatchSourcePolls(dispatcher)
    assert.equal(sent.length, 3)
    assert.equal(sent[2]?.sourceId, first.id)
    assert.notEqual(sent[2]?.leaseToken, original.leaseToken)
    let calls = 0
    await pollSource(worker, first.id, original.leaseToken, async url => {
      calls++
      return response(String(url))
    })
    assert.equal(calls, 0)
  })

  await t.test('baselines, resolves identities without rewriting history, and enforces delivery budgets', async () => {
    const { id, url } = await source()
    const follower = await follow(id)
    await pg.query("update sources set etag = 'not-yet-validated' where id = $1", [id])
    /** @type {FeedFetchOptions[]} */
    const options = []
    /** @param {Partial<FeedResponse>} overrides */
    async function run (overrides) {
      await pollSource(worker, id, await lease(id), async (_url, headers = {}) => {
        options.push(headers)
        return response(url, overrides)
      })
      await reconcileSourcePollFanout(worker)
    }
    await run({ body: rss(['/old', 'original', 'Original']) })
    assert.deepEqual(options[0], {})
    assert.equal((await pg.query('select baseline_completed_at from source_follows where id = $1', [follower])).rows[0]?.baseline_completed_at instanceof Date, true)
    const oldQuery = "select id, url, published_time, first_seen_at, title from source_entries where source_id = $1 and url like '%/old'"
    const before = (await pg.query(oldQuery, [id])).rows[0]
    assert.ok(before)

    const nextBody = rss(['/old', 'changed', 'Updated', '2020-01-01'], ['/a', 'original'], ['/b'], ['/c'], ['/d'])
    await run({ body: nextBody })
    assert.deepEqual(options[1], { etag: '"validated"', lastModified: null })
    assert.deepEqual((await pg.query(oldQuery, [id])).rows[0], { ...before, title: 'Updated' })
    const deliveries = `select split_part(e.url, '/', 4) as path, d.status
      from source_deliveries d join source_entries e on e.id = d.source_entry_id
      where d.source_follow_id = $1 order by e.url`
    assert.deepEqual((await pg.query(deliveries, [follower])).rows, [
      { path: 'a', status: 'pending' }, { path: 'b', status: 'pending' }, { path: 'c', status: 'suppressed' },
    ])
    assert.match((await pg.query('select last_warning from sources where id = $1', [id])).rows[0]?.last_warning, /guidConflicts=1.*skippedNew=1.*suppressed=1/)
    await run({ body: rss(['/d'], ['/c'], ['/b'], ['/a'], ['/old', 'changed', 'Updated', '2020-01-01']) })
    assert.equal((await pg.query('select count(*)::int as count from source_entries where source_id = $1', [id])).rows[0]?.count, 4)
    await run({ body: rss(['/old', 'changed', 'Updated', '2020-01-01'], ['/a'], ['/b'], ['/c'], ['/d']), url: 'https://publisher.com/redirected-feed' })
    assert.equal((await pg.query('select count(*)::int as count from source_entries where source_id = $1', [id])).rows[0]?.count, 4)
    const state = (await pg.query('select etag, quarantined_until, last_warning, consecutive_anomalous_polls from sources where id = $1', [id])).rows[0]
    assert.deepEqual(state, { etag: null, quarantined_until: null, last_warning: null, consecutive_anomalous_polls: 0 })

    await run({ body: rss(['/a'], ['/b'], ['/d'], ['/old', 'changed', 'Updated', '2020-01-01']) })
    assert.deepEqual((await pg.query(deliveries, [follower])).rows.map(row => row.path), ['a', 'b', 'c'])
    await run({ body: rss(['/next']) })
    assert.match((await pg.query('select last_warning from sources where id = $1', [id])).rows[0]?.last_warning, /suppressed=1/)
    assert.deepEqual((await pg.query(deliveries, [follower])).rows.map(row => row.status), ['pending', 'pending', 'suppressed', 'suppressed'])
    await run({ body: rss(['/next']) })
    assert.equal((await pg.query('select last_warning from sources where id = $1', [id])).rows[0]?.last_warning, null)
  })

  await t.test('a follow resumed during a conditional fetch requires another full baseline', async () => {
    const { id, url } = await source()
    const active = await follow(id)
    const resumed = await follow(id, true)
    await pg.query('update source_follows set enabled = false where id = $1', [resumed])
    await pollSource(worker, id, await lease(id), async () => response(url, { body: rss(['/old']) }))
    await reconcileSourcePollFanout(worker)
    await pg.query("update sources set consecutive_failures = 3, last_error = 'old error' where id = $1", [id])
    /** @type {FeedFetchOptions[]} */
    const options = []
    await pollSource(worker, id, await lease(id), async (_url, headers = {}) => {
      options.push(headers)
      await pg.query('update source_follows set enabled = true, baseline_completed_at = null where id = $1', [resumed])
      return response(url, { status: 304 })
    })
    assert.deepEqual(options[0], { etag: '"validated"', lastModified: null })
    assert.deepEqual((await pg.query(`select last_error, consecutive_failures::int, next_poll_at <= now() as due
      from sources where id = $1`, [id])).rows, [{ last_error: null, consecutive_failures: 0, due: true }])
    assert.equal((await pg.query('select baseline_completed_at from source_follows where id = $1', [resumed])).rows[0]?.baseline_completed_at, null)
    await pollSource(worker, id, await lease(id), async (_url, headers = {}) => {
      options.push(headers)
      return response(url, { body: rss(['/visible-while-paused']) })
    })
    await reconcileSourcePollFanout(worker)
    assert.deepEqual(options[1], {})
    assert.deepEqual((await pg.query(`select d.source_follow_id from source_deliveries d
      join source_entries e on e.id = d.source_entry_id where e.source_id = $1`, [id])).rows, [{ source_follow_id: active }])
    assert.ok((await pg.query('select baseline_completed_at from source_follows where id = $1', [resumed])).rows[0]?.baseline_completed_at instanceof Date)
    await pollSource(worker, id, await lease(id), async () => response(url, { body: rss(['/after-baseline']) }))
    await reconcileSourcePollFanout(worker)
    const delivered = await pg.query(`select d.source_follow_id from source_deliveries d
      join source_entries e on e.id = d.source_entry_id where e.source_id = $1 and e.url like '%/after-baseline'`, [id])
    assert.deepEqual(delivered.rows.map(row => row.source_follow_id).sort(), [active, resumed].sort())
  })

  await t.test('never completes a baseline on an unsolicited or redirected 304', async () => {
    const { id, url } = await source()
    const follower = await follow(id)
    await pg.query("update sources set etag = 'unverified' where id = $1", [id])
    /** @type {FeedFetchOptions[]} */
    const options = []
    await pollSource(worker, id, await lease(id), async (_url, headers = {}) => {
      options.push(headers)
      return response(url, { status: 304 })
    })
    assert.deepEqual(options[0], {})
    const baseline = 'select baseline_completed_at from source_follows where id = $1'
    assert.equal((await pg.query(baseline, [follower])).rows[0]?.baseline_completed_at, null)
    await pollSource(worker, id, await lease(id), async () => response(url, { body: rss(['/old']) }))
    await reconcileSourcePollFanout(worker)
    await pollSource(worker, id, await lease(id), async () => response(`${url}/redirect`, { status: 304 }))
    assert.deepEqual((await pg.query('select last_error, etag from sources where id = $1', [id])).rows, [
      { last_error: 'Unexpected not-modified response', etag: null },
    ])
  })

  await t.test('new overflow can quarantine a source but old suppressed URLs cannot re-quarantine it', async () => {
    const { id, url } = await source()
    await follow(id, true)
    const limited = { ...worker, config: { ...config, SOURCE_MAX_NEW_ENTRIES: 1 } }
    /** @param {string} body */
    async function run (body) {
      await pollSource(limited, id, await lease(id), async () => response(url, { body }))
      await reconcileSourcePollFanout(limited)
    }
    const state = 'select last_warning, consecutive_anomalous_polls, quarantined_until from sources where id = $1'
    await run(rss(['/a'], ['/first-overflow']))
    await run(rss(['/b'], ['/first-overflow'], ['/second-overflow']))
    assert.ok((await pg.query(state, [id])).rows[0]?.quarantined_until instanceof Date)
    await pg.query("update sources set quarantined_until = now() - interval '1 second' where id = $1", [id])
    await run(rss(['/b'], ['/first-overflow'], ['/second-overflow']))
    await run(rss(['/second-overflow'], ['/first-overflow'], ['/b']))
    assert.deepEqual((await pg.query(state, [id])).rows, [{ last_warning: null, consecutive_anomalous_polls: 0, quarantined_until: null }])
    assert.deepEqual((await pg.query('select url from source_entries where source_id = $1 order by url', [id])).rows, [
      { url: 'https://publisher.com/a' }, { url: 'https://publisher.com/b' },
    ])
  })

  await t.test('truncated baselines stay incomplete and the next complete observation does not import history', async () => {
    const { id, url } = await source()
    const follower = await follow(id)
    const limited = { ...worker, config: { ...config, SOURCE_MAX_PARSED_ENTRIES: 2 } }
    /** @param {string} body */
    async function run (body) {
      await pollSource(limited, id, await lease(id), async (_url, headers) => {
        assert.deepEqual(headers, {})
        return response(url, { body })
      })
      await reconcileSourcePollFanout(limited)
    }
    await run(rss(['/first'], ['/second'], ['/omitted-history']))
    const baseline = 'select baseline_completed_at from source_follows where id = $1'
    assert.equal((await pg.query(baseline, [follower])).rows[0]?.baseline_completed_at, null)
    assert.match((await pg.query('select last_warning from sources where id = $1', [id])).rows[0]?.last_warning, /truncated=1/)
    await run(rss(['/second'], ['/omitted-history']))
    assert.ok((await pg.query(baseline, [follower])).rows[0]?.baseline_completed_at instanceof Date)
    const imported = `select e.url from source_deliveries d join source_entries e on e.id = d.source_entry_id
      where d.source_follow_id = $1`
    assert.deepEqual((await pg.query(imported, [follower])).rows, [])
    await pollSource(limited, id, await lease(id), async () => response(url, { body: rss(['/omitted-history'], ['/new']) }))
    await reconcileSourcePollFanout(limited)
    assert.deepEqual((await pg.query(imported, [follower])).rows, [{ url: 'https://publisher.com/new' }])
  })

  await t.test('resumes bounded fan-out with fetch-start eligibility and never replays a page', async () => {
    const { id, url } = await source()
    /** @param {number} n */
    const followId = n => `12345678-0000-0000-0000-${String(n).padStart(12, '0')}`
    // 40 entries cap each page at 25 follows. The second page mixes eligible and stale rows.
    for (let n = 1; n <= 26; n++) await follow(id, true, followId(n))
    const pending = await follow(id, false, followId(27))
    const resumed = await follow(id, true, followId(28))
    const paused = await follow(id, true, followId(29))
    const uncommitted = await follow(id, true, followId(32))
    const last = await follow(id, true, followId(33))
    const limited = { ...worker, config: { ...config, SOURCE_POLL_BATCH_SIZE: 1, SOURCE_MAX_NEW_ENTRIES: 40, SOURCE_MAX_PARSED_ENTRIES: 40 } }
    const items = Array.from({ length: 40 }, (_, i) => /** @type {[string]} */ ([`/entry-${i}`]))
    const change = await pg.connect()
    try {
      // The row change starts before the snapshot but must not count as visible until commit.
      await change.query('begin')
      await change.query('update source_follows set baseline_completed_at = null where id = $1', [uncommitted])
      await pollSource(limited, id, await lease(id), async () => {
        await change.query('commit')
        await follow(id, false, followId(30))
        return response(url, { body: rss(...items) })
      })
    } finally {
      await change.query('rollback')
      change.release()
    }
    const deliveries = `select source_follow_id, count(*)::int as count from source_deliveries d
      join source_entries e on e.id = d.source_entry_id where e.source_id = $1 group by source_follow_id order by source_follow_id`
    assert.deepEqual((await pg.query(deliveries, [id])).rows, [])
    await pg.query('update sources set next_poll_at = now() where id = $1', [id])
    assert.deepEqual(await dispatchSourcePolls({ ...limited, pollSourceQ: { send: async () => assert.fail('Fan-out still pending') } }), { claimed: 0, errors: 0 })
    const first = await reconcileSourcePollFanout(limited)
    assert.deepEqual(first, { pages: 1, deferredPages: 0, pendingDeliveries: 50, suppressedDeliveries: 950, completedBaselines: 0, quarantined: 0 })
    assert.deepEqual((await pg.query(deliveries, [id])).rows, Array.from({ length: 25 }, (_, n) => ({ source_follow_id: followId(n + 1), count: 40 })))
    await pg.query('update source_follows set enabled = false where id = any($1::uuid[])', [[resumed, paused]])
    await pg.query('update source_follows set enabled = true, baseline_completed_at = null where id = $1', [resumed])
    await follow(id, true, followId(31))
    const concurrent = await Promise.all([reconcileSourcePollFanout(limited), reconcileSourcePollFanout(limited)])
    assert.equal(concurrent.reduce((total, run) => total + run.pendingDeliveries, 0), 4)
    assert.equal(concurrent.reduce((total, run) => total + run.completedBaselines, 0), 1)
    const result = (await pg.query(deliveries, [id])).rows
    assert.deepEqual(result.slice(25), [{ source_follow_id: followId(26), count: 40 }, { source_follow_id: last, count: 40 }])
    const baselines = (await pg.query('select id, baseline_completed_at from source_follows where id = any($1::uuid[]) order by id', [[pending, resumed, followId(30), uncommitted]])).rows
    assert.ok(baselines[0]?.baseline_completed_at instanceof Date)
    assert.deepEqual(baselines.slice(1).map(row => row.baseline_completed_at), [null, null, null])
    assert.equal((await pg.query('select next_poll_at <= now() as due from sources where id = $1', [id])).rows[0]?.due, true)
    assert.equal((await reconcileSourcePollFanout(limited)).pages, 0)
    assert.deepEqual((await pg.query(deliveries, [id])).rows, result)
    assert.match((await pg.query('select last_warning from sources where id = $1', [id])).rows[0]?.last_warning, /suppressed=1026/)
  })

  await t.test('a locked follow defers its whole page without blocking another source', async () => {
    const blocked = await source()
    const available = await source()
    const baseline = await follow(blocked.id, false, '00000000-0000-0000-0000-000000000001')
    const locked = await follow(blocked.id, true, '00000000-0000-0000-0000-000000000002')
    await follow(available.id, true)
    for (const { id, url } of [blocked, available]) {
      await pollSource(worker, id, await lease(id), async () => response(url, { body: rss(['/new']) }))
    }

    const deliveries = `select e.source_id from source_deliveries d join source_entries e on e.id = d.source_entry_id
      where e.source_id = any($1::uuid[]) order by e.source_id`
    const sourceIds = [blocked.id, available.id]
    const baselineQuery = 'select baseline_completed_at from source_follows where id = $1'
    const blocker = await pg.connect()
    try {
      await blocker.query('begin')
      await blocker.query('select id from source_follows where id = $1 for no key update', [locked])
      assert.deepEqual(await reconcileSourcePollFanout(worker), {
        pages: 1, deferredPages: 1, pendingDeliveries: 1, suppressedDeliveries: 0, completedBaselines: 0, quarantined: 0,
      })
      assert.deepEqual((await pg.query(deliveries, [sourceIds])).rows, [{ source_id: available.id }])
      assert.equal((await pg.query(baselineQuery, [baseline])).rows[0]?.baseline_completed_at, null)
      assert.deepEqual((await pg.query(`select cursor_follow_id, suppressed, ready_at > now() as deferred
        from source_poll_fanout where source_id = $1`, [blocked.id])).rows, [
        { cursor_follow_id: null, suppressed: '0', deferred: true },
      ])
      await blocker.query('rollback')
      assert.equal((await reconcileSourcePollFanout(worker)).pages, 0)
      await pg.query('update source_poll_fanout set ready_at = now() where source_id = $1', [blocked.id])
      assert.equal((await reconcileSourcePollFanout(worker, AbortSignal.abort())).pages, 0)

      // A delivery insert also needs a foreign-key lock on the entry; this path uses lock_timeout.
      await blocker.query('begin')
      await blocker.query('select id from source_entries where source_id = $1 for update', [blocked.id])
      assert.equal((await reconcileSourcePollFanout(worker)).deferredPages, 1)
      assert.deepEqual((await pg.query(deliveries, [sourceIds])).rows, [{ source_id: available.id }])
      assert.equal((await pg.query(baselineQuery, [baseline])).rows[0]?.baseline_completed_at, null)
    } finally {
      await blocker.query('rollback')
      blocker.release()
    }

    await pg.query('update source_poll_fanout set ready_at = now() where source_id = $1', [blocked.id])
    const resumed = await reconcileSourcePollFanout(worker)
    assert.equal(resumed.pendingDeliveries, 1)
    assert.equal(resumed.completedBaselines, 1)
    assert.ok((await pg.query(baselineQuery, [baseline])).rows[0]?.baseline_completed_at instanceof Date)
    assert.deepEqual((await pg.query(deliveries, [sourceIds])).rows, sourceIds.sort().map(id => ({ source_id: id })))
    assert.equal((await reconcileSourcePollFanout(worker)).pages, 0)
  })

  await t.test('a replaced in-flight lease cannot write, and failure backoff honors Retry-After', async () => {
    const { id, url } = await source()
    await follow(id)
    const stale = await lease(id)
    let current = stale
    await pollSource(worker, id, stale, async () => {
      current = await lease(id)
      return response(url, { body: rss(['/ignored']) })
    })
    assert.equal((await pg.query('select id from source_entries where source_id = $1', [id])).rowCount, 0)
    await pollSource(worker, id, current, async () => response(url, { status: 503, retryAfter: 7200 }))
    const result = await pg.query(`select last_error, consecutive_failures::int, dispatch_token,
      extract(epoch from next_poll_at - last_polled_at)::int as delay from sources where id = $1`, [id])
    assert.deepEqual(result.rows, [{ last_error: 'Feed returned HTTP 503', consecutive_failures: 1, dispatch_token: null, delay: 7200 }])
  })
})
