import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createApp } from '#test/helper.js'
import { integrationFixture } from '#test/integration-fixture.js'
import { importBookmarksFailedQName, reconcileBookmarkImportsQName } from '#resources/bookmarks/import/import-bookmarks-queue.js'
import { putTagsQuery } from '#resources/tags/put-tags-query.js'

/**
 * @import { PoolClient, QueryResult } from 'pg'
 * @import { TestContext } from 'node:test'
 * @import { TypeImportItem } from '#resources/bookmarks/import/parse-bookmark-import.js'
 * @import { TypeImportJobRead, TypeImportOptions } from '#resources/bookmarks/import/schemas/schema-import-job.js'
 */

/** @param {number} index @param {string} [url] @returns {TypeImportItem} */
function item (index, url = `https://import.example.invalid/${index}`) {
  return {
    index,
    bookmark: {
      url,
      original_url: `${url}?original=1`,
      title: 'Imported title',
      note: 'Imported note',
      tags: ['First', 'first'],
      created_at: '2004-03-02T01:00:00.000Z',
      starred: true,
      sensitive: true,
      toread: true,
    },
  }
}

test('bookmark import worker integration', { timeout: 60000 }, async t => {
  const fixture = await integrationFixture(t)
  await t.test('stages atomically and resumes committed chunks', t => exerciseImportWorker(t, fixture))
})

