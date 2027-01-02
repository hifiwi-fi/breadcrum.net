import assert from 'node:assert/strict'
import { test } from 'node:test'
import { makeArchivePgBossP } from './index.js'

/** @import { FastifyInstance } from 'fastify' */
/** @import { SqlStatement } from '@nearform/sql' */
/** @import { WorkHandler } from '#resources/pgboss/types.js' */
/** @import { ResolveArchiveData } from '#resources/archives/resolve-archive-queue.js' */

/** @typedef {Parameters<WorkHandler<ResolveArchiveData>>[0][number]} ArchiveJob */

test('archive failures persist a public message and retain the original error for logs and retries', async t => {
  const error = t.mock.fn()
  const query = t.mock.fn(async (/** @type {SqlStatement} */ _query) => ({ rows: [{ id: 'archive' }] }))
  const client = {
    query: async (/** @type {string | SqlStatement} */ sql, /** @type {unknown[] | undefined} */ values) => {
      if (typeof sql === 'string') {
        assert.equal(sql, "select set_config('app.current_user_id', $1, true)")
        assert.deepEqual(values, ['user'])
        return { rows: [] }
      }
      return query(sql)
    },
  }
  const fastify = /** @type {FastifyInstance} */ (/** @type {unknown} */ ({
    log: { child: () => ({ info () {}, error }) },
    workerPg: { transact: (/** @type {(db: typeof client) => Promise<unknown>} */ run) => run(client) },
    otel: {
      archiveProcessingSeconds: { record () {} },
      archiveJobFailedCounter: { add () {} },
    },
  }))
  const worker = makeArchivePgBossP({ fastify })
  const job = /** @type {ArchiveJob} */ ({
    id: 'job',
    data: { url: 'http://127.0.0.1/', userId: 'user', archiveId: 'archive' },
  })

  await assert.rejects(worker([job]), /requires a public IP address/)
  assert.equal(query.mock.callCount(), 2)
  assert.match(query.mock.calls[1]?.arguments[0].text ?? '', /set error = 'Unable to fetch or extract this archive\.'/)
  assert.deepEqual(query.mock.calls[1]?.arguments[0].values, ['archive', 'user'])
  assert.match(error.mock.calls[0]?.arguments[0].message, /requires a public IP address/)
})
