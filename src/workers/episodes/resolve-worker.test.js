import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'

import Fastify from 'fastify'
import { makeBookmarkPgBossP } from '#workers/bookmarks/index.js'
import { maxFollowedUpcomingReschedules, resolveEpisodeQName } from '#resources/episodes/resolve-episode-queue.js'
import { makeEpisodePgBossP } from './index.js'

/** @import { FastifyInstance } from 'fastify' */
/** @import { Job } from 'pg-boss' */
/** @import { TestContext } from 'node:test' */
/** @import { ResolveBookmarkData } from '#resources/bookmarks/resolve-bookmark-queue.js' */
/** @import { ResolveEpisodeRequest } from '#resources/episodes/resolve-episode-queue.js' */

const { log } = Fastify({ logger: false })
const url = 'https://www.youtube.com/watch?v=abc123'
const upcoming = { title: 'Upcoming video', live_status: 'is_upcoming', release_timestamp: 1 }

/** @param {{ restricted?: boolean, endpoint?: string, defaultFeedExists?: boolean }} [options] */
function harness ({ restricted = true, endpoint = 'https://unused.invalid', defaultFeedExists = true } = {}) {
  /** @type {ResolveEpisodeRequest[]} */
  const scheduled = []
  /** @type {string[]} */
  const events = []
  /** @type {ResolveEpisodeRequest[]} */
  const pending = []
  let inTransaction = false
  let pendingEpisodes = 0
  let committedEpisodes = 0
  const ids = new Set()
  const metrics = { add () {}, record () {} }
  const client = {
    async query (/** @type {string | { text: string }} */ statement, /** @type {ResolveEpisodeRequest[]} */ [request] = []) {
      const text = typeof statement === 'string' ? statement : statement.text
      if (text === 'begin') {
        assert.equal(inTransaction, false)
        inTransaction = true
        events.push(text)
      } else if (text === 'commit' || text === 'rollback') {
        assert.equal(inTransaction, true)
        inTransaction = false
        if (text === 'commit') {
          scheduled.push(...pending)
          committedEpisodes += pendingEpisodes
        }
        pending.length = 0
        pendingEpisodes = 0
        events.push(text)
      } else if (text === 'enqueue') {
        assert.ok(request && inTransaction)
        pending.push(request)
        events.push(text)
      } else if (/select default_podcast_feed_id/i.test(text)) {
        events.push('lookup feed')
        return { rows: [{ default_podcast_feed_id: defaultFeedExists ? 'feed-id' : null }] }
      } else if (/insert into podcast_feeds/i.test(text)) {
        events.push('insert feed')
        return { rows: [{ id: 'feed-id' }] }
      } else if (/update users/i.test(text)) {
        events.push('set default feed')
      } else if (/insert into episodes/i.test(text)) {
        events.push('insert episode')
        pendingEpisodes++
        return { rows: [{ id: 'episode-id' }] }
      } else {
        assert.fail(`unexpected transaction query: ${text}`)
      }
      return { rows: [] }
    },
    release (/** @type {boolean} */ discard) {
      assert.equal(discard, false)
      assert.equal(inTransaction, false)
      events.push('release')
    },
  }
  const dependencies = {
    log,
    config: { SOURCE_RESOLVER_EGRESS_RESTRICTED: restricted, YT_DLP_API_URL: endpoint },
    pgboss: {
      boss: { async getJobById () { return null } },
      queues: {
        resolveEpisodeQ: {
          async send (/** @type {ResolveEpisodeRequest} */ request) {
            if (request.options?.db) {
              await request.options.db.executeSql('enqueue', [request])
            } else {
              assert.equal(inTransaction, false)
              const id = request.options?.id
              if (id && ids.has(id)) return null
              if (id) ids.add(id)
              scheduled.push(request)
            }
            return 'scheduled'
          },
        },
      },
    },
    ytdlpCache: {
      async get () { return upcoming },
      async set () { assert.fail('unexpected metadata cache write') },
    },
    cache: { async get () { return null } },
    pg: {
      async connect () { return client },
      async query (/** @type {{ text: string, values: unknown[] }} */ { text, values }) {
        assert.match(text, /update episodes/i)
        assert.equal(inTransaction, false)
        events.push(/set error =/i.test(text) ? 'finish with error' : 'finish ready')
        return { rows: [], values }
      },
    },
    otel: {
      episodeUpcomingCounter: metrics,
      bookmarkProcessingSeconds: metrics,
      bookmarkJobProcessedCounter: metrics,
      episodeProcessingSeconds: metrics,
      episodeJobProcessedCounter: metrics,
      episodeJobFailedCounter: metrics,
    },
  }
  const fastify = /** @type {FastifyInstance} */ (/** @type {unknown} */ (dependencies))
  return { ...dependencies, scheduled, client, events, committedEpisodes: () => committedEpisodes, bookmark: makeBookmarkPgBossP({ fastify }), episode: makeEpisodePgBossP({ fastify }) }
}

