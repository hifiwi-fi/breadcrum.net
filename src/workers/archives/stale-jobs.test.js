import { deepEqual, equal, rejects } from 'node:assert/strict'
import { test } from 'node:test'
import { makeArchivePgBossP } from './index.js'

/** @import { FastifyInstance } from 'fastify' */
/** @import { SqlStatement } from '@nearform/sql' */
/** @import { Job } from '#resources/pgboss/types.js' */
/** @import { ResolveArchiveData } from '#resources/archives/resolve-archive-queue.js' */

/** @type {Job<ResolveArchiveData>[]} */
const jobs = ['first', 'second'].map((archiveId, index) => ({
  id: `job-${index + 1}`,
  name: 'resolveArchive',
  data: { userId: 'user', archiveId, url: 'https://example.com' },
  expireInSeconds: 60,
  heartbeatSeconds: null,
  retryCount: 0,
  signal: new AbortController().signal,
}))

test('skips missing archives without skipping the rest of the batch', async () => {
  /** @type {SqlStatement[]} */
  const checked = []
  /** @type {string[]} */
  const logged = []
  const fastify = /** @type {FastifyInstance} */ (/** @type {unknown} */ ({
    log: { child: () => ({ info: (/** @type {object} */ _fields, /** @type {string} */ message) => logged.push(message) }) },
    workerPg: { query: async (/** @type {SqlStatement} */ query) => { checked.push(query); return { rows: [] } } },
  }))

  await makeArchivePgBossP({ fastify })(jobs)

  deepEqual(checked.map(query => query.values), [['first', 'user'], ['second', 'user']])
  equal(logged.filter(message => message === 'skipping stale archive job').length, 2)
})

test('propagates archive lookup errors', async () => {
  const error = new Error('database unavailable')
  const fastify = /** @type {FastifyInstance} */ (/** @type {unknown} */ ({
    log: { child: () => ({}) },
    workerPg: { query: async () => { throw error } },
  }))

  await rejects(makeArchivePgBossP({ fastify })(jobs), error)
})
