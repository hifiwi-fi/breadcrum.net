/** @import { Dispatcher } from 'undici' */
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { constants as fsConstants, createReadStream, createWriteStream } from 'node:fs'
import { access, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import { request } from 'undici'

const execFileAsync = promisify(execFile)

/** @typedef {{ etag?: string | undefined, lastModified?: string | undefined }} MaxMindValidators */

/**
 * @typedef {object} MaxMindDownloadOptions
 * @property {string} accountId
 * @property {string} licenseKey
 * @property {string} editionId
 * @property {string} tempDir - An empty, caller-owned directory.
 * @property {MaxMindValidators | undefined} [validators]
 * @property {AbortSignal | undefined} [signal]
 */

/**
 * @typedef {object} GeoIpDownloadLogger
 * @property {(obj: object | string, msg?: string) => void} info
 * @property {(obj: object | string, msg?: string) => void} warn
 * @property {(obj: object | string, msg?: string) => void} [debug]
 */

/**
 * @typedef {object} GeoIpDownloadOptions
 * @property {string} accountId
 * @property {string} licenseKey
 * @property {string} editionId
 * @property {string} dataDir
 * @property {boolean} [force]
 * @property {AbortSignal} [signal]
 * @property {number} [timeout] - Abort the download after this many milliseconds
 * @property {GeoIpDownloadLogger} logger
 */

export class GeoipValidationError extends Error {
  /** @param {string} message @param {ErrorOptions} [options] */
  constructor (message, options) {
    super(message, options)
    this.name = 'GeoipValidationError'
  }
}

/** @param {string} filePath @param {AbortSignal} [signal] */
export async function sha256File (filePath, signal) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(filePath, { signal })) {
    hash.update(chunk)
  }
  signal?.throwIfAborted()
  return hash.digest('hex')
}

/** @param {Dispatcher.ResponseData} response @param {string} name */
function getHeaderValue (response, name) {
  const value = response.headers[name]
  return Array.isArray(value) ? value[0] : value
}

/**
 * @param {URL} url
 * @param {Record<string, string>} headers
 * @param {AbortSignal} [signal]
 */
async function requestWithRedirects (url, headers, signal) {
  for (let redirects = 0; ; redirects++) {
    const response = await request(url, { headers, ...(signal && { signal }) })
    const location = getHeaderValue(response, 'location')
    if (![301, 302, 303, 307, 308].includes(response.statusCode) || !location) return response
    response.body.destroy()

    if (redirects === 5) throw new Error('GeoIP download redirect limit exceeded.')
    // URL parsing errors can retain the raw Location, including a presigned query.
    const nextUrl = URL.parse(location, url)
    if (!nextUrl) throw new Error('GeoIP download redirect URL is invalid.')
    if (nextUrl.protocol !== 'https:') throw new Error('GeoIP download redirect requires HTTPS.')
    if (nextUrl.origin !== url.origin) {
      // Validators follow the archive to its presigned URL; MaxMind credentials do not.
      headers = { ...headers }
      delete headers['Authorization']
    }
    url = nextUrl
  }
}

/** @param {string} dir @param {string} filename @param {AbortSignal} [signal] @returns {Promise<string | null>} */
async function findMmdbFile (dir, filename, signal) {
  signal?.throwIfAborted()
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isFile() && entry.name === filename) return path
    if (entry.isDirectory()) {
      const match = await findMmdbFile(path, filename, signal)
      if (match) return match
    }
  }
  return null
}

/**
 * Download and verify a MaxMind archive, then extract the requested database into tempDir.
 * Returns null if the previously downloaded version is still current.
 * @param {MaxMindDownloadOptions} options
 */
