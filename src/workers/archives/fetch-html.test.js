import { strict as assert } from 'node:assert'
import dns from 'node:dns/promises'
import net from 'node:net'
import { test } from 'node:test'
import { gzipSync } from 'node:zlib'
import { Client, MockAgent } from 'undici'
import { fetchHTML } from './fetch-html.js'

/** @import { TcpNetConnectOpts } from 'node:net' */
/** @import { TestContext } from 'node:test' */

const publicOrigin = 'https://public.example'
const publicAddress = { address: '93.184.215.14', family: 4 }

/** @param {TestContext} t */
function mockRequests (t) {
  const agent = new MockAgent()
  agent.disableNetConnect()
  const pool = agent.get(publicOrigin)
  const request = t.mock.method(Client.prototype, 'request', pool.request.bind(pool))
  t.after(async () => {
    await agent.close()
    agent.assertNoPendingInterceptors()
  })
  return { pool, request }
}

test('fetchHTML rejects unsupported destinations before issuing a request', async t => {
  const { request } = mockRequests(t)
  const lookup = t.mock.method(dns, 'lookup', async () => [publicAddress])
  await assert.rejects(fetchHTML({ url: new URL('file:///example') }), /requires an HTTP\(S\) URL/)
  for (const host of ['127.0.0.1', '0.0.0.0', '10.0.0.1', '169.254.1.1', '[::1]', '[::ffff:127.0.0.1]', '[fd00::1]']) {
    await assert.rejects(fetchHTML({ url: new URL(`http://${host}/`) }), /requires a public IP address/)
  }
  assert.equal(request.mock.callCount(), 0)
  assert.equal(lookup.mock.callCount(), 0)
})

test('fetchHTML rejects DNS answers that include a non-public address', async t => {
  const { request } = mockRequests(t)
  t.mock.method(dns, 'lookup', async () => [publicAddress, { address: 'fd00::1', family: 6 }])
  await assert.rejects(fetchHTML({ url: new URL(publicOrigin) }), /requires a public IP address/)
  assert.equal(request.mock.callCount(), 0)
})

test('fetchHTML uses only the validated DNS addresses when connecting', async t => {
  const lookup = t.mock.method(dns, 'lookup', async () => [publicAddress])
  const stopped = new Error('No test connection opened')
  const connect = t.mock.method(net, 'connect', (/** @type {TcpNetConnectOpts} */ options) => {
    assert.equal(options.host, 'public.example')
    assert.ok(options.lookup)
    options.lookup('public.example', { all: true }, (error, addresses) => {
      assert.ifError(error)
      assert.deepEqual(addresses, [publicAddress])
    })
    throw stopped
  })

  await assert.rejects(fetchHTML({ url: new URL('http://public.example/') }), stopped)
  assert.equal(connect.mock.callCount(), 1)
  assert.equal(lookup.mock.callCount(), 1)
})

test('fetchHTML rejects redirects to non-public destinations before requesting them', async t => {
  const { pool, request } = mockRequests(t)
  const lookup = t.mock.method(dns, 'lookup', async (/** @type {string} */ host) => host === 'public.example'
    ? [publicAddress]
    : [{ address: '10.0.0.1', family: 4 }])
  pool.intercept({ path: '/', method: 'GET' }).reply(302, '', { headers: { location: 'https://private.example/' } })

  await assert.rejects(fetchHTML({ url: new URL(publicOrigin) }), /requires a public IP address/)
  assert.deepEqual(lookup.mock.calls.map(call => call.arguments[0]), ['public.example', 'private.example'])
  assert.equal(request.mock.callCount(), 1)
})

test('fetchHTML follows a relative public redirect and handles a gzipped response', async t => {
  const { pool } = mockRequests(t)
  t.mock.method(dns, 'lookup', async () => [publicAddress])
  pool.intercept({ path: '/', method: 'GET' }).reply(302, '', { headers: { location: '/article' } })
  const html = '<html><title>Public article</title></html>'
  pool.intercept({ path: '/article', method: 'GET' }).reply(200, gzipSync(html), { headers: { 'content-encoding': 'gzip' } })

  assert.equal(await fetchHTML({ url: new URL(publicOrigin) }), html)
})

test('fetchHTML stops after three redirects', async t => {
  const { pool, request } = mockRequests(t)
  t.mock.method(dns, 'lookup', async () => [publicAddress])
  for (let i = 0; i <= 3; i++) {
    pool.intercept({ path: `/${i}`, method: 'GET' }).reply(302, '', { headers: { location: `/${i + 1}` } })
  }
  await assert.rejects(fetchHTML({ url: new URL('/0', publicOrigin) }), /Too many HTML fetch redirects/)
  assert.equal(request.mock.callCount(), 4)
})

test('fetchHTML omits upstream response bodies from errors', async t => {
  const { pool } = mockRequests(t)
  t.mock.method(dns, 'lookup', async () => [publicAddress])
  pool.intercept({ path: '/', method: 'GET' }).reply(404, 'upstream details')

  await assert.rejects(fetchHTML({ url: new URL(publicOrigin) }), { message: 'Fetch HTML error (404)' })
})
