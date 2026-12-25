export const cachePrefix = 'breadcrum-static-pwa'
export const pwaCacheLock = `${cachePrefix}:cache`
export const pwaRegistrationLock = `${cachePrefix}:registration`
export const pwaOptInCache = `${cachePrefix}-opt-in`
export const maxPrecacheBytes = 2 * 1024 * 1024
export const offlineFallbackUrl = '/offline/'
export const serviceWorkerPolicyDefineName = '__BREADCRUM_SERVICE_WORKER_POLICY__'
export const serviceWorkerScope = '/'
export const serviceWorkerUrl = '/service-worker.js'

/** @param {string} name */
export function isPwaCache (name) {
  return name.startsWith(`${cachePrefix}-precache-`) || name.startsWith('breadcrum-app-shell-')
}

/**
 * @typedef {{ offline?: boolean, precache?: boolean }} BreadcrumPwaManifestVars
 * @typedef {{ offlineFallbackUrl: string }} BreadcrumPwaPolicy
 * @typedef {{ integrity?: string, url: string }} BreadcrumPrecacheEntry
 * @typedef {{ offlineFallbackUrl: string, precacheEntries: BreadcrumPrecacheEntry[], version: string }} BreadcrumServiceWorkerPolicy
 */

/** @typedef {'default' | 'enabled' | 'disabled'} PwaPreference */

/** @param {unknown} value @returns {PwaPreference} */
export function normalizePwaPreference (value) {
  return value === 'enabled' || value === 'disabled' ? value : 'default'
}
