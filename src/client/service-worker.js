/// <reference lib="webworker" />
/* global __BREADCRUM_SERVICE_WORKER_POLICY__:readonly */

/** @import { BreadcrumPrecacheEntry } from './globals/service-worker/service-worker-settings.js' */
import { cachePrefix, isPwaCache } from './globals/service-worker/service-worker-settings.js'

const worker = /** @type {ServiceWorkerGlobalScope} */ (/** @type {unknown} */ (globalThis))
const policy = typeof __BREADCRUM_SERVICE_WORKER_POLICY__ === 'undefined'
  ? undefined
  : __BREADCRUM_SERVICE_WORKER_POLICY__

if (policy) {
  const precacheName = `${cachePrefix}-precache-${policy.version}`

  worker.addEventListener('install', event => {
    event.waitUntil(precache(policy.precacheEntries, precacheName))
  })

  worker.addEventListener('activate', event => {
    event.waitUntil(activatePrecache(precacheName))
  })

  worker.addEventListener('fetch', event => {
    if (!shouldHandleRequest(event.request)) return

    event.respondWith(handleFetch(event.request, policy.offlineFallbackUrl, precacheName))
  })

  worker.addEventListener('message', event => {
    if (event.data?.type === 'SKIP_WAITING') {
      event.waitUntil(worker.skipWaiting())
      return
    }

    if (event.data?.type === 'RESET_SERVICE_WORKER') {
      event.waitUntil(resetServiceWorker())
    }
  })
} else {
  worker.addEventListener('install', () => {
    worker.skipWaiting()
  })

  worker.addEventListener('activate', event => {
    event.waitUntil(resetServiceWorker().then(() => worker.registration.unregister()))
  })
}

/** @param {BreadcrumPrecacheEntry[]} entries @param {string} cacheName */
async function precache (entries, cacheName) {
  const cache = await caches.open(cacheName)
  await cache.addAll(entries.map(toRequest))
}

/** @param {string} currentCacheName */
async function activatePrecache (currentCacheName) {
  const cacheNames = await caches.keys()
  await Promise.all(
    cacheNames
      .filter(name => isPwaCache(name))
      .filter(name => name !== currentCacheName)
      .map(name => caches.delete(name))
  )
  await worker.clients.claim()
}

/** @param {Request} request @param {string} offlineFallbackUrl @param {string} cacheName */
async function handleFetch (request, offlineFallbackUrl, cacheName) {
  const cachedResponse = await matchPrecache(cacheName, request)

  if (cachedResponse) return cachedResponse

  try {
    return await fetch(request)
  } catch (err) {
    if (request.mode === 'navigate') {
      const fallbackResponse = await caches.match(offlineFallbackUrl, { cacheName })
      if (fallbackResponse) return fallbackResponse

      return new Response('<!doctype html><title>Offline</title><h1>Offline</h1><p>This page is not available offline.</p>', {
        headers: { 'content-type': 'text/html; charset=utf-8' },
        status: 503,
        statusText: 'Service Unavailable',
      })
    }

    throw err
  }
}

/** @param {string} cacheName @param {Request} request */
async function matchPrecache (cacheName, request) {
  for (const url of possibleCacheUrls(request)) {
    const response = await caches.match(url, { cacheName })
    if (response) return response
  }

  return undefined
}

/** @param {Request} request */
function possibleCacheUrls (request) {
  const url = new URL(request.url)
  removeIgnoredSearchParams(url)

  const urls = [url.pathname + url.search]

  if (request.mode === 'navigate') {
    if (url.pathname.endsWith('/index.html')) urls.push(url.pathname.slice(0, -'index.html'.length) + url.search)
    if (!url.pathname.endsWith('/')) urls.push(`${url.pathname}/${url.search}`)
    if (url.pathname.endsWith('/')) urls.push(`${url.pathname}index.html${url.search}`)
  }

  return urls
}

/** @param {URL} url */
function removeIgnoredSearchParams (url) {
  for (const key of [...url.searchParams.keys()]) {
    if (key === 'fbclid' || key.startsWith('utm_')) {
      url.searchParams.delete(key)
    }
  }
}

/** @param {Request} request */
function shouldHandleRequest (request) {
  const url = new URL(request.url)
  if (request.method !== 'GET' || request.headers.has('range')) return false
  if (url.origin !== worker.location.origin) return false
  if (isNetworkOnlyPath(url.pathname)) return false
  return true
}

/** @param {string} pathname */
function isNetworkOnlyPath (pathname) {
  return pathname === '/api' ||
    pathname.startsWith('/api/') ||
    pathname === '/admin' ||
    pathname.startsWith('/admin/')
}

async function resetServiceWorker () {
  const cacheNames = await caches.keys()
  await Promise.all(
    cacheNames
      .filter(name => isPwaCache(name))
      .map(name => caches.delete(name))
  )
}

/** @param {BreadcrumPrecacheEntry} entry */
function toRequest (entry) {
  return new Request(entry.url, {
    cache: 'reload',
    credentials: 'omit',
    redirect: 'error',
    ...(entry.integrity ? { integrity: entry.integrity } : {}),
  })
}
