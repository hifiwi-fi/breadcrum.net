import { createHash } from 'node:crypto'
import { lookup as dnsLookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { Transform, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib'
import { Agent, request as httpRequest } from 'undici'
import { looksLikeHtml } from './feed-html.js'
import { feedHostname, isPublicAddress, parsePublicUrl } from './feed-url.js'
import { maxFeedBytes, parseFeed } from './parse-feed.js'

/** @import { LookupAddress } from 'node:dns' */
/** @import { LookupFunction } from 'node:net' */
/** @import { Readable } from 'node:stream' */
/** @import { Dispatcher } from 'undici' */

const maxRedirects = 5
const redirectStatus = new Set([301, 302, 303, 307, 308])
const accept = 'application/rss+xml, application/atom+xml, application/xml;q=0.9, text/xml;q=0.9, text/html;q=0.8, application/xhtml+xml;q=0.8, */*;q=0.1'
const knownTypes = new Set(['application/rss+xml', 'application/atom+xml', 'application/xml', 'text/xml', 'text/html', 'application/xhtml+xml'])
const userAgent = 'Breadcrum-Feed-Poller/1.0 (+https://breadcrum.net/)'

/** @typedef {{ etag?: string | null | undefined, lastModified?: string | null | undefined }} FeedFetchOptions */
/** @typedef {Pick<Dispatcher.ResponseData, 'headers' | 'statusCode'> & { body: Readable }} HttpResponse */
/**
 * @typedef {object} FeedResponse
 * @property {string} url
 * @property {number} status
 * @property {string} body
 * @property {string | null} etag
 * @property {string | null} lastModified
 * @property {number | null} retryAfter
 * @property {number | null} cacheMaxAge
 */

/** @param {string} hostname @param {LookupAddress[]} addresses @returns {LookupFunction} */
export function pinnedLookup (hostname, addresses) {
  return (requested, options, callback) => {
    const matches = addresses.filter(address => !options.family || options.family === address.family)
    const first = matches[0]
    if (requested !== hostname || !first) {
      callback(new Error('No validated address for feed connection'), '', 0)
    } else if (options.all) {
      callback(null, matches)
    } else {
      callback(null, first.address, first.family)
    }
  }
}

/** @param {Dispatcher.ResponseData['headers']} headers @param {string} name */
function header (headers, name) {
  const value = headers[name]
  return typeof value === 'string' ? value.trim() || null : null
}

/** @param {string | null} value */
function deltaSeconds (value) {
  if (!value || !/^\d+$/.test(value)) return null
  return Math.min(Number(value), Number.MAX_SAFE_INTEGER)
}

/** @param {string | null} value */
function retrySeconds (value) {
  if (!value) return null
  const seconds = deltaSeconds(value)
  if (seconds !== null) return seconds
  if (!/^[a-z]{3},? /i.test(value)) return null
  const date = Date.parse(value)
  return Number.isFinite(date) ? Math.max(0, Math.ceil((date - Date.now()) / 1000)) : null
}

/** @param {Dispatcher.ResponseData['headers']} headers */
function cacheSeconds (headers) {
  const cacheControl = headers['cache-control']
  const value = Array.isArray(cacheControl) ? cacheControl.join(',') : cacheControl ?? ''
  if (/(?:^|,)\s*(?:no-cache|no-store)\s*(?:=|,|$)/i.test(value)) return 0
  const age = deltaSeconds(header(headers, 'age')) ?? 0
  const maxima = [...value.matchAll(/(?:^|,)\s*max-age\s*=\s*(?:"(\d+)"|(\d+))\s*(?=,|$)/gi)]
  if (!maxima.length) return null
  return Math.max(0, Math.min(...maxima.map(match => deltaSeconds(match[1] ?? match[2] ?? null) ?? 0)) - age)
}

/** @param {number} limit */
function byteLimit (limit) {
  let bytes = 0
  return new Transform({
    transform (chunk, _encoding, callback) {
      bytes += chunk.length
      if (bytes > limit) callback(new Error('Feed response exceeds byte limit'))
      else callback(null, chunk)
    },
  })
}

/** @param {HttpResponse} response @param {AbortSignal} signal @param {number} maxBytes */
async function readBody (response, signal, maxBytes) {
  const encoding = header(response.headers, 'content-encoding')?.toLowerCase()
  const decode = encoding === 'gzip'
    ? createGunzip()
    : encoding === 'br'
      ? createBrotliDecompress()
      : encoding === 'deflate' ? createInflate() : null
  if (!decode && encoding && encoding !== 'identity') throw new Error('Unsupported feed response encoding')
  /** @type {Buffer[]} */
  const chunks = []
  const collect = new Writable({
    write (chunk, _encoding, callback) {
      chunks.push(chunk)
      callback()
    },
  })
  const decompress = decode ? [decode, byteLimit(maxBytes)] : []
  await pipeline(response.body, byteLimit(maxBytes), ...decompress, collect, { signal })
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks))
}

