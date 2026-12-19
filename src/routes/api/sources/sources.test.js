import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import Fastify from 'fastify'
import fp from 'fastify-plugin'
import App from '../../../app.js'
import { loadConfig } from '#config/config.js'
import { createApp } from '#test/helper.js'
import { integrationFixture } from '#test/integration-fixture.js'
import { createSourcesRoutes } from './sources-routes.js'

/**
 * @import { TestContext } from 'node:test'
 * @import { FastifyInstance } from 'fastify'
 * @import { QueryResult } from 'pg'
 * @import { TypeSourceCandidate } from './schemas/schema-source-discovery.js'
 * @import { TypeSourceRead } from './schemas/schema-source-read.js'
 */

const endpoint = '/api/sources'

/** @param {FastifyInstance} app @param {TestContext} t @param {boolean} [disabled] */
async function createSession (app, t, disabled = false) {
  const username = `source_${randomUUID().slice(0, 8)}`
  /** @type {QueryResult<{id: string}>} */
  const users = await app.pg.query(
    'insert into users (username, email, password, disabled) values ($1, $2, $3, $4) returning id',
    [username, `${username}@example.com`, 'not-a-login-password', disabled]
  )
  const user = users.rows[0]
  assert.ok(user)
  t.after(async () => {
    await app.pg.query('delete from users where id = $1', [user.id])
  })
  const id = user.id
  async function issueToken () {
    /** @type {QueryResult<{jti: string}>} */
    const tokens = await app.pg.query("insert into auth_tokens (owner_id, source) values ($1, 'api') returning jti", [id])
    const token = tokens.rows[0]
    assert.ok(token)
    return { authorization: `Bearer ${app.jwt.sign({ id, username, jti: token.jti })}` }
  }
  return { id, headers: await issueToken(), issueToken }
}

/** @param {string} url @returns {TypeSourceCandidate} */
function candidate (url) {
  const canonical = new URL(url)
  canonical.searchParams.delete('redirect')
  return { feed_url: canonical.href, site_url: null, title: 'Test feed', description: null, format: 'rss' }
}

