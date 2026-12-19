import assert from 'node:assert/strict'
import { test } from 'node:test'
import { gzipSync } from 'node:zlib'
import { PassThrough } from 'node:stream'
import { MockAgent, request } from 'undici'
import { createFeedFetcher, fingerprintFeed, pinnedLookup } from './safe-fetch.js'
import { parsePublicUrl } from './feed-url.js'

/** @import { TestContext } from 'node:test' */
const origin = 'https://feeds.publisher.com'
const publicAddresses = [{ address: '93.184.215.14', family: 4 }, { address: '2606:4700::1111', family: 6 }]
const rss = '<rss version="2.0"><channel><item><link>/entry</link></item></channel></rss>'

/** @param {TestContext} t @param {Parameters<typeof createFeedFetcher>[0]} [config] */
function fixture (t, config = {}) {
  const mock = new MockAgent()
  mock.disableNetConnect()
  t.after(() => mock.close())
  const fetchFeed = createFeedFetcher({
    lookup: async () => publicAddresses,
    request: (url, options) => request(url, { ...options, dispatcher: mock }),
    ...config,
  })
  return { fetchFeed, mock, feed: mock.get(origin) }
}

test('applies the configured byte limit after decompression', async t => {
  const { fetchFeed, feed, mock } = fixture(t, { maxBytes: 128 })
  const compressed = gzipSync(`<rss version="2.0"><channel>${' '.repeat(1000)}</channel></rss>`)
  assert.ok(compressed.length < 128)
  feed.intercept({ path: '/oversized' }).reply(200, compressed, { headers: { 'content-encoding': 'gzip' } })
  await assert.rejects(fetchFeed(`${origin}/oversized`), /exceeds byte limit/)
  mock.assertNoPendingInterceptors()
})

test('canonicalizes only URL syntax and screens unsafe protocols, userinfo, fragments and hosts', () => {
  assert.equal(parsePublicUrl('HTTPS://Feeds.Publisher.com:443/%2f?a=2&a=1&b=').href, `${origin}/%2f?a=2&a=1&b=`)
  for (const url of ['file:///tmp/feed', 'ftp://publisher.com', 'https://user:pass@publisher.com/', 'https://@publisher.com/',
    'https://publisher.com/#', 'https://publisher.com/#fragment', 'http://localhost.', 'http://host.internal', 'http://metadata.google.internal',
    'http://127.1', 'http://2130706433', 'http://10.1.2.3', 'http://172.16.1.2', 'http://192.168.0.1', 'http://169.254.169.254',
    'http://100.64.0.1', 'http://198.51.100.1', 'http://224.0.0.2', 'http://240.0.0.1', 'http://[::1]', 'http://[::ffff:127.0.0.1]',
    'http://[64:ff9b::a00:1]', 'http://[3fff::1]', 'http://[fec0::2]']) assert.throws(() => parsePublicUrl(url), url)
  assert.equal(parsePublicUrl('http://[2606:4700::1111]/').hostname, '[2606:4700::1111]')
})

test('never connects on mixed, empty or unsafe DNS answers and pins the original name', async t => {
  for (const answers of [[], [publicAddresses[0], { address: '127.0.0.1', family: 4 }]]) {
    const { fetchFeed } = fixture(t, {
      lookup: async name => {
        assert.equal(name, 'feeds.publisher.com.')
        return /** @type {typeof publicAddresses} */ (answers)
      },
      request: async () => { assert.fail('unexpected connection') },
    })
    await assert.rejects(fetchFeed(origin), /exclusively to public/)
  }
  const lookup = pinnedLookup('feeds.publisher.com', publicAddresses)
  lookup('feeds.publisher.com', { all: true }, (err, addresses) => {
    assert.equal(err, null)
    assert.deepEqual(addresses, publicAddresses)
  })
  lookup('feeds.publisher.com', { family: 6 }, (err, address, family) => {
    assert.equal(err, null)
    assert.equal(address, '2606:4700::1111')
    assert.equal(family, 6)
  })
  lookup('other.publisher.com', {}, err => assert.match(err?.message ?? '', /No validated address/))
})

test('rejects private redirects, loops, and more than five redirects', async t => {
  const { fetchFeed, feed, mock } = fixture(t)
  feed.intercept({ path: '/private' }).reply(302, '', { headers: { location: 'http://169.254.169.254/feed' } })
  feed.intercept({ path: '/loop' }).reply(302, '', { headers: { location: '/loop#new' } })
  for (let i = 0; i <= 5; i++) {
    feed.intercept({ path: `/${i}` }).reply(301, '', { headers: { location: `/${i + 1}` } })
  }
  await assert.rejects(fetchFeed(`${origin}/private`), /Non-public/)
  await assert.rejects(fetchFeed(`${origin}/loop`), /redirect loop/)
  await assert.rejects(fetchFeed(`${origin}/0`), /Too many/)
  mock.assertNoPendingInterceptors()
})

