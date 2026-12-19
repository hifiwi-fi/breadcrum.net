import { parseAtomFeed, parseRssFeed } from 'feedsmith'
import { SaxesParser } from 'saxes'
import { boundText, plainText } from './feed-html.js'
import { parsePublicUrl, publicLink, maxUrlLength } from './feed-url.js'

/** @import { AtomFeed } from 'feedsmith' */

export const maxFeedBytes = 2 * 1024 * 1024
const maxItems = 300
const atomNamespace = 'http://www.w3.org/2005/Atom'

/** @typedef {'rss' | 'atom'} FeedFormat */
/**
 * @typedef {object} FeedEntry
 * @property {string} url
 * @property {string | null} reported_id
 * @property {string | null} title
 * @property {string | null} summary
 * @property {string | null} author_name
 * @property {Date | null} reported_published_time
 * @property {Date} published_time
 * @property {'feed' | 'observed'} published_time_source
 */

export class InvalidFeedError extends Error {}

/**
 * Feedsmith tolerates malformed XML. Check well-formedness and resource budgets
 * before handing it untrusted input, and count items it may silently drop.
 * @param {string} body
 */
function inspectXml (body) {
  if (Buffer.byteLength(body) > maxFeedBytes) throw new InvalidFeedError('Feed is too large')
  const xml = new SaxesParser({ xmlns: true })
  let depth = 0
  let nodes = 0
  let count = 0
  let channels = 0
  let inChannel = false
  /** @type {FeedFormat | undefined} */
  let format
  xml.on('doctype', () => { throw new InvalidFeedError('XML document types are not allowed') })
  xml.on('error', () => { throw new InvalidFeedError('Malformed feed XML') })
  xml.on('opentag', tag => {
    if (++depth > 48 || (nodes += 1 + Object.keys(tag.attributes).length) > 50_000) {
      throw new InvalidFeedError('Feed XML exceeds structural limits')
    }
    if (depth === 1) {
      if (tag.local === 'feed' && tag.uri === atomNamespace) format = 'atom'
      if (tag.local === 'rss' && !tag.uri && tag.attributes['version']?.value === '2.0') format = 'rss'
      if (!format) throw new InvalidFeedError('Expected an RSS 2.0 or Atom 1.0 feed')
    } else if (format === 'rss') {
      if (depth === 2 && !tag.uri && tag.local === 'channel') {
        if (++channels > 1) throw new InvalidFeedError('RSS feed has multiple channels')
        inChannel = true
      }
      if (depth === 3 && inChannel && !tag.uri && tag.local === 'item') count++
    } else if (depth === 2 && tag.uri === atomNamespace && tag.local === 'entry') {
      count++
    }
  })
  xml.on('closetag', () => {
    if (depth === 2) inChannel = false
    depth--
  })
  xml.write(body).close()
  if (!format || (format === 'rss' && channels !== 1)) throw new InvalidFeedError('Invalid feed structure')
  return { format, count }
}

/** @param {string | undefined} raw */
function feedDate (raw) {
  if (!raw || raw.length > 100) return null
  const iso = /^(\d{4})-(\d\d)-(\d\d)(?:T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d))?$/i.exec(raw)
  const rfc = /^(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun),? +)?(\d{1,2}) +(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) +(\d{2}|\d{4}) +(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)? +(?:[+-](?:[01]\d|2[0-3])[0-5]\d|GMT|UT|UTC|[ECMP][SD]T)$/i.exec(raw)
  if (!iso && !rfc) return null
  const year = Number(iso?.[1] ?? rfc?.[3])
  const month = iso ? Number(iso[2]) : ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'].indexOf(rfc?.[2]?.toLowerCase() ?? '') + 1
  const day = Number(iso?.[3] ?? rfc?.[1])
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]
  if (!days || day < 1 || day > days) return null
  const time = Date.parse(rfc ? raw.replace(/ UT$/i, ' GMT') : raw)
  return Number.isFinite(time) && time > 0 ? new Date(time) : null
}

/** @param {AtomFeed.Link<string>[] | undefined} links @param {URL | undefined} base */
function alternate (links, base) {
  for (const link of links ?? []) {
    if (link.rel && !['alternate', atomNamespace + '/alternate', 'http://www.iana.org/assignments/relation/alternate'].includes(link.rel)) continue
    const url = publicLink(link.href, base)
    if (url) return url
  }
  return null
}

