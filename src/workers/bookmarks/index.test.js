import { deepEqual, equal } from 'node:assert/strict'
import { test } from 'node:test'
import { makeBookmarkPgBossP } from './index.js'

/** @import { FastifyInstance } from 'fastify' */
/** @import { SqlStatement } from '@nearform/sql' */
/** @import { Job } from '#resources/pgboss/types.js' */
/** @import { ResolveBookmarkData } from '#resources/bookmarks/resolve-bookmark-queue.js' */

test('skips missing bookmarks without skipping the rest of the batch', async () => {
  /** @type {SqlStatement[]} */
  const checked = []
  /** @type {string[]} */
  const logged = []
  const client = {
    query: async (/** @type {string | SqlStatement} */ sql, /** @type {unknown[] | undefined} */ values) => {
      if (typeof sql === 'string') {
        equal(sql, "select set_config('app.current_user_id', $1, true)")
        deepEqual(values, ['user'])
        return { rows: [] }
      }
      checked.push(sql)
      return { rows: [] }
    },
  }
  const fastify = /** @type {FastifyInstance} */ (/** @type {unknown} */ ({
    log: { child: () => ({ info: (/** @type {object} */ _fields, /** @type {string} */ message) => logged.push(message) }) },
    workerPg: { transact: (/** @type {(db: typeof client) => Promise<unknown>} */ run) => run(client) },
    pgboss: { boss: { getJobById: async () => null } },
  }))
  const handler = makeBookmarkPgBossP({ fastify })
  /** @type {Job<ResolveBookmarkData>[]} */
  const jobs = ['first', 'second'].map((bookmarkId, index) => ({
    id: `job-${index + 1}`,
    name: 'resolveBookmark',
    data: {
      userId: 'user',
      bookmarkId,
      url: 'https://example.com',
      resolveBookmark: true,
      resolveArchive: false,
      resolveEpisode: false,
      userProvidedMeta: { title: undefined, summary: undefined, tags: [] },
    },
    expireInSeconds: 60,
    heartbeatSeconds: null,
    retryCount: 0,
    signal: new AbortController().signal,
  }))

  await handler(jobs)

  deepEqual(checked.map(query => query.values), [['first', 'user'], ['second', 'user']])
  equal(logged.filter(message => message === 'skipping stale bookmark job').length, 2)
})
