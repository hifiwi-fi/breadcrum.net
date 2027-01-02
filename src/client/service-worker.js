/// <reference lib="webworker" />
/* global __BREADCRUM_SERVICE_WORKER_POLICY__:readonly */

/** @import { BreadcrumPrecacheEntry } from './globals/service-worker/service-worker-settings.js' */
import { cachePrefix, isPwaCache, pwaCacheLock, pwaOptInCache } from './globals/service-worker/service-worker-settings.js'

const worker = /** @type {ServiceWorkerGlobalScope} */ (/** @type {unknown} */ (globalThis))
const policy = typeof __BREADCRUM_SERVICE_WORKER_POLICY__ === 'undefined'
  ? undefined
  : __BREADCRUM_SERVICE_WORKER_POLICY__

if (policy) {
  const precacheName = `${cachePrefix}-precache-${policy.version}`
  const precachedUrls = new Set(policy.precacheEntries.map(entry => entry.url))

  worker.addEventListener('install', event => {
    event.waitUntil(navigator.locks.request(pwaCacheLock, async () => {
      if (!await caches.has(pwaOptInCache)) throw new Error('Offline PWA is not enabled')
      await precache(policy.precacheEntries, precacheName)
    }))
  })

  worker.addEventListener('activate', event => {
    event.waitUntil(navigator.locks.request(pwaCacheLock, async () => {
      if (await preparePrecache(policy.precacheEntries, precacheName, policy.offlineFallbackUrl)) {
        await activatePrecache(precacheName)
      }
    }))
  })

  worker.addEventListener('fetch', event => {
    const { request } = event
    const url = new URL(request.url)
    if (!shouldHandleRequest(request, url)) return

    const cacheUrls = possibleCacheUrls(url, request.mode === 'navigate').filter(path => precachedUrls.has(path))
    if (cacheUrls.length === 0 && request.mode !== 'navigate') return

    event.respondWith(handleFetch(request, cacheUrls, policy.offlineFallbackUrl, precacheName))
  })

  worker.addEventListener('message', event => {
    const prepare = () => navigator.locks.request(pwaCacheLock, () =>
      preparePrecache(policy.precacheEntries, precacheName, policy.offlineFallbackUrl))
    if (event.data?.type === 'SKIP_WAITING') {
      event.waitUntil((async () => {
        try {
          const ready = await prepare()
          if (ready) await worker.skipWaiting()
          event.ports[0]?.postMessage(ready)
        } catch (err) {
          console.error('Could not prepare the updated PWA cache:', err)
          event.ports[0]?.postMessage(false)
        }
      })())
    }
    // A controlled tab can re-register this worker without a new install.
    if (event.data?.type === 'ENSURE_PRECACHE') event.waitUntil(prepare())
  })
} else {
  worker.addEventListener('install', event => {
    event.waitUntil(worker.skipWaiting())
  })

  worker.addEventListener('activate', event => {
    event.waitUntil((async () => {
      if (navigator.locks) await navigator.locks.request(pwaCacheLock, resetServiceWorker)
      else await resetServiceWorker()
      await worker.registration.unregister()
    })())
  })
}

/** @param {BreadcrumPrecacheEntry[]} entries @param {string} cacheName */
async function precache (entries, cacheName) {
  const existed = await caches.has(cacheName)
  const cache = await caches.open(cacheName)
  try {
    const signal = AbortSignal.timeout(30_000)
    await cache.addAll(entries.map(entry => toRequest(entry, signal)))
  } catch (err) {
    // The cache might be shared with the active worker if only worker code changed.
    if (!existed) await caches.delete(cacheName)
    throw err
  }
}

/**
 * Called under the cache lock. The fallback is a completion check for the atomic addAll().
 * @param {BreadcrumPrecacheEntry[]} entries
 * @param {string} cacheName
 * @param {string} offlineFallbackUrl
 */
async function preparePrecache (entries, cacheName, offlineFallbackUrl) {
  if (!await caches.has(pwaOptInCache)) return false
  if (!await caches.match(offlineFallbackUrl, { cacheName })) await precache(entries, cacheName)
  return true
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

/** @param {Request} request @param {string[]} cacheUrls @param {string} offlineFallbackUrl @param {string} cacheName */
async function handleFetch (request, cacheUrls, offlineFallbackUrl, cacheName) {
  const cachedResponse = await matchPrecache(cacheName, cacheUrls)

  if (cachedResponse) return cachedResponse

  try {
    return await fetch(request)
  } catch (err) {
    if (request.mode === 'navigate') {
      const fallbackResponse = await matchPrecache(cacheName, [offlineFallbackUrl])
      if (fallbackResponse) return fallbackResponse
    }

    throw err
  }
}

/** @param {string} cacheName @param {string[]} urls */
async function matchPrecache (cacheName, urls) {
  try {
    for (const url of urls) {
      const response = await caches.match(url, { cacheName })
      if (response) return response
    }
  } catch (err) {
    console.warn('Failed to read the static PWA cache:', err)
  }
  return undefined
}

/** @param {URL} url @param {boolean} navigation */
function possibleCacheUrls (url, navigation) {
  if (navigation) removeIgnoredSearchParams(url)

  const { pathname, search } = url
  if (!navigation) return [pathname + search]

  const paths = [pathname]
  if (pathname.endsWith('/index.html')) paths.push(pathname.slice(0, -'index.html'.length))
  else if (pathname.endsWith('/')) paths.push(`${pathname}index.html`)
  else paths.push(`${pathname}/`)

  // Only manifest-listed pages can be matched. The browser retains the original URL.
  const urls = search ? [...paths.map(path => path + search), ...paths] : paths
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

/** @param {Request} request @param {URL} url */
function shouldHandleRequest (request, url) {
  if (request.method !== 'GET' || request.headers.has('range')) return false
  if (url.origin !== worker.location.origin) return false
  if (url.pathname === '/service-worker.js' || url.searchParams.has('reset-sw')) return false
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
  await caches.delete(pwaOptInCache)
  const cacheNames = await caches.keys()
  await Promise.all(
    cacheNames
      .filter(name => isPwaCache(name))
      .map(name => caches.delete(name))
  )
}

/** @param {BreadcrumPrecacheEntry} entry @param {AbortSignal} signal */
function toRequest (entry, signal) {
  return new Request(entry.url, {
    cache: 'reload',
    credentials: 'omit',
    redirect: 'error',
    signal,
    ...(entry.integrity ? { integrity: entry.integrity } : {}),
  })
}
