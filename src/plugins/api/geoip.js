/**
 * @import { FastifyBaseLogger, FastifyPluginAsync } from 'fastify'
 * @import { City, ReaderModel } from '@maxmind/geoip2-node'
 * @import { GeoipRelease, GeoipStorage } from '#resources/geoip/storage.js'
 */
import fp from 'fastify-plugin'
import { Reader, AddressNotFoundError, ValueError } from '@maxmind/geoip2-node'
import { createHash } from 'node:crypto'
import { createReadStream, unwatchFile, watchFile } from 'node:fs'
import { mkdir, mkdtemp, rename, rm, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { createGeoipStorage } from '#resources/geoip/storage.js'

const geoipFilename = 'GeoLite2-City.mmdb'
const geoipStartupTimeoutMs = 16_000

/** @typedef {Pick<GeoipStorage, 'getCurrentManifest' | 'downloadRelease'>} GeoipReadStorage */

class GeoipBootstrapTimeoutError extends Error {}

/**
 * @typedef {object} GeoIpRegion
 * @property {string | null} country_iso
 * @property {string | null} country_name
 * @property {string | null} flag_emoji
 * @property {string | null} region_iso
 * @property {string | null} region_name
 * @property {string | null} city_name
 * @property {string | null} time_zone
 */

/**
 * @typedef {object} GeoIpLookup
 * @property {(ip: string) => GeoIpRegion | null} lookup
 */

/**
 * @param {City} response
 * @returns {GeoIpRegion}
 */
function mapCityResponse (response) {
  const region = response.subdivisions?.[0] ?? null
  const countryIso = response.country?.isoCode ?? null
  return {
    country_iso: countryIso,
    country_name: response.country?.names?.en ?? null,
    flag_emoji: countryIsoToFlagEmoji(countryIso),
    region_iso: region?.isoCode ?? null,
    region_name: region?.names?.en ?? null,
    city_name: response.city?.names?.en ?? null,
    time_zone: response.location?.timeZone ?? null,
  }
}

/**
 * @param {string | null} countryIso
 * @returns {string | null}
 */
export function countryIsoToFlagEmoji (countryIso) {
  if (!countryIso) return null
  const upper = countryIso.toUpperCase()
  if (!/^[A-Z]{2}$/.test(upper)) return null
  const indicatorOffset = 0x1F1E6 - 0x41
  const codePoints = [
    upper.charCodeAt(0) + indicatorOffset,
    upper.charCodeAt(1) + indicatorOffset,
  ]
  return String.fromCodePoint(...codePoints)
}

/**
 * @template T
 * @param {(signal: AbortSignal) => Promise<T>} work
 * @param {number} [timeoutMs]
 * @returns {Promise<T>}
 */
export async function withGeoipStartupTimeout (work, timeoutMs = geoipStartupTimeoutMs) {
  const controller = new AbortController()
  /** @type {PromiseWithResolvers<never>} */
  const timeout = Promise.withResolvers()
  const timer = setTimeout(() => {
    const error = new GeoipBootstrapTimeoutError(`GeoIP bootstrap timed out after ${timeoutMs}ms.`)
    controller.abort(error)
    timeout.reject(error)
  }, timeoutMs)

  try {
    return await Promise.race([work(controller.signal), timeout.promise])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * @param {string} path
 * @param {AbortSignal} signal
 */
async function hashFile (path, signal) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path, { signal })) {
    hash.update(chunk)
  }
  return hash.digest('hex')
}

/** @param {string} path */
async function openCityReader (path) {
  const reader = await Reader.open(path, { cache: { max: 10000 } })
  try {
    // city() checks the database edition before looking up the address.
    reader.city('0.0.0.0')
  } catch (err) {
    if (!(err instanceof AddressNotFoundError)) throw err
  }
  return reader
}

/**
 * @param {string} path
 * @param {GeoipRelease[]} releases
 * @param {AbortSignal} signal
 * @returns {Promise<{ release: GeoipRelease | undefined } | null>}
 */
