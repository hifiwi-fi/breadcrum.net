/**
 * @import { DomstackManifestOptions } from '@domstack/static/types.js'
 * @import { BreadcrumPwaManifestVars, BreadcrumPwaPolicy } from '../service-worker/service-worker-settings.js'
 */
import { offlineFallbackUrl } from '../service-worker/service-worker-settings.js'
import { shouldIncludePwaOutput } from './pwa-cache-policy.js'
import { emitServiceWorkerPolicy } from './policy-build.js'

/** @satisfies {DomstackManifestOptions<BreadcrumPwaPolicy, BreadcrumPwaManifestVars>} */
export default {
  manifestVars: ['offline', 'precache'],
  policy: { offlineFallbackUrl },
  hooks: { manifestBuilt: [emitServiceWorkerPolicy] },
  includeEntry: shouldIncludePwaOutput,
}