test('Following Sources API', { timeout: 60000 }, async t => {
  const fixture = await integrationFixture(t)
  const config = loadConfig('api', {
    dotEnvPath: false,
    processEnv: {},
    envData: {
      DATABASE_URL: fixture.databaseUrl,
      REDIS_CACHE_URL: fixture.redisUrl,
      COOKIE_SECRET: 'sources-integration-cookie-secret',
      JWT_SECRET: 'sources-integration-jwt-secret',
      RATE_LIMITING: false,
      METRICS: 0,
    },
  })

  await t.test('autoload gates the API and public flags report effective visibility without changing the setting', async () => {
    assert.equal(config.SOURCES_ENABLED, false)
    assert.equal(config.SOURCES_MAX_PER_USER, 10)
    for (const enabled of [false, true]) {
      const app = await createApp({
        role: 'api', config: { ...config, SOURCES_ENABLED: enabled }, serverOptions: { logger: false },
      })
      try {
        const result = await app.inject(endpoint)
        assert.equal(result.statusCode, enabled ? 401 : 404, result.body)
        for (const following of [false, true]) {
          await app.pg.query('insert into feature_flags (name, value) values ($1, $2) on conflict (name) do update set value = excluded.value', ['following', JSON.stringify(following)])
          const flags = await app.inject('/api/flags')
          assert.equal(flags.statusCode, 200, flags.body)
          assert.equal(flags.json().following, enabled && following)
          assert.equal((await app.getFlags({ frontend: true, backend: false }))['following'], following)
        }
      } finally {
        await app.pg.query('delete from feature_flags where name = $1', ['following'])
        await app.close()
      }
    }
  })

  await t.test('limits verified owners across tokens and IPs without replacing the coarse IP limits', async t => {
    const app = Fastify()
    const discoverFeed = t.mock.fn(async () => [])
    const validateFeed = t.mock.fn(async () => { throw new Error('Substituted feed validation failure') })
    app.register(fp(App), { config: { ...config, RATE_LIMITING: true } })
    app.register(createSourcesRoutes({ discoverFeed, validateFeed }), { prefix: endpoint })
    // Register pool shutdown after the user cleanup hooks, including if setup fails.
    const { alice, secondToken, bob } = await (async () => {
      try {
        await app.ready()
        const alice = await createSession(app, t, true)
        const secondToken = await alice.issueToken()
        const bob = await createSession(app, t)
        return { alice, secondToken, bob }
      } finally {
        t.after(() => app.close())
      }
    })()
    const forged = { authorization: alice.headers.authorization.replace(/\.[^.]+$/, '.invalid') }
    const feedUrl = 'https://example.com/rss'
    /** @param {'discover' | 'follow'} operation @param {string} remoteAddress @param {typeof alice.headers} [headers] */
    const submit = (operation, remoteAddress, headers) => app.inject({
      method: 'POST',
      url: operation === 'discover' ? `${endpoint}/discover` : endpoint,
      payload: operation === 'discover' ? { url: feedUrl } : { feed_url: feedUrl },
      remoteAddress,
      headers: headers ?? {},
    })

    for (let i = 0; i < 5; i++) {
      assert.equal((await submit('discover', '192.0.2.1', alice.headers)).statusCode, 401)
      assert.equal((await submit('follow', '192.0.2.2', forged)).statusCode, 401)
    }
    assert.equal(discoverFeed.mock.callCount(), 0)
    assert.equal(validateFeed.mock.callCount(), 0)
    await app.pg.query('update users set disabled = false where id = $1', [alice.id])

    for (const [operation, ip, headers, status] of /** @type {const} */ ([
      ['discover', '192.0.2.3', alice.headers, 200],
      ['follow', '192.0.2.4', secondToken, 422],
      ['discover', '192.0.2.4', secondToken, 200],
      ['follow', '192.0.2.3', alice.headers, 422],
      ['discover', '192.0.2.5', alice.headers, 200],
    ])) {
      const result = await submit(operation, ip, headers)
      assert.equal(result.statusCode, status, result.body)
    }
    for (const operation of /** @type {const} */ (['discover', 'follow'])) {
      const blocked = await submit(operation, '192.0.2.6', secondToken)
      assert.equal(blocked.statusCode, 429, blocked.body)
      assert.match(blocked.json().message, /Too many source requests/)
      assert.ok(Number(blocked.headers['retry-after']) > 0)
    }
    assert.equal(discoverFeed.mock.callCount(), 3)
    assert.equal(validateFeed.mock.callCount(), 2)
    assert.equal((await submit('discover', '192.0.2.6', bob.headers)).statusCode, 200)
    assert.equal((await submit('follow', '192.0.2.6', bob.headers)).statusCode, 422)

    for (const operation of /** @type {const} */ (['discover', 'follow'])) {
      for (let i = 0; i < 10; i++) {
        assert.equal((await submit(operation, '192.0.2.7')).statusCode, 401)
      }
      assert.equal((await submit(operation, '192.0.2.7', bob.headers)).statusCode, 429)
    }
    assert.equal(discoverFeed.mock.callCount(), 4)
    assert.equal(validateFeed.mock.callCount(), 3)
  })

  await t.test('real authentication and database with substituted discovery', async t => {
    const app = Fastify()
    t.after(() => app.close())
    const discoverFeed = t.mock.fn(async url => {
      if (url.endsWith('/invalid')) throw new Error('internal discovery detail')
      return [candidate(new URL('/rss', url).href), { ...candidate(new URL('/atom', url).href), format: /** @type {const} */ ('atom') }]
    })
    const validateFeed = t.mock.fn(async url => {
      if (url.endsWith('/invalid')) throw new Error('internal validation detail')
      return candidate(url)
    })
    app.register(fp(App), { config: { ...config, SOURCES_MAX_PER_USER: 1 } })
    app.register(createSourcesRoutes({ discoverFeed, validateFeed }), { prefix: endpoint })
    await app.ready()

    await t.test('rejects unauthenticated access and disabled-user mutations', async t => {
      const disabled = await createSession(app, t, true)
      const feedUrl = 'https://example.com/rss'
      const item = `${endpoint}/${randomUUID()}`
      const requests = /** @type {const} */ ([
        { method: 'POST', url: `${endpoint}/discover`, payload: { url: feedUrl } },
        { method: 'POST', url: endpoint, payload: { feed_url: feedUrl } },
        { method: 'PUT', url: item, payload: { enabled: true } },
        { method: 'DELETE', url: item },
      ])
      assert.equal((await app.inject(endpoint)).statusCode, 401)
      assert.equal((await app.inject(item)).statusCode, 401)
      for (const request of requests) {
        assert.equal((await app.inject(request)).statusCode, 401)
        const response = await app.inject({ ...request, headers: disabled.headers })
        assert.equal(response.statusCode, 401, response.body)
      }
      const list = await app.inject({ url: endpoint, headers: disabled.headers })
      assert.equal(list.statusCode, 200, list.body)
      assert.deepEqual(list.json(), { sources: [], count: 0, limit: 1 })
      assert.equal(discoverFeed.mock.callCount(), 0)
      assert.equal(validateFeed.mock.callCount(), 0)
    })

    await t.test('validates input and returns discovery candidates without creating follows', async t => {
      const { headers } = await createSession(app, t)
      const url = 'https://example.net/articles'
      for (const request of /** @type {const} */ ([
        { method: 'POST', url: `${endpoint}/discover`, payload: { url, extra: true } },
        { method: 'POST', url: `${endpoint}/discover`, payload: { url: 'file:///tmp/feed' } },
        { method: 'POST', url: endpoint, payload: { feed_url: url, title: 'Not trusted' } },
        { method: 'POST', url: endpoint, payload: { url } },
        { method: 'PUT', url: `${endpoint}/${randomUUID()}`, payload: { enabled: true, extra: true } },
        { method: 'PUT', url: `${endpoint}/${randomUUID()}`, payload: { enabled: null } },
        { method: 'PUT', url: `${endpoint}/${randomUUID()}`, payload: { enabled: 'false' } },
        { method: 'GET', url: `${endpoint}/not-a-uuid` },
      ])) {
        const response = await app.inject({ ...request, headers })
        assert.equal(response.statusCode, 400, response.body)
      }
      assert.equal(discoverFeed.mock.callCount(), 0)
      assert.equal(validateFeed.mock.callCount(), 0)
      const result = await app.inject({ method: 'POST', url: `${endpoint}/discover`, headers, payload: { url } })
      assert.equal(result.statusCode, 200, result.body)
      assert.deepEqual(result.json(), {
        candidates: [candidate('https://example.net/rss'), { ...candidate('https://example.net/atom'), format: 'atom' }],
      })
      for (const request of /** @type {const} */ ([
        { url: `${endpoint}/discover`, payload: { url: 'https://example.net/invalid' } },
        { url: endpoint, payload: { feed_url: 'https://example.net/invalid' } },
      ])) {
        const invalid = await app.inject({ method: 'POST', ...request, headers })
        assert.equal(invalid.statusCode, 422, invalid.body)
        assert.doesNotMatch(invalid.body, /internal/)
      }
      const list = await app.inject({ url: endpoint, headers })
      assert.equal(list.statusCode, 200, list.body)
      assert.deepEqual(list.json(), { sources: [], count: 0, limit: 1 })
    })

    await t.test('canonicalizes follows, isolates owners and preserves shared polling state', async t => {
      const alice = await createSession(app, t)
      const bob = await createSession(app, t)
      const feedUrl = 'https://example.org/rss'
      t.after(async () => { await app.pg.query('delete from sources where feed_url = $1', [feedUrl]) })
      const follow = (/** @type {typeof alice.headers} */ headers, /** @type {string} */ url) =>
        app.inject({ method: 'POST', url: endpoint, headers, payload: { feed_url: url } })
      const first = await follow(alice.headers, `${feedUrl}?redirect=1`)
      assert.equal(first.statusCode, 201, first.body)
      /** @type {TypeSourceRead} */
      const source = first.json()
      assert.deepEqual(source, {
        id: source.id,
        source_id: source.source_id,
        feed_url: feedUrl,
        site_url: null,
        title: 'Test feed',
        format: 'rss',
        enabled: true,
        baseline_completed_at: null,
        last_polled_at: null,
        last_success_at: null,
        next_poll_at: source.next_poll_at,
        last_error: null,
        last_warning: null,
        quarantined_until: null,
        disabled: false,
      })
      assert.notEqual(source.id, source.source_id)
      assert.ok(Number.isFinite(Date.parse(source.next_poll_at)))
      const duplicate = await follow(alice.headers, feedUrl)
      assert.equal(duplicate.statusCode, 409, duplicate.body)
      assert.equal(duplicate.json().code, 'SOURCE_ALREADY_FOLLOWED')
      assert.equal(duplicate.json().limit, 1)

      const item = `${endpoint}/${source.id}`
      const read = await app.inject({ url: item, headers: alice.headers })
      assert.equal(read.statusCode, 200, read.body)
      assert.deepEqual(read.json(), source)
      const list = await app.inject({ url: endpoint, headers: alice.headers })
      assert.equal(list.statusCode, 200, list.body)
      assert.deepEqual(list.json(), { sources: [source], count: 1, limit: 1 })
      const otherList = await app.inject({ url: endpoint, headers: bob.headers })
      assert.deepEqual(otherList.json(), { sources: [], count: 0, limit: 1 })
      for (const request of /** @type {const} */ ([
        { method: 'GET' }, { method: 'PUT', payload: { enabled: false } }, { method: 'DELETE' },
      ])) {
        const other = await app.inject({ ...request, url: item, headers: bob.headers })
        assert.equal(other.statusCode, 404, other.body)
      }

      const time = '2025-01-01T00:00:00.000Z'
      await app.pg.query('update source_follows set baseline_completed_at = $1 where id = $2', [time, source.id])
      const quarantine = '2099-01-01T00:00:00.000Z'
      await app.pg.query("update sources set last_success_at = $1, etag = 'private-validator', quarantined_until = $2 where id = $3", [time, quarantine, source.source_id])
      const quarantinedList = await app.inject({ url: endpoint, headers: alice.headers })
      assert.equal(quarantinedList.statusCode, 200, quarantinedList.body)
      assert.equal(quarantinedList.json().sources[0].next_poll_at, quarantine)
      const second = await follow(bob.headers, feedUrl)
      assert.equal(second.statusCode, 201, second.body)
      /** @type {TypeSourceRead} */
      const shared = second.json()
      assert.equal(shared.source_id, source.source_id)
      assert.notEqual(shared.id, source.id)
      assert.equal(shared.last_success_at, time)
      assert.equal(shared.quarantined_until, quarantine)
      assert.equal(shared.next_poll_at, quarantine)
      assert.equal(shared.baseline_completed_at, null)
      assert.equal('etag' in shared, false)

      for (const [enabled, baseline] of /** @type {const} */ ([[true, time], [false, time], [true, null]])) {
        const update = await app.inject({ method: 'PUT', url: item, headers: alice.headers, payload: { enabled } })
        assert.equal(update.statusCode, 200, update.body)
        assert.equal(update.json().enabled, enabled)
        assert.equal(update.json().baseline_completed_at, baseline)
        assert.equal(update.json().next_poll_at, quarantine)
      }
      const deleted = await app.inject({ method: 'DELETE', url: item, headers: alice.headers })
      assert.equal(deleted.statusCode, 204, deleted.body)
      assert.equal(deleted.body, '')
      assert.equal((await app.inject({ url: item, headers: alice.headers })).statusCode, 404)

      const refollow = await follow(alice.headers, feedUrl)
      assert.equal(refollow.statusCode, 201, refollow.body)
      await app.pg.query('delete from users where id = $1', [alice.id])
      const cascade = await app.pg.query('select id from source_follows where source_id = $1', [source.source_id])
      assert.deepEqual(cascade.rows, [{ id: shared.id }])
      const remaining = await app.inject({ url: `${endpoint}/${shared.id}`, headers: bob.headers })
      assert.equal(remaining.statusCode, 200, remaining.body)
      assert.deepEqual(remaining.json(), shared)

      const later = '2099-01-02T00:00:00.000Z'
      await app.pg.query('update sources set next_poll_at = $1 where id = $2', [later, source.source_id])
      const laterRead = await app.inject({ url: `${endpoint}/${shared.id}`, headers: bob.headers })
      assert.equal(laterRead.statusCode, 200, laterRead.body)
      assert.equal(laterRead.json().next_poll_at, later)
    })

    await t.test('enforces the configured limit across concurrent creates and paused follows', async t => {
      const { headers } = await createSession(app, t)
      const urls = ['https://example.com/first', 'https://example.com/second']
      t.after(async () => { await app.pg.query('delete from sources where feed_url = any($1)', [urls]) })
      const follow = (/** @type {string} */ url) => app.inject({ method: 'POST', url: endpoint, headers, payload: { feed_url: url } })
      const responses = await Promise.all(urls.map(follow))
      const [created, refused] = responses.sort((a, b) => a.statusCode - b.statusCode)
      assert.ok(created)
      assert.ok(refused)
      assert.equal(created.statusCode, 201, created.body)
      assert.equal(refused.statusCode, 409, refused.body)
      assert.equal(refused.json().code, 'SOURCE_LIMIT_REACHED')
      assert.equal(refused.json().limit, 1)
      const liveSources = await app.pg.query('select feed_url from sources where feed_url = any($1)', [urls])
      assert.deepEqual(liveSources.rows, [{ feed_url: created.json().feed_url }])
      const paused = await app.inject({ method: 'PUT', url: `${endpoint}/${created.json().id}`, headers, payload: { enabled: false } })
      assert.equal(paused.statusCode, 200, paused.body)
      const otherUrl = urls.find(url => url !== created.json().feed_url)
      assert.ok(otherUrl)
      assert.equal((await follow(otherUrl)).statusCode, 409)
      const list = await app.inject({ url: endpoint, headers })
      assert.deepEqual(list.json(), { sources: [paused.json()], count: 1, limit: 1 })
    })
  })
})
