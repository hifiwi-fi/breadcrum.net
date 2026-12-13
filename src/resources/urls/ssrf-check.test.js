import { test } from 'node:test'
import assert from 'node:assert/strict'
import dns from 'node:dns/promises'
import { createPublicHttpLookup, isNotSSRF } from './ssrf-check.js'

/** @import { FastifyBaseLogger } from 'fastify' */

test('isNotSSRF logs validation failures through the provided logger', async () => {
  /** @type {Array<{obj: unknown, message: string}>} */
  const warnings = []
  const logger = /** @type {FastifyBaseLogger} */ (/** @type {unknown} */ ({
    warn (/** @type {unknown} */ obj, /** @type {string} */ message) {
      warnings.push({ obj, message })
    },
  }))

  const result = await isNotSSRF('not a URL', logger)

  assert.equal(result, false)
  assert.equal(warnings.length, 1)
  assert.equal(warnings[0]?.message, 'URL failed SSRF validation')
  assert.ok(warnings[0]?.obj && typeof warnings[0]?.obj === 'object')
})

test('the precheck and pinned lookup reject the same non-public destinations', async t => {
  const warn = t.mock.fn()
  const logger = /** @type {FastifyBaseLogger} */ (/** @type {unknown} */ ({ warn }))
  const lookup = t.mock.method(dns, 'lookup', async () => [
    { address: '93.184.215.14', family: 4 },
    { address: '::ffff:10.0.0.1', family: 6 },
  ])

  const hostname = 'https://mixed.example/'
  assert.equal(await isNotSSRF(hostname, logger), false)
  await assert.rejects(createPublicHttpLookup(new URL(hostname)), /requires a public IP address/)
  assert.equal(lookup.mock.callCount(), 2)
  assert.equal(warn.mock.callCount(), 1)
})

test('pinned lookup is scoped to its hostname and respects the requested address family', async t => {
  const v4 = { address: '93.184.215.14', family: 4 }
  const v6 = { address: '2606:4700::1111', family: 6 }
  const resolve = t.mock.method(dns, 'lookup', async () => [v4, v6])
  const lookup = await createPublicHttpLookup(new URL('https://public.example/'))

  lookup('other.example', { all: true }, (err, addresses) => {
    assert.match(err?.message ?? '', /hostname does not match/)
    assert.deepEqual(addresses, [])
  })
  lookup('PUBLIC.EXAMPLE', { family: 'IPv6', all: true }, (err, addresses) => {
    assert.ifError(err)
    assert.deepEqual(addresses, [v6])
  })
  lookup('public.example', { family: 4 }, (err, address, family) => {
    assert.ifError(err)
    assert.equal(address, v4.address)
    assert.equal(family, 4)
  })

  resolve.mock.mockImplementation(async () => [v4])
  const ipv4Lookup = await createPublicHttpLookup(new URL('https://public.example/'))
  ipv4Lookup('public.example', { family: 6 }, (err, addresses) => {
    assert.match(err?.message ?? '', /no address for the requested family/)
    assert.deepEqual(addresses, [])
  })
  assert.equal(resolve.mock.callCount(), 2)
})
