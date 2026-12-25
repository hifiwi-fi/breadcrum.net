/**
 * @import { TestContext } from 'node:test'
 * @import { GeoipManifest, GeoipRelease } from '#resources/geoip/storage.js'
 */
import { test, suite } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { Writable } from 'node:stream'
import { mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate, setTimeout as sleep } from 'node:timers/promises'
import Fastify from 'fastify'
import fp from 'fastify-plugin'
import { loadConfig } from '#config/config.js'
import { createGeoipStorage } from '#resources/geoip/storage.js'
import { S3Client } from '@aws-sdk/client-s3'
import geoipPlugin, { bootstrapGeoip, countryIsoToFlagEmoji, withGeoipStartupTimeout } from './geoip.js'

await suite('GeoIP helpers', async () => {
  await test('maps ISO codes to emoji flags', () => {
    /** @type {Array<[string, string]>} */
    const cases = [
      ['US', '🇺🇸'],
      ['CA', '🇨🇦'],
      ['GB', '🇬🇧'],
      ['br', '🇧🇷'],
    ]

    for (const [iso, expected] of cases) {
      assert.strictEqual(countryIsoToFlagEmoji(iso), expected)
    }
  })

  await test('returns null for invalid ISO codes', () => {
    /** @type {Array<string | null>} */
    const cases = [
      null,
      '',
      'USA',
      '1A',
      'U',
    ]

    for (const value of cases) {
      assert.strictEqual(countryIsoToFlagEmoji(value), null)
    }
  })

  await test('returns resolved startup work before the timeout', async () => {
    /** @type {AbortSignal[]} */
    const signals = []

    const value = await withGeoipStartupTimeout((signal) => {
      signals.push(signal)
      return Promise.resolve('ready')
    }, 100)

    assert.strictEqual(value, 'ready')
    assert.ok(signals[0] instanceof AbortSignal)
  })

  await test('rejects startup work after the timeout', async () => {
    await assert.rejects(
      withGeoipStartupTimeout(() => new Promise(() => {}), 10),
      /GeoIP bootstrap timed out after 10ms/
    )
  })
})

/**
 * Encode the subset of MMDB field types needed by the tiny City test database.
 * @typedef {string | number | { [key: string]: MmdbValue }} MmdbValue
 * @param {MmdbValue} value
 * @returns {Buffer}
 */
function mmdbValue (value) {
  if (typeof value === 'string') return Buffer.concat([Buffer.from([0x40 | Buffer.byteLength(value)]), Buffer.from(value)])
  if (typeof value === 'number') return Buffer.from([0xa1, value])
  const entries = Object.entries(value)
  return Buffer.concat([Buffer.from([0xe0 | entries.length]), ...entries.flatMap(([key, value]) => [mmdbValue(key), mmdbValue(value)])])
}

/** @param {string} country @param {string} [databaseType] */
function cityDatabase (country, databaseType = 'GeoLite2-City') {
  return Buffer.concat([
    // One IPv4 node: 0.0.0.0/1 points to the first record, 128.0.0.0/1 is absent.
    Buffer.from([0, 0, 17, 0, 0, 1]),
    Buffer.alloc(16),
    mmdbValue({ country: { iso_code: country, names: { en: country } } }),
    Buffer.from('abcdef4d61784d696e642e636f6d', 'hex'),
    mmdbValue({ record_size: 24, node_count: 1, ip_version: 4, database_type: databaseType, binary_format_major_version: 2 }),
  ])
}

const oldDatabase = cityDatabase('CA')
const newDatabase = cityDatabase('US')
const invalidDatabase = Buffer.from('not an mmdb')
const asnDatabase = cityDatabase('US', 'GeoLite2-ASN')

/** @param {Buffer} contents @param {string} publishedAt */
function release (contents, publishedAt) {
  return { size: contents.length, sha256: createHash('sha256').update(contents).digest('hex'), publishedAt }
}

const previous = release(oldDatabase, '2026-01-01T00:00:00Z')
const current = release(newDatabase, '2026-01-02T00:00:00Z')

/**
 * @param {GeoipRelease} release
 * @param {GeoipRelease[]} [previousReleases]
 * @returns {GeoipManifest}
 */
