import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import postgres from '@fastify/postgres'
import { metrics } from '@opentelemetry/api'
import Fastify from 'fastify'
import { PgBoss } from 'pg-boss'
import { integrationFixture } from '#test/integration-fixture.js'
import { createResolveBookmarkQ } from '#resources/bookmarks/resolve-bookmark-queue.js'
import { cleanupOrphanSources } from './cleanup-orphan-sources.js'
import { processSourceDelivery } from './process-source-delivery.js'
import { reconcileSourceDeliveries, sourceDeliveryKey } from './reconcile-source-deliveries.js'

/**
 * @import { QueryResult } from 'pg'
 * @import { ResolveBookmarkData } from '#resources/bookmarks/resolve-bookmark-queue.js'
 * @import { ReconciliationContext } from './reconcile-source-deliveries.js'
 * @import { SourceDeliveryIds } from './process-source-delivery.js'
 * @typedef {{ status: string, bookmarkId: string | null, error: string | null, enqueued: boolean, leased: boolean }} DeliveryState
 */

test('Following delivery, reconciliation, and orphan cleanup', { timeout: 60000 }, async t => {
  const { databaseUrl } = await integrationFixture(t)
  await t.test('workers use the real database and queues', async t => {
    const app = Fastify()
    await app.register(postgres, { connectionString: databaseUrl, ssl: false })
    t.after(() => app.close())
    const { pg } = app
    const boss = new PgBoss({ connectionString: databaseUrl, supervise: false, schedule: false })
    t.after(() => boss.stop())
    await boss.start()
    const resolveBookmarkQ = await createResolveBookmarkQ({ boss })
    const deliveryQueue = 'testSourceDelivery'
    await boss.createQueue(deliveryQueue, { policy: 'exclusive' })
    /** @type {ReconciliationContext & { config: { SOURCE_ORPHAN_RETENTION_SECONDS: number } }} */
    const workers = {
      pg,
      log: app.log,
      config: { SOURCE_ROLLING_BOOKMARK_LIMIT: 10, SOURCE_POLL_BATCH_SIZE: 5, SOURCE_ORPHAN_RETENTION_SECONDS: 3600 },
      otel: { bookmarkCreatedCounter: metrics.getMeter('test').createCounter('bookmark-created') },
      pgboss: { queues: { resolveBookmarkQ } },
      processSourceDeliveryQ: { send: (data, options) => boss.send(deliveryQueue, data, options) },
    }

    async function source () {
      const id = randomUUID()
      await pg.query('insert into sources (id, feed_url, format) values ($1, $2, $3)', [id, `https://example.com/feed/${id}`, 'rss'])
      return id
    }

    async function user () {
      const id = randomUUID()
      await pg.query('insert into users (id, username, email, password) values ($1, $2, $3, $4)', [id, id, `${id}@example.com`, ''])
      return id
    }

    /** @param {string} sourceId @param {string} ownerId */
    async function follow (sourceId, ownerId) {
      const id = randomUUID()
      await pg.query(`insert into source_follows (id, source_id, owner_id, baseline_completed_at)
        values ($1, $2, $3, now() - interval '1 minute')`, [id, sourceId, ownerId])
      return id
    }

    /** @param {string} sourceId */
    async function entry (sourceId) {
      const id = randomUUID()
      const url = `https://example.com/posts/${id}`
      await pg.query(`insert into source_entries (id, source_id, url, title, summary, published_time, published_time_source, content_fingerprint)
        values ($1, $2, $3, 'Feed title', 'Feed summary', now(), 'observed', 'fingerprint')`, [id, sourceId, `${url}?utm_source=feed`])
      return { id, url }
    }

    /** @param {string} sourceFollowId @param {string} sourceEntryId */
    async function delivery (sourceFollowId, sourceEntryId) {
      await pg.query(`insert into source_deliveries (source_follow_id, source_entry_id, status)
        values ($1, $2, 'pending')`, [sourceFollowId, sourceEntryId])
      return { sourceFollowId, sourceEntryId }
    }

    /** @param {SourceDeliveryIds} ids */
    async function state ({ sourceFollowId, sourceEntryId }) {
      /** @type {QueryResult<DeliveryState>} */
      const { rows } = await pg.query(`select status, bookmark_id as "bookmarkId", error,
        enqueued_at is not null as enqueued, queued_at is not null as leased
        from source_deliveries where source_follow_id = $1 and source_entry_id = $2`, [sourceFollowId, sourceEntryId])
      assert.ok(rows[0])
      return rows[0]
    }

    /** @param {string} bookmarkId */
    async function resolveJobs (bookmarkId) {
      return boss.findJobs(resolveBookmarkQ.name, { data: { bookmarkId } })
    }

    await t.test('creates one normalized bookmark and one three-flag resolver; links another owner’s existing bookmark unchanged', async () => {
      const sourceId = await source()
      const { id, url } = await entry(sourceId)
      const [owner, otherOwner] = await Promise.all([user(), user()])
      const first = await delivery(await follow(sourceId, owner), id)
      const second = await delivery(await follow(sourceId, otherOwner), id)
      const existing = randomUUID()
      await pg.query(`insert into bookmarks (id, owner_id, url, title, summary, done)
        values ($1, $2, $3, 'Manual title', 'Manual summary', true)`, [existing, otherOwner, url])

      await Promise.all([processSourceDelivery(workers, first), processSourceDelivery(workers, second), processSourceDelivery(workers, first)])
      const created = await state(first)
      assert.equal(created.status, 'bookmarked')
      assert.equal(created.enqueued, true)
      assert.ok(created.bookmarkId)
      assert.notEqual(created.bookmarkId, existing)
      const linked = await state(second)
      assert.equal(linked.status, 'existing_bookmark')
      assert.equal(linked.bookmarkId, existing)
      assert.equal(linked.enqueued, false)
      assert.deepEqual(await resolveJobs(existing), [])
      const { rows } = await pg.query('select owner_id, url, title, summary, done from bookmarks where id = any($1::uuid[]) order by done', [[existing, created.bookmarkId]])
      assert.deepEqual(rows, [
        { owner_id: owner, url, title: 'Feed title', summary: 'Feed summary', done: false },
        { owner_id: otherOwner, url, title: 'Manual title', summary: 'Manual summary', done: true },
      ])
      const jobs = await resolveJobs(created.bookmarkId)
      /** @type {ResolveBookmarkData} */
      const expected = {
        userId: owner,
        bookmarkId: created.bookmarkId,
        url,
        resolveBookmark: true,
        resolveArchive: true,
        resolveEpisode: true,
        fromFollowedSource: true,
        userProvidedMeta: { title: 'Feed title', summary: 'Feed summary', tags: [] },
      }
      assert.deepEqual(jobs.map(({ data }) => data), [expected])
    })

    await t.test('suppresses paused, unbaselined, stale, and disabled-owner deliveries', async () => {
      const sourceId = await source()
      const owner = await user()
      const followId = await follow(sourceId, owner)
      const paused = await delivery(followId, (await entry(sourceId)).id)
      const unbaselined = await delivery(followId, (await entry(sourceId)).id)
      const stale = await delivery(followId, (await entry(sourceId)).id)
      await pg.query('update source_follows set enabled = false where id = $1', [followId])
      await processSourceDelivery(workers, paused)
      await pg.query('update source_follows set enabled = true, baseline_completed_at = null where id = $1', [followId])
      await processSourceDelivery(workers, unbaselined)
      // Equality is also stale; compare in SQL without losing timestamp precision in JavaScript.
      await pg.query(`update source_follows f set baseline_completed_at = d.created_at
        from source_deliveries d where f.id = $1 and d.source_follow_id = f.id and d.source_entry_id = $2`, [followId, stale.sourceEntryId])
      await processSourceDelivery(workers, stale)
      const disabled = await delivery(followId, (await entry(sourceId)).id)
      await pg.query('update users set disabled = true where id = $1', [owner])
      await processSourceDelivery(workers, disabled)
      for (const [ids, error] of /** @type {const} */ ([[paused, 'follow_paused'], [unbaselined, 'baseline_incomplete'], [stale, 'stale_baseline'], [disabled, 'owner_disabled']])) {
        assert.deepEqual(await state(ids), { status: 'suppressed', bookmarkId: null, error, enqueued: false, leased: false })
      }
      assert.equal((await pg.query('select 1 from bookmarks where owner_id = $1', [owner])).rowCount, 0)
    })

    await t.test('enforces the rolling budget under concurrent jobs and ignores older deliveries', async () => {
      const limited = { ...workers, config: { ...workers.config, SOURCE_ROLLING_BOOKMARK_LIMIT: 1 } }
      const sourceId = await source()
      const followId = await follow(sourceId, await user())
      const ids = [await delivery(followId, (await entry(sourceId)).id), await delivery(followId, (await entry(sourceId)).id)]
      await Promise.all(ids.map(id => processSourceDelivery(limited, id)))
      const outcomes = await Promise.all(ids.map(state))
      assert.deepEqual(outcomes.map(({ status }) => status).sort(), ['bookmarked', 'suppressed'])
      assert.equal(outcomes.find(({ status }) => status === 'suppressed')?.error, 'rolling_bookmark_limit')
      await pg.query("update source_deliveries set processed_at = now() - interval '25 hours' where source_follow_id = $1 and status = 'bookmarked'", [followId])
      const later = await delivery(followId, (await entry(sourceId)).id)
      await processSourceDelivery(limited, later)
      assert.equal((await state(later)).status, 'bookmarked')
    })

    await t.test('recovers failed sends and bookmarked deliveries without replaying deleted bookmarks or starving fresh work', async t => {
      const sourceId = await source()
      const owner = await user()
      const followId = await follow(sourceId, owner)
      const pending = await delivery(followId, (await entry(sourceId)).id)
      const fresh = await delivery(followId, (await entry(sourceId)).id)
      const repairEntry = await entry(sourceId)
      const repair = await delivery(followId, repairEntry.id)
      const bookmarkId = randomUUID()
      await pg.query('insert into bookmarks (id, owner_id, url) values ($1, $2, $3)', [bookmarkId, owner, repairEntry.url])
      await pg.query("update source_deliveries set status = 'bookmarked', bookmark_id = $1, processed_at = now() where source_follow_id = $2 and source_entry_id = $3", [bookmarkId, followId, repair.sourceEntryId])
      const deleted = await delivery(followId, (await entry(sourceId)).id)
      const deletedBookmark = randomUUID()
      await pg.query('insert into bookmarks (id, owner_id, url) values ($1, $2, $3)', [deletedBookmark, owner, 'https://example.com/deleted'])
      await pg.query("update source_deliveries set status = 'bookmarked', bookmark_id = $1, processed_at = now() where source_follow_id = $2 and source_entry_id = $3", [deletedBookmark, followId, deleted.sourceEntryId])
      await pg.query('delete from bookmarks where id = $1', [deletedBookmark])
      await pg.query("update source_deliveries set created_at = now() - interval '30 seconds' where source_follow_id = $1 and source_entry_id = $2", [followId, pending.sourceEntryId])

      t.mock.method(resolveBookmarkQ, 'send', async (/** @type {Parameters<typeof resolveBookmarkQ.send>[0]} */ request) => {
        await boss.send(resolveBookmarkQ.name, request.data, request.options)
        throw new Error('resolution send interrupted after insertion')
      }, { times: 1 })
      const attempts = await Promise.allSettled([processSourceDelivery(workers, pending), processSourceDelivery(workers, pending)])
      const failures = attempts.filter(result => result.status === 'rejected')
      assert.equal(failures.length, 1)
      assert.match(String(failures[0]?.reason), /resolution send interrupted/)
      assert.equal((await state(pending)).status, 'pending')
      assert.equal((await pg.query('select 1 from bookmarks where owner_id = $1', [owner])).rowCount, 1)
      assert.deepEqual(await boss.findJobs(resolveBookmarkQ.name, { data: { userId: owner } }), [])

      await processSourceDelivery(workers, pending)
      assert.equal((await state(pending)).error, 'retry_pending')
      await pg.query("update source_deliveries set retry_after = now() - interval '1 second' where source_follow_id = $1 and source_entry_id = $2", [followId, pending.sourceEntryId])
      const narrow = { ...workers, config: { ...workers.config, SOURCE_POLL_BATCH_SIZE: 1 } }
      t.mock.method(workers.processSourceDeliveryQ, 'send', async () => { throw new Error('delivery queue interrupted') }, { times: 1 })
      await assert.rejects(reconcileSourceDeliveries(narrow), /reconciliation failed/)
      assert.equal((await state(pending)).leased, true)
      await reconcileSourceDeliveries(narrow)
      assert.equal((await state(fresh)).leased, true)
      assert.equal((await boss.findJobs(deliveryQueue, { key: sourceDeliveryKey(fresh) })).length, 1)
      await reconcileSourceDeliveries(narrow)
      assert.equal((await state(repair)).enqueued, true)
      assert.equal((await resolveJobs(bookmarkId)).length, 1)
      assert.equal((await state(deleted)).leased, false)
      await processSourceDelivery(workers, deleted)
      assert.equal((await state(deleted)).bookmarkId, null)

      await pg.query("update source_deliveries set queued_at = now() - interval '6 minutes' where source_follow_id = $1 and status = 'pending'", [followId])
      await Promise.all([reconcileSourceDeliveries(workers), reconcileSourceDeliveries(workers)])
      assert.equal((await boss.findJobs(deliveryQueue, { key: sourceDeliveryKey(pending) })).length, 1)
      assert.equal((await boss.findJobs(deliveryQueue, { key: sourceDeliveryKey(fresh) })).length, 1)
      await processSourceDelivery(workers, pending)
      const recovered = await state(pending)
      assert.equal(recovered.enqueued, true)
      assert.ok(recovered.bookmarkId)
      assert.equal((await resolveJobs(recovered.bookmarkId)).length, 1)
      await processSourceDelivery(workers, fresh)
    })

    await t.test('stops retrying a permanently failing delivery and releases its pending budget', async t => {
      const sourceId = await source()
      const owner = await user()
      const ids = await delivery(await follow(sourceId, owner), (await entry(sourceId)).id)
      const keys = [ids.sourceFollowId, ids.sourceEntryId]
      const send = t.mock.method(resolveBookmarkQ, 'send', async () => { throw new Error('Permanent queue error') })
      for (let attempt = 0; attempt < 5; attempt++) {
        await assert.rejects(processSourceDelivery(workers, ids), /Permanent queue error/)
        await pg.query("update source_deliveries set retry_after = now() - interval '1 second' where source_follow_id = $1 and source_entry_id = $2", keys)
      }
      assert.deepEqual(await state(ids), { status: 'failed', bookmarkId: null, error: 'retry_exhausted', enqueued: false, leased: false })
      await reconcileSourceDeliveries(workers)
      await processSourceDelivery(workers, ids)
      assert.equal(send.mock.callCount(), 5)
      assert.deepEqual(await boss.findJobs(deliveryQueue, { key: sourceDeliveryKey(ids) }), [])
    })

    await t.test('retains newly orphaned sources for the full window and preserves shared or paused follows', async () => {
      const orphan = await source()
      const shared = await source()
      const [owner, otherOwner] = await Promise.all([user(), user()])
      await follow(orphan, owner)
      await follow(shared, owner)
      const paused = await follow(shared, otherOwner)
      await pg.query('update source_follows set enabled = false where id = $1', [paused])
      const orphanEntry = await entry(orphan)
      await pg.query('delete from users where id = $1', [owner])
      await pg.query("update sources set created_at = now() - interval '1 day' where id = $1", [orphan])
      assert.deepEqual(await cleanupOrphanSources(workers), { marked: 1, deleted: 0 })
      assert.deepEqual(await cleanupOrphanSources(workers), { marked: 0, deleted: 0 })
      await pg.query("update sources set orphaned_at = now() - interval '2 hours' where id = any($1::uuid[])", [[orphan, shared]])
      // Follow creation owns this lock before it inserts a reference; cleanup must skip it.
      await pg.transact(async client => {
        await client.query('select id from sources where id = $1 for update', [orphan])
        assert.deepEqual(await cleanupOrphanSources(workers), { marked: 0, deleted: 0 })
      })
      assert.deepEqual(await cleanupOrphanSources(workers), { marked: 0, deleted: 1 })
      assert.equal((await pg.query('select 1 from source_entries where id = $1', [orphanEntry.id])).rowCount, 0)
      assert.equal((await pg.query('select 1 from source_follows where id = $1', [paused])).rowCount, 1)
    })
  })
})