/** @param {string | undefined} value @param {URL | undefined} base */
function xmlBase (value, base) {
  // An unsafe base must not turn relative links into URLs on a different host.
  return value ? publicLink(value, base) ?? undefined : base
}

/** @param {AtomFeed.Content | undefined} field @param {number} max */
function atomText (field, max) {
  return plainText(field?.value, max, ['html', 'xhtml', 'text/html', 'application/xhtml+xml'].includes(field?.type?.toLowerCase() ?? ''))
}

/**
 * @param {URL} url
 * @param {string | undefined} id
 * @param {string | null} title
 * @param {string | null} summary
 * @param {string | null} authorName
 * @param {string | undefined} date
 * @param {Date} observedAt
 * @returns {FeedEntry}
 */
function entry (url, id, title, summary, authorName, date, observedAt) {
  const parsed = feedDate(date)
  const reported = parsed && parsed.getTime() <= observedAt.getTime() + 5 * 60_000 ? parsed : null
  return {
    url: url.href,
    reported_id: id ? boundText(id.replace(/\p{Cc}/gu, '').normalize('NFC').trim(), maxUrlLength) : null,
    title,
    summary,
    author_name: authorName,
    reported_published_time: reported,
    published_time: reported ?? observedAt,
    published_time_source: reported ? 'feed' : 'observed',
  }
}

/**
 * Parse bounded feed content without issuing requests. Identity conflicts are
 * intentionally left intact for the persistence layer to resolve as a group.
 * @param {string} body
 * @param {string | URL} url
 * @param {{ maxEntries?: number, observedAt?: Date }} [options]
 */
export function parseFeed (body, url, { maxEntries = maxItems, observedAt = new Date() } = {}) {
  const base = parsePublicUrl(url)
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1 || !Number.isFinite(observedAt.getTime())) {
    throw new TypeError('Invalid feed normalization options')
  }
  const limit = Math.min(maxItems, maxEntries)
  const { format, count } = inspectXml(body)
  /** @type {FeedEntry[]} */
  const entries = []
  const context = { format, entries, truncated: Math.max(0, count - limit) }
  if (format === 'rss') {
    const feed = parseRssFeed(body, { maxItems: limit })
    const feedBase = xmlBase(feed.xml?.base, base)
    for (const item of feed.items ?? []) {
      const itemBase = xmlBase(item.xml?.base, feedBase)
      const permalink = item.guid?.isPermaLink !== false && /^https?:\/\//i.test(item.guid?.value ?? '') ? item.guid?.value : undefined
      const link = publicLink(item.link, itemBase) ?? publicLink(permalink)
      if (link) {
        entries.push(entry(link, item.guid?.value, plainText(item.title, 255),
          plainText(item.description ?? item.content?.encoded, 10_000),
          plainText(item.authors?.[0]?.name ?? item.dc?.creators?.[0], 255), item.pubDate ?? item.dc?.dates?.[0], observedAt))
      }
    }
    return {
      ...context,
      title: plainText(feed.title, 255),
      description: plainText(feed.description, 10_000),
      site_url: publicLink(feed.link, feedBase)?.href ?? null,
      invalid: Math.max(0, Math.min(count, limit) - entries.length)
    }
  }
  const feed = parseAtomFeed(body, { maxItems: limit })
  const feedBase = xmlBase(feed.xml?.base, base)
  for (const item of feed.entries ?? []) {
    const itemBase = xmlBase(item.xml?.base, feedBase)
    const link = alternate(item.links, itemBase)
    if (link) {
      entries.push(entry(link, item.id, atomText(item.title, 255), atomText(item.summary ?? item.content, 10_000),
        plainText(item.authors?.[0]?.name ?? feed.authors?.[0]?.name, 255, false), item.published, observedAt))
    }
  }
  return {
    ...context,
    title: atomText(feed.title, 255),
    description: atomText(feed.subtitle, 10_000),
    site_url: alternate(feed.links, feedBase)?.href ?? null,
    invalid: Math.max(0, Math.min(count, limit) - entries.length)
  }
}