/** @template T @param {string} name @param {T} data @param {AbortSignal} [signal] @returns {Job<T>} */
function job (name, data, signal = new AbortController().signal) {
  return { id: 'job-id', name, data, signal, expireInSeconds: 60, heartbeatSeconds: null, retryCount: 0 }
}

/** @type {ResolveBookmarkData} */
const bookmarkData = {
  userId: 'user-id',
  bookmarkId: 'bookmark-id',
  url,
  resolveBookmark: false,
  resolveArchive: false,
  resolveEpisode: true,
  userProvidedMeta: { title: 'Feed title', summary: undefined, tags: [] },
  parentRequestId: 'parent-id',
  fromFollowedSource: true,
}

/** @type {ResolveEpisodeRequest['data']} */
const episodeData = {
  userId: bookmarkData.userId,
  bookmarkTitle: bookmarkData.userProvidedMeta.title,
  episodeId: 'episode-id',
  url,
  medium: 'video',
  parentRequestId: bookmarkData.parentRequestId,
  fromFollowedSource: true,
}

/** @param {TestContext} t @param {() => object} metadata */
async function discoveryEndpoint (t, metadata) {
  const server = createServer((request, response) => {
    assert.match(request.url ?? '', /^\/discover\?/)
    response.end(JSON.stringify(metadata()))
  })
  server.listen(0, '127.0.0.1')
  t.after(async () => {
    const closed = once(server, 'close')
    server.close()
    server.closeAllConnections()
    await closed
  })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  return `http://127.0.0.1:${address.port}`
}

/** @param {TestContext} t @param {ReturnType<typeof harness>} fixtures @param {AbortSignal} [signal] */
async function failedDiscovery (t, { bookmark, ytdlpCache }, signal) {
  const deadline = new AbortController()
  t.mock.method(AbortSignal, 'timeout', () => deadline.signal)
  t.mock.method(ytdlpCache, 'get', async () => {
    deadline.abort(new DOMException('discovery deadline exceeded', 'TimeoutError'))
    return upcoming
  })
  await bookmark([job('resolveBookmark', bookmarkData, signal)])
}

test('Following upcoming and fallback jobs use the episode transaction and retain their origin', async t => {
  const initial = harness({ defaultFeedExists: false })
  const started = Date.now()
  await initial.bookmark([job('resolveBookmark', bookmarkData)])
  assert.deepEqual(initial.events, ['begin', 'lookup feed', 'insert feed', 'set default feed', 'insert episode', 'enqueue', 'commit', 'release'])
  assert.equal(initial.committedEpisodes(), 1)
  assert.equal(initial.scheduled.length, 1)
  assert.deepEqual(initial.scheduled[0]?.data, episodeData)
  const startAfter = initial.scheduled[0]?.options?.startAfter
  assert.ok(startAfter instanceof Date && startAfter.getTime() >= started + 60_000)

  const fallback = harness()
  await failedDiscovery(t, fallback)
  assert.deepEqual(fallback.events, ['begin', 'lookup feed', 'insert episode', 'enqueue', 'commit', 'release'])
  assert.equal(fallback.committedEpisodes(), 1)
  assert.equal(fallback.scheduled.length, 1)
  assert.deepEqual(fallback.scheduled[0]?.data, episodeData)
  assert.equal(fallback.scheduled[0]?.options?.retryLimit, 12)
})

test('Following episode hops bypass stale cache, are deduplicated on replay, and stop at the durable cap', async t => {
  let discoveries = 0
  const endpoint = await discoveryEndpoint(t, () => { discoveries++; return upcoming })
  const { episode, scheduled, events, ytdlpCache } = harness({ endpoint })
  const cacheRead = t.mock.method(ytdlpCache, 'get')
  let data = episodeData
  for (let hop = 1; hop <= maxFollowedUpcomingReschedules; hop++) {
    const started = Date.now()
    await episode([job(resolveEpisodeQName, data)])
    const successor = scheduled[hop - 1]
    assert.ok(successor)
    assert.deepEqual(successor.data, { ...episodeData, followedUpcomingReschedules: hop })
    const startAfter = successor.options?.startAfter
    assert.ok(startAfter instanceof Date && startAfter.getTime() >= started + 60_000)
    assert.match(successor.options?.id ?? '', /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/)
    if (hop === 1) {
      await episode([job(resolveEpisodeQName, data)])
      assert.equal(scheduled.length, 1)
    }
    data = successor.data
  }
  await episode([job(resolveEpisodeQName, data)])
  assert.equal(scheduled.length, maxFollowedUpcomingReschedules)
  assert.equal(discoveries, maxFollowedUpcomingReschedules + 2)
  assert.equal(cacheRead.mock.callCount(), 0)
  assert.deepEqual(events, ['finish with error'])
})

