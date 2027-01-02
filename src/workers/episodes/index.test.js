import { deepEqual, equal, rejects } from 'node:assert/strict'
import { test } from 'node:test'
import { makeEpisodePgBossP } from './index.js'

/** @import { FastifyInstance } from 'fastify' */
/** @import { SqlStatement } from '@nearform/sql' */
/** @import { Job } from '#resources/pgboss/types.js' */
/** @import { ResolveEpisodeData } from '#resources/episodes/resolve-episode-queue.js' */

/** @type {Job<ResolveEpisodeData>[]} */
const jobs = ['first', 'second'].map((episodeId, index) => ({
  id: `job-${index + 1}`,
  name: 'resolveEpisode',
  data: { userId: 'user', episodeId, url: 'https://example.com', bookmarkTitle: undefined, medium: 'video' },
  expireInSeconds: 60,
  heartbeatSeconds: null,
  retryCount: 0,
  signal: new AbortController().signal,
}))

test('skips missing episodes without skipping the rest of the batch', async () => {
  /** @type {SqlStatement[]} */
  const checked = []
  /** @type {string[]} */
  const logged = []
  const fastify = /** @type {FastifyInstance} */ (/** @type {unknown} */ ({
    log: { child: () => ({ info: (/** @type {object} */ _fields, /** @type {string} */ message) => logged.push(message) }) },
    workerPg: { query: async (/** @type {SqlStatement} */ query) => { checked.push(query); return { rows: [] } } },
  }))

  await makeEpisodePgBossP({ fastify })(jobs)

  deepEqual(checked.map(query => query.values), [['first', 'user'], ['second', 'user']])
  equal(logged.filter(message => message === 'skipping stale episode job').length, 2)
})

test('propagates episode lookup errors', async () => {
  const error = new Error('database unavailable')
  const fastify = /** @type {FastifyInstance} */ (/** @type {unknown} */ ({
    log: { child: () => ({}) },
    workerPg: { query: async () => { throw error } },
  }))

  await rejects(makeEpisodePgBossP({ fastify })(jobs), error)
})