async function inspectCache (path, releases, signal) {
  try {
    const file = await stat(path)
    if (!file.isFile()) return null
    const matches = releases.filter(release => release.size === file.size)
    const sha256 = matches.length ? await hashFile(path, signal) : undefined
    await openCityReader(path)
    signal.throwIfAborted()
    return { release: matches.find(release => release.sha256 === sha256) }
  } catch {
    signal.throwIfAborted()
    return null
  }
}

/**
 * @param {GeoipReadStorage} storage
 * @param {GeoipRelease} release
 * @param {string} dataDir
 * @param {Pick<FastifyBaseLogger, 'warn'>} log
 * @param {AbortSignal} signal
 */
async function stageRelease (storage, release, dataDir, log, signal) {
  signal.throwIfAborted()
  let dir
  let staged = false
  let stage = 'staging-directory'
  try {
    await mkdir(dataDir, { recursive: true })
    signal.throwIfAborted()
    dir = await mkdtemp(join(dataDir, '.geoip-'))
    signal.throwIfAborted()
    const file = join(dir, geoipFilename)
    stage = 'download'
    await storage.downloadRelease(release, file, signal)
    signal.throwIfAborted()
    stage = 'size-check'
    const downloaded = await stat(file)
    if (!downloaded.isFile() || downloaded.size !== release.size) throw new Error('GeoIP database size mismatch')
    stage = 'checksum-check'
    if (await hashFile(file, signal) !== release.sha256) throw new Error('GeoIP database SHA256 mismatch')
    stage = 'city-database-check'
    await openCityReader(file)
    signal.throwIfAborted()
    staged = true
    return { dir, file }
  } catch {
    signal.throwIfAborted()
    // SDK errors may embed request headers or service response bodies.
    log.warn({ stage }, 'GeoIP release could not be staged')
  } finally {
    if (dir && !staged) await rm(dir, { recursive: true, force: true })
  }
}

/**
 * @param {object} options
 * @param {GeoipReadStorage} options.storage
 * @param {string} options.path
 * @param {Pick<FastifyBaseLogger, 'warn'>} options.log
 * @param {number} [options.timeoutMs]
 */
export async function bootstrapGeoip ({ storage, path, log, timeoutMs = geoipStartupTimeoutMs }) {
  const deadline = performance.now() + timeoutMs
  const staging = await withGeoipStartupTimeout(async signal => {
    const manifest = await storage.getCurrentManifest(signal)
    signal.throwIfAborted()
    if (!manifest) return

    const previous = manifest.previousReleases.toSorted((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt))
    const cache = await inspectCache(path, [manifest, ...previous], signal)
    if (cache?.release === manifest) return

    // The current pointer may be an intentional rollback. A fallback must not
    // replace a usable cache unless the manifest establishes that it is newer.
    const releases = [manifest, ...previous.filter(release => !cache || (
      cache.release && Date.parse(release.publishedAt) > Date.parse(cache.release.publishedAt)
    ))]
    const dataDir = dirname(path)
    for (const [index, release] of releases.entries()) {
      const remaining = releases.length - index
      if (remaining === 1) return stageRelease(storage, release, dataDir, log, signal)

      // A healthy current release gets most of the budget regardless of history length.
      const share = index === 0 ? 2 / 3 : 1 / remaining
      const attemptMs = Math.max(1, Math.floor((deadline - performance.now()) * share))
      try {
        const staged = await withGeoipStartupTimeout(
          attempt => stageRelease(storage, release, dataDir, log, AbortSignal.any([signal, attempt])),
          attemptMs
        )
        if (staged) return staged
      } catch (err) {
        signal.throwIfAborted()
        if (!(err instanceof GeoipBootstrapTimeoutError)) throw err
        log.warn({ stage: 'attempt-timeout' }, 'GeoIP release could not be staged')
      }
    }
  }, timeoutMs)

  if (!staging) return
  // Commit only after the timed phase has finished successfully. A late
  // download can only write into its private staging directory.
  try {
    await rename(staging.file, path)
  } finally {
    await rm(staging.dir, { recursive: true, force: true })
  }
}