test('a Following episode discovered ready at the cap is finalized normally', async t => {
  const endpoint = await discoveryEndpoint(t, () => ({ title: 'Ready now' }))
  const { episode, events, scheduled } = harness({ endpoint })
  await episode([job(resolveEpisodeQName, { ...episodeData, followedUpcomingReschedules: maxFollowedUpcomingReschedules })])
  assert.deepEqual(events, ['finish ready'])
  assert.equal(scheduled.length, 0)
})

test('delayed Following episodes gate before discovery and manual jobs keep cached scheduling behavior', async t => {
  const { episode, pg, ytdlpCache, scheduled } = harness({ restricted: false })
  const cacheRead = t.mock.method(ytdlpCache, 'get')
  const query = t.mock.method(pg, 'query')
  await assert.rejects(episode([job(resolveEpisodeQName, episodeData)]), /without restricted resolver egress/)
  assert.equal(cacheRead.mock.callCount(), 0)
  assert.equal(query.mock.callCount(), 0)
  assert.equal(scheduled.length, 0)

  const data = { ...episodeData, fromFollowedSource: false }
  await episode([job(resolveEpisodeQName, data)])
  assert.equal(cacheRead.mock.callCount(), 1)
  assert.equal(scheduled.length, 1)
  assert.deepEqual(scheduled[0]?.data, data)
  assert.deepEqual(scheduled[0]?.options?.startAfter, new Date(upcoming.release_timestamp * 1000))
  assert.equal(scheduled[0]?.options?.id, undefined)
})

test('cancelling discovery stops both workers before writes or rescheduling', async t => {
  const episodeAbort = new AbortController()
  const cancellation = new Error('job cancelled')
  const endpoint = await discoveryEndpoint(t, () => {
    episodeAbort.abort(cancellation)
    return upcoming
  })
  const { bookmark, episode, ytdlpCache, pg, scheduled, events } = harness({ endpoint })
  const bookmarkAbort = new AbortController()
  const attempt = t.mock.method(ytdlpCache, 'get', async () => {
    bookmarkAbort.abort(cancellation)
    throw new Error('discovery failed')
  })
  await assert.rejects(bookmark([job('resolveBookmark', bookmarkData, bookmarkAbort.signal)]), cancellation)
  assert.equal(attempt.mock.callCount(), 1)
  const query = t.mock.method(pg, 'query')
  await assert.rejects(episode([job(resolveEpisodeQName, episodeData, episodeAbort.signal)]), cancellation)
  assert.equal(query.mock.callCount(), 0)
  assert.deepEqual(events, [])
  assert.equal(scheduled.length, 0)
})

for (const path of ['upcoming', 'fallback']) {
  test(`aborting the ${path} bookmark path after queue insertion rolls back both writes`, async t => {
    const fixtures = harness()
    const { bookmark, client, scheduled, events, committedEpisodes } = fixtures
    const controller = new AbortController()
    const cancellation = new Error('job cancelled')
    const query = client.query
    t.mock.method(client, 'query', async (/** @type {Parameters<typeof query>} */ ...args) => {
      const result = await query(...args)
      if (args[0] === 'enqueue') controller.abort(cancellation)
      return result
    })
    const processing = path === 'fallback'
      ? failedDiscovery(t, fixtures, controller.signal)
      : bookmark([job('resolveBookmark', bookmarkData, controller.signal)])
    await assert.rejects(processing, cancellation)
    assert.deepEqual(events, ['begin', 'lookup feed', 'insert episode', 'enqueue', 'rollback', 'release'])
    assert.equal(committedEpisodes(), 0)
    assert.equal(scheduled.length, 0)
  })
}

test('a Following queue send that returns no job rolls back the insert and fails the bookmark attempt', async t => {
  const { bookmark, pgboss, scheduled, events, committedEpisodes } = harness()
  t.mock.method(pgboss.queues.resolveEpisodeQ, 'send', async () => null)
  await assert.rejects(bookmark([job('resolveBookmark', bookmarkData)]), /Episode resolver job was not queued/)
  assert.deepEqual(events, ['begin', 'lookup feed', 'insert episode', 'rollback', 'release'])
  assert.equal(committedEpisodes(), 0)
  assert.equal(scheduled.length, 0)
})

test('cancelling the default-feed lookup rolls back without an episode insert', async t => {
  const { bookmark, client, scheduled, events } = harness()
  const controller = new AbortController()
  const cancellation = new Error('job cancelled')
  const query = client.query
  t.mock.method(client, 'query', async (/** @type {Parameters<typeof query>} */ ...args) => {
    const result = await query(...args)
    if (typeof args[0] !== 'string' && /select default_podcast_feed_id/i.test(args[0].text)) controller.abort(cancellation)
    return result
  })
  await assert.rejects(bookmark([job('resolveBookmark', bookmarkData, controller.signal)]), cancellation)
  assert.deepEqual(events, ['begin', 'lookup feed', 'rollback', 'release'])
  assert.equal(scheduled.length, 0)
})
