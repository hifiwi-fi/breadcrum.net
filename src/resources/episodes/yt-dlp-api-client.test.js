import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { afterEach, test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import {
  getGlobalDispatcher,
  MockAgent,
  setGlobalDispatcher,
} from 'undici'
import {
  getYTDLPDiscoveryMetadata,
  getYTDLPMetadata,
  isRetryableYTDLPStatus,
  YTDLPAPIError,
} from './yt-dlp-api-client.js'

/** @import { RequestListener } from 'node:http' */
/** @import { TestContext } from 'node:test' */

const originalDispatcher = getGlobalDispatcher()

afterEach(() => {
  setGlobalDispatcher(originalDispatcher)
})

/**
 * @returns {{ mockAgent: MockAgent, endpoint: string }}
 */
function setupMockYTDLPAPI () {
  const mockAgent = new MockAgent()
  mockAgent.disableNetConnect()
  setGlobalDispatcher(mockAgent)

  return {
    mockAgent,
    endpoint: 'https://user:pass@ytdlp.example.test',
  }
}

test('getYTDLPMetadata propagates the parent request ID', async () => {
  const { mockAgent, endpoint } = setupMockYTDLPAPI()
  const pool = mockAgent.get('https://ytdlp.example.test')

  pool.intercept({
    method: 'GET',
    path: '/unified?url=https%3A%2F%2Fwww.youtube.com%2Fwatch%3Fv%3Dabc123&format=video',
    headers: {
      'x-breadcrum-request-id': 'breadcrum-request-123',
    },
  }).reply(200, {
    url: 'https://media.example.test/video.mp4',
    ext: 'mp4',
  })

  const metadata = await getYTDLPMetadata({
    url: 'https://www.youtube.com/watch?v=abc123',
    medium: 'video',
    ytDLPEndpoint: endpoint,
    parentRequestId: 'breadcrum-request-123',
    dispatcher: mockAgent,
  })

  assert.equal(metadata.url, 'https://media.example.test/video.mp4')
})

test('getYTDLPDiscoveryMetadata propagates the parent request ID', async () => {
  const { mockAgent, endpoint } = setupMockYTDLPAPI()
  const pool = mockAgent.get('https://ytdlp.example.test')

  pool.intercept({
    method: 'GET',
    path: '/discover?url=https%3A%2F%2Fwww.youtube.com%2Fwatch%3Fv%3Dabc123&format=video',
    headers: {
      'x-breadcrum-request-id': 'breadcrum-job-request-456',
    },
  }).reply(200, {
    title: 'Example video',
    ext: 'mp4',
  })

  const metadata = await getYTDLPDiscoveryMetadata({
    url: 'https://www.youtube.com/watch?v=abc123',
    medium: 'video',
    ytDLPEndpoint: endpoint,
    parentRequestId: 'breadcrum-job-request-456',
    dispatcher: mockAgent,
  })

  assert.equal(metadata.title, 'Example video')
})

test('YTDLPAPIError classifies 5xx unified failures as retryable', async () => {
  const { mockAgent, endpoint } = setupMockYTDLPAPI()
  const pool = mockAgent.get('https://ytdlp.example.test')

  pool.intercept({
    method: 'GET',
    path: '/unified?url=https%3A%2F%2Fwww.youtube.com%2Fwatch%3Fv%3Dabc123&format=video',
  }).reply(500, {
    code: 500,
    name: 'Internal Server Error',
    description: 'Error extracting data from YouTube',
  })

  await assert.rejects(
    getYTDLPMetadata({
      url: 'https://www.youtube.com/watch?v=abc123',
      medium: 'video',
      ytDLPEndpoint: endpoint,
      maxRetries: 0,
      dispatcher: mockAgent,
    }),
    (err) => {
      assert.ok(err instanceof YTDLPAPIError)
      assert.equal(err.statusCode, 500)
      assert.equal(err.description, 'Error extracting data from YouTube')
      assert.equal(err.endpointType, 'unified')
      assert.equal(err.retryable, true)
      assert.equal(err.permanent, false)
      return true
    }
  )
})

test('YTDLPAPIError classifies 4xx unified failures as permanent', async () => {
  const { mockAgent, endpoint } = setupMockYTDLPAPI()
  const pool = mockAgent.get('https://ytdlp.example.test')

  pool.intercept({
    method: 'GET',
    path: '/unified?url=https%3A%2F%2Fexample.com%2Fvideo&format=audio',
  }).reply(404, {
    description: 'No matching formats found',
  })

  await assert.rejects(
    getYTDLPMetadata({
      url: 'https://example.com/video',
      medium: 'audio',
      ytDLPEndpoint: endpoint,
      dispatcher: mockAgent,
    }),
    (err) => {
      assert.ok(err instanceof YTDLPAPIError)
      assert.equal(err.statusCode, 404)
      assert.equal(err.description, 'No matching formats found')
      assert.equal(err.endpointType, 'unified')
      assert.equal(err.retryable, false)
      assert.equal(err.permanent, true)
      return true
    }
  )
})

test('YTDLPAPIError preserves discover endpoint failures', async () => {
  const { mockAgent, endpoint } = setupMockYTDLPAPI()
  const pool = mockAgent.get('https://ytdlp.example.test')

  pool.intercept({
    method: 'GET',
    path: '/discover?url=https%3A%2F%2Fexample.com%2Fvideo&format=video',
  }).reply(429, {
    description: 'Rate limited',
  })

  await assert.rejects(
    getYTDLPDiscoveryMetadata({
      url: 'https://example.com/video',
      medium: 'video',
      ytDLPEndpoint: endpoint,
      dispatcher: mockAgent,
    }),
    (err) => {
      assert.ok(err instanceof YTDLPAPIError)
      assert.equal(err.statusCode, 429)
      assert.equal(err.endpointType, 'discover')
      assert.equal(err.retryable, true)
      assert.equal(err.permanent, false)
      return true
    }
  )
})

test('YTDLPAPIError handles empty unified error responses', async () => {
  const { mockAgent, endpoint } = setupMockYTDLPAPI()
  const pool = mockAgent.get('https://ytdlp.example.test')

  pool.intercept({
    method: 'GET',
    path: '/unified?url=https%3A%2F%2Fexample.com%2Fempty-error&format=video',
  }).reply(500, '')

  await assert.rejects(
    getYTDLPMetadata({
      url: 'https://example.com/empty-error',
      medium: 'video',
      ytDLPEndpoint: endpoint,
      maxRetries: 0,
      dispatcher: mockAgent,
    }),
    (err) => {
      assert.ok(err instanceof YTDLPAPIError)
      assert.equal(err.statusCode, 500)
      assert.equal(err.description, 'Unknown yt-dlp-api error')
      assert.equal(err.endpointType, 'unified')
      assert.equal(err.retryable, true)
      return true
    }
  )
})

test('YTDLPAPIError handles non-JSON discover error responses', async () => {
  const { mockAgent, endpoint } = setupMockYTDLPAPI()
  const pool = mockAgent.get('https://ytdlp.example.test')

  pool.intercept({
    method: 'GET',
    path: '/discover?url=https%3A%2F%2Fexample.com%2Fhtml-error&format=audio',
  }).reply(503, '<html>Service Unavailable</html>')

  await assert.rejects(
    getYTDLPDiscoveryMetadata({
      url: 'https://example.com/html-error',
      medium: 'audio',
      ytDLPEndpoint: endpoint,
      dispatcher: mockAgent,
    }),
    (err) => {
      assert.ok(err instanceof YTDLPAPIError)
      assert.equal(err.statusCode, 503)
      assert.equal(err.description, '<html>Service Unavailable</html>')
      assert.equal(err.endpointType, 'discover')
      assert.equal(err.retryable, true)
      return true
    }
  )
})

/** @param {TestContext} t @param {RequestListener} handler */
async function localDiscoveryEndpoint (t, handler) {
  const server = createServer(handler)
  server.listen(0, '127.0.0.1')
  t.after(async () => {
    const closed = once(server, 'close')
    server.close()
    server.closeAllConnections()
    await closed
  })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  return `http://127.0.0.1:${address.port}`
}

for (const statusCode of [200, 503]) {
  test(`Following discovery caps streamed HTTP ${statusCode} bodies before parsing or caching`, { timeout: 5000 }, async t => {
    const endpoint = await localDiscoveryEndpoint(t, (_request, response) => {
      response.writeHead(statusCode, { 'content-type': 'application/json' })
      // No Content-Length or EOF: the byte cap must stop the stream while reading it.
      response.write(Buffer.alloc(1024 * 1024 + 1, 'x'))
    })
    await assert.rejects(getYTDLPDiscoveryMetadata({
      url: 'https://example.com/video',
      medium: 'video',
      ytDLPEndpoint: endpoint,
      fromFollowedSource: true,
      cache: { async get () {}, async set () { assert.fail('must not cache oversized metadata') } },
    }), /discovery response exceeds byte limit/)
  })
}

test('Following discovery aborts a streaming response at the application deadline', { timeout: 5000 }, async t => {
  const deadline = new AbortController()
  const timeout = new DOMException('resolver deadline expired', 'TimeoutError')
  const timeoutSignal = t.mock.method(AbortSignal, 'timeout', () => deadline.signal)
  let requests = 0
  const endpoint = await localDiscoveryEndpoint(t, (_request, response) => {
    requests++
    response.writeHead(200, { 'content-type': 'application/json' })
    response.write('{"title":', () => setImmediate().then(() => deadline.abort(timeout)))
  })
  await assert.rejects(getYTDLPDiscoveryMetadata({
    url: 'https://example.com/video',
    medium: 'video',
    ytDLPEndpoint: endpoint,
    fromFollowedSource: true,
    maxRetries: 3,
  }), timeout)
  assert.equal(requests, 1)
  assert.deepEqual(timeoutSignal.mock.calls.map(call => call.arguments), [[25_000]])
})

test('aborting a discovery job interrupts the retry wait and prevents another attempt', { timeout: 5000 }, async t => {
  const controller = new AbortController()
  const cancellation = new Error('job cancelled')
  let requests = 0
  const endpoint = await localDiscoveryEndpoint(t, (_request, response) => {
    requests++
    response.writeHead(503)
    response.end('temporarily unavailable', () => setTimeout(() => controller.abort(cancellation), 50))
  })
  await assert.rejects(getYTDLPDiscoveryMetadata({
    url: 'https://example.com/video',
    medium: 'video',
    ytDLPEndpoint: endpoint,
    fromFollowedSource: true,
    signal: controller.signal,
    maxRetries: 3,
    retryDelayMs: 10_000,
  }), cancellation)
  assert.equal(requests, 1)
})

test('isRetryableYTDLPStatus identifies temporary statuses', () => {
  assert.equal(isRetryableYTDLPStatus(408), true)
  assert.equal(isRetryableYTDLPStatus(429), true)
  assert.equal(isRetryableYTDLPStatus(500), true)
  assert.equal(isRetryableYTDLPStatus(404), false)
})