export { geoipEnvSchema, geoipStorageEnvSchema } from './geoip.env-schema.js'

/** @type {FastifyPluginAsync<{ inspection?: boolean }>} */
async function geoipPlugin (fastify, { inspection }) {
  const {
    GEOIP_BOOTSTRAP_ENABLED,
    GEOIP_DATA_DIR,
    GEOIP_STORAGE_DRIVER,
    GEOIP_STORAGE_PREFIX,
    GEOIP_STORE_DIR,
    GEOIP_B2_BUCKET,
    GEOIP_B2_ENDPOINT,
    GEOIP_B2_REGION,
    GEOIP_B2_READ_ACCESS_KEY_ID,
    GEOIP_B2_READ_SECRET_ACCESS_KEY,
  } = fastify.config
  const path = join(GEOIP_DATA_DIR, geoipFilename)

  const bootstrapEnabled = GEOIP_BOOTSTRAP_ENABLED && !inspection
  const missingReadCredentials = GEOIP_STORAGE_DRIVER === 'b2' && (!GEOIP_B2_READ_ACCESS_KEY_ID || !GEOIP_B2_READ_SECRET_ACCESS_KEY)
  if (bootstrapEnabled && missingReadCredentials) {
    fastify.log.warn('GeoIP B2 bootstrap requires API read credentials; using existing data if present')
  } else if (bootstrapEnabled) {
    let stage = 'storage-configuration'
    try {
      const storage = createGeoipStorage({
        GEOIP_STORAGE_DRIVER,
        GEOIP_STORAGE_PREFIX,
        GEOIP_STORE_DIR,
        GEOIP_B2_BUCKET,
        GEOIP_B2_ENDPOINT,
        GEOIP_B2_REGION,
        GEOIP_B2_ACCESS_KEY_ID: GEOIP_B2_READ_ACCESS_KEY_ID,
        GEOIP_B2_SECRET_ACCESS_KEY: GEOIP_B2_READ_SECRET_ACCESS_KEY,
      })
      stage = 'bootstrap'
      await bootstrapGeoip({ storage, path, log: fastify.log })
    } catch (err) {
      fastify.log.warn({ stage, timedOut: err instanceof GeoipBootstrapTimeoutError }, 'GeoIP bootstrap failed; using existing data if present')
    }
  }

  /** @type {ReaderModel | undefined} */
  let reader

  // Keep the last good reader if an external replacement fails validation.
  let generation = 0
  async function reload () {
    const started = ++generation
    try {
      const next = await openCityReader(path)
      if (started === generation) reader = next
    } catch {
      if (started === generation) {
        fastify.log.warn(reader
          ? 'GeoIP replacement is not a usable City database; keeping existing data'
          : 'GeoIP City database unavailable; skipping GeoIP lookups')
      }
    }
  }
  const watcherLifetime = new AbortController()
  watchFile(path, { persistent: false }, reload)
  watcherLifetime.signal.addEventListener('abort', () => {
    generation++
    unwatchFile(path, reload)
  }, { once: true })
  fastify.addHook('onClose', async () => watcherLifetime.abort())

  /** @type {GeoIpLookup} */
  const geoip = {
    lookup (ip) {
      if (!reader || !ip) return null
      try {
        const response = reader.city(ip)
        return mapCityResponse(response)
      } catch (err) {
        if (err instanceof AddressNotFoundError || err instanceof ValueError) {
          return null
        }

        fastify.log.debug('GeoIP lookup failed')
        return null
      }
    },
  }

  fastify.decorate('geoip', { getter: () => reader ? geoip : undefined })
  await reload()
}

export default fp(geoipPlugin, {
  name: 'geoip',
  dependencies: ['env'],
})
