import { GetObjectCommand, NoSuchKey, PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, mkdtemp, open, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { addAbortSignal, Readable, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

const editionId = 'GeoLite2-City'
const previousReleaseLimit = 2
const manifestSizeLimit = 64 * 1024
const b2OperationTimeoutMs = 60_000

/**
 * @typedef {object} GeoipRelease
 * @property {string} sha256 Lowercase hex digest of the MMDB.
 * @property {number} size MMDB size in bytes.
 * @property {string} publishedAt ISO 8601 UTC timestamp.
 *
 * @typedef {{ etag?: string | undefined, lastModified?: string | undefined }} GeoipMaxmindMetadata
 * @typedef {GeoipRelease & {
 *   editionId: 'GeoLite2-City',
 *   maxmind: GeoipMaxmindMetadata,
 *   previousReleases: GeoipRelease[]
 * }} GeoipManifest
 *
 * @typedef {object} GeoipStorage
 * @property {(signal?: AbortSignal | undefined) => Promise<GeoipManifest | null>} getCurrentManifest
 * @property {(release: GeoipRelease, destination: string, signal?: AbortSignal | undefined) => Promise<void>} downloadRelease
 * @property {(release: GeoipRelease, mmdbPath: string, metadata: Record<string, unknown>, signal?: AbortSignal | undefined) => Promise<void>} uploadRelease
 * @property {(manifest: GeoipManifest, signal?: AbortSignal | undefined) => Promise<void>} publishCurrentManifest Call after uploading the referenced release.
 *
 * @typedef {object} GeoipStorageConfig
 * @property {'local' | 'b2' | undefined} [GEOIP_STORAGE_DRIVER]
 * @property {string | undefined} [GEOIP_STORAGE_PREFIX]
 * @property {string | undefined} [GEOIP_STORE_DIR]
 * @property {string | undefined} [GEOIP_B2_BUCKET]
 * @property {string | undefined} [GEOIP_B2_ENDPOINT]
 * @property {string | undefined} [GEOIP_B2_REGION]
 * @property {string | undefined} [GEOIP_B2_ACCESS_KEY_ID]
 * @property {string | undefined} [GEOIP_B2_SECRET_ACCESS_KEY]
 *
 * @typedef {object} ObjectStore
 * @property {(key: string, signal: AbortSignal | undefined) => Promise<Readable>} read
 * @property {(error: unknown) => boolean} isMissing
 * @property {(key: string, body: Buffer, signal: AbortSignal | undefined) => Promise<void>} putJson
 * @property {(key: string, release: GeoipRelease, path: string, signal: AbortSignal | undefined) => Promise<void>} putRelease
 */

/**
 * @param {string} [prefix]
 */
export function createGeoipStorageKeys (prefix = 'geoip') {
  if (!prefix.split('/').every(segment => /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(segment))) {
    throw new Error('Invalid GeoIP storage prefix: expected slash-separated path segments')
  }
  const base = `${prefix}/${editionId}`
  return {
    currentKey: `${base}/current.json`,
    /** @param {string} sha256 */
    releaseKeys (sha256) {
      validateDigest(sha256)
      const release = `${base}/releases/${sha256}`
      return {
        releaseKey: `${release}/${editionId}.mmdb`,
        metadataKey: `${release}/metadata.json`
      }
    }
  }
}

/**
 * Carry forward up to two distinct prior releases, newest first.
 * @param {GeoipRelease} next
 * @param {GeoipManifest | null} current
 * @returns {GeoipRelease[]}
 */
export function getPreviousGeoipReleases (next, current) {
  if (!current) return []
  const seen = new Set([next.sha256])
  const previous = []
  for (const { sha256, size, publishedAt } of [current, ...current.previousReleases]) {
    if (seen.has(sha256)) continue
    seen.add(sha256)
    previous.push({ sha256, size, publishedAt })
    if (previous.length === previousReleaseLimit) break
  }
  return previous
}

/**
 * @param {GeoipStorageConfig} config
 * @returns {GeoipStorage}
 */
export function createGeoipStorage (config) {
  const keys = createGeoipStorageKeys(config.GEOIP_STORAGE_PREFIX)
  const { currentKey, releaseKeys } = keys
  const driver = config.GEOIP_STORAGE_DRIVER ?? 'local'
  if (driver !== 'local' && driver !== 'b2') throw new Error('Invalid GeoIP storage driver')
  const store = driver === 'local'
    ? createLocalStore(config.GEOIP_STORE_DIR ?? 'data/geoip-store')
    : createB2Store(config)

  // A single deadline covers the entire B2 operation, including body consumption and both release uploads.
  /** @param {AbortSignal | undefined} callerSignal */
  function operationSignal (callerSignal) {
    callerSignal?.throwIfAborted()
    if (driver !== 'b2') return callerSignal
    const deadline = AbortSignal.timeout(b2OperationTimeoutMs)
    return callerSignal ? AbortSignal.any([callerSignal, deadline]) : deadline
  }

  return {
    async getCurrentManifest (callerSignal) {
      const signal = operationSignal(callerSignal)
      /** @type {Readable} */
      let body
      try {
        body = await store.read(currentKey, signal)
      } catch (err) {
        signal?.throwIfAborted()
        if (store.isMissing(err)) return null
        throw err
      }
      const value = await readManifestJson(body, signal)
      signal?.throwIfAborted()
      return parseManifest(value, keys, true)
    },

    async downloadRelease (release, destination, callerSignal) {
      const signal = operationSignal(callerSignal)
      const validated = parseRelease(release)
      const { releaseKey } = releaseKeys(validated.sha256)
      await atomicWrite(destination, signal, async temp => {
        await copyVerified(await store.read(releaseKey, signal), temp, validated, signal)
      })
    },

    async uploadRelease (release, mmdbPath, metadata, callerSignal) {
      const signal = operationSignal(callerSignal)
      const validated = parseRelease(release)
      const { releaseKey, metadataKey } = releaseKeys(validated.sha256)
      const body = jsonBuffer(metadata)
      await store.putRelease(releaseKey, validated, mmdbPath, signal)
      signal?.throwIfAborted()
      await store.putJson(metadataKey, body, signal)
    },

    async publishCurrentManifest (manifest, callerSignal) {
      const signal = operationSignal(callerSignal)
      const validated = parseManifest(manifest, keys, false)
      const body = jsonBuffer({
        ...validated,
        ...releaseKeys(validated.sha256),
        previousReleases: validated.previousReleases.map(release => ({ ...release, ...releaseKeys(release.sha256) }))
      })
      if (body.length > manifestSizeLimit) throw new Error('GeoIP manifest exceeds size limit')
      await store.putJson(currentKey, body, signal)
    }
  }
}

/** @param {unknown} value @returns {asserts value is string} */
function validateDigest (value) {
  if (typeof value !== 'string' || value.length !== 64 || !/^[0-9a-f]+$/.test(value)) {
    throw new Error('Invalid GeoIP release SHA-256')
  }
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord (value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** @param {unknown} value @returns {GeoipRelease} */
function parseRelease (value) {
  if (!isRecord(value)) throw new Error('Invalid GeoIP release record')
  const { sha256, size, publishedAt } = value
  validateDigest(sha256)
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size <= 0) {
    throw new Error('Invalid GeoIP release size')
  }
  if (typeof publishedAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(publishedAt)) {
    throw new Error('Invalid GeoIP release publishedAt')
  }
  const time = new Date(publishedAt)
  const canonical = publishedAt.length === 20 ? publishedAt.replace('Z', '.000Z') : publishedAt
  if (!Number.isFinite(time.getTime()) || time.toISOString() !== canonical) {
    throw new Error('Invalid GeoIP release publishedAt')
  }
  return { sha256, size, publishedAt }
}

/**
 * @param {unknown} value
 * @param {ReturnType<typeof createGeoipStorageKeys>} keys
 * @param {boolean} requireKeys
 * @returns {GeoipManifest}
 */
function parseManifest (value, keys, requireKeys) {
  if (!isRecord(value)) throw new Error('Invalid GeoIP manifest')
  const { editionId: edition, maxmind, previousReleases } = value
  if (edition !== editionId) throw new Error('Invalid GeoIP manifest edition')
  if (!isRecord(maxmind)) throw new Error('Invalid GeoIP manifest MaxMind metadata')
  if (!Array.isArray(previousReleases) || previousReleases.length > previousReleaseLimit) {
    throw new Error('Invalid GeoIP manifest previousReleases')
  }

  /** @param {unknown} record */
  function parseManifestRelease (record) {
    if (!isRecord(record)) throw new Error('Invalid GeoIP release record')
    const release = parseRelease(record)
    const derived = keys.releaseKeys(release.sha256)
    for (const [name, expected] of Object.entries(derived)) {
      if ((requireKeys || Object.hasOwn(record, name)) && record[name] !== expected) {
        throw new Error(`Invalid GeoIP manifest ${name}`)
      }
    }
    return release
  }

  const current = parseManifestRelease(value)
  const previous = previousReleases.map(parseManifestRelease)
  if (new Set([current, ...previous].map(release => release.sha256)).size !== 1 + previous.length) {
    throw new Error('Duplicate GeoIP manifest release SHA-256')
  }

  /** @type {GeoipMaxmindMetadata} */
  const validators = {}
  for (const name of /** @type {const} */ (['etag', 'lastModified'])) {
    const header = maxmind[name]
    if (header === undefined) continue
    // Validators will be reused verbatim as HTTP request header values.
    if (typeof header !== 'string' || header.length === 0 || /[^\x20-\x7e\xa0-\xff]/.test(header)) {
      throw new Error(`Invalid GeoIP manifest MaxMind ${name}`)
    }
    validators[name] = header
  }
  return { ...current, editionId, maxmind: validators, previousReleases: previous }
}

/** @param {Readable} body @param {AbortSignal | undefined} signal @returns {Promise<unknown>} */
async function readManifestJson (body, signal) {
  if (signal) addAbortSignal(signal, body)
  /** @type {Buffer[]} */
  const chunks = []
  let size = 0
  for await (const chunk of body) {
    size += chunk.length
    if (size > manifestSizeLimit) throw new Error('GeoIP manifest exceeds size limit')
    chunks.push(chunk)
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size)))
}

/** @param {unknown} value */
function jsonBuffer (value) {
  const json = JSON.stringify(value, null, 2)
  if (json === undefined) throw new Error('GeoIP storage metadata must be JSON serializable')
  return Buffer.from(`${json}\n`)
}

/**
 * @param {string} destination
 * @param {AbortSignal | undefined} signal
 * @param {(temp: string) => Promise<void>} write
 */
async function atomicWrite (destination, signal, write) {
  signal?.throwIfAborted()
  const tempDir = await mkdtemp(join(dirname(destination), '.geoip-'))
  try {
    signal?.throwIfAborted()
    const temp = join(tempDir, 'object')
    await write(temp)
    // Once the rename is submitted, it cannot be cancelled.
    signal?.throwIfAborted()
    await rename(temp, destination)
  } finally {
    await rm(tempDir, { recursive: true, force: true })
  }
}

/** @param {AsyncIterable<Buffer>} source @param {GeoipRelease} release */
async function * verifyRelease (source, release) {
  let size = 0
  const hash = createHash('sha256')
  for await (const chunk of source) {
    size += chunk.length
    if (size > release.size) throw new Error('GeoIP release size mismatch')
    hash.update(chunk)
    yield chunk
  }
  if (size !== release.size) throw new Error('GeoIP release size mismatch')
  if (hash.digest('hex') !== release.sha256) throw new Error('GeoIP release SHA-256 mismatch')
}

/** @param {Readable} source @param {string} destination @param {GeoipRelease} release @param {AbortSignal | undefined} signal */
async function copyVerified (source, destination, release, signal) {
  await pipeline(source, input => verifyRelease(input, release), createWriteStream(destination), { signal })
}

/** @param {string} root @returns {ObjectStore} */
function createLocalStore (root) {
  if (!root) throw new Error('GEOIP_STORE_DIR must not be empty')
  return {
    async read (key, signal) {
      signal?.throwIfAborted()
      const file = await open(join(root, key), 'r')
      return file.createReadStream()
    },
    isMissing (err) {
      if (!isRecord(err)) return false
      const { code } = err
      return code === 'ENOENT'
    },
    async putJson (key, body, signal) {
      signal?.throwIfAborted()
      const destination = join(root, key)
      await mkdir(dirname(destination), { recursive: true })
      await atomicWrite(destination, signal, temp => writeFile(temp, body, { signal }))
    },
    async putRelease (key, release, path, signal) {
      signal?.throwIfAborted()
      const destination = join(root, key)
      await mkdir(dirname(destination), { recursive: true })
      await atomicWrite(destination, signal, temp => copyVerified(createReadStream(path), temp, release, signal))
    }
  }
}

/** @param {GeoipStorageConfig} config @returns {ObjectStore} */
function createB2Store (config) {
  /** @param {keyof GeoipStorageConfig} name */
  function required (name) {
    const value = config[name]
    if (!value?.trim()) throw new Error(`${name} is required for GeoIP B2 storage`)
    return value
  }
  const Bucket = required('GEOIP_B2_BUCKET')
  const endpoint = URL.parse(required('GEOIP_B2_ENDPOINT'))
  if (!endpoint || endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.pathname !== '/' || endpoint.search || endpoint.hash) {
    throw new Error('GEOIP_B2_ENDPOINT must be an HTTPS origin')
  }
  const client = new S3Client({
    endpoint: endpoint.origin,
    region: required('GEOIP_B2_REGION'),
    credentials: {
      accessKeyId: required('GEOIP_B2_ACCESS_KEY_ID'),
      secretAccessKey: required('GEOIP_B2_SECRET_ACCESS_KEY')
    },
    forcePathStyle: true,
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED'
  })

  return {
    async read (Key, signal) {
      signal?.throwIfAborted()
      const { Body } = await client.send(new GetObjectCommand({ Bucket, Key }), signal ? { abortSignal: signal } : undefined)
      if (!(Body instanceof Readable)) throw new Error('GeoIP B2 object has no readable body')
      return Body
    },
    isMissing: error => error instanceof NoSuchKey,
    async putJson (Key, Body, signal) {
      signal?.throwIfAborted()
      await client.send(new PutObjectCommand({ Bucket, Key, Body, ContentType: 'application/json' }), signal ? { abortSignal: signal } : undefined)
    },
    async putRelease (Key, release, path, signal) {
      signal?.throwIfAborted()
      // The caller owns the validated source and must keep it unchanged during upload.
      await pipeline(createReadStream(path), input => verifyRelease(input, release), new Writable({
        write (_chunk, _encoding, callback) { callback() }
      }), { signal })
      signal?.throwIfAborted()
      const Body = createReadStream(path)
      try {
        await client.send(new PutObjectCommand({
          Bucket, Key, Body, ContentLength: release.size, ContentType: 'application/octet-stream'
        }), signal ? { abortSignal: signal } : undefined)
      } finally {
        Body.destroy()
      }
    }
  }
}
