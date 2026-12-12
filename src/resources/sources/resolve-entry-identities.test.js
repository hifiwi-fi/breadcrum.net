import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseFeed } from './parse-feed.js'
import { prepareEntryIdentities } from './resolve-entry-identities.js'

/** @param {string[]} items */
function prepare (items) {
  const feed = `<rss version="2.0"><channel>${items.map(item => `<item>${item}</item>`).join('')}</channel></rss>`
  return prepareEntryIdentities(parseFeed(feed, 'https://publisher.com/rss', { observedAt: new Date(0) }).entries)
}

test('entry identity preparation is independent of duplicate and conflict ordering', () => {
  const items = [
    '<guid> shared </guid><link>/first</link><title>First</title>',
    '<guid>shared</guid><link>/second</link><title>Second</title>',
    '<guid>unrelated</guid><link>/ambiguous</link><title>One</title>',
    '<guid>shared</guid><link>/ambiguous</link><title>Two</title>',
    '<guid>alternate</guid><link>http://PUBLISHER.com:80/matching</link><title>Same</title>',
    '<guid>another</guid><link>https://publisher.com/matching</link><title>Same</title>',
    '<guid>alternate</guid><link>http://publisher.com/matching</link><title>Same</title>',
  ]
  const forward = prepare(items)
  assert.deepEqual(prepare(items.reverse()), forward)
  assert.equal(forward.guidConflicts, 1)
  assert.equal(forward.urlConflicts, 1)
  assert.deepEqual(forward.candidates.map(candidate => [new URL(candidate.entry.url).pathname, candidate.guidHashes.length]), [
    ['/first', 0], ['/matching', 2], ['/second', 0],
  ])
})

test('URL-shaped GUIDs share canonical identity but opaque GUIDs stay case-sensitive', () => {
  const result = prepare([
    '<guid>http://PUBLISHER.com:80/id</guid><link>/first</link>',
    '<guid>https://publisher.com/id</guid><link>/second</link>',
    '<guid>Opaque</guid><link>/upper</link>',
    '<guid>opaque</guid><link>/lower</link>',
  ])
  assert.equal(result.guidConflicts, 1)
  assert.deepEqual(result.candidates.map(candidate => candidate.guidHashes.length), [0, 1, 0, 1])
})
