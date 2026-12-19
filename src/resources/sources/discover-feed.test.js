import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createFeedDiscovery } from './discover-feed.js'

const origin = 'https://publisher.com'
const youtube = 'https://www.youtube.com'
const channel = 'UCabcdefghijklmnopqrstuv'
const playlist = 'PLabcdefghijklmnopqrstuv'
const channelFeed = `${youtube}/feeds/videos.xml?channel_id=${channel}`
const playlistFeed = `${youtube}/feeds/videos.xml?playlist_id=${playlist}`
const rss = '<rss version="2.0"><channel><title>News</title><link>/site</link><item><link>/entry</link></item></channel></rss>'
const atom = '<feed xmlns="http://www.w3.org/2005/Atom"><title>Videos</title><entry><link href="/watch?v=video"/></entry></feed>'

/** @param {Record<string, string | { url: string, body: string }>} fixtures */
function discovery (fixtures) {
  /** @type {string[]} */
  const calls = []
  const methods = createFeedDiscovery(async input => {
    const url = input.toString()
    calls.push(url)
    assert.ok(Object.hasOwn(fixtures, url), `Unexpected URL ${url}`)
    const value = fixtures[url]
    return {
      url,
      status: 200,
      body: typeof value === 'string' ? value : '',
      etag: null,
      lastModified: null,
      retryAfter: null,
      cacheMaxAge: null,
      ...(typeof value === 'object' ? value : {})
    }
  })
  return { calls, ...methods }
}

test('direct validation uses the final response URL and requires usable entries', async () => {
  const { discoverFeed, validateFeed } = discovery({
    [`${origin}/start`]: { url: `${origin}/redirected/rss`, body: rss },
    [`${origin}/empty`]: '<rss version="2.0"><channel><item><link>http://127.0.0.1</link></item></channel></rss>'
  })
  const expected = { feed_url: `${origin}/redirected/rss`, site_url: `${origin}/site`, title: 'News', description: null, format: 'rss' }
  assert.deepEqual(await validateFeed(`${origin}/start`), expected)
  assert.deepEqual(await discoverFeed(`${origin}/start`), [expected])
  await assert.rejects(validateFeed(`${origin}/empty`), /usable entries/)
})

test('validates multiple relative HTML alternates against the final page and first base', async () => {
  const { calls, discoverFeed } = discovery({
    [`${origin}/start`]: {
      url: `${origin}/relocated/page`, body: `<!doctype html><html><head>
      <base href="../base/"><base href="/ignored/"><link REL="alternate other" TYPE="Application/Rss+Xml" href="news#section">
      <link rel="alternate" type="application/rss+xml" href="news"><link rel="alternate" type="application/atom+xml" href="videos">
      <link rel="alternate" type="application/rss+xml" href="/not-a-feed"><link rel="alternate" type="application/rss+xml" href="http://127.1/rss">
      <template><link rel="alternate" type="application/rss+xml" href="/inert"></template></head></html>`
    },
    [`${origin}/base/news`]: rss,
    [`${origin}/base/videos`]: atom,
    [`${origin}/not-a-feed`]: '<html>Not a feed</html>',
  })
  const candidates = await discoverFeed(`${origin}/start`)
  assert.deepEqual(candidates.map(candidate => [candidate.feed_url, candidate.format]), [[`${origin}/base/news`, 'rss'], [`${origin}/base/videos`, 'atom']])
  assert.deepEqual(calls, [`${origin}/start`, `${origin}/base/news`, `${origin}/base/videos`, `${origin}/not-a-feed`])
})

test('does not rebase relative alternates when the first HTML base is unsafe', async () => {
  const { calls, discoverFeed } = discovery({
    [`${origin}/page`]: `<head><base href="http://127.0.0.1/"><link rel="alternate" type="application/rss+xml" href="feed">
      <link rel="alternate" type="application/rss+xml" href="${origin}/absolute"></head>`,
    [`${origin}/absolute`]: rss,
  })
  assert.deepEqual((await discoverFeed(`${origin}/page`)).map(candidate => candidate.feed_url), [`${origin}/absolute`])
  assert.deepEqual(calls, [`${origin}/page`, `${origin}/absolute`])
})

test('returns no candidates for HTML without alternates and does not recursively discover', async () => {
  const { calls, discoverFeed } = discovery({
    [`${origin}/`]: '<html><head><link rel="alternate" type="application/rss+xml" href="/page"></head></html>',
    [`${origin}/page`]: '<link rel="alternate" type="application/rss+xml" href="/recursive">',
    [`${origin}/none`]: '<html>No feeds</html>'
  })
  assert.deepEqual(await discoverFeed(`${origin}/`), [])
  assert.deepEqual(await discoverFeed(`${origin}/none`), [])
  assert.deepEqual(calls, [`${origin}/`, `${origin}/page`, `${origin}/none`])
})

test('recognizes direct YouTube feed, channel, and playlist URLs before fetching a page', async () => {
  const { calls, discoverFeed } = discovery({ [channelFeed]: atom, [playlistFeed]: atom })
  assert.equal((await discoverFeed(`${youtube}/channel/${channel}`))[0]?.feed_url, channelFeed)
  assert.equal((await discoverFeed(`${youtube}/playlist?list=${playlist}`))[0]?.feed_url, playlistFeed)
  assert.equal((await discoverFeed(channelFeed))[0]?.feed_url, channelFeed)
  assert.deepEqual(calls, [channelFeed, playlistFeed, channelFeed])
})

test('prefers HTML alternates for YouTube handles, with canonical metadata fallback for custom URLs', async () => {
  const generic = `${youtube}/feeds/videos.xml?channel_id=UCzyxwvutsrqponmlkjihgfe`
  const { calls, discoverFeed } = discovery({
    [`${youtube}/@handle`]: `<head><link rel="alternate" type="application/atom+xml" href="${generic}"><meta itemprop="channelId" content="${channel}"></head>`,
    [`${youtube}/c/custom`]: `<head><link rel="canonical" href="/channel/${channel}"></head>`,
    [generic]: atom,
    [channelFeed]: atom,
  })
  assert.equal((await discoverFeed(`${youtube}/@handle`))[0]?.feed_url, generic)
  assert.equal((await discoverFeed(`${youtube}/c/custom`))[0]?.feed_url, channelFeed)
  assert.deepEqual(calls, [`${youtube}/@handle`, generic, `${youtube}/c/custom`, channelFeed])
})
