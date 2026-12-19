import { parseArgs } from 'node:util'
import { loadConfig } from '#config/config.js'
import { refreshGeoip, GeoipValidationError } from '#resources/geoip/refresh.js'
import { createGeoipRefreshConfig } from '#workers/geoip/index.js'

const { values } = parseArgs({ options: { b2: { type: 'boolean' }, repair: { type: 'boolean' } } })
const driver = values.b2 ? 'b2' : 'local'
let options
try {
  const config = loadConfig('worker', { envData: { GEOIP_STORAGE_DRIVER: driver } })
  options = createGeoipRefreshConfig(config)
} catch {
  console.error(`Invalid GeoIP refresh configuration for ${driver}; check MaxMind and storage settings.`)
  process.exitCode = 1
}
if (options) {
  try {
    const outcome = await refreshGeoip({ ...options, repair: values.repair, signal: AbortSignal.timeout(300_000) })
    console.log(`GeoIP refresh (${driver}): ${outcome}`)
  } catch (err) {
    const outcome = err instanceof GeoipValidationError ? 'validation failed' : 'failed'
    console.error(`GeoIP refresh (${driver}): ${outcome}`)
    process.exitCode = 1
  }
}
