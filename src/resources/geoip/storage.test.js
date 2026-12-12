import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { NoSuchBucket, NoSuchKey, S3Client } from '@aws-sdk/client-s3'
import { createGeoipStorage, createGeoipStorageKeys, getPreviousGeoipReleases } from './storage.js'

/** @import { TestContext } from 'node:test' */
/** @import { PutObjectCommand } from '@aws-sdk/client-s3' */
/** @import { GeoipManifest } from './storage.js' */

/** @param {TestContext} t */
async function makeFixture (t) {
  const dir = await mkdtemp(join(tmpdir(), 'geoip-storage-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const mmdbPath = join(dir, 'release.mmdb')
  const destination = join(dir, 'installed.mmdb')
  const bytes = Buffer.from('new GeoIP database bytes')
  await writeFile(mmdbPath, bytes)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const release = { sha256, size: bytes.length, publishedAt: '2026-12-12T00:00:00.000Z' }
  return { dir, mmdbPath, destination, bytes, release }
}

/** @type {GeoipManifest['previousReleases']} */
const knownReleases = ['a', 'b', 'c'].map((hex, i) => ({
  sha256: hex.repeat(64),
  size: i + 1,
  publishedAt: `2026-12-0${9 - i}T00:00:00Z`
}))

test('derives operator keys from a safe prefix and lowercase SHA-256 only', () => {
  const keys = createGeoipStorageKeys('test/nested-1')
  const sha256 = 'a'.repeat(64)
  assert.equal(createGeoipStorageKeys().currentKey, 'geoip/GeoLite2-City/current.json')
  assert.equal(keys.currentKey, 'test/nested-1/GeoLite2-City/current.json')
  assert.deepEqual(keys.releaseKeys(sha256), {
    releaseKey: `test/nested-1/GeoLite2-City/releases/${sha256}/GeoLite2-City.mmdb`,
    metadataKey: `test/nested-1/GeoLite2-City/releases/${sha256}/metadata.json`
  })
  for (const prefix of ['', '../geoip', 'geoip/..', '/geoip', 'geoip/', 'a//b', 'a\\b', 'a/%2e', 'a\n']) {
    assert.throws(() => createGeoipStorageKeys(prefix), /Invalid GeoIP storage prefix/)
  }
  for (const digest of ['../database', sha256.toUpperCase(), sha256 + '\n']) {
    assert.throws(() => keys.releaseKeys(digest), /Invalid GeoIP release SHA-256/)
  }
})

test('carries forward two distinct previous releases, including their sizes', async t => {
  const { release } = await makeFixture(t)
  const [first, second, third] = knownReleases
  assert.ok(first && second && third)
  /** @type {GeoipManifest} */
  const current = { ...first, editionId: 'GeoLite2-City', maxmind: {}, previousReleases: [second, third] }
  assert.deepEqual(getPreviousGeoipReleases(release, null), [])
  assert.deepEqual(getPreviousGeoipReleases(release, current), [first, second])
  assert.deepEqual(getPreviousGeoipReleases(second, current), [first, third])
})

test('local release upload leaves the pointer untouched until atomic publication', async t => {
  const { dir, mmdbPath, destination, bytes, release } = await makeFixture(t)
  const root = join(dir, 'store')
  const storage = createGeoipStorage({ GEOIP_STORE_DIR: root, GEOIP_STORAGE_PREFIX: 'test/geoip' })
  const keys = createGeoipStorageKeys('test/geoip')
  const { releaseKey, metadataKey } = keys.releaseKeys(release.sha256)
  const previousReleases = knownReleases.slice(0, 2)
  /** @type {GeoipManifest} */
  const manifest = { ...release, editionId: 'GeoLite2-City', maxmind: { etag: '"tag"' }, previousReleases }

  assert.equal(await storage.getCurrentManifest(), null)
  await storage.uploadRelease(release, mmdbPath, { source: 'test' })
  assert.equal(await storage.getCurrentManifest(), null)
  assert.deepEqual(await readFile(join(root, releaseKey)), bytes)
  assert.deepEqual(JSON.parse(await readFile(join(root, metadataKey), 'utf8')), { source: 'test' })
  await storage.publishCurrentManifest(manifest)
  assert.deepEqual(await storage.getCurrentManifest(), manifest)
  assert.deepEqual(JSON.parse(await readFile(join(root, keys.currentKey), 'utf8')), {
    ...manifest,
    releaseKey,
    metadataKey,
    previousReleases: previousReleases.map(record => ({ ...record, ...keys.releaseKeys(record.sha256) }))
  })

  await writeFile(destination, 'old database')
  await storage.downloadRelease(release, destination)
  assert.deepEqual(await readFile(destination), bytes)

  await writeFile(mmdbPath, Buffer.alloc(bytes.length))
  await assert.rejects(storage.uploadRelease(release, mmdbPath, {}), /SHA-256 mismatch/)
  assert.deepEqual(await readFile(join(root, releaseKey)), bytes)
  assert.deepEqual(await storage.getCurrentManifest(), manifest)

  await writeFile(join(root, releaseKey), Buffer.alloc(bytes.length))
  await assert.rejects(storage.downloadRelease(release, destination), /SHA-256 mismatch/)
  await writeFile(join(root, releaseKey), 'short')
  await assert.rejects(storage.downloadRelease(release, destination), /size mismatch/)
  assert.deepEqual(await readFile(destination), bytes)
  assert.deepEqual((await readdir(dir)).filter(name => name.startsWith('.geoip-')), [])
})

test('rejects malformed manifests without accepting arbitrary object references', async t => {
  const { dir, release } = await makeFixture(t)
  const storage = createGeoipStorage({ GEOIP_STORE_DIR: dir })
  const keys = createGeoipStorageKeys()
  const pointer = join(dir, keys.currentKey)
  const previous = knownReleases.slice(0, 1)
  /** @type {GeoipManifest} */
  const manifest = { ...release, editionId: 'GeoLite2-City', maxmind: {}, previousReleases: previous }
  await storage.publishCurrentManifest(manifest)
  await assert.rejects(storage.publishCurrentManifest({ ...manifest, previousReleases: knownReleases }), /previousReleases/)
  await assert.rejects(storage.publishCurrentManifest({ ...manifest, previousReleases: [release] }), /Duplicate/)
  await assert.rejects(storage.publishCurrentManifest({ ...manifest, publishedAt: '2026-02-30T00:00:00Z' }), /publishedAt/)
  await assert.rejects(storage.publishCurrentManifest({ ...manifest, maxmind: { etag: 'bad\r\nheader' } }), /MaxMind etag/)
  const wrongKey = { ...manifest, releaseKey: 'elsewhere/database' }
  await assert.rejects(storage.publishCurrentManifest(wrongKey), /releaseKey/)
  assert.deepEqual(await storage.getCurrentManifest(), manifest)

  const keyed = { ...manifest, ...keys.releaseKeys(release.sha256) }
  for (const [value, error] of /** @type {const} */ ([
    [manifest, /releaseKey/],
    [{ ...keyed, metadataKey: 'wrong-prefix/metadata.json' }, /metadataKey/],
    [{ ...keyed, size: 0 }, /release size/],
    [{ ...keyed, previousReleases: [{ ...previous[0], size: undefined }] }, /release size/],
    [{ ...keyed, previousReleases: previous.map(record => ({ ...record, ...keys.releaseKeys(record.sha256), releaseKey: keyed.releaseKey })) }, /releaseKey/]
  ])) {
    await writeFile(pointer, JSON.stringify(value))
    await assert.rejects(storage.getCurrentManifest(), error)
  }
  await writeFile(pointer, '{')
  await assert.rejects(storage.getCurrentManifest(), SyntaxError)
  await writeFile(pointer, Buffer.alloc(64 * 1024 + 1))
  await assert.rejects(storage.getCurrentManifest(), /size limit/)
})

const config = /** @type {const} */ ({
  GEOIP_STORAGE_DRIVER: 'b2',
  GEOIP_STORAGE_PREFIX: 'b2-test',
  GEOIP_B2_BUCKET: 'geoip-test',
  GEOIP_B2_ENDPOINT: 'https://b2.example.invalid',
  GEOIP_B2_REGION: 'us-west-004',
  GEOIP_B2_ACCESS_KEY_ID: 'fake-key-id',
  GEOIP_B2_SECRET_ACCESS_KEY: 'fake-application-key'
})

test('B2 uses fixed-length streamed PUTs and distinguishes S3 errors through the real SDK', async t => {
  const { mmdbPath, bytes, release, destination } = await makeFixture(t)
  assert.throws(() => createGeoipStorage({ ...config, GEOIP_B2_SECRET_ACCESS_KEY: undefined }), /GEOIP_B2_SECRET_ACCESS_KEY/)
  assert.throws(() => createGeoipStorage({ ...config, GEOIP_B2_ENDPOINT: 'http://b2.invalid' }), /HTTPS origin/)

  /** @type {Map<string, Buffer>} */
  const objects = new Map()
  const keys = createGeoipStorageKeys(config.GEOIP_STORAGE_PREFIX)
  const { releaseKey, metadataKey } = keys.releaseKeys(release.sha256)
  let getError = 'NoSuchKey'
  const { requestHandler } = new S3Client({}).config
  // Replace only the HTTP exchange, retaining SDK serialization, signing and error decoding.
  /** @type {typeof requestHandler.handle} */
  const handle = async ({ method, hostname, path, headers, body }) => {
    assert.equal(hostname, new URL(config.GEOIP_B2_ENDPOINT).hostname)
    const bucketPath = `/${config.GEOIP_B2_BUCKET}/`
    assert.ok(path.startsWith(bucketPath))
    const key = path.slice(bucketPath.length)
    assert.match(headers['authorization'] ?? '', /^AWS4-HMAC-SHA256 /)
    if (method === 'GET') {
      const bytes = objects.get(key)
      if (!bytes) {
        const statusCode = getError === 'AccessDenied' ? 403 : 404
        const xml = `<Error><Code>${getError}</Code><Message>fixture error</Message></Error>`
        return { response: { statusCode, headers: { 'content-type': 'application/xml' }, body: Readable.from([Buffer.from(xml)]) } }
      }
      return { response: { statusCode: 200, headers: {}, body: Readable.from([bytes]) } }
    }
    assert.equal(method, 'PUT')
    if (key === releaseKey) {
      assert.ok(body instanceof Readable)
      assert.equal(headers['content-type'], 'application/octet-stream')
      assert.equal(headers['content-length'], String(bytes.length))
      for (const name of ['transfer-encoding', 'content-encoding', 'x-amz-trailer', 'x-amz-decoded-content-length', 'x-amz-sdk-checksum-algorithm']) {
        assert.equal(headers[name], undefined, name)
      }
      const uploaded = Buffer.concat(await body.toArray())
      assert.deepEqual(uploaded, bytes)
      objects.set(key, uploaded)
    } else {
      assert.equal(headers['content-type'], 'application/json')
      assert.ok(Buffer.isBuffer(body))
      objects.set(key, body)
    }
    return { response: { statusCode: 200, headers: {}, body: Readable.from([]) } }
  }
  t.mock.method(Object.getPrototypeOf(requestHandler), 'handle', handle)

  const storage = createGeoipStorage(config)
  /** @type {GeoipManifest} */
  const manifest = { ...release, editionId: 'GeoLite2-City', maxmind: {}, previousReleases: [] }

  assert.equal(await storage.getCurrentManifest(), null)
  getError = 'NoSuchBucket'
  await assert.rejects(storage.getCurrentManifest(), NoSuchBucket)
  getError = 'AccessDenied'
  await assert.rejects(storage.getCurrentManifest(), { name: 'AccessDenied' })
  getError = 'NoSuchKey'

  await storage.uploadRelease(release, mmdbPath, { source: 'test' })
  assert.deepEqual([...objects.keys()], [releaseKey, metadataKey])
  await storage.publishCurrentManifest(manifest)
  assert.deepEqual([...objects.keys()], [releaseKey, metadataKey, keys.currentKey])
  assert.deepEqual(await storage.getCurrentManifest(), manifest)
  await storage.downloadRelease(release, destination)
  assert.deepEqual(await readFile(destination), bytes)

  objects.delete(releaseKey)
  await assert.rejects(storage.downloadRelease(release, destination), NoSuchKey)
  assert.deepEqual(await readFile(destination), bytes)
})

test('a B2 manifest deadline covers a stalled response body even with a caller signal', { timeout: 5_000 }, async t => {
  const deadline = new AbortController()
  const caller = new AbortController()
  t.mock.method(AbortSignal, 'timeout', (/** @type {number} */ ms) => {
    assert.equal(ms, 60_000)
    return deadline.signal
  })
  const started = Promise.withResolvers()
  const body = new Readable({ read () { started.resolve(undefined) } })
  const send = t.mock.method(S3Client.prototype, 'send', async () => ({ Body: body }))
  const pending = createGeoipStorage(config).getCurrentManifest(caller.signal)
  await started.promise
  deadline.abort(new DOMException('B2 deadline elapsed', 'TimeoutError'))
  await assert.rejects(pending, { name: 'AbortError' })
  assert.equal(body.destroyed, true)
  assert.equal(caller.signal.aborted, false)
  assert.equal(send.mock.calls[0]?.arguments[1]?.abortSignal?.aborted, true)
})

test('aborting a B2 download during the response body preserves the destination', { timeout: 5_000 }, async t => {
  const { dir, bytes, release, destination } = await makeFixture(t)
  await writeFile(destination, 'old database')
  const caller = new AbortController()
  const started = Promise.withResolvers()
  let sent = false
  const body = new Readable({
    read () {
      if (sent) return
      sent = true
      this.push(bytes)
      started.resolve(undefined)
    }
  })
  const send = t.mock.method(S3Client.prototype, 'send', async () => ({ Body: body }))
  const pending = createGeoipStorage(config).downloadRelease(release, destination, caller.signal)
  await started.promise
  caller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  assert.equal(body.destroyed, true)
  assert.equal(send.mock.calls[0]?.arguments[1]?.abortSignal?.aborted, true)
  assert.equal(await readFile(destination, 'utf8'), 'old database')
  assert.deepEqual((await readdir(dir)).filter(name => name.startsWith('.geoip-')), [])
})

test('aborting a B2 upload after the artifact PUT prevents the metadata PUT', async t => {
  const { release, mmdbPath } = await makeFixture(t)
  const caller = new AbortController()
  const reason = new Error('Job cancelled')
  const send = t.mock.method(S3Client.prototype, 'send', async (/** @type {PutObjectCommand} */ command) => {
    assert.ok(command.input.Body instanceof Readable)
    await command.input.Body.toArray()
    caller.abort(reason)
    return {}
  })
  await assert.rejects(createGeoipStorage(config).uploadRelease(release, mmdbPath, {}, caller.signal), reason)
  assert.equal(send.mock.callCount(), 1)
  assert.equal(send.mock.calls[0]?.arguments[1]?.abortSignal?.aborted, true)
})

test('an already-aborted local operation does not read or write storage', async t => {
  const { dir, release, mmdbPath, destination } = await makeFixture(t)
  const root = join(dir, 'store')
  const storage = createGeoipStorage({ GEOIP_STORE_DIR: root })
  const reason = new Error('Cancelled')
  const signal = AbortSignal.abort(reason)
  await assert.rejects(storage.getCurrentManifest(signal), reason)
  await assert.rejects(storage.downloadRelease(release, destination, signal), reason)
  await assert.rejects(storage.uploadRelease(release, mmdbPath, {}, signal), reason)
  await assert.rejects(storage.publishCurrentManifest({ ...release, editionId: 'GeoLite2-City', maxmind: {}, previousReleases: [] }, signal), reason)
  assert.deepEqual(await readdir(dir), ['release.mmdb'])
})

test('a failed local pointer rename leaves no staging directory', async t => {
  const { dir, release } = await makeFixture(t)
  const storage = createGeoipStorage({ GEOIP_STORE_DIR: dir })
  const pointer = join(dir, createGeoipStorageKeys().currentKey)
  await mkdir(pointer, { recursive: true })
  await assert.rejects(storage.publishCurrentManifest({ ...release, editionId: 'GeoLite2-City', maxmind: {}, previousReleases: [] }))
  assert.deepEqual(await readdir(dirname(pointer)), ['current.json'])
})
