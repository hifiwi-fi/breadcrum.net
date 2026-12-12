import { defaultTreeAdapter as tree, parse } from 'parse5'
import { boundedHtmlTree, looksLikeHtml, walkHtml } from './feed-html.js'
import { parsePublicUrl } from './feed-url.js'
import { parseFeed } from './parse-feed.js'
import { fetchFeed } from './safe-fetch.js'

/** @import { DefaultTreeAdapterTypes } from 'parse5' */
/** @import { FeedResponse } from './safe-fetch.js' */
/** @import { FeedFormat } from './parse-feed.js' */

/**
 * @typedef {object} FeedCandidate
 * @property {string} feed_url
 * @property {string | null} site_url
 * @property {string | null} title
 * @property {string | null} description
 * @property {FeedFormat} format
 */

const maxAlternates = 8
const htmlNamespace = 'http://www.w3.org/1999/xhtml'
const channelId = /^UC[\w-]{22}$/
const playlistId = /^[\w-]{10,128}$/
const youtubeHosts = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com'])

/** @param {URL} page */
function isYouTube (page) {
  return youtubeHosts.has(page.hostname.replace(/\.$/, '')) && !page.port
}

/** @param {'channel_id' | 'playlist_id'} kind @param {string} id */
function youtubeFeedUrl (kind, id) {
  const feed = new URL('https://www.youtube.com/feeds/videos.xml')
  feed.searchParams.set(kind, id)
  return feed
}

/** @param {URL} page */
function youtubeChannel (page) {
  const match = /^\/channel\/([^/]+)\/?$/.exec(page.pathname)
  return match?.[1] && channelId.test(match[1]) ? match[1] : null
}

const providers = [{
  /** @param {URL} page */
  direct (page) {
    if (!isYouTube(page)) return null
    const id = youtubeChannel(page)
    if (id) return youtubeFeedUrl('channel_id', id)
    const list = page.searchParams.get('list')
    return /^\/(?:watch|playlist)\/?$/.test(page.pathname) && list && playlistId.test(list)
      ? youtubeFeedUrl('playlist_id', list)
      : null
  },
  /** @param {URL} page @param {{ canonical: URL | null, channel: string | null }} metadata */
  fromHtml (page, { canonical, channel }) {
    if (!isYouTube(page) || page.pathname === '/feeds/videos.xml') return null
    const id = canonical && isYouTube(canonical) ? youtubeChannel(canonical) ?? channel : channel
    return id ? youtubeFeedUrl('channel_id', id) : null
  },
}]

/** @param {DefaultTreeAdapterTypes.Element} node @param {string} name */
function attr (node, name) {
  return node.attrs.find(attr => attr.name === name && !attr.namespace)?.value
}

/** @param {string | undefined} value @param {URL | null} base */
function feedLink (value, base) {
  if (!value || value.trim().startsWith('#')) return null
  try {
    const url = parsePublicUrl(value, base ? { base, allowFragment: true } : { allowFragment: true })
    url.hash = ''
    return url
  } catch {
    return null
  }
}

/** @param {string} body @param {URL} page */
function htmlLinks (body, page) {
  if (!looksLikeHtml(body)) return null
  const document = parse(body, { treeAdapter: boundedHtmlTree(50_000) })
  /** @type {URL | null} */
  let base = page
  let foundBase = false
  /** @type {URL | null} */
  let canonical = null
  /** @type {string | null} */
  let channel = null
  /** @type {Map<string, URL>} */
  const links = new Map()
  walkHtml(document, node => {
    if (!tree.isElementNode(node)) return
    if (node.namespaceURI !== htmlNamespace) return false
    if (!foundBase && node.tagName === 'base' && node.parentNode && tree.isElementNode(node.parentNode) && node.parentNode.tagName === 'head') {
      const href = attr(node, 'href')
      if (href !== undefined) {
        base = href ? feedLink(href, page) : page
        foundBase = true
      }
    }
  })
  walkHtml(document, node => {
    if (!tree.isElementNode(node)) return
    if (node.namespaceURI !== htmlNamespace) return false
    if (node.tagName === 'meta' && attr(node, 'itemprop')?.toLowerCase() === 'channelid') {
      const value = attr(node, 'content')
      if (!channel && value && channelId.test(value)) channel = value
    }
    if (node.tagName !== 'link') return
    const rel = attr(node, 'rel')?.toLowerCase().trim().split(/\s+/) ?? []
    if (rel.includes('canonical') && !canonical) canonical = feedLink(attr(node, 'href'), base)
    if (links.size >= maxAlternates || !rel.includes('alternate')) return
    const type = attr(node, 'type')?.split(';', 1)[0]?.trim().toLowerCase()
    if (type !== 'application/rss+xml' && type !== 'application/atom+xml') return
    const url = feedLink(attr(node, 'href'), base)
    if (url) links.set(url.href, url)
  })
  return { links, canonical, channel }
}

/** @param {FeedResponse} response @param {FeedFormat} [expected] @returns {FeedCandidate | null} */
function asCandidate (response, expected) {
  if (response.status !== 200 || !response.body) return null
  try {
    const url = parsePublicUrl(response.url)
    if (isYouTube(url) && url.pathname === '/feeds/videos.xml') expected = 'atom'
    const { title, description, site_url: siteUrl, format, entries } = parseFeed(response.body, url)
    if (!entries.length || (expected && format !== expected)) return null
    return { feed_url: response.url, site_url: siteUrl, title, description, format }
  } catch {
    return null
  }
}

/** @param {typeof fetchFeed} [fetchSource] */
export function createFeedDiscovery (fetchSource = fetchFeed) {
  /** @param {string | URL} input */
  async function validateFeed (input) {
    const candidate = asCandidate(await fetchSource(input))
    if (!candidate) throw new Error('URL did not return an RSS or Atom feed with usable entries')
    return candidate
  }

  /** @param {string | URL} input @returns {Promise<FeedCandidate[]>} */
  async function discoverFeed (input) {
    const url = parsePublicUrl(input)
    const signal = AbortSignal.timeout(30_000)
    const attempted = new Set()
    /** @param {URL} url @param {FeedFormat} [expected] */
    async function candidateAt (url, expected) {
      if (attempted.has(url.href) || signal.aborted) return null
      attempted.add(url.href)
      try {
        return asCandidate(await fetchSource(url, undefined, signal), expected)
      } catch {
        return null
      }
    }
    for (const provider of providers) {
      const direct = provider.direct(url)
      if (!direct) continue
      const candidate = await candidateAt(direct, 'atom')
      if (candidate) return [candidate]
    }
    const response = await fetchSource(url, undefined, signal)
    const direct = asCandidate(response)
    if (direct) return [direct]
    if (response.status !== 200) return []
    const page = parsePublicUrl(response.url)
    attempted.add(page.href)
    const metadata = htmlLinks(response.body, page)
    if (!metadata) return []
    /** @type {Map<string, FeedCandidate>} */
    const results = new Map()
    for (const alternate of metadata.links.values()) {
      const candidate = await candidateAt(alternate)
      if (candidate) results.set(candidate.feed_url, candidate)
    }
    if (!results.size) {
      for (const provider of providers) {
        const fallback = provider.fromHtml(page, metadata)
        if (!fallback) continue
        const candidate = await candidateAt(fallback, 'atom')
        if (candidate) results.set(candidate.feed_url, candidate)
      }
    }
    return [...results.values()]
  }

  return { discoverFeed, validateFeed }
}

export const { discoverFeed, validateFeed } = createFeedDiscovery()
