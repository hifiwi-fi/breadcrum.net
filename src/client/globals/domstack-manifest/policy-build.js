/**
 * @import { DomstackManifestBuiltHookContext, DomstackManifestEntry } from '@domstack/static/types.js'
 * @import { BreadcrumPwaManifestVars, BreadcrumPwaPolicy, BreadcrumServiceWorkerPolicy } from '../service-worker/service-worker-settings.js'
 */
import { maxPrecacheBytes, offlineFallbackUrl, serviceWorkerPolicyDefineName } from '../service-worker/service-worker-settings.js'

/** @param {DomstackManifestBuiltHookContext<BreadcrumPwaPolicy, BreadcrumPwaManifestVars>} context */
export function emitServiceWorkerPolicy ({ manifest, defineServiceWorkerConstant }) {
  const fallback = manifest.policy?.offlineFallbackUrl ?? offlineFallbackUrl
  const precacheEntries = manifest.entries.filter(shouldPrecache).map(({ url, integrity }) => ({
    url,
    ...(integrity ? { integrity } : {}),
  }))
  if (!precacheEntries.some(entry => entry.url === fallback)) {
    throw new Error(`Offline fallback is missing from the precache: ${fallback}`)
  }
  /** @satisfies {BreadcrumServiceWorkerPolicy} */
  const policy = { version: manifest.version, precacheEntries, offlineFallbackUrl: fallback }
  defineServiceWorkerConstant(serviceWorkerPolicyDefineName, policy)
}

/** @param {DomstackManifestEntry<BreadcrumPwaManifestVars>} entry */
function shouldPrecache (entry) {
  return entry.static === true && entry.revision &&
    (entry.bytes ?? 0) <= maxPrecacheBytes &&
    entry.manifestVars?.precache !== false && entry.manifestVars?.offline !== false
}
