import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseFeed } from './parse-feed.js'

const feedUrl = 'https://publisher.com/path/feed.xml'
const observedAt = new Date('2026-01-01T12:00:00Z')
/** @param {string} items */
const rss = items => `<rss version="2.0"><channel><title>Café &amp; News</title><link>/site</link>${items}</channel></rss>`

/** @param {string} link @param {string} [id] @param {string} [date] */
const item = (link, id = '', date = '') => `<item><link>${link}</link><guid isPermaLink="false">${id}</guid><pubDate>${date}</pubDate></item>`

test('normalizes RSS links, dates, optional fields and plain text', () => {
  const feed = parseFeed(rss(`<item><link>article?q=1&amp;b=2#section</link><guid>item-1</guid>
    <title>${'😀'.repeat(300)}</title><description><![CDATA[<div><b>Hey</b></div><p>there &amp; good day</p>
    <script>script text</script><iframe>iframe text</iframe><style>style text</style><img src="https://publisher.com/tracker" onload="bad()">]]></description>
    <pubDate>Thu, 01 Jan 2026 12:04:00 GMT</pubDate></item>`), feedUrl, { observedAt })
  assert.equal(feed.format, 'rss')
  assert.equal(feed.title, 'Café & News')
  assert.equal(feed.description, null)
  assert.equal(feed.site_url, 'https://publisher.com/site')
  assert.deepEqual(feed.entries, [{
    url: 'https://publisher.com/path/article?q=1&b=2#section',
    reported_id: 'item-1',
    title: '😀'.repeat(255),
    summary: 'Hey there & good day',
    author_name: null,
    reported_published_time: new Date('2026-01-01T12:04:00Z'),
    published_time: new Date('2026-01-01T12:04:00Z'),
    published_time_source: 'feed',
  }])
  assert.equal(feed.invalid, 0)
  assert.equal(feed.truncated, 0)
})

test('parses YouTube-style Atom, inheriting feed metadata and using published, not updated', () => {
  const feed = parseFeed(`<feed xmlns="http://www.w3.org/2005/Atom" xmlns:yt="http://www.youtube.com/xml/schemas/2015" xml:base="https://www.youtube.com/">
    <title>Example Channel</title><link rel="self" href="feeds/videos.xml"/><link rel="alternate" href="channel/UCabcdefghijklmnopqrstuv"/>
    <author><name>Creator</name></author><entry><id>yt:video:test</id><yt:videoId>test</yt:videoId><title>Video</title>
    <link rel="alternate" href="watch?v=test"/><updated>2026-01-01T12:01:00Z</updated><published>2025-12-01T00:00:00Z</published>
    <summary type="html">&lt;b&gt;A summary&lt;/b&gt;</summary></entry>
    <entry><id>tag:example,2026:2</id><link href="watch?v=two"/><updated>2026-01-01T11:00:00Z</updated></entry>
    </feed>`, 'https://www.youtube.com/feeds/videos.xml', { observedAt })
  assert.equal(feed.site_url, 'https://www.youtube.com/channel/UCabcdefghijklmnopqrstuv')
  assert.equal(feed.format, 'atom')
  assert.deepEqual(feed.entries[0], {
    url: 'https://www.youtube.com/watch?v=test',
    reported_id: 'yt:video:test',
    title: 'Video',
    summary: 'A summary',
    author_name: 'Creator',
    reported_published_time: new Date('2025-12-01T00:00:00Z'),
    published_time: new Date('2025-12-01T00:00:00Z'),
    published_time_source: 'feed',
  })
  assert.equal(feed.entries[1]?.reported_published_time, null)
  assert.equal(feed.entries[1]?.published_time, observedAt)
})

test('uses one observation time for unusable dates', () => {
  const dates = ['', '0', 'not a date', '1960-01-01T00:00:00Z', '1970-01-01T00:00:00Z', '2025-02-30T00:00:00Z',
    '+999999-01-01T00:00:00Z', '2026-01-01T12:05:01Z', '9999-01-01T00:00:00Z']
  const feed = parseFeed(rss(dates.map((date, index) => item(`/article/${index}`, '', date)).join('')), feedUrl, { observedAt })
  assert.equal(feed.entries.length, dates.length)
  for (const entry of feed.entries) {
    assert.equal(entry.reported_published_time, null)
    assert.equal(entry.published_time, observedAt)
    assert.equal(entry.published_time_source, 'observed')
  }
})

test('counts unusable entries and clamps processed items, URL length and metadata length', () => {
  const items = ['<item/>', item('http://127.1/'), item('javascript:alert(0)'), item('/' + 'a'.repeat(2048)),
    `<item><link>/works</link><guid>${'x'.repeat(2050)}</guid><description>${'y'.repeat(10_010)}</description></item>`,
    ...Array.from({ length: 300 }, (_, i) => item(`/ok/${i}`))]
  const feed = parseFeed(rss(items.join('')), feedUrl, { maxEntries: 500, observedAt })
  assert.equal(feed.truncated, 5)
  assert.equal(feed.invalid, 4)
  assert.equal(feed.entries.length, 296)
  assert.equal(feed.entries[0]?.reported_id?.length, 2048)
  assert.equal(feed.entries[0]?.summary?.length, 10_000)
  assert.deepEqual(parseFeed(rss(items.join('')), feedUrl, { maxEntries: 1 }).entries, [])
})

test('preserves repeated IDs and URL variants for persistence identity resolution', () => {
  const links = [item('/first', 'shared'), item('/second', 'shared'), item('/first', 'changed'),
    item('/first', 'shared'), item('/without-id'), item('/schemes', 'http://publisher.com/id'), item('/schemes', 'https://publisher.com/id')]
  for (const order of [links, [...links].reverse()]) {
    const feed = parseFeed(rss(order.join('')), feedUrl, { observedAt })
    assert.equal(feed.entries.length, 7)
    assert.equal(feed.entries.filter(entry => entry.reported_id === 'shared').length, 3)
    assert.equal(feed.entries.filter(entry => entry.url.endsWith('/first')).length, 3)
    assert.equal(feed.entries.filter(entry => entry.reported_id === null).length, 1)
    assert.deepEqual(new Set(feed.entries.slice().filter(entry => entry.url.endsWith('/schemes')).map(entry => entry.reported_id)),
      new Set(['http://publisher.com/id', 'https://publisher.com/id']))
  }
})

test('does not rebase relative links from a feed declaring an unsafe XML base', () => {
  const feed = parseFeed(`<feed xmlns="http://www.w3.org/2005/Atom" xml:base="http://10.0.0.1/">
    <entry><link href="relative"/></entry><entry><link href="https://publisher.com/absolute"/></entry></feed>`, feedUrl)
  assert.deepEqual(feed.entries.map(entry => entry.url), ['https://publisher.com/absolute'])
  assert.equal(feed.invalid, 1)
})

test('rejects malformed, unsupported, entity-bearing, oversized and deeply nested feeds', () => {
  for (const body of [
    '<rss version="2.0"><channel></rss>', '<rss version="2.0"/>', '<feed xmlns="https://example.com/ns"/>', '<opml/>',
    '<!DOCTYPE rss [<!ENTITY external SYSTEM "https://publisher.com/entity">]>' + rss('<item>&external;</item>'),
    rss('<x>'.repeat(50) + '</x>'.repeat(50)), rss('x'.repeat(2 * 1024 * 1024)),
  ]) assert.throws(() => parseFeed(body, feedUrl))
})