function manifestFor (release, previousReleases = []) {
  return { ...release, editionId: 'GeoLite2-City', maxmind: {}, previousReleases }
}

/** @param {TestContext} t */
async function tempCache (t) {
  const dir = await mkdtemp(join(tmpdir(), 'geoip-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return { dir, path: join(dir, 'GeoLite2-City.mmdb') }
}

for (const { name, release: candidate, bytes } of [
  { name: 'wrong size', release: current, bytes: invalidDatabase },
  { name: 'wrong hash', release: current, bytes: oldDatabase },
  { name: 'unreadable MMDB', release: release(invalidDatabase, current.publishedAt), bytes: invalidDatabase },
  { name: 'a non-City MMDB', release: release(asnDatabase, current.publishedAt), bytes: asnDatabase },
]) {
  test(`GeoIP bootstraps a retained release when the current release has ${name}`, async t => {
    const { dir, path } = await tempCache(t)
    const downloadRelease = t.mock.fn(async (/** @type {typeof current} */ requested, /** @type {string} */ destination) => {
      await writeFile(destination, requested.sha256 === candidate.sha256 ? bytes : oldDatabase)
    })
    const log = { warn: t.mock.fn() }
    await bootstrapGeoip({
      path,
      log,
      storage: {
        getCurrentManifest: async () => manifestFor(candidate, [previous]),
        downloadRelease,
      },
    })
    assert.deepEqual(downloadRelease.mock.calls.map(call => call.arguments[0].sha256), [candidate.sha256, previous.sha256])
    assert.equal(log.warn.mock.callCount(), 1)
    assert.deepEqual(await readFile(path), oldDatabase)
    assert.deepEqual(await readdir(dir), ['GeoLite2-City.mmdb'])
  })
}

test('GeoIP gives a slow current download priority over two retained releases', { timeout: 5_000 }, async t => {
  const { path } = await tempCache(t)
  const oldest = release(cityDatabase('GB'), '2025-12-31T00:00:00Z')
  const downloadRelease = t.mock.fn(async (/** @type {GeoipRelease} */ requested, /** @type {string} */ destination) => {
    assert.equal(requested.sha256, current.sha256, 'A healthy current download should not fall back')
    await sleep(650, undefined, { signal: t.signal })
    await writeFile(destination, newDatabase)
  })
  await bootstrapGeoip({
    path,
    timeoutMs: 1_500,
    log: { warn: t.mock.fn() },
    storage: { getCurrentManifest: async () => manifestFor(current, [previous, oldest]), downloadRelease },
  })
  assert.equal(downloadRelease.mock.callCount(), 1)
  assert.deepEqual(await readFile(path), newDatabase)
})

test('GeoIP installs a retained release when the current download stalls', { timeout: 5_000 }, async t => {
  const { dir, path } = await tempCache(t)
  /** @type {PromiseWithResolvers<void>} */
  const finishCurrent = Promise.withResolvers()
  t.after(() => finishCurrent.resolve())
  /** @type {AbortSignal | undefined} */
  let currentSignal
  const downloadRelease = t.mock.fn(async (/** @type {GeoipRelease} */ requested, /** @type {string} */ destination, /** @type {AbortSignal | undefined} */ signal) => {
    if (requested.sha256 === current.sha256) {
      currentSignal = signal
      await finishCurrent.promise
      await writeFile(destination, newDatabase)
    } else {
      assert.ok(currentSignal?.aborted)
      assert.equal(signal?.aborted, false)
      await writeFile(destination, oldDatabase)
    }
  })
  await bootstrapGeoip({
    path,
    timeoutMs: 1_000,
    log: { warn: t.mock.fn() },
    storage: { getCurrentManifest: async () => manifestFor(current, [previous]), downloadRelease },
  })
  assert.deepEqual(downloadRelease.mock.calls.map(call => call.arguments[0].sha256), [current.sha256, previous.sha256])
  assert.deepEqual(await readFile(path), oldDatabase)

  finishCurrent.resolve()
  while ((await readdir(dir)).length !== 1) await sleep(20, undefined, { signal: t.signal })
  assert.deepEqual(await readdir(dir), ['GeoLite2-City.mmdb'])
  assert.deepEqual(await readFile(path), oldDatabase)
})

test('GeoIP keeps a newer validated cache when the current download fails', async t => {
  const { dir, path } = await tempCache(t)
  await writeFile(path, newDatabase)
  const newest = release(cityDatabase('GB'), '2026-01-03T00:00:00Z')
  const downloadRelease = t.mock.fn(async (/** @type {typeof current} */ _release, /** @type {string} */ destination) => {
    await writeFile(destination, invalidDatabase)
    throw new Error('B2 interrupted the download', { cause: { authorization: 'fake-api-secret' } })
  })
  const warn = t.mock.fn()
  await bootstrapGeoip({
    path,
    log: { warn },
    storage: {
      getCurrentManifest: async () => manifestFor(newest, [previous, current]),
      downloadRelease,
    },
  })
  assert.equal(downloadRelease.mock.callCount(), 1)
  assert.deepEqual(warn.mock.calls[0]?.arguments, [{ stage: 'download' }, 'GeoIP release could not be staged'])
  assert.deepEqual(await readFile(path), newDatabase)
  assert.deepEqual(await readdir(dir), ['GeoLite2-City.mmdb'])
})

test('GeoIP does not download a current release already validated in the cache', async t => {
  const { path } = await tempCache(t)
  await writeFile(path, newDatabase)
  const downloadRelease = t.mock.fn(async () => { assert.fail('Unexpected download') })
  await bootstrapGeoip({
    path,
    log: { warn: t.mock.fn() },
    storage: { getCurrentManifest: async () => manifestFor(current), downloadRelease },
  })
  assert.equal(downloadRelease.mock.callCount(), 0)
})

test('GeoIP does not stage a release when the manifest arrives after timeout', async t => {
  const { dir, path } = await tempCache(t)
  /** @type {PromiseWithResolvers<GeoipManifest>} */
  const manifest = Promise.withResolvers()
  const downloadRelease = t.mock.fn(async () => { assert.fail('Unexpected download') })
  await assert.rejects(bootstrapGeoip({
    path,
    timeoutMs: 10,
    log: { warn: t.mock.fn() },
    storage: { getCurrentManifest: () => manifest.promise, downloadRelease },
  }), /GeoIP bootstrap timed out/)
  manifest.resolve(manifestFor(current))
  await setImmediate()
  assert.equal(downloadRelease.mock.callCount(), 0)
  assert.deepEqual(await readdir(dir), [])
})

test('GeoIP does not promote a download that completes after timeout', { timeout: 5_000 }, async t => {
  const { dir, path } = await tempCache(t)
  await writeFile(path, oldDatabase)
  const getCurrentManifest = t.mock.fn(async (/** @type {AbortSignal | undefined} */ _signal) => manifestFor(current))
  /** @type {PromiseWithResolvers<AbortSignal | undefined>} */
  const started = Promise.withResolvers()
  /** @type {PromiseWithResolvers<void>} */
  const finish = Promise.withResolvers()
  const bootstrap = bootstrapGeoip({
    path,
    timeoutMs: 250,
    log: { warn: t.mock.fn() },
    storage: {
      getCurrentManifest,
      async downloadRelease (_release, destination, signal) {
        started.resolve(signal)
        await finish.promise
        await writeFile(destination, newDatabase)
      },
    },
  })
  const [signal] = await Promise.all([started.promise, assert.rejects(bootstrap, /GeoIP bootstrap timed out/)])
  finish.resolve()
  assert.ok(signal?.aborted)
  assert.equal(signal, getCurrentManifest.mock.calls[0]?.arguments[0])
  while ((await readdir(dir)).length !== 1) await sleep(20, undefined, { signal: t.signal })
  assert.deepEqual(await readFile(path), oldDatabase)
})

/**
 * @param {TestContext} t
 * @param {Record<string, unknown>} geoipConfig
 * @param {string[]} [logs]
 * @param {{ inspection?: boolean }} [options]
 */
async function startGeoip (t, geoipConfig, logs = [], options = {}) {
  const app = Fastify({
    logger: {
      stream: new Writable({
        write (chunk, _encoding, callback) {
          logs.push(String(chunk))
          callback()
        },
      }),
    },
  })
  t.after(() => app.close())
  const config = loadConfig('api', {
    dotEnvPath: false,
    processEnv: {},
    envData: { COOKIE_SECRET: 'test-cookie', JWT_SECRET: 'test-jwt' },
  })
  app.register(fp(async instance => {
    instance.decorate('config', { ...config, GEOIP_BOOTSTRAP_ENABLED: true, ...geoipConfig })
  }, { name: 'env' }))
  app.register(geoipPlugin, options)
  await app.ready()
  return app
}

test('GeoIP starts without a database or storage credentials', async t => {
  const { dir } = await tempCache(t)
  const app = await startGeoip(t, { GEOIP_DATA_DIR: dir, GEOIP_STORE_DIR: join(dir, 'store') })
  assert.equal(app.geoip, undefined)
})

/** @param {string} dir */
async function seedLocalStore (dir) {
  const source = join(dir, 'source.mmdb')
  await writeFile(source, newDatabase)
  const storeVars = /** @type {const} */ ({
    GEOIP_STORAGE_DRIVER: 'local',
    GEOIP_STORE_DIR: join(dir, 'store'),
    GEOIP_STORAGE_PREFIX: 'test/nested',
  })
  const storage = createGeoipStorage(storeVars)
  await storage.uploadRelease(current, source, {})
  await storage.publishCurrentManifest(manifestFor(current))
  return storeVars
}

test('GeoIP installs and serves a City database from local storage without credentials', async t => {
  const { dir, path } = await tempCache(t)
  const storeVars = await seedLocalStore(dir)
  const app = await startGeoip(t, { GEOIP_DATA_DIR: dir, ...storeVars })
  assert.equal(app.geoip?.lookup('8.8.8.8')?.flag_emoji, '🇺🇸')
  assert.deepEqual(await readFile(path), newDatabase)
})

test('GeoIP inspection does not replace the cache from local storage', async t => {
  const { dir, path } = await tempCache(t)
  await writeFile(path, oldDatabase)
  const storeVars = await seedLocalStore(dir)
  const app = await startGeoip(t, { GEOIP_DATA_DIR: dir, ...storeVars }, [], { inspection: true })
  assert.equal(app.geoip?.lookup('8.8.8.8')?.flag_emoji, '🇨🇦')
  assert.deepEqual(await readFile(path), oldDatabase)
})

test('GeoIP inspection skips B2 even with API read credentials', async t => {
  const { dir, path } = await tempCache(t)
  await writeFile(path, oldDatabase)
  const send = t.mock.method(S3Client.prototype, 'send', () => { assert.fail('Unexpected B2 call') })
  const app = await startGeoip(t, {
    GEOIP_DATA_DIR: dir,
    GEOIP_STORAGE_DRIVER: 'b2',
    GEOIP_B2_BUCKET: 'test-bucket',
    GEOIP_B2_REGION: 'us-west-004',
    GEOIP_B2_ENDPOINT: 'https://b2.invalid',
    GEOIP_B2_READ_ACCESS_KEY_ID: 'api-key-id',
    GEOIP_B2_READ_SECRET_ACCESS_KEY: 'api-secret',
  }, [], { inspection: true })
  assert.equal(send.mock.callCount(), 0)
  assert.equal(app.geoip?.lookup('8.8.8.8')?.flag_emoji, '🇨🇦')
  assert.deepEqual(await readFile(path), oldDatabase)
})

test('GeoIP ignores worker B2 credentials when API read credentials are missing', async t => {
  const { dir, path } = await tempCache(t)
  await writeFile(path, oldDatabase)
  const send = t.mock.method(S3Client.prototype, 'send', () => { assert.fail('Unexpected B2 call') })
  const app = await startGeoip(t, {
    GEOIP_DATA_DIR: dir,
    GEOIP_STORAGE_DRIVER: 'b2',
    GEOIP_B2_BUCKET: 'test-bucket',
    GEOIP_B2_REGION: 'us-west-004',
    GEOIP_B2_ENDPOINT: 'https://b2.invalid',
    GEOIP_B2_ACCESS_KEY_ID: 'worker-key-id',
    GEOIP_B2_SECRET_ACCESS_KEY: 'worker-secret',
  })
  assert.equal(send.mock.callCount(), 0)
  assert.equal(app.geoip?.lookup('8.8.8.8')?.flag_emoji, '🇨🇦')
})

test('GeoIP uses API-scoped B2 credentials and serves the cache on a manifest error', async t => {
  const { dir, path } = await tempCache(t)
  await writeFile(path, oldDatabase)
  /** @type {{ accessKeyId: string, secretAccessKey: string } | undefined} */
  let usedCredentials
  const send = t.mock.method(S3Client.prototype, 'send', /** @this {S3Client} */ async function () {
    const { accessKeyId, secretAccessKey } = await this.config.credentials()
    usedCredentials = { accessKeyId, secretAccessKey }
    throw new Error(`B2 rejected key ${accessKeyId}`, { cause: { authorization: secretAccessKey } })
  })
  /** @type {string[]} */
  const logs = []
  const app = await startGeoip(t, {
    GEOIP_DATA_DIR: dir,
    GEOIP_STORAGE_DRIVER: 'b2',
    GEOIP_B2_BUCKET: 'test-bucket',
    GEOIP_B2_REGION: 'us-west-004',
    GEOIP_B2_ENDPOINT: 'https://b2.invalid',
    GEOIP_B2_ACCESS_KEY_ID: 'worker-key-id',
    GEOIP_B2_SECRET_ACCESS_KEY: 'worker-secret',
    GEOIP_B2_READ_ACCESS_KEY_ID: 'api-key-id',
    GEOIP_B2_READ_SECRET_ACCESS_KEY: 'api-secret',
  }, logs)
  assert.match(logs.join(''), /GeoIP bootstrap failed/)
  assert.doesNotMatch(logs.join(''), /api-key-id|api-secret|authorization/)
  assert.equal(send.mock.callCount(), 1)
  assert.deepEqual(usedCredentials, { accessKeyId: 'api-key-id', secretAccessKey: 'api-secret' })
  assert.equal(app.geoip?.lookup('8.8.8.8')?.flag_emoji, '🇨🇦')
})

for (const { name, initial } of [
  { name: 'a missing cache', initial: null },
  { name: 'an invalid City cache', initial: asnDatabase },
]) {
  test(`GeoIP picks up an atomic local install after starting with ${name}`, { timeout: 12_000 }, async t => {
    const { dir, path } = await tempCache(t)
    if (initial) await writeFile(path, initial)
    const app = await startGeoip(t, { GEOIP_DATA_DIR: dir, GEOIP_BOOTSTRAP_ENABLED: false })
    const lookup = () => app.geoip?.lookup('8.8.8.8')
    assert.equal(app.geoip, undefined)

    const next = join(dir, 'next.mmdb')
    await writeFile(next, newDatabase)
    await rename(next, path)
    while (lookup()?.flag_emoji !== '🇺🇸') {
      await sleep(100, undefined, { signal: t.signal })
    }
  })
}

test('GeoIP observes atomic replacement but retains the last usable City reader', { timeout: 18_000 }, async t => {
  const { dir, path } = await tempCache(t)
  await writeFile(path, oldDatabase)
  const storeVars = await seedLocalStore(dir)
  /** @type {string[]} */
  const logs = []
  const app = await startGeoip(t, { GEOIP_DATA_DIR: dir, GEOIP_BOOTSTRAP_ENABLED: false, ...storeVars }, logs)
  assert.equal(app.geoip?.lookup('8.8.8.8')?.flag_emoji, '🇨🇦')
  assert.equal(app.geoip.lookup(''), null)
  assert.equal(app.geoip.lookup('invalid'), null)
  assert.equal(app.geoip.lookup('200.1.2.3'), null)

  const next = join(dir, 'next.mmdb')
  await writeFile(next, asnDatabase)
  await rename(next, path)
  // The file watcher detects replacements on its polling interval.
  while (!logs.some(line => line.includes('keeping existing data'))) {
    await sleep(100, undefined, { signal: t.signal })
  }
  assert.equal(app.geoip.lookup('8.8.8.8')?.flag_emoji, '🇨🇦')

  await writeFile(next, newDatabase)
  await rename(next, path)
  while (app.geoip.lookup('8.8.8.8')?.flag_emoji !== '🇺🇸') {
    await sleep(100, undefined, { signal: t.signal })
  }
})
