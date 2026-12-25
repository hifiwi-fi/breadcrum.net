/** @import { TestContext } from 'node:test' */
/** @import { GeoipManifest, GeoipStorage } from './storage.js' */
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { getGlobalDispatcher, MockAgent, setGlobalDispatcher } from 'undici'
import { updateGeoipDatabase } from './geoip-download.js'
import { GeoipValidationError, refreshGeoip } from './refresh.js'
import { createGeoipStorage, createGeoipStorageKeys } from './storage.js'
import { bootstrapGeoip } from '#plugins/api/geoip.js'

const credentials = { accountId: 'test-account', licenseKey: 'test-key' }
const authorization = `Basic ${Buffer.from(`${credentials.accountId}:${credentials.licenseKey}`).toString('base64')}`
const editionId = 'GeoLite2-City'
const hostname = 'https://download.maxmind.com'
const archivePath = `/geoip/databases/${editionId}/download?suffix=tar.gz`
const etag = '"new"'
const lastModified = 'Mon, 09 Nov 2026 12:00:00 GMT'
const basename = `${editionId}.mmdb`

/** @param {string | Buffer} data */
const hash = data => createHash('sha256').update(data).digest('hex')

// Minimal IPv4 MMDB: one empty search node, separator, and typed metadata map.
/** @param {string} databaseType */
function emptyMmdb (databaseType) {
  const type = Buffer.from(databaseType)
  return Buffer.concat([
    Buffer.from([0, 0, 1, 0, 0, 1]), Buffer.alloc(16),
    Buffer.from('abcdef4d61784d696e642e636f6d', 'hex'), Buffer.from([0xe4]),
    Buffer.from([0x4b]), Buffer.from('record_size'), Buffer.from([0xa1, 24]),
    Buffer.from([0x4a]), Buffer.from('node_count'), Buffer.from([0xa1, 1]),
    Buffer.from([0x4a]), Buffer.from('ip_version'), Buffer.from([0xa1, 4]),
    Buffer.from([0x4d]), Buffer.from('database_type'), Buffer.from([0x40 + type.length]), type,
  ])
}
const mmdb = emptyMmdb(editionId)

/** @param {TestContext} t */
function mockHttp (t) {
  const original = getGlobalDispatcher()
  const agent = new MockAgent()
  agent.disableNetConnect()
  setGlobalDispatcher(agent)
  t.after(async () => {
    setGlobalDispatcher(original)
    await agent.close()
    agent.assertNoPendingInterceptors()
  })
  return { agent, maxmind: agent.get(hostname) }
}

