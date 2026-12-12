/// <reference lib="dom" />

import { signal } from '@preact/signals'
import { readPwaPreference, pwaPreference } from './pwa-preference.js'
import {
  isPwaCache,
  pwaCacheLock,
  pwaOptInCache,
  pwaRegistrationLock,
  serviceWorkerScope,
  serviceWorkerUrl,
} from './service-worker/service-worker-settings.js'

const manifestEnabled = process.env['DOMSTACK_MANIFEST_ENABLED'] === 'true'
const updateCheckInterval = 5 * 60 * 1000
const updateAvailable = signal(false)
export const pwaUpdateAvailable = /** @type {Readonly<typeof updateAvailable>} */ (updateAvailable)

/** @type {ServiceWorkerRegistration | undefined} */
let registration
/** @type {ServiceWorker | null | undefined} */
let dismissedWorker
/** @type {ServiceWorker | null | undefined} */
let acceptedWorker
let lastUpdateCheck = 0
let requestedEnabled = false

/** Register the service worker and wire the browser-side PWA lifecycle. */
export async function initializePwa () {
  if (!('serviceWorker' in navigator) || !navigator.locks) return

  const url = new URL(window.location.href)
  const resetRequested = url.searchParams.has('reset-sw')
  if (resetRequested || !manifestEnabled) {
    await navigator.locks.request(pwaRegistrationLock, resetPwaState)
    if (resetRequested) {
      url.searchParams.delete('reset-sw')
      window.location.replace(url.toString())
    }
    return
  }

  pwaPreference.subscribe(value => {
    requestedEnabled = value === 'enabled'
    syncPwa()
  })

  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (requestedEnabled && acceptedWorker && navigator.serviceWorker.controller === acceptedWorker) {
      acceptedWorker = null
      window.location.reload()
      return
    }
    if (registration?.waiting !== acceptedWorker) acceptedWorker = null
    refreshUpdateNotice()
  })
  refreshUpdateNotice()

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') checkForUpdates()
  })
  window.addEventListener('online', () => {
    if (!requestedEnabled) return
    registration?.active?.postMessage({ type: 'ENSURE_PRECACHE' })
    checkForUpdates({ force: true })
  })
}

function syncPwa () {
  return navigator.locks.request(pwaRegistrationLock, async () => {
    // Another tab may have changed the preference while this tab waited.
    if (readPwaPreference() !== 'enabled') {
      registration = undefined
      dismissedWorker = acceptedWorker = null
      lastUpdateCheck = 0
      refreshUpdateNotice()
      await resetPwaState()
      return
    }

    // The worker can read this opt-in marker, but cannot read localStorage.
    await navigator.locks.request(pwaCacheLock, async () => {
      await caches.open(pwaOptInCache)
    })
    const activeRegistration = await navigator.serviceWorker.register(serviceWorkerUrl, {
      scope: serviceWorkerScope,
      updateViaCache: 'none',
    })
    registration = activeRegistration
    if (requestedEnabled && navigator.onLine) activeRegistration.active?.postMessage({ type: 'ENSURE_PRECACHE' })
    observeInstallingWorker(activeRegistration.installing)
    activeRegistration.addEventListener('updatefound', () => observeInstallingWorker(activeRegistration.installing))
    refreshUpdateNotice()
    checkForUpdates()
  }).catch(err => {
    console.error('Failed to apply the offline PWA setting:', err)
  })
}

/** @param {ServiceWorker | null | undefined} worker */
function observeInstallingWorker (worker) {
  worker?.addEventListener('statechange', refreshUpdateNotice)
}

function refreshUpdateNotice () {
  const waiting = registration?.waiting
  updateAvailable.value = Boolean(requestedEnabled && navigator.serviceWorker.controller && waiting && waiting !== dismissedWorker)
}

/** @param {{ force?: boolean }} [options] */
async function checkForUpdates ({ force = false } = {}) {
  if (!requestedEnabled || !registration || !navigator.onLine) return
  const now = Date.now()
  if (!force && now - lastUpdateCheck < updateCheckInterval) return
  lastUpdateCheck = now

  try {
    await registration.update()
    refreshUpdateNotice()
  } catch (err) {
    console.error('Service worker update check failed:', err)
  }
}

/** Apply a waiting worker only after the user accepts the update. */
export function applyPwaUpdate () {
  const waiting = registration?.waiting
  if (!requestedEnabled || !waiting || waiting === acceptedWorker) return

  try {
    waiting.postMessage({ type: 'SKIP_WAITING' })
    acceptedWorker = waiting
  } catch (err) {
    console.error('Service worker update apply failed:', err)
  }
}

export function dismissPwaUpdate () {
  dismissedWorker = registration?.waiting
  refreshUpdateNotice()
}

/** Unregister the root worker and remove only Breadcrum's caches. */
async function resetPwaState () {
  const registration = await navigator.serviceWorker.getRegistration(serviceWorkerScope)
  if (registration?.scope === new URL(serviceWorkerScope, window.location.href).href) {
    await registration.unregister()
  }

  await navigator.locks.request(pwaCacheLock, async () => {
    await caches.delete(pwaOptInCache)
    const cacheNames = await caches.keys()
    await Promise.all(cacheNames.filter(isPwaCache).map(cacheName => caches.delete(cacheName)))
  })
}