/**
 * Deterministic fingerprint of bounded UTF-8 response bytes, before parsing.
 * @param {string} body
 */
export function fingerprintFeed (body) {
  if (Buffer.byteLength(body) > maxFeedBytes) throw new Error('Feed response exceeds byte limit')
  return createHash('sha256').update(body).digest('hex')
}

/** @template T @param {Promise<T>} pending @param {AbortSignal} signal */
async function abortable (pending, signal) {
  /** @type {(() => void) | undefined} */
  let abort
  /** @type {Promise<never>} */
  const timeout = new Promise((_resolve, reject) => {
    abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
  })
  try {
    return await Promise.race([pending, timeout])
  } finally {
    if (abort) signal.removeEventListener('abort', abort)
  }
}

/**
 * Build an isolated fetcher for tests; production uses the shared instance.
 * @param {{
 *   lookup?: (hostname: string, options: { all: true }) => Promise<LookupAddress[]>,
 *   request?: (url: URL, options: Parameters<typeof httpRequest>[1]) => Promise<HttpResponse>,
 *   headerMs?: number, bodyMs?: number, totalMs?: number, maxBytes?: number,
 *   perHost?: number, global?: number, document?: boolean
 * }} [config]
 */
export function createFeedFetcher ({
  lookup = dnsLookup, request = httpRequest, headerMs = 5000, bodyMs = 10_000, totalMs = 25_000,
  perHost = 2, global = 16, maxBytes = maxFeedBytes, document = false,
} = {}) {
  const bytes = Math.min(maxFeedBytes, maxBytes)
  let active = 0
  /** @type {Map<string, number>} */
  const hosts = new Map()

  /** @param {URL} url @param {Record<string, string>} headers @param {AbortSignal} total */
  async function fetchHop (url, headers, total) {
    const hostname = feedHostname(url)
    const hostKey = hostname.replace(/\.$/, '')
    const hostActive = hosts.get(hostKey) ?? 0
    if (active >= global || hostActive >= perHost) throw new Error('Feed fetch concurrency limit reached')
    active++
    hosts.set(hostKey, hostActive + 1)
    const headerDeadline = AbortSignal.any([total, AbortSignal.timeout(headerMs)])
    const requestAbort = new AbortController()
    const abortHeaders = () => requestAbort.abort(headerDeadline.reason)
    headerDeadline.addEventListener('abort', abortHeaders, { once: true })
    const work = async () => {
      /** @type {Agent | undefined} */
      let dispatcher
      /** @type {HttpResponse | undefined} */
      let response
      try {
        const family = isIP(hostname)
        // Resolve absolute DNS names to avoid OS search-suffix expansion.
        const addresses = family ? [{ family, address: hostname }] : await lookup(hostKey + '.', { all: true })
        headerDeadline.throwIfAborted()
        if (!addresses.length || addresses.some(({ address, family }) => !isPublicAddress(address) || isIP(address) !== family)) {
          throw new Error('Feed hostname does not resolve exclusively to public addresses')
        }
        // Preserve the original hostname for Host, SNI and certificate validation.
        dispatcher = new Agent({ connect: { lookup: pinnedLookup(hostname, addresses), rejectUnauthorized: true }, maxHeaderSize: 16 * 1024 })
        response = await request(url, { dispatcher, headers, signal: requestAbort.signal })
        headerDeadline.throwIfAborted()
        headerDeadline.removeEventListener('abort', abortHeaders)
        const { statusCode: status, headers: received } = response
        const location = redirectStatus.has(status) ? header(received, 'location') : null
        let body = ''
        if (status === 200) {
          body = await readBody(response, AbortSignal.any([total, AbortSignal.timeout(bodyMs)]), bytes)
          const type = header(received, 'content-type')?.split(';', 1)[0]?.trim().toLowerCase()
          if (document) {
            if (type !== 'text/html' && type !== 'application/xhtml+xml' && !looksLikeHtml(body)) {
              throw new Error('Expected an HTML document')
            }
          } else if (type ? !knownTypes.has(type) : !looksLikeHtml(body)) {
            try {
              parseFeed(body, url, { maxEntries: 1 })
            } catch {
              throw new Error('Unsupported feed response content type')
            }
          }
        }
        return {
          location,
          result: {
            url: url.href,
            status,
            body,
            etag: header(received, 'etag'),
            lastModified: header(received, 'last-modified'),
            retryAfter: status >= 400 ? retrySeconds(header(received, 'retry-after')) : null,
            cacheMaxAge: cacheSeconds(received),
          },
        }
      } finally {
        headerDeadline.removeEventListener('abort', abortHeaders)
        response?.body.destroy()
        try {
          await dispatcher?.destroy()
        } finally {
          active--
          const remaining = (hosts.get(hostKey) ?? 1) - 1
          if (remaining) hosts.set(hostKey, remaining)
          else hosts.delete(hostKey)
        }
      }
    }
    // DNS lookup itself is not cancellable. Keep its slot until it settles,
    // even if the caller has already received a timeout.
    return abortable(work(), requestAbort.signal)
  }

  /** @param {string | URL} input @param {FeedFetchOptions} [options] @param {AbortSignal} [signal] @returns {Promise<FeedResponse>} */
  return async function fetchFeed (input, { etag, lastModified } = {}, signal) {
    let url = parsePublicUrl(input)
    const deadline = AbortSignal.timeout(totalMs)
    const total = signal ? AbortSignal.any([deadline, signal]) : deadline
    total.throwIfAborted()
    /** @type {Record<string, string>} */
    const headers = { accept: document ? 'text/html, application/xhtml+xml;q=0.9' : accept, 'accept-encoding': 'gzip, br, deflate', 'user-agent': userAgent }
    if (etag) headers['if-none-match'] = etag
    if (lastModified) headers['if-modified-since'] = lastModified
    const visited = new Set([url.href])
    for (let hops = 0; ; hops++) {
      const { location, result } = await fetchHop(url, headers, total)
      if (!location) return result
      if (hops >= maxRedirects) throw new Error('Too many feed redirects')
      const next = parsePublicUrl(location, { base: url, allowFragment: true })
      next.hash = ''
      if (visited.has(next.href)) throw new Error('Feed redirect loop')
      visited.add(next.href)
      if (url.origin !== next.origin) {
        delete headers['if-none-match']
        delete headers['if-modified-since']
      }
      url = next
    }
  }
}

export const fetchFeed = createFeedFetcher()

const fetchDocument = createFeedFetcher({ document: true })

/** @param {URL} input @param {AbortSignal} [signal] */
export async function fetchPublicDocument (input, signal) {
  const url = new URL(input)
  url.hash = ''
  const response = await fetchDocument(url, {}, signal)
  if (response.status !== 200) throw new Error(`Document returned HTTP ${response.status}`)
  return response.body
}
