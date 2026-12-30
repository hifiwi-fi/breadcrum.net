import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadConfig } from '#config/config.js'
import { MAX_IMPORT_BYTES, MAX_IMPORT_ROWS } from '#resources/bookmarks/import/import-limits.js'
import { createApp } from '#test/helper.js'
import { integrationFixture } from '#test/integration-fixture.js'

/**
 * @import { FastifyInstance } from 'fastify'
 * @import { QueryResult } from 'pg'
 * @import { TypeImportJobRead } from '#resources/bookmarks/import/schemas/schema-import-job.js'
 * @import { TypeImportPreview } from './import-preview.schema.js'
 */

const importPath = '/api/bookmarks/imports'

/** @param {FastifyInstance} app @param {string} username */
async function createUser (app, username) {
  /** @type {QueryResult<{id: string}>} */
  const { rows: [user] } = await app.pg.query('insert into users (username, email, password) values ($1, $2, $3) returning id',
    [username, `${username}@example.invalid`, 'not-a-login-password'])
  assert.ok(user)
  /** @type {QueryResult<{jti: string}>} */
  const { rows: [token] } = await app.pg.query("insert into auth_tokens (owner_id, source) values ($1, 'api') returning jti", [user.id])
  assert.ok(token)
  return { ...user, authorization: `Bearer ${app.jwt.sign({ id: user.id, username, jti: token.jti })}` }
}

/** @param {FastifyInstance} app @param {string} path @param {string} authorization @param {string | Blob} text @param {object} [options] */
async function upload (app, path, authorization, text, options = {}) {
  const form = new FormData()
  form.set('options', JSON.stringify(options))
  form.set('file', new Blob([text]), 'bookmarks.export')
  const body = new Response(form)
  const contentType = body.headers.get('content-type')
  assert.ok(contentType)
  return app.inject({
    method: 'POST',
    url: `${importPath}${path}`,
    payload: Buffer.from(await body.arrayBuffer()),
    headers: { authorization, 'content-type': contentType },
  })
}