/** @param {TestContext} t */
async function temporaryDirectory (t) {
  const dir = await mkdtemp(join(tmpdir(), 'test-geoip-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

/** @param {TestContext} t @param {Buffer | string} content @param {string} [filename] */
async function makeArchive (t, content = mmdb, filename = basename) {
  const dir = await temporaryDirectory(t)
  await writeFile(join(dir, filename), content)
  const tar = join(dir, 'fixture.tar.gz')
  await promisify(execFile)('tar', ['-czf', tar, '-C', dir, filename])
  return readFile(tar)
}

/** @param {ReturnType<typeof mockHttp>['maxmind']} maxmind @param {Buffer} archive @param {string} [checksum] */
function mockDownload (maxmind, archive, checksum = `${hash(archive)}  fixture.tar.gz\n`) {
  maxmind.intercept({ path: archivePath }).reply(200, archive, { headers: { etag, 'last-modified': lastModified } })
  maxmind.intercept({ path: `${archivePath}.sha256`, headers: headers => !headers['if-none-match'] && !headers['if-modified-since'] })
    .reply(200, checksum)
}

/** @param {string} id */
function release (id) {
  return { sha256: hash(id), size: 123, publishedAt: '2026-11-01T12:00:00.000Z' }
}

/** @param {GeoipManifest | null} [current] */
function noWrites (current = null) {
  /** @type {GeoipStorage} */
  const storage = {
    async getCurrentManifest () { return current },
    async downloadRelease () { assert.fail('unexpected download') },
    async uploadRelease () { assert.fail('unexpected upload') },
    async publishCurrentManifest () { assert.fail('unexpected manifest publication') },
  }
  return storage
}

/** @type {GeoipManifest} */
const current = { ...release('current'), editionId, maxmind: { etag: '"old"', lastModified }, previousReleases: [] }

test('a published worker release bootstraps an empty API cache through the local store', async t => {
  const { maxmind } = mockHttp(t)
  mockDownload(maxmind, await makeArchive(t, mmdb))
  const dir = await temporaryDirectory(t)
  const storage = createGeoipStorage({ GEOIP_STORE_DIR: join(dir, 'store') })
  assert.equal(await refreshGeoip({ ...credentials, storage }), 'refreshed')
  const path = join(dir, 'api-cache', basename)
  await bootstrapGeoip({ storage, path, log: { warn () { assert.fail('bootstrap should not warn') } } })
  assert.deepEqual(await readFile(path), mmdb)
})

test('skips an unchanged MaxMind response and forwards validators but not credentials to the redirect', async t => {
  const { agent, maxmind } = mockHttp(t)
  const headers = { 'if-none-match': '"old"', 'if-modified-since': lastModified }
  maxmind.intercept({
    path: archivePath,
    headers: { ...headers, authorization },
  }).reply(302, '', { headers: { location: '/redirect' } })
  maxmind.intercept({ path: '/redirect', headers: { ...headers, authorization } })
    .reply(307, '', { headers: { location: 'https://release.example.test/archive' } })
  agent.get('https://release.example.test').intercept({
    path: '/archive',
    headers: received => !received['authorization'] && Object.entries(headers).every(([key, value]) => received[key] === value),
  }).reply(304, '')

  assert.equal(await refreshGeoip({ ...credentials, storage: noWrites(current) }), 'skipped')
})

test('rejects malformed redirect URLs without including the signed Location in the error', async t => {
  const { maxmind } = mockHttp(t)
  maxmind.intercept({ path: archivePath }).reply(302, '', { headers: { location: 'https://[invalid]/archive?signature=example' } })
  await assert.rejects(refreshGeoip({ ...credentials, storage: noWrites() }), err => {
    assert.ok(err instanceof Error)
    assert.equal(err.message, 'GeoIP download redirect URL is invalid.')
    assert.ok(!('input' in err))
    assert.equal(err.cause, undefined)
    return true
  })
})

test('skips a 200 with matching validators without requesting the checksum', async t => {
  const { maxmind } = mockHttp(t)
  maxmind.intercept({ path: archivePath }).reply(200, 'not needed', { headers: { etag: current.maxmind.etag ?? '' } })
  assert.equal(await refreshGeoip({ ...credentials, storage: noWrites(current) }), 'skipped')
})

test('validates, uploads and then publishes; retains the two newest distinct predecessors', async t => {
  const { maxmind } = mockHttp(t)
  const archive = await makeArchive(t, mmdb)
  mockDownload(maxmind, archive)
  const prior = release('prior')
  const manifestBefore = { ...current, previousReleases: [release('current'), prior, release('older')] }
  const storage = noWrites(manifestBefore)
  const { signal } = new AbortController()
  storage.getCurrentManifest = async receivedSignal => {
    assert.equal(receivedSignal, signal)
    return manifestBefore
  }
  const mmdbHash = hash(mmdb)
  let uploadedPath = ''
  let uploaded = false
  let published = false
  storage.uploadRelease = async (entry, path, metadata, receivedSignal) => {
    assert.equal(receivedSignal, signal)
    assert.equal(entry.sha256, mmdbHash)
    assert.equal(entry.size, mmdb.length)
    assert.deepEqual(await readFile(path), mmdb)
    assert.deepEqual(metadata, {
      ...entry, editionId, maxmind: { etag, lastModified }, archiveSha256: hash(archive),
    })
    uploadedPath = path
    uploaded = true
  }
  storage.publishCurrentManifest = async (manifest, receivedSignal) => {
    assert.equal(receivedSignal, signal)
    assert.ok(uploaded)
    assert.equal(manifest.sha256, mmdbHash)
    assert.equal(manifest.editionId, editionId)
    assert.deepEqual(manifest.maxmind, { etag, lastModified })
    assert.deepEqual(manifest.previousReleases, [release('current'), prior])
    published = true
  }
  assert.equal(await refreshGeoip({ ...credentials, storage, signal }), 'refreshed')
  assert.ok(published)
  await assert.rejects(readFile(uploadedPath), { code: 'ENOENT' })
})

test('skips a verified download only if its database SHA is already current', async t => {
  const { maxmind } = mockHttp(t)
  mockDownload(maxmind, await makeArchive(t, mmdb))
  const manifest = { ...current, sha256: hash(mmdb), size: mmdb.length }
  assert.equal(await refreshGeoip({ ...credentials, storage: noWrites(manifest) }), 'skipped')
})

test('repair restores a missing current MMDB and replaces corrupt metadata before publishing the same digest', async t => {
  const { maxmind } = mockHttp(t)
  const archive = await makeArchive(t)
  const root = await temporaryDirectory(t)
  const storage = createGeoipStorage({ GEOIP_STORE_DIR: root })
  const { currentKey, releaseKeys } = createGeoipStorageKeys()
  const entry = { ...release('same'), sha256: hash(mmdb), size: mmdb.length }
  /** @type {GeoipManifest} */
  const before = { ...entry, editionId, maxmind: { etag, lastModified }, previousReleases: [release('prior')] }
  const { releaseKey, metadataKey } = releaseKeys(entry.sha256)
  const source = join(root, 'source.mmdb')
  await writeFile(source, mmdb)
  await storage.uploadRelease(entry, source, { ...entry, editionId })
  await storage.publishCurrentManifest(before)
  const pointer = await readFile(join(root, currentKey))
  await rm(join(root, releaseKey))
  await writeFile(join(root, metadataKey), 'corrupt metadata')
  const destination = join(root, 'restored.mmdb')
  await assert.rejects(storage.downloadRelease(entry, destination), { code: 'ENOENT' })

  maxmind.intercept({ path: archivePath, headers: { 'if-none-match': etag, 'if-modified-since': lastModified } })
    .reply(304, '')
  assert.equal(await refreshGeoip({ ...credentials, storage }), 'skipped')
  maxmind.intercept({
    path: archivePath,
    headers: headers => headers['authorization'] === authorization && !headers['if-none-match'] && !headers['if-modified-since'],
  }).reply(200, archive, { headers: { etag, 'last-modified': lastModified } })
  maxmind.intercept({ path: `${archivePath}.sha256` }).reply(200, hash(archive))

  const { publishCurrentManifest } = storage
  storage.publishCurrentManifest = async (manifest, signal) => {
    assert.deepEqual(await readFile(join(root, currentKey)), pointer)
    assert.deepEqual(await readFile(join(root, releaseKey)), mmdb)
    assert.deepEqual(JSON.parse(await readFile(join(root, metadataKey), 'utf8')), {
      ...entry, publishedAt: manifest.publishedAt, editionId, maxmind: before.maxmind, archiveSha256: hash(archive),
    })
    await publishCurrentManifest(manifest, signal)
  }
  assert.equal(await refreshGeoip({ ...credentials, storage, repair: true }), 'refreshed')
  const after = await storage.getCurrentManifest()
  assert.ok(after)
  assert.notEqual(after.publishedAt, before.publishedAt)
  assert.deepEqual(after, { ...before, publishedAt: after.publishedAt })
  await storage.downloadRelease(after, destination)
  assert.deepEqual(await readFile(destination), mmdb)
})

test('repair rejects invalid MaxMind metadata without touching either release object or pointer', async t => {
  const { maxmind } = mockHttp(t)
  const archive = await makeArchive(t)
  maxmind.intercept({ path: archivePath }).reply(200, archive, { headers: { etag: '', 'last-modified': lastModified } })
  maxmind.intercept({ path: `${archivePath}.sha256` }).reply(200, hash(archive))
  const manifest = { ...current, sha256: hash(mmdb), size: mmdb.length }
  await assert.rejects(refreshGeoip({ ...credentials, storage: noWrites(manifest), repair: true }), {
    name: 'GeoipValidationError',
    message: 'Invalid GeoIP MaxMind etag validator.',
  })
})

test('reissues a retained release when a redirected archive has a new ETag but unchanged date', async t => {
  const { agent, maxmind } = mockHttp(t)
  const archive = await makeArchive(t, mmdb)
  const headers = { 'if-none-match': '"old"', 'if-modified-since': lastModified }
  const cdn = agent.get('https://release.example.test')
  maxmind.intercept({ path: archivePath, headers: { ...headers, authorization } })
    .reply(302, '', { headers: { location: 'https://release.example.test/archive?signature=example' } })
  cdn.intercept({
    path: '/archive?signature=example',
    headers: received => !received['authorization'] && Object.entries(headers).every(([key, value]) => received[key] === value),
  }).reply(200, archive, { headers: { etag, 'last-modified': lastModified } })
  maxmind.intercept({
    path: `${archivePath}.sha256`,
    headers: received => received['authorization'] === authorization && !received['if-none-match'] && !received['if-modified-since'],
  }).reply(302, '', { headers: { location: 'https://release.example.test/checksum?signature=example' } })
  cdn.intercept({
    path: '/checksum?signature=example',
    headers: received => !received['authorization'] && !received['if-none-match'] && !received['if-modified-since'],
  }).reply(200, hash(archive))

  const returning = { ...release('returning'), sha256: hash(mmdb), size: mmdb.length }
  const prior = release('prior')
  const storage = noWrites({ ...current, previousReleases: [returning, prior] })
  /** @type {string[]} */
  const writes = []
  storage.uploadRelease = async (entry, path) => {
    assert.equal(entry.sha256, returning.sha256)
    assert.deepEqual(await readFile(path), mmdb)
    writes.push('release')
  }
  storage.publishCurrentManifest = async manifest => {
    assert.equal(manifest.sha256, returning.sha256)
    assert.deepEqual(manifest.maxmind, { etag, lastModified })
    assert.deepEqual(manifest.previousReleases, [release('current'), prior])
    writes.push('manifest')
  }
  assert.equal(await refreshGeoip({ ...credentials, storage }), 'refreshed')
  assert.deepEqual(writes, ['release', 'manifest'])
})

test('uses Last-Modified without an ETag and checks a 200 that introduces an ETag', async t => {
  const { maxmind } = mockHttp(t)
  const archive = await makeArchive(t, mmdb)
  const request = {
    path: archivePath,
    /** @param {Record<string, string>} headers */
    headers: headers => headers['if-modified-since'] === lastModified && !headers['if-none-match'],
  }
  const manifest = { ...current, sha256: hash(mmdb), maxmind: { lastModified } }
  maxmind.intercept(request).reply(304, '')
  assert.equal(await refreshGeoip({ ...credentials, storage: noWrites(manifest) }), 'skipped')

  maxmind.intercept(request).reply(200, archive, { headers: { etag, 'last-modified': lastModified } })
  maxmind.intercept({ path: `${archivePath}.sha256` }).reply(200, hash(archive))
  assert.equal(await refreshGeoip({ ...credentials, storage: noWrites(manifest) }), 'skipped')
})

test('classifies archive and database validation failures without touching storage', async t => {
  const { maxmind } = mockHttp(t)
  const badDb = await makeArchive(t, 'not a database')
  const missingDb = await makeArchive(t, 'not a database', 'README')
  for (const { archive, checksum, message } of [
    { archive: badDb, checksum: '', message: /checksum/ },
    { archive: badDb, checksum: '0'.repeat(64), message: /checksum/ },
    { archive: Buffer.from('not a tarball'), message: /extraction/ },
    { archive: missingDb, message: /did not contain/ },
    { archive: badDb, message: /could not be opened/ },
  ]) {
    mockDownload(maxmind, archive, checksum)
    await assert.rejects(refreshGeoip({ ...credentials, storage: noWrites() }), err => {
      assert.ok(err instanceof GeoipValidationError)
      assert.match(err.message, message)
      return true
    })
  }
})

test('rejects a readable ASN database that is packaged as City before writing to storage', async t => {
  const { maxmind } = mockHttp(t)
  mockDownload(maxmind, await makeArchive(t, emptyMmdb('GeoLite2-ASN')))
  await assert.rejects(refreshGeoip({ ...credentials, storage: noWrites() }), {
    name: 'GeoipValidationError',
    message: 'GeoIP database does not support City lookups.',
  })
})

test('does not publish after a release upload fails and cleans up the file', async t => {
  const { maxmind } = mockHttp(t)
  mockDownload(maxmind, await makeArchive(t, mmdb))
  const storage = noWrites(current)
  const failure = new Error('upload failed')
  let uploadedPath = ''
  storage.uploadRelease = async (_release, path) => {
    uploadedPath = path
    throw failure
  }
  await assert.rejects(refreshGeoip({ ...credentials, storage }), err => err === failure)
  await assert.rejects(readFile(uploadedPath), { code: 'ENOENT' })
})

test('forwards cancellation to MaxMind and does not publish', async t => {
  const { maxmind } = mockHttp(t)
  const controller = new AbortController()
  maxmind.intercept({ path: archivePath }).reply(() => {
    setImmediate(() => controller.abort())
    return { statusCode: 200, data: '' }
  }).delay(2000)
  await assert.rejects(refreshGeoip({ ...credentials, storage: noWrites(), signal: controller.signal }), { name: 'AbortError' })
})

test('aborting during upload waits for storage to finish but prevents the manifest cutover', async t => {
  const { maxmind } = mockHttp(t)
  mockDownload(maxmind, await makeArchive(t, mmdb))
  const storage = noWrites(current)
  const controller = new AbortController()
  let uploadedPath = ''
  storage.uploadRelease = async (_release, path) => {
    uploadedPath = path
    controller.abort()
    assert.deepEqual(await readFile(path), mmdb)
  }
  await assert.rejects(refreshGeoip({ ...credentials, storage, signal: controller.signal }), { name: 'AbortError' })
  await assert.rejects(readFile(uploadedPath), { code: 'ENOENT' })
})

test('manual downloader recreates a missing database, preserves local metadata, and throttles checks', async t => {
  const { maxmind } = mockHttp(t)
  const archive = await makeArchive(t, mmdb)
  const dataDir = await temporaryDirectory(t)
  const metadataName = `${editionId}.metadata.json`
  const metadataPath = join(dataDir, metadataName)
  await writeFile(metadataPath, JSON.stringify({ ...current.maxmind, lastCheckedAt: new Date().toISOString() }))
  maxmind.intercept({ path: archivePath, headers: headers => !headers['if-none-match'] && !headers['if-modified-since'] })
    .reply(200, archive, { headers: { etag } })
  maxmind.intercept({ path: `${archivePath}.sha256` }).reply(200, hash(archive))
  const options = { ...credentials, editionId, dataDir, logger: { info () {}, warn () {} } }
  assert.equal(await updateGeoipDatabase(options), true)
  assert.deepEqual(await readFile(join(dataDir, basename)), mmdb)
  const metadata = JSON.parse(await readFile(metadataPath, 'utf8'))
  assert.equal(metadata.sha256, hash(archive))
  assert.equal(metadata.etag, etag)
  assert.equal(await updateGeoipDatabase(options), false)
  assert.deepEqual((await readdir(dataDir)).sort(), [metadataName, basename])
})
