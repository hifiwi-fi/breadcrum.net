import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { Worker } from 'node:worker_threads'
import { BookmarkImportInputError, MAX_IMPORT_BYTES } from './import-limits.js'
import { BookmarkImportOverloadError, parseBookmarkImportOffThread } from './parse-bookmark-import-off-thread.js'

test('parses UTF-8 bytes with the supplied options without consuming the caller buffer', async () => {
  const fixture = await readFile(new URL('./fixtures/pinboard.xml', import.meta.url))
  const backing = Buffer.concat([Buffer.from([0xff]), fixture, Buffer.from([0xff])])
  const bytes = backing.subarray(1, -1)
  const result = await parseBookmarkImportOffThread(bytes, { private_as_sensitive: true })
  assert.equal(result.format, 'pinboard-xml')
  assert.equal(result.total_count, 3)
  assert.equal(result.items[0]?.bookmark.title, 'Bread & butter’s guide')
  assert.equal(result.items[0]?.bookmark.sensitive, true)
  assert.deepEqual(bytes, fixture)
})

test('preserves input errors, including the invalid UTF-8 message, and releases the worker slot', async () => {
  for (const [bytes, message] of /** @type {const} */ ([
    [Buffer.alloc(MAX_IMPORT_BYTES + 1), 'Bookmark import files are limited to 15 MiB.'],
    [Uint8Array.of(0xff), 'Bookmark export files must be UTF-8.'],
    [Buffer.from('[broken'), 'Invalid Pinboard JSON export.'],
  ])) {
    await assert.rejects(parseBookmarkImportOffThread(bytes), error => {
      assert.ok(error instanceof BookmarkImportInputError)
      assert.equal(error.message, message)
      return true
    })
  }
  assert.equal((await parseBookmarkImportOffThread(Buffer.from('[]'))).total_count, 0)
})

test('yields to the main event loop and rejects concurrent work without queuing', async () => {
  const count = 5_000
  const bytes = Buffer.from(`<DL>${'<DT><A HREF="https://example.com/">Bookmark</A>'.repeat(count)}</DL>`)
  const parsing = parseBookmarkImportOffThread(bytes)
  const [, result] = await Promise.all([
    (async () => {
      await assert.rejects(parseBookmarkImportOffThread(bytes), BookmarkImportOverloadError)
      assert.equal(await Promise.race([parsing.then(() => 'parsed'), setImmediate('tick')]), 'tick')
    })(),
    parsing,
  ])
  assert.equal(result.total_count, count)
  assert.equal(result.duplicate_in_file_count, count - 1)
})

test('terminates the worker on timeout before releasing its slot', async t => {
  const terminate = t.mock.method(Worker.prototype, 'terminate')
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const parsing = parseBookmarkImportOffThread(Buffer.from('[]'))
  const rejected = assert.rejects(parsing, error => {
    assert.ok(error instanceof BookmarkImportInputError)
    assert.match(error.message, /took too long/)
    return true
  })
  t.mock.timers.runAll()
  await rejected
  assert.equal(terminate.mock.callCount(), 1)
  const timedOutWorker = terminate.mock.calls[0]?.this
  assert.ok(timedOutWorker instanceof Worker)
  assert.equal(timedOutWorker.threadId, -1)

  t.mock.timers.reset()
  assert.equal((await parseBookmarkImportOffThread(Buffer.from('[]'))).total_count, 0)
  const completedWorker = terminate.mock.calls[1]?.this
  assert.ok(completedWorker instanceof Worker)
  assert.equal(completedWorker.threadId, -1)
})