test('bookmark import API and worker share an owner-scoped staging transaction', { timeout: 60_000 }, async t => {
  const fixture = await integrationFixture(t)
  const isolated = /** @type {const} */ ({ dotEnvPath: false, processEnv: {} })
  const infra = /** @type {const} */ ({ DATABASE_URL: fixture.databaseUrl, REDIS_CACHE_URL: fixture.redisUrl, METRICS: 0 })
  const config = loadConfig('api', {
    ...isolated,
    envData: {
      ...infra,
      COOKIE_SECRET: 'import-integration-cookie-secret',
      JWT_SECRET: 'import-integration-jwt-secret',
      EMAIL_SENDING: false,
      EMAIL_VALIDATION: false,
      RATE_LIMITING: false,
      SWAGGER: false,
    },
  })
  const app = await createApp({ role: 'api', config, serverOptions: { logger: false } })
  // Close application pools before the parent fixture removes the disposable database.
  try {
    const alice = await createUser(app, 'import-alice')
    const bob = await createUser(app, 'import-bob')
    const href = 'https://example.org/imported'
    await app.pg.query("insert into bookmarks (owner_id, url, title, done) values ($1, $2, 'Only Alice has this link', true)", [alice.id, href])
    const xml = `<posts><post href="${href}" description="Imported XML" time="2020-05-06T07:08:09Z" tag="XML" toread="yes"/><post href="not-a-url"/></posts>`
    const html = `<DL><DT><A HREF="${href}" ADD_DATE="1588748889">Imported HTML</A><DD>Bob's note</DL>`

    await t.test('preview is read-only and counts only the caller’s collisions', async () => {
      assert.equal((await app.inject(importPath)).statusCode, 401)
      assert.equal((await upload(app, '/preview', '', xml)).statusCode, 401)
      const aliceResponse = await upload(app, '/preview', alice.authorization, xml)
      const bobResponse = await upload(app, '/preview', bob.authorization, html)
      assert.equal(aliceResponse.statusCode, 200, aliceResponse.body)
      assert.equal(bobResponse.statusCode, 200, bobResponse.body)
      /** @type {TypeImportPreview} */
      const preview = aliceResponse.json()
      assert.equal(preview.format, 'pinboard-xml')
      assert.equal(preview.already_existing_count, 1)
      assert.equal(preview.invalid_count, 1)
      assert.equal(preview.sample_items[0]?.created_at, '2020-05-06T07:08:09.000Z')
      assert.equal(bobResponse.json().already_existing_count, 0)
      const staged = await app.pg.query('select id from bookmark_imports')
      assert.equal(staged.rowCount, 0)
    })

    await t.test('rejects invalid options and bounds upload size and row count', async () => {
      const options = await upload(app, '/preview', alice.authorization, xml, { normalize_urls: 'false' })
      assert.equal(options.statusCode, 400, options.body)
      const overRows = await upload(app, '/preview', alice.authorization, JSON.stringify(Array(MAX_IMPORT_ROWS + 1).fill({ href })))
      assert.equal(overRows.statusCode, 400, overRows.body)
      assert.match(overRows.json().message, /25,000/)
      const overBytes = await upload(app, '/preview', alice.authorization, new Blob([Buffer.alloc(MAX_IMPORT_BYTES + 1)]))
      assert.equal(overBytes.statusCode, 413, overBytes.body)
    })

    await t.test('rolls back staging when pg-boss cannot enqueue', async t => {
      t.mock.method(app.importBookmarksQ, 'send', async () => null)
      const rejected = await upload(app, '', alice.authorization, xml)
      assert.equal(rejected.statusCode, 500, rejected.body)
      const staged = await app.pg.query('select id from bookmark_imports')
      assert.equal(staged.rowCount, 0)
    })

    const first = await upload(app, '', alice.authorization, xml, { duplicate_mode: 'update', extra_tags: ['nul\0tag', 'unpaired\ud800'] })
    assert.equal(first.statusCode, 202, first.body)
    const second = await upload(app, '', alice.authorization, xml)
    assert.equal(second.statusCode, 409, second.body)
    /** @type {TypeImportJobRead} */
    const aliceJob = first.json()
    assert.deepEqual(aliceJob.options.extra_tags, ['nul�tag', 'unpaired�'])
    const boundary = 'import-without-filename'
    const bobResponse = await app.inject({
      method: 'POST',
      url: importPath,
      headers: { authorization: bob.authorization, 'content-type': `multipart/form-data; boundary=${boundary}` },
      payload: [`--${boundary}`, 'Content-Disposition: form-data; name="file"', 'Content-Type: application/octet-stream', '', html, `--${boundary}--`, ''].join('\r\n'),
    })
    assert.equal(bobResponse.statusCode, 202, bobResponse.body)
    /** @type {TypeImportJobRead} */
    const bobJob = bobResponse.json()
    assert.equal(bobJob.filename, null)
    assert.equal(aliceJob.status, 'queued')
    assert.equal(aliceJob.processed_count, 1)
    assert.equal('payload' in aliceJob, false)
    assert.equal('owner_id' in aliceJob, false)
    const bobHeaders = { authorization: bob.authorization }
    assert.equal((await app.inject({ url: `${importPath}/${aliceJob.id}`, headers: bobHeaders })).statusCode, 404)
    const history = await app.inject({ url: importPath, headers: bobHeaders })
    assert.equal(history.statusCode, 200, history.body)
    assert.deepEqual(history.json(), [bobJob])

    const worker = await createApp({
      role: 'worker', config: loadConfig('worker', { ...isolated, envData: infra }), serverOptions: { logger: false },
    })
    try {
      for (const [index, { job, authorization }] of [{ job: aliceJob, authorization: alice.authorization }, { job: bobJob, authorization: bob.authorization }].entries()) {
        const complete = await t.waitFor(async () => {
          const response = await app.inject({ url: `${importPath}/${job.id}`, headers: { authorization } })
          assert.equal(response.statusCode, 200, response.body)
          /** @type {TypeImportJobRead} */
          const status = response.json()
          assert.equal(status.status, 'completed')
          return status
        }, { timeout: 12_000, interval: 50 })
        assert.equal(complete.processed_count, complete.total_count)
        assert.equal(complete.updated_count, index === 0 ? 1 : 0)
        assert.equal(complete.created_count, index === 0 ? 0 : 1)
      }
      const saved = await app.pg.query('select owner_id, title, note, created_at, done from bookmarks where url = $1 order by title', [href])
      assert.deepEqual(saved.rows[0], { owner_id: bob.id, title: 'Imported HTML', note: "Bob's note", created_at: new Date(1588748889000), done: true })
      assert.equal(saved.rows[1]?.owner_id, alice.id)
      assert.equal(saved.rows[1]?.title, 'Imported XML')
      const cleaned = await app.pg.query('select id from bookmark_imports where payload is not null')
      assert.equal(cleaned.rowCount, 0)
    } finally {
      await worker.close()
    }
  } finally {
    await app.close()
  }
  await fixture.assertDisconnected()
})
