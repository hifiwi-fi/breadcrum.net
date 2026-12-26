import assert from 'node:assert/strict'
import { test } from 'node:test'
import accepts from '@fastify/accepts'
import auth from '@fastify/auth'
import Fastify from 'fastify'
import { JSDOM } from 'jsdom'
import { loadConfig } from '#config/config.js'
import { getFeed } from './get-feed.js'

const feedId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const userId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const episodeId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const createdAt = new Date('2026-01-02T03:04:05.000Z')
const note = 'Literal &amp; and ]]> must survive XML serialization.'
const episodes = [{
  id: episodeId,
  url: 'https://example.test/source',
  created_at: createdAt,
  display_title: 'Episode',
  src_type: 'audio',
  ext: 'mp3',
  size_in_bytes: 1234,
  duration_in_seconds: '30',
  bookmark: { id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', note },
}]

for (const rows of [[], episodes]) {
  const hasEpisodes = rows.length > 0
  test(`serves JSON Feed 1.1 and private RSS ${hasEpisodes ? 'with episodes' : 'with a placeholder'}`, async t => {
    const app = Fastify()
    t.after(() => app.close())
    app.decorate('config', loadConfig('worker', { dotEnvPath: false, processEnv: {} }))
    app.decorate('verifyJWT', async request => {
      request.feedTokenUser = { userId, username: 'reader', token: 'reader-token' }
    })
    app.decorate('basicAuth', async () => {})
    app.decorate('notDisabled', async () => {})
    const client = {
      query: async (/** @type {string | {text: string}} */ query) => ({
        rows: (typeof query === 'string' ? query : query.text).includes('from episodes ep')
          ? rows
          : [{ id: feedId, owner_name: 'Reader &amp; Author', explicit: false, default_feed: true }],
      }),
    }
    app.decorate('pg', /** @type {typeof app.pg} */ (/** @type {unknown} */ ({
      transact: (/** @type {(db: typeof client) => Promise<unknown>} */ run) => run(client),
    })))
    app.register(accepts)
    app.register(auth)
    app.register(getFeed, { prefix: '/feeds/:feed' })

    const url = `/feeds/${feedId}`
    const json = await app.inject({ url, headers: { accept: 'application/json' } })
    assert.equal(json.statusCode, 200, json.body)
    const feed = json.json()
    assert.equal(feed.version, 'https://jsonfeed.org/version/1.1')
    assert.equal(feed.authors[0].name, 'Reader &amp; Author')
    assert.equal(Object.hasOwn(feed, 'author'), false)
    const [item] = feed.items
    const [attachment] = item.attachments
    assert.equal(item.id, hasEpisodes ? episodeId : `breadcrum.net:episode:placeholder:${feedId}:${userId}`)
    assert.equal(attachment.duration_in_seconds, hasEpisodes ? 30 : 212)
    assert.equal(attachment.size_in_bytes, hasEpisodes ? 1234 : undefined)
    assert.equal(Object.hasOwn(attachment, 'size_in_bytes'), hasEpisodes)
    assert.equal(Object.hasOwn(attachment, 'title'), !hasEpisodes)
    assert.equal(Object.hasOwn(item, 'image'), false)

    const rss = await app.inject({ url: `${url}?format=rss`, headers: { accept: 'application/json' } })
    assert.equal(rss.statusCode, 200, rss.body)
    assert.match(rss.headers['content-type'] ?? '', /^application\/rss\+xml/)
    const dom = new JSDOM(rss.body, { contentType: 'text/xml' })
    t.after(() => dom.window.close())
    const { document } = dom.window
    const itunes = 'http://www.itunes.com/dtds/podcast-1.0.dtd'
    assert.equal(document.getElementsByTagNameNS(itunes, 'block')[0]?.textContent, 'Yes')
    assert.equal(document.getElementsByTagNameNS(itunes, 'explicit')[0]?.textContent, 'false')
    assert.equal(document.getElementsByTagNameNS(itunes, 'author')[0]?.textContent, 'Reader &amp; Author')
    assert.equal(document.getElementsByTagNameNS(itunes, 'duration')[0]?.textContent, String(attachment.duration_in_seconds))
    assert.equal(document.querySelector('item > guid')?.textContent, item.id)
    assert.equal(document.querySelector('item > description')?.textContent, item.content_text)
    assert.equal(document.querySelector('enclosure')?.getAttribute('url'), attachment.url)
    assert.equal(document.querySelector('enclosure')?.getAttribute('type'), hasEpisodes ? 'audio/mpeg' : 'video/mp4')
    assert.equal(document.querySelector('enclosure')?.getAttribute('length'), hasEpisodes ? '1234' : null)
    if (hasEpisodes) assert.equal(document.querySelector('item > pubDate')?.textContent, createdAt.toUTCString())
  })
}