export async function downloadMaxMindDatabase ({ accountId, licenseKey, editionId, tempDir, validators, signal }) {
  signal?.throwIfAborted()
  if (!/^[a-z\d-]+$/i.test(editionId)) throw new Error('Invalid MaxMind edition ID.')
  const archiveUrl = new URL(`https://download.maxmind.com/geoip/databases/${editionId}/download?suffix=tar.gz`)
  const authHeaders = { Authorization: `Basic ${Buffer.from(`${accountId}:${licenseKey}`).toString('base64')}` }
  /** @type {Record<string, string>} */
  const headers = { ...authHeaders }
  if (validators?.etag) headers['If-None-Match'] = validators.etag
  if (validators?.lastModified) headers['If-Modified-Since'] = validators.lastModified
  const archive = await requestWithRedirects(archiveUrl, headers, signal)
  const maxmind = {
    etag: getHeaderValue(archive, 'etag'),
    lastModified: getHeaderValue(archive, 'last-modified'),
  }
  // On a 200, fall back to a date match only if neither version supplies an ETag.
  const validatorsMatch = validators?.etag
    ? validators.etag === maxmind.etag
    : !maxmind.etag && validators?.lastModified && validators.lastModified === maxmind.lastModified
  if ((archive.statusCode === 304 && (validators?.etag || validators?.lastModified)) ||
      (archive.statusCode === 200 && validatorsMatch)) {
    archive.body.destroy()
    signal?.throwIfAborted()
    return null
  }
  if (archive.statusCode !== 200) {
    archive.body.destroy()
    throw new Error(`GeoIP download failed with status ${archive.statusCode}.`)
  }

  const archivePath = join(tempDir, 'database.tar.gz')
  await pipeline(archive.body, createWriteStream(archivePath), { signal })

  const shaUrl = new URL(archiveUrl)
  shaUrl.searchParams.set('suffix', 'tar.gz.sha256')
  const checksum = await requestWithRedirects(shaUrl, authHeaders, signal)
  if (checksum.statusCode !== 200) {
    checksum.body.destroy()
    throw new Error(`GeoIP checksum download failed with status ${checksum.statusCode}.`)
  }
  const expectedHash = (await checksum.body.text()).trim().split(/\s+/, 1)[0]
  const archiveSha256 = await sha256File(archivePath, signal)
  if (!expectedHash || !/^[a-f\d]{64}$/i.test(expectedHash) || expectedHash.toLowerCase() !== archiveSha256) {
    throw new GeoipValidationError('GeoIP archive checksum verification failed.')
  }

  const extractDir = join(tempDir, 'extract')
  await mkdir(extractDir)
  try {
    await execFileAsync('tar', ['-xzf', archivePath, '-C', extractDir], { signal })
  } catch (cause) {
    signal?.throwIfAborted()
    if (typeof (/** @type {{ code?: string | number }} */ (cause)).code !== 'number') throw cause
    throw new GeoipValidationError('GeoIP archive extraction failed.', { cause })
  }
  const mmdbPath = await findMmdbFile(extractDir, `${editionId}.mmdb`, signal)
  if (!mmdbPath) throw new GeoipValidationError(`GeoIP archive did not contain ${editionId}.mmdb.`)
  return { mmdbPath, archiveSha256, maxmind }
}

/**
 * Update the database and local metadata for the manual downloader.
 * @param {GeoIpDownloadOptions} options
 * @returns {Promise<boolean>} Whether the database was updated.
 */
export async function updateGeoipDatabase ({ accountId, licenseKey, editionId, dataDir, force = false, signal: externalSignal, timeout, logger }) {
  const timeoutSignal = timeout == null ? undefined : AbortSignal.timeout(timeout)
  const signal = externalSignal && timeoutSignal
    ? AbortSignal.any([externalSignal, timeoutSignal])
    : externalSignal ?? timeoutSignal
  signal?.throwIfAborted()
  if (!/^[a-z\d-]+$/i.test(editionId)) throw new Error('Invalid MaxMind edition ID.')
  const dbPath = join(dataDir, `${editionId}.mmdb`)
  const metadataPath = join(dataDir, `${editionId}.metadata.json`)
  await mkdir(dataDir, { recursive: true })

  /** @type {(MaxMindValidators & { lastCheckedAt?: string }) | null} */
  let metadata = null
  try {
    metadata = JSON.parse(await readFile(metadataPath, { encoding: 'utf8', signal }))
  } catch (err) {
    if ((/** @type {NodeJS.ErrnoException} */ (err)).code !== 'ENOENT') throw err
  }
  const dbExists = !force && await access(dbPath, fsConstants.R_OK).then(() => true, () => false)
  if (dbExists && metadata?.lastCheckedAt && Date.now() < Date.parse(metadata.lastCheckedAt) + 3 * 60 * 60 * 1000) {
    logger.info('GeoIP database check skipped (checked within 3h).')
    return false
  }

  const tempDir = await mkdtemp(join(dataDir, '.geoip-'))
  try {
    const result = await downloadMaxMindDatabase({
      accountId, licenseKey, editionId, tempDir, validators: dbExists ? metadata ?? undefined : undefined, signal,
    })
    signal?.throwIfAborted()
    const lastCheckedAt = new Date().toISOString()
    if (!result) {
      await writeFile(metadataPath, `${JSON.stringify({ ...metadata, lastCheckedAt }, null, 2)}\n`)
      logger.info('GeoIP database is already up to date.')
      return false
    }
    const newMetadata = {
      editionId,
      etag: result.maxmind.etag ?? null,
      lastModified: result.maxmind.lastModified ?? null,
      sha256: result.archiveSha256,
      downloadedAt: lastCheckedAt,
      lastCheckedAt,
    }
    const stagedMetadata = join(tempDir, 'metadata.json')
    await writeFile(stagedMetadata, `${JSON.stringify(newMetadata, null, 2)}\n`, { signal })
    signal?.throwIfAborted()
    await rename(result.mmdbPath, dbPath)
    await rename(stagedMetadata, metadataPath)
    logger.info(`GeoIP database updated at ${dbPath}.`)
    return true
  } finally {
    await rm(tempDir, { recursive: true, force: true })
  }
}
