import assert from 'node:assert/strict'
import { test } from 'node:test'
import { cachePrefix, pwaCacheLock, pwaOptInCache } from './globals/service-worker/service-worker-settings.js'

const origin = 'https://breadcrum.test'
const name = `${cachePrefix}-precache-test`

/** @typedef {Event & { work?: Promise<unknown>, response?: Promise<Response> }} WorkerEvent */

test('the PWA worker prepares an opted-in cache and serves only its static policy', async t => {
  const events = new EventTarget()
  /** @type {Map<string, Map<string, Response>>} */
  const stores = new Map([['unrelated', new Map()], [`${cachePrefix}-precache-old`, new Map()]])
  let loadError = false
  let offline = false
  let claimed = 0
  let skipped = 0
  const NativeRequest = Request
  const globals = {
    __BREADCRUM_SERVICE_WORKER_POLICY__: {
      version: 'test',
      offlineFallbackUrl: '/offline/',
      precacheEntries: [{ url: '/offline/' }, { url: '/bookmarks/add/' }, { url: '/app.js', integrity: 'sha256-test' }],
    },
    location: { origin },
    navigator: {
      locks: {
        request: (/** @type {string} */ lock, /** @type {() => Promise<unknown>} */ callback) => {
          assert.equal(lock, pwaCacheLock)
          return callback()
        }
      }
    },
    clients: { claim: async () => { claimed++ } },
    skipWaiting: async () => { skipped++ },
    addEventListener: events.addEventListener.bind(events),
    caches: {
      has: async (/** @type {string} */ cache) => stores.has(cache),
      keys: async () => [...stores.keys()],
      delete: async (/** @type {string} */ cache) => stores.delete(cache),
      match: async (/** @type {string} */ url, /** @type {{cacheName: string}} */ { cacheName }) =>
        stores.get(cacheName)?.get(new URL(url, origin).pathname)?.clone(),
      open: async (/** @type {string} */ cache) => {
        const entries = stores.get(cache) ?? new Map()
        stores.set(cache, entries)
        return {
          addAll: async (/** @type {Request[]} */ requests) => {
            if (loadError) throw new Error('precache request failed')
            for (const request of requests) {
              assert.equal(request.credentials, 'omit')
              assert.equal(request.redirect, 'error')
              const path = new URL(request.url).pathname
              if (path === '/app.js') assert.equal(request.integrity, 'sha256-test')
              entries.set(path, new Response(path))
            }
          }
        }
      },
    },
    Request: class extends NativeRequest {
      constructor (/** @type {string} */ url, /** @type {RequestInit} */ options) {
        super(new URL(url, origin), options)
      }
    },
    fetch: async () => {
      if (offline) throw new TypeError('offline')
      return new Response('network')
    },
  }
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous)
      else Reflect.deleteProperty(globalThis, key)
    })
  }
  await import('./service-worker.js')

  /** @param {string} type @param {object} [fields] */
  function dispatch (type, fields = {}) {
    const event = /** @type {WorkerEvent} */ (new Event(type))
    Object.assign(event, fields, {
      waitUntil (/** @type {Promise<unknown>} */ work) { event.work = work },
      respondWith (/** @type {Promise<Response>} */ response) { event.response = response },
    })
    events.dispatchEvent(event)
    return event
  }

  /** @param {string} path @param {RequestInit} [options] */
  function responseFor (path, options = {}) {
    return dispatch('fetch', {
      request: { url: new URL(path, origin).href, method: 'GET', headers: new Headers(), mode: 'navigate', ...options },
    }).response
  }

  await assert.rejects(dispatch('install').work ?? assert.fail('install must register work'), /not enabled/)
  assert.equal(stores.has(name), false)
  stores.set(pwaOptInCache, new Map())
  loadError = true
  await assert.rejects(dispatch('install').work ?? assert.fail('install must register work'), /precache request failed/)
  assert.equal(stores.has(name), false)
  await dispatch('message', {
    data: { type: 'SKIP_WAITING' },
    ports: [{ postMessage: (/** @type {boolean} */ ready) => assert.equal(ready, false) }],
  }).work
  assert.equal(skipped, 0)
  loadError = false
  await dispatch('install').work
  await dispatch('activate').work
  assert.equal(claimed, 1)
  assert.deepEqual([...stores.keys()], ['unrelated', pwaOptInCache, name])
  assert.equal(await (await responseFor('/missing/'))?.text(), 'network')

  offline = true
  for (const url of ['/bookmarks/add?jump=close&utm_medium=pwa', '/bookmarks/add/index.html?fbclid=abc']) {
    assert.equal(await (await responseFor(url))?.text(), '/bookmarks/add/')
  }
  assert.equal(await (await responseFor('/missing/'))?.text(), '/offline/')
  assert.equal(await (await responseFor('/app.js', { mode: 'cors' }))?.text(), '/app.js')
  assert.equal(responseFor('/missing.js', { mode: 'cors' }), undefined)
  for (const path of ['/api', '/api/user', '/admin', '/admin/users/', '/service-worker.js', '/?reset-sw', 'https://elsewhere.test/']) {
    assert.equal(responseFor(path), undefined, path)
  }
  assert.equal(responseFor('/bookmarks/add/', { method: 'POST' }), undefined)
  assert.equal(responseFor('/app.js', { headers: new Headers({ range: 'bytes=0-5' }) }), undefined)

  stores.delete(name)
  await assert.rejects(responseFor('/bookmarks/add/') ?? assert.fail('navigation must be handled'), /offline/)
  await dispatch('message', { data: { type: 'ENSURE_PRECACHE' } }).work
  await dispatch('message', {
    data: { type: 'SKIP_WAITING' },
    ports: [{ postMessage: (/** @type {boolean} */ ready) => assert.equal(ready, true) }],
  }).work
  assert.equal(skipped, 1)
  assert.equal(await (await responseFor('/bookmarks/add/'))?.text(), '/bookmarks/add/')
})
