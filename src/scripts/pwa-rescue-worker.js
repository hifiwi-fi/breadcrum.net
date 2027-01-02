/// <reference lib="webworker" />

// Standalone classic worker for emergency replacement at /service-worker.js.
// Do not add imports or a fetch handler: this file is served without bundling.
const worker = /** @type {ServiceWorkerGlobalScope} */ (/** @type {unknown} */ (globalThis))

worker.addEventListener('install', event => {
  event.waitUntil(worker.skipWaiting())
})

worker.addEventListener('activate', event => {
  event.waitUntil((async () => {
    await worker.clients.claim()
    if (worker.navigator.locks) await worker.navigator.locks.request('breadcrum-static-pwa:cache', clearCaches)
    else await clearCaches()
  })())
})

async function clearCaches () {
  await worker.caches.delete('breadcrum-static-pwa-opt-in')
  const names = await worker.caches.keys()
  await Promise.all(names
    .filter(name => name.startsWith('breadcrum-static-pwa-precache-') || name.startsWith('breadcrum-app-shell-'))
    .map(name => worker.caches.delete(name)))
}