test('sends conditional requests, preserves them only on the original origin, and handles 304', async t => {
  const { fetchFeed, feed, mock } = fixture(t)
  const conditions = { 'if-none-match': '"abc"', 'if-modified-since': 'Thu, 01 Jan 2026 12:00:00 GMT' }
  feed.intercept({ path: '/start', headers: conditions }).reply(302, '', { headers: { location: '/conditional' } })
  feed.intercept({ path: '/conditional', headers: conditions }).reply(304, '', {
    headers: {
      etag: '"abc"', 'last-modified': conditions['if-modified-since'], 'cache-control': 'public, max-age="120"', age: '20',
    }
  })
  assert.deepEqual(await fetchFeed(`${origin}/start`, { etag: '"abc"', lastModified: conditions['if-modified-since'] }), {
    url: `${origin}/conditional`, body: '', status: 304, etag: '"abc"', lastModified: conditions['if-modified-since'], retryAfter: null, cacheMaxAge: 100,
  })
  feed.intercept({ path: '/cross-origin', headers: conditions }).reply(302, '', { headers: { location: 'https://other.publisher.com/rss' } })
  mock.get('https://other.publisher.com').intercept({
    path: '/rss',
    headers: headers => {
      assert.doesNotMatch(JSON.stringify(headers), /if-none-match|if-modified-since|authorization|cookie/i)
      assert.match(JSON.stringify(headers), /Breadcrum-Feed-Poller/)
      return true
    }
  }).reply(200, rss, { headers: { 'content-type': 'application/octet-stream' } })
  assert.equal((await fetchFeed(`${origin}/cross-origin`, { etag: '"abc"', lastModified: conditions['if-modified-since'] })).body, rss)
  mock.assertNoPendingInterceptors()
})

test('fetches only bounded public HTML in bookmark document mode', async t => {
  const { fetchFeed, feed, mock } = fixture(t, { document: true })
  const html = '<!doctype html><html><title>Article</title></html>'
  feed.intercept({ path: '/article', headers: { accept: 'text/html, application/xhtml+xml;q=0.9' } })
    .reply(200, html, { headers: { 'content-type': 'text/html' } })
  feed.intercept({ path: '/not-html' }).reply(200, rss, { headers: { 'content-type': 'application/rss+xml' } })
  feed.intercept({ path: '/private' }).reply(302, '', { headers: { location: 'http://127.0.0.1/' } })
  assert.equal((await fetchFeed(`${origin}/article`)).body, html)
  await assert.rejects(fetchFeed(`${origin}/not-html`), /Expected an HTML document/)
  await assert.rejects(fetchFeed(`${origin}/private`), /Non-public/)
  mock.assertNoPendingInterceptors()
})

test('reports rate limit metadata without reading error bodies', async t => {
  const { fetchFeed, feed } = fixture(t)
  feed.intercept({ path: '/limit' }).reply(429, 'do not read', { headers: { 'retry-after': '90' } })
  feed.intercept({ path: '/unavailable' }).reply(503, 'do not read', { headers: { 'retry-after': 'Thu, 01 Jan 1970 00:00:00 GMT' } })
  assert.deepEqual(await fetchFeed(`${origin}/limit`), {
    url: `${origin}/limit`,
    body: '',
    status: 429,
    etag: null,
    lastModified: null,
    retryAfter: 90,
    cacheMaxAge: null
  })
  const unavailable = await fetchFeed(`${origin}/unavailable`)
  assert.equal(unavailable.status, 503)
  assert.equal(unavailable.body, '')
  assert.equal(unavailable.retryAfter, 0)
})

test('bounds compressed and uncompressed bodies, rejects unsupported data, and fingerprints decoded bytes', async t => {
  const { fetchFeed, feed } = fixture(t)
  const oversized = 'x'.repeat(2 * 1024 * 1024 + 1)
  feed.intercept({ path: '/large' }).reply(200, oversized)
  feed.intercept({ path: '/expanded' }).reply(200, gzipSync(oversized), { headers: { 'content-encoding': 'gzip' } })
  feed.intercept({ path: '/gzip' }).reply(200, gzipSync(rss), { headers: { 'content-encoding': 'gzip' } })
  feed.intercept({ path: '/unrelated' }).reply(200, '{"not":"feed"}', { headers: { 'content-type': 'application/json' } })
  await assert.rejects(fetchFeed(`${origin}/large`), /byte limit/)
  await assert.rejects(fetchFeed(`${origin}/expanded`), /byte limit/)
  await assert.rejects(fetchFeed(`${origin}/unrelated`), /content type/)
  const result = await fetchFeed(`${origin}/gzip`)
  assert.equal(result.body, rss)
  assert.equal(fingerprintFeed(result.body), fingerprintFeed(rss))
  assert.notEqual(fingerprintFeed(rss), fingerprintFeed(rss + '\n'))
})

test('applies header and body deadlines and retains a timed-out DNS concurrency slot', async t => {
  const keepAlive = setInterval(() => {}, 1000)
  t.after(() => clearInterval(keepAlive))
  const { promise, resolve } = Promise.withResolvers()
  const body = new PassThrough()
  const slowDns = createFeedFetcher({ lookup: () => promise, perHost: 1, global: 1, headerMs: 30 })
  await assert.rejects(slowDns(origin), { name: 'TimeoutError' })
  await assert.rejects(slowDns(origin), /concurrency limit/)
  await assert.rejects(slowDns('https://other.publisher.com'), /concurrency limit/)
  resolve(publicAddresses)
  const { fetchFeed, feed } = fixture(t, { bodyMs: 30, headerMs: 30 })
  feed.intercept({ path: '/stall-headers' }).reply(200, rss).delay(200)
  await assert.rejects(fetchFeed(`${origin}/stall-headers`), { name: 'TimeoutError' })
  const slowBody = createFeedFetcher({
    lookup: async () => publicAddresses,
    request: async () => ({ body, headers: {}, statusCode: 200 }),
    bodyMs: 30,
  })
  await assert.rejects(slowBody(origin), { name: 'AbortError' })
  assert.equal(body.destroyed, true)
})