/** @param {TestContext} t @param {{ databaseUrl: string, redisUrl: string }} fixture */
async function exerciseImportWorker (t, fixture) {
  const app = await createApp({
    role: 'worker',
    dotEnvPath: false,
    envData: { DATABASE_URL: fixture.databaseUrl, REDIS_CACHE_URL: fixture.redisUrl, IMPORT_WORKER_CONCURRENCY: 1 },
    serverOptions: { logger: false },
  })
  t.after(() => app.close())
  const { boss } = app.pgboss
  const queue = app.importBookmarksQ
  assert.equal((await boss.getQueue(queue.name))?.expireInSeconds, 900)
  assert.equal((await boss.getQueue(queue.name))?.retryLimit, 1)

  /** @type {QueryResult<{ id: string, username: string }>} */
  const users = await app.pg.query(`
    insert into users (username, email, password) values
      ('importowner', 'owner@example.invalid', 'test'),
      ('importother', 'other@example.invalid', 'test')
    returning id, username
  `)
  const owner = users.rows.find(user => user.username === 'importowner')?.id
  const other = users.rows.find(user => user.username === 'importother')?.id
  assert.ok(owner && other)

  /**
   * @param {PoolClient} client
   * @param {TypeImportItem[] | null} payload
   * @param {TypeImportOptions['duplicate_mode']} [duplicateMode]
   * @param {{ invalid?: number, duplicates?: number, privateAsSensitive?: boolean }} [initial]
   */
  async function stage (client, payload, duplicateMode = 'skip', { invalid = 0, duplicates = 0, privateAsSensitive = false } = {}) {
    /** @type {QueryResult<{ id: string }>} */
    const { rows: [job] } = await client.query(`
      insert into bookmark_imports (owner_id, status, format, payload, options, total_count,
        processed_count, error_count, skipped_count, errors)
      values ($1, 'queued', 'pinboard-json', $2::jsonb, $3, $4, $5, $6, $7, $8::jsonb)
      returning id
    `, [owner, payload && JSON.stringify(payload), { duplicate_mode: duplicateMode, private_as_sensitive: privateAsSensitive },
      (payload?.length ?? 1) + invalid + duplicates, invalid + duplicates, invalid, duplicates,
      JSON.stringify(invalid ? [{ index: 0, href: null, reason: 'Invalid source URL' }] : [])])
    assert.ok(job && owner)
    return job.id
  }

  /** @param {PoolClient} client @param {string} importId @param {string} userId */
  async function enqueue (client, importId, userId) {
    const jobId = await queue.send({ importId, userId, parentRequestId: 'test-request' }, {
      db: { executeSql: (text, values) => client.query(text, values) },
    })
    assert.equal(jobId, importId)
    return importId
  }

  /** @param {string} importId @param {TypeImportJobRead['status']} status */
  async function waitForImport (importId, status) {
    return t.waitFor(async () => {
      /** @type {QueryResult<Omit<TypeImportJobRead, 'completed_at'> & { payload: TypeImportItem[] | null, completed_at: Date | null }>} */
      const { rows: [row] } = await app.pg.query('select * from bookmark_imports where id = $1', [importId])
      assert.ok(row)
      assert.equal(row.status, status)
      return row
    }, { timeout: 10000, interval: 50 })
  }

  const rollback = new Error('Roll back import and queued job together')
  let rolledBackJobId
  let rolledBackImportId
  await assert.rejects(app.pg.transact(async client => {
    rolledBackImportId = await stage(client, [item(0)])
    rolledBackJobId = await enqueue(client, rolledBackImportId, owner)
    throw rollback
  }), rollback)
  assert.ok(rolledBackJobId && rolledBackImportId)
  assert.equal(await boss.getJobById(queue.name, rolledBackJobId), null)
  assert.equal((await app.pg.query('select id from bookmark_imports where id = $1', [rolledBackImportId])).rowCount, 0)

  const existingUrl = item(2).bookmark.url
  await app.pg.query(`
    insert into bookmarks (owner_id, url, title, starred, sensitive) values
      ($1, $3, 'Existing', true, true), ($2, $3, 'Other owner', false, false)
  `, [owner, other, existingUrl])
  /** @type {QueryResult<{ id: string }>} */
  const { rows: [shared] } = await app.pg.query(`
    insert into bookmarks (owner_id, url, title) values ($1, 'https://import.example.invalid/shared', 'Shared tag') returning id
  `, [owner])
  assert.ok(shared)
  await app.pg.transact(pg => putTagsQuery({ fastify: app, pg, userId: owner, bookmarkId: shared.id, tags: ['fIRST'] }))
  await app.pg.transact(pg => putTagsQuery({ fastify: app, pg, userId: owner, bookmarkId: shared.id, tags: ['FIRST'] }))
  // Fail once on the second chunk, after it has already inserted one bookmark.
  await app.pg.query(`
    create sequence import_test_retry;
    create function import_test_fail_once() returns trigger language plpgsql as $$
    begin
      if new.url = 'https://import.example.invalid/53' and nextval('import_test_retry') = 1 then
        raise exception using errcode = '40001';
      end if;
      return new;
    end;
    $$;
    create trigger import_test_fail_once before insert on bookmarks
      for each row execute function import_test_fail_once();
  `)

  const payload = Array.from({ length: 52 }, (_, i) => item(i + 2))
  payload.push({ ...item(54), bookmark: { ...item(54).bookmark, title: '' } })
  const importId = await app.pg.transact(client => stage(client, payload, 'skip', { invalid: 1, duplicates: 1 }))
  await assert.rejects(app.pg.transact(client => stage(client, [])), { code: '23505', constraint: 'bookmark_imports_one_active_per_owner_idx' })
  // Simulate a legacy job whose queue ID was not the import ID.
  const wrongOwnerJob = await boss.send(queue.name, { importId, userId: other })
  assert.ok(wrongOwnerJob)
  await t.waitFor(async () => assert.equal((await boss.getJobById(queue.name, wrongOwnerJob))?.state, 'completed'), { timeout: 10000 })
  assert.equal((await waitForImport(importId, 'queued')).processed_count, 2)

  const jobId = await app.pg.transact(client => enqueue(client, importId, owner))
  const completed = await waitForImport(importId, 'completed')
  assert.equal(completed.payload, null)
  assert.ok(completed.completed_at instanceof Date)
  assert.equal(completed.total_count, 55)
  assert.equal(completed.processed_count, 55)
  assert.equal(completed.created_count, 51)
  assert.equal(completed.updated_count, 0)
  assert.equal(completed.skipped_count, 2)
  assert.equal(completed.error_count, 2)
  assert.deepEqual(completed.errors.map(({ index }) => index), [0, 54])
  assert.equal((await boss.getJobById(queue.name, jobId))?.retryCount, 1)

  for (const [mode, privateAsSensitive] of /** @type {const} */ ([['merge-tags', false], ['update', false], ['update', true]])) {
    // First try to clear local flags, then import a private row into an ordinary bookmark.
    if (privateAsSensitive) {
      await app.pg.query('update bookmarks set starred = false, sensitive = false where owner_id = $1 and url = $2', [owner, existingUrl])
    }
    const incoming = item(2)
    incoming.bookmark.starred = privateAsSensitive
    incoming.bookmark.sensitive = privateAsSensitive
    const id = await app.pg.transact(async client => {
      const id = await stage(client, [incoming], mode, { privateAsSensitive })
      await enqueue(client, id, owner)
      return id
    })
    assert.equal((await waitForImport(id, 'completed')).updated_count, 1)
    /** @type {QueryResult<{ title: string, note: string | null, starred: boolean, sensitive: boolean, tags: string[] }>} */
    const { rows } = await app.pg.query(`
      select b.title, b.note, b.starred, b.sensitive,
        array(select t.name::text from tags t join bookmarks_tags bt on t.id = bt.tag_id
        where bt.bookmark_id = b.id and t.owner_id = b.owner_id order by t.name) as tags
      from bookmarks b where owner_id = $1 and url = $2
    `, [owner, existingUrl])
    assert.deepEqual(rows, [{
      title: mode === 'update' ? 'Imported title' : 'Existing',
      note: mode === 'update' ? 'Imported note' : null,
      starred: !privateAsSensitive,
      sensitive: true,
      tags: ['FIRST'],
    }])
  }
  const { rows: tags } = await app.pg.query(`
    select t.name::text, count(*)::integer as bookmarks from tags t join bookmarks_tags bt on t.id = bt.tag_id
    where t.owner_id = $1 group by t.id
  `, [owner])
  assert.deepEqual(tags, [{ name: 'FIRST', bookmarks: 53 }])
  const imported = await app.pg.query(`
    select title, note, created_at, done, original_url, starred, sensitive, toread
    from bookmarks where owner_id = $1 and url = $2
  `, [owner, item(53).bookmark.url])
  assert.deepEqual(imported.rows, [{
    title: 'Imported title',
    note: 'Imported note',
    created_at: new Date('2004-03-02T01:00:00.000Z'),
    done: true,
    original_url: item(53).bookmark.original_url,
    starred: true,
    sensitive: true,
    toread: true,
  }])
  assert.deepEqual((await app.pg.query('select title, starred, sensitive from bookmarks where owner_id = $1', [other])).rows,
    [{ title: 'Other owner', starred: false, sensitive: false }])

  const failedId = await app.pg.transact(async client => {
    const id = await stage(client, null)
    await enqueue(client, id, owner)
    return id
  })
  const failed = await waitForImport(failedId, 'failed')
  assert.equal(failed.payload, null)
  assert.equal(failed.processed_count, 0)
  assert.match(failed.errors[0]?.reason ?? '', /could not finish/)

  await t.test('reconciles expired queue jobs without taking live or locked imports', async () => {
    assert.equal((await boss.getSchedules(reconcileBookmarkImportsQName))[0]?.cron, '*/5 * * * *')
    await boss.offWork(queue.name, { wait: true })
    await boss.offWork(importBookmarksFailedQName, { wait: true })

    async function reconcile () {
      const id = await boss.send(reconcileBookmarkImportsQName)
      assert.ok(id)
      await t.waitFor(async () => assert.equal((await boss.getJobById(reconcileBookmarkImportsQName, id))?.state, 'completed'), { timeout: 10000, interval: 50 })
    }

    /** @param {string} name */
    async function expireQueuedJobs (name) {
      await app.pg.query(`
        update pgboss_v11.job set keep_until = now() - interval '1 hour' where name = $1 and state = 'created'
      `, [name])
      await app.pg.query('update pgboss_v11.queue set maintain_on = null where name = $1', [name])
      await boss.supervise(name)
    }

    const expiredMainId = await app.pg.transact(async client => {
      const id = await stage(client, [item(200)], 'skip', { invalid: 1 })
      await enqueue(client, id, owner)
      return id
    })
    await reconcile()
    await waitForImport(expiredMainId, 'queued')

    // The timestamp trigger uses transaction time, so set it aside only to simulate elapsed time.
    /** @param {string} id @param {boolean} [processing] */
    async function ageImport (id, processing = false) {
      await app.pg.transact(async pg => {
        await pg.query('alter table bookmark_imports disable trigger set_timestamp_bookmark_imports')
        await pg.query(`update bookmark_imports set updated_at = now() - interval '1 hour',
          status = case when $2::boolean then 'processing' else status end where id = $1`, [id, processing])
        await pg.query('alter table bookmark_imports enable trigger set_timestamp_bookmark_imports')
      })
    }

    await ageImport(expiredMainId)
    await reconcile()
    await waitForImport(expiredMainId, 'queued')
    await expireQueuedJobs(queue.name)
    assert.equal(await boss.getJobById(queue.name, expiredMainId), null)
    // A job naming another owner must not keep the staging row alive, even with the same job ID.
    assert.equal(await boss.send(queue.name, { importId: expiredMainId, userId: other }, { id: expiredMainId }), expiredMainId)
    await app.pg.transact(async pg => {
      await pg.query('select id from bookmark_imports where id = $1 for update', [expiredMainId])
      await reconcile()
      await waitForImport(expiredMainId, 'queued')
    })
    await reconcile()
    const expiredMain = await waitForImport(expiredMainId, 'failed')
    assert.equal(expiredMain.payload, null)
    assert.ok(expiredMain.completed_at instanceof Date)
    assert.equal(expiredMain.processed_count, 1)
    assert.equal(expiredMain.error_count, 1)
    assert.deepEqual(expiredMain.errors, [
      { index: 0, href: null, reason: 'Invalid source URL' },
      { index: 200, href: null, reason: 'Bookmark import could not finish because its queue job is no longer available' },
    ])
    await boss.deleteQueuedJobs(queue.name)

    const expiredDeadLetterId = await app.pg.transact(client => stage(client, [item(201)]))
    // Use a legacy random main job ID to exercise payload-based matching across both queues.
    const legacyJobId = await boss.send(queue.name, { importId: expiredDeadLetterId, userId: owner }, {
      retryLimit: 1, retryDelay: 0, retryBackoff: false,
    })
    assert.ok(legacyJobId)
    assert.notEqual(legacyJobId, expiredDeadLetterId)
    assert.equal((await boss.fetch(queue.name))[0]?.id, legacyJobId)
    await ageImport(expiredDeadLetterId, true)
    await reconcile()
    await waitForImport(expiredDeadLetterId, 'processing')
    await boss.fail(queue.name, legacyJobId)
    assert.equal((await boss.getJobById(queue.name, legacyJobId))?.state, 'retry')
    await reconcile()
    await waitForImport(expiredDeadLetterId, 'processing')
    assert.equal((await boss.fetch(queue.name))[0]?.id, legacyJobId)
    await boss.fail(queue.name, legacyJobId)
    assert.equal((await boss.getJobById(queue.name, legacyJobId))?.state, 'failed')
    const { rows: [deadLetter] } = await app.pg.query(`
      select id from pgboss_v11.job where name = $1 and data ->> 'importId' = $2
    `, [importBookmarksFailedQName, expiredDeadLetterId])
    assert.ok(deadLetter)
    assert.notEqual(deadLetter.id, expiredDeadLetterId)
    await reconcile()
    await waitForImport(expiredDeadLetterId, 'processing')
    await expireQueuedJobs(importBookmarksFailedQName)
    assert.equal(await boss.getJobById(importBookmarksFailedQName, deadLetter.id), null)
    await reconcile()
    const expiredDeadLetter = await waitForImport(expiredDeadLetterId, 'failed')
    assert.equal(expiredDeadLetter.payload, null)
    assert.equal(expiredDeadLetter.errors[0]?.index, 201)
    await reconcile()
    assert.deepEqual((await waitForImport(expiredDeadLetterId, 'failed')).errors, expiredDeadLetter.errors)
    await waitForImport(importId, 'completed')
    // Clearing the orphaned row frees the owner's one-active-import slot.
    const fresh = await app.pg.transact(client => stage(client, [item(202)]))
    await reconcile()
    await waitForImport(fresh, 'queued')
  })
}
