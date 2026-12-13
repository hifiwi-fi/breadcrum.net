// Search Name: URL Validation Rules

import dns from 'node:dns/promises'
import { isIP } from 'node:net'
import { setTimeout } from 'node:timers/promises'
import ipaddr from 'ipaddr.js'

/** @import { LookupAddress } from 'node:dns' */
/** @import { LookupFunction } from 'node:net' */
/** @import { FastifyBaseLogger } from 'fastify' */

const globalIPv6 = ipaddr.IPv6.parseCIDR('2000::/3')

/**
 * @param {URL} url
 * @returns {Promise<[LookupAddress, ...LookupAddress[]]>}
 */
async function resolvePublicHttpAddresses (url) {
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Destination requires an HTTP(S) URL without credentials')
  }

  const hostname = url.hostname.replace(/^\[|\]$/g, '')
  if (hostname.replace(/\.$/, '') === 'metadata.google.internal') {
    throw new Error('Destination cannot be a metadata endpoint')
  }

  const family = isIP(hostname)
  const addresses = family ? [{ address: hostname, family }] : await dns.lookup(hostname, { all: true })
  const [first, ...rest] = addresses
  if (!first || addresses.some(({ address }) => {
    const ip = ipaddr.process(address)
    return ip.range() !== 'unicast' || (ip.kind() === 'ipv6' && !ip.match(globalIPv6))
  })) {
    throw new Error('Destination requires a public IP address')
  }
  return [first, ...rest]
}

/**
 * Pin a client's connection to this URL's validated addresses while preserving Host and TLS identity.
 * Create a new lookup for each redirect destination.
 * @param {URL} url
 * @returns {Promise<LookupFunction>}
 */
export async function createPublicHttpLookup (url) {
  const hostname = url.hostname
  const addresses = await resolvePublicHttpAddresses(url)

  // Node skips lookup for IP literals, which were already checked above.
  return (requestedHostname, options, callback) => {
    if (requestedHostname.toLowerCase() !== hostname) {
      return callback(new Error('Pinned lookup hostname does not match the validated destination'), [])
    }

    const family = options?.family === 'IPv4' ? 4 : options?.family === 'IPv6' ? 6 : options?.family
    const matching = family ? addresses.filter(address => address.family === family) : addresses
    const [first] = matching
    if (!first) return callback(new Error('Pinned lookup has no address for the requested family'), [])
    if (options?.all) return callback(null, matching)
    callback(null, first.address, first.family)
  }
}

/**
 * Best-effort precheck for callers that cannot pin DNS at connect time.
 * Use createPublicHttpLookup instead when configuring a client connection.
 * @param {string} urlString
 * @param {FastifyBaseLogger} logger
 * @returns {Promise<boolean>}
 */
export async function isNotSSRF (urlString, logger) {
  try {
    const url = new URL(urlString)
    const first = await resolvePublicHttpAddresses(url)
    await setTimeout(1000)
    const second = await resolvePublicHttpAddresses(url)
    if (!first.every(({ address }) => second.some(next => next.address === address))) {
      throw new Error('DNS rebinding detected')
    }
    return true
  } catch (err) {
    const workingError = err instanceof Error ? err : new Error('Unknown Error Type', { cause: err })
    logger.warn({ err: workingError }, 'URL failed SSRF validation')
    return false
  }
}
