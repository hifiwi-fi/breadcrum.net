import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createApp } from '#test/helper.js'
import { integrationFixture } from '#test/integration-fixture.js'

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
   * @param {{ invalid?: number, duplicates?: number }} [initial]
   */
  async function stage (client, payload, duplicateMode = 'skip', { invalid = 0, duplicates = 0 } = {}) {
    /** @type {QueryResult<{ id: string }>} */
    const { rows: [job] } = await client.query(`
      insert into bookmark_imports (owner_id, status, format, payload, options, total_count,
        processed_count, error_count, skipped_count, errors)
      values ($1, 'queued', 'pinboard-json', $2::jsonb, $3, $4, $5, $6, $7, $8::jsonb)
      returning id
    `, [owner, payload && JSON.stringify(payload), { duplicate_mode: duplicateMode },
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
    assert.ok(jobId)
    return jobId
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
  await app.pg.query('insert into bookmarks (owner_id, url, title) values ($1, $3, \'Existing\'), ($2, $3, \'Other owner\')', [owner, other, existingUrl])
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
  const wrongOwnerJob = await app.pg.transact(client => enqueue(client, importId, other))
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

  for (const mode of /** @type {const} */ (['merge-tags', 'update'])) {
    const id = await app.pg.transact(async client => {
      const id = await stage(client, [item(2)], mode)
      await enqueue(client, id, owner)
      return id
    })
    assert.equal((await waitForImport(id, 'completed')).updated_count, 1)
    /** @type {QueryResult<{ title: string, note: string | null, tags: string[] }>} */
    const { rows } = await app.pg.query(`
      select b.title, b.note, array(select t.name::text from tags t join bookmarks_tags bt on t.id = bt.tag_id
        where bt.bookmark_id = b.id and t.owner_id = b.owner_id order by t.name) as tags
      from bookmarks b where owner_id = $1 and url = $2
    `, [owner, existingUrl])
    assert.deepEqual(rows, [{
      title: mode === 'update' ? 'Imported title' : 'Existing',
      note: mode === 'update' ? 'Imported note' : null,
      tags: ['First'],
    }])
  }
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
  assert.deepEqual((await app.pg.query('select title from bookmarks where owner_id = $1', [other])).rows, [{ title: 'Other owner' }])

  const failedId = await app.pg.transact(async client => {
    const id = await stage(client, null)
    await enqueue(client, id, owner)
    return id
  })
  const failed = await waitForImport(failedId, 'failed')
  assert.equal(failed.payload, null)
  assert.equal(failed.processed_count, 0)
  assert.match(failed.errors[0]?.reason ?? '', /could not finish/)
}
