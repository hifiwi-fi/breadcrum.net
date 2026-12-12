import { isIP } from 'node:net'
import ipaddr from 'ipaddr.js'

export const maxUrlLength = 2048
const globalV6 = ipaddr.IPv6.parse('2000::')
const forbiddenUrlChars = /[\p{Cc}\\]/u

/** @param {string} address */
export function isPublicAddress (address) {
  // Azure's host-platform virtual IP is not an ordinary public destination.
  if (isIP(address) === 0 || address.includes('%') || address === '168.63.129.16') return false
  const ip = ipaddr.parse(address)
  if (ip.range() !== 'unicast') return false
  return ip instanceof ipaddr.IPv4 || ip.match(globalV6, 3)
}

/** @param {URL} url */
export function feedHostname (url) {
  return url.hostname.replace(/^\[|\]$/g, '')
}

/**
 * WHATWG parsing canonicalizes host case, IDNs and default ports without
 * changing feed-specific query parameters or rewriting website hosts.
 * @param {string | URL} input
 * @param {{ base?: URL, allowFragment?: boolean }} [options]
 */
export function parsePublicUrl (input, { base, allowFragment = false } = {}) {
  const raw = input.toString()
  const value = raw.trim()
  const absolute = /^https?:\/\/[^/?#]/i.test(value)
  if (!value || raw.length > maxUrlLength || forbiddenUrlChars.test(raw) ||
    ((!base || /^[a-z][a-z\d+.-]*:/i.test(value)) && !absolute)) {
    throw new Error('Invalid feed URL')
  }
  const url = new URL(value, base)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
    /^(?:https?:)?\/{2,}[^/?#]*@/i.test(value) || (!allowFragment && url.href.includes('#')) ||
    url.href.length > maxUrlLength) {
    throw new Error('Invalid feed URL')
  }
  const hostname = feedHostname(url)
  if (isIP(hostname)) {
    if (!isPublicAddress(hostname)) throw new Error('Non-public feed address')
  } else {
    const dnsName = hostname.replace(/\.$/, '')
    const labels = dnsName.split('.')
    if (dnsName.length > 253 || labels.length < 2 ||
      labels.some(label => !/^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/.test(label)) ||
      /(?:^|\.)(?:localhost|local|internal|test|invalid|example|onion|arpa)$/.test(dnsName)) {
      throw new Error('Non-public feed hostname')
    }
  }
  return url
}

/**
 * Check literal destinations without doing DNS for links we will not fetch.
 * @param {string | undefined} value
 * @param {URL} [base]
 */
export function publicLink (value, base) {
  if (!value || value.trim().startsWith('#')) return null
  try {
    return parsePublicUrl(value, { ...(base && { base }), allowFragment: true })
  } catch {
    return null
  }
}
