/**
 * @import { AddressInfo } from 'node:net'
 * @import { QueryResult } from 'pg'
 * @import { Job } from 'pg-boss'
 * @import { ResolveBookmarkData } from '#resources/bookmarks/resolve-bookmark-queue.js'
 * @import { TypeBookmarkReadClient } from '#routes/api/bookmarks/schemas/schema-bookmark-read.js'
 */
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { loadConfig } from '#config/config.js'
import { createApp, config } from '#test/helper.js'
import { integrationFixture } from '#test/integration-fixture.js'
import { makeBookmarkPgBossP } from './index.js'

test('delayed bookmark metadata fills only unchanged fields', { timeout: 30000 }, async t => {
  // Close the API before the fixture drops its database.
  let closeApp = () => Promise.resolve()
  t.after(() => closeApp())
  const fixture = await integrationFixture(t)
  const opts = config({
    DATABASE_URL: fixture.databaseUrl,
    REDIS_CACHE_URL: fixture.redisUrl,
    COOKIE_SECRET: 'bookmark-worker-test-cookie-secret',
    JWT_SECRET: 'bookmark-worker-test-jwt-secret',
  })
  const api = await createApp({
    role: opts.role,
    config: loadConfig(opts.role, { ...opts, dotEnvPath: false, processEnv: {} }),
    serverOptions: { logger: false },
  })
  closeApp = () => api.close()

  const page = createServer((_request, response) => {
    response.setHeader('Content-Type', 'text/html')
    response.end('<!doctype html><html><head><title>Fetched title</title><meta name="description" content="Fetched summary"></head><body></body></html>')
  })
  page.listen(0, '127.0.0.1')
  await once(page, 'listening')
  t.after(() => new Promise(resolve => page.close(resolve)))
  const { port } = /** @type {AddressInfo} */ (page.address())

  /** @type {QueryResult<{id: string}>} */
  const users = await api.pg.query("insert into users (username, email, password) values ('metadata', 'metadata@example.invalid', 'test-only') returning id")
  const user = users.rows[0]
  assert.ok(user)
  /** @type {QueryResult<{jti: string}>} */
  const tokens = await api.pg.query("insert into auth_tokens (owner_id, source) values ($1, 'api') returning jti", [user.id])
  const token = tokens.rows[0]
  assert.ok(token)
  const authorization = `Bearer ${api.jwt.sign({ id: user.id, username: 'metadata', jti: token.jti })}`
  const { boss, queues } = api.pgboss
  const queue = queues.resolveBookmarkQ.name
  const processBookmark = makeBookmarkPgBossP({ fastify: api })

  const cases = [
    { name: 'edited title', edit: { title: 'Edited title' }, title: 'Edited title', summary: 'Fetched summary' },
    { name: 'cleared summary', edit: { summary: '' }, title: 'Fetched title', summary: '' },
    { name: 'unchanged empty summary', initialSummary: '', title: 'Fetched title', summary: 'Fetched summary' },
    { name: 'explicit metadata', initialTitle: 'User title', initialSummary: 'User summary', title: 'User title', summary: 'User summary' },
    { name: 'legacy job without a baseline', legacy: true },
  ]
  for (const [index, scenario] of cases.entries()) {
    await t.test(scenario.name, async () => {
      const url = `http://127.0.0.1:${port}/${index}/${'a'.repeat(300)}`
      const created = await api.inject({
        method: 'PUT',
        url: '/api/bookmarks?meta=true&episode=false&archive=false&exact_url=true',
        headers: { authorization },
        payload: { url, title: scenario.initialTitle, summary: scenario.initialSummary },
      })
      assert.equal(created.statusCode, 201, created.body)
      /** @type {{data: TypeBookmarkReadClient}} */
      const { data: bookmark } = created.json()
      const fallback = url.slice(0, 255)

      /** @type {Job<ResolveBookmarkData>[]} */
      const jobs = await boss.fetch(queue)
      const job = jobs[0]
      assert.ok(job)
      assert.equal(job.data.bookmarkId, bookmark.id)
      assert.deepEqual(job.data.initialMetadata, {
        title: scenario.initialTitle ?? fallback,
        summary: scenario.initialSummary ?? null,
      })
      if (scenario.legacy) delete job.data.initialMetadata
      if (scenario.edit) {
        const edited = await api.inject({
          method: 'PUT',
          url: `/api/bookmarks/${bookmark.id}`,
          headers: { authorization },
          payload: scenario.edit,
        })
        assert.equal(edited.statusCode, 200, edited.body)
      }

      await processBookmark(jobs)
      await boss.complete(queue, job.id)
      const result = await api.pg.query('select title, summary, done from bookmarks where id = $1', [bookmark.id])
      assert.deepEqual(result.rows, [{ title: scenario.title ?? fallback, summary: scenario.summary ?? null, done: true }])
    })
  }
})
