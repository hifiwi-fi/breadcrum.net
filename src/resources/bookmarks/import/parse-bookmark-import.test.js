import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { BookmarkImportInputError, MAX_IMPORT_ERROR_HREF_LENGTH, MAX_IMPORT_EXTRA_TAGS, MAX_IMPORT_FOLDER_DEPTH } from './import-limits.js'
import { parseBookmarkImport } from './parse-bookmark-import.js'

/** @import { TypeImportOptions } from './schemas/schema-import-job.js' */

const fixture = (/** @type {string} */ name) => readFile(new URL(`./fixtures/${name}`, import.meta.url), 'utf8')

test('all three export formats produce identical canonical bookmarks', async () => {
  const sources = await Promise.all(['pinboard.json', 'pinboard.xml', 'netscape.html'].map(fixture))
  const results = await Promise.all(sources.map(text => parseBookmarkImport(`\uFEFF\n${text}`, { private_as_sensitive: true })))
  assert.deepEqual(results.map(result => result.format), ['pinboard-json', 'pinboard-xml', 'netscape-html'])
  const expected = {
    total_count: 3,
    duplicate_in_file_count: 0,
    invalid_count: 0,
    errors: [],
    items: [
      { index: 0, bookmark: { url: 'https://example.com/article?a=1&b=2', original_url: 'https://example.com/article?b=2&utm_source=export&a=1', title: 'Bread & butter’s guide', note: 'Read the <intro> & notes.', tags: ['Rust', 'via:popular', '🍞'], toread: true, starred: false, sensitive: true, created_at: '2026-01-01T00:00:00.000Z' } },
      { index: 1, bookmark: { url: 'https://example.org/', original_url: null, title: 'https://example.org/', note: null, tags: ['toread'], toread: false, starred: false, sensitive: false, created_at: '2026-01-01T00:00:01.000Z' } },
      { index: 2, bookmark: { url: 'https://example.net/', original_url: null, title: 'Undated', note: null, tags: [], toread: false, starred: false, sensitive: false, created_at: null } },
    ],
  }
  for (const { format, ...result } of results) assert.deepEqual(result, expected, format)
})

test('keeps folder paths, recognizes optional closing tags, and pairs notes only with their own entry', async () => {
  const html = `<DL><p>
    <DT><H3>Outer &amp; One</H3><DL><p>
      <DT><A HREF="https://example.com/a" TAGS="Rust,rust,,,toread" TOREAD="1" ADD_DATE="1767225600123456">A</A>
      <DD>one <b>bold</b><br>two
      <DT><H3>Inner</H3></DT><DL><p>
        <DT><A HREF="https://example.com/b">B</A>
      </DL>
      <DT><A HREF="https://example.com/c">C</A>
    </DL>
    <DT><A HREF="https://example.com/d">D</A></DT><DD>first note</DD><DD>unattached</DD>
  </DL>`
  const result = await parseBookmarkImport(html, {
    lowercase_tags: true,
    extra_tags: ['RUST', ' extra '],
    strip_synthetic_toread_tag: false,
  })
  assert.equal(result.invalid_count, 0)
  assert.deepEqual(result.items.map(({ bookmark }) => bookmark.tags), [
    ['rust', 'toread', 'outer & one', 'extra'],
    ['outer & one', 'inner', 'rust', 'extra'],
    ['outer & one', 'rust', 'extra'],
    ['rust', 'extra'],
  ])
  assert.deepEqual(result.items.map(({ bookmark }) => bookmark.note), ['one bold\ntwo', null, null, 'first note'])
  assert.equal(result.items[0]?.bookmark.created_at, '2026-01-01T00:00:00.123Z')
  const flat = await parseBookmarkImport(html, { folders_as_tags: false })
  assert.deepEqual(flat.items.map(({ bookmark }) => bookmark.tags), [['Rust'], [], [], []])
})

test('counts URL collisions after offline normalization and retains the first row and its source index', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Network access is not allowed') })
  const text = JSON.stringify([
    { href: 'place:other' },
    { href: 'https://example.com/?utm_campaign=x', description: 'first' },
    { href: 'https://example.com/', description: 'duplicate' },
    { href: 'https://t.co/short', shared: 'no', description: '🍞'.repeat(256), tags: `${'🍞'.repeat(255)} ${'x'.repeat(256)}` },
  ])
  const result = await parseBookmarkImport(text)
  assert.equal(result.total_count, 4)
  assert.equal(result.duplicate_in_file_count, 1)
  assert.equal(result.invalid_count, 1)
  assert.deepEqual(result.errors, [{ index: 0, href: 'place:other', reason: 'Bookmark URL must use HTTP or HTTPS.' }])
  assert.deepEqual(result.items.map(({ index }) => index), [1, 3])
  assert.equal(result.items[0]?.bookmark.title, 'first')
  assert.equal(result.items[1]?.bookmark.title, '🍞'.repeat(255))
  assert.deepEqual(result.items[1]?.bookmark.tags, ['🍞'.repeat(255)])
  assert.equal(result.items[1]?.bookmark.sensitive, false)
  assert.equal(result.items[1]?.bookmark.url, 'https://t.co/short')
  assert.equal(fetch.mock.callCount(), 0)

  const unnormalized = await parseBookmarkImport(text, { normalize_urls: false, duplicate_mode: 'update' })
  assert.equal(unnormalized.duplicate_in_file_count, 0)
  assert.equal(unnormalized.items[0]?.bookmark.url, 'https://example.com/?utm_campaign=x')
  assert.equal(unnormalized.items[0]?.bookmark.original_url, null)
})

test('invalid rows are isolated and the error sample is capped at 100', async () => {
  const text = JSON.stringify([null, { href: 10 }, { href: 'not a URL' }, ...Array(102).fill({ href: 'file:///tmp/example' }), { href: 'https://example.com/' }])
  const result = await parseBookmarkImport(text)
  assert.equal(result.total_count, 106)
  assert.equal(result.invalid_count, 105)
  assert.equal(result.errors.length, 100)
  assert.deepEqual(result.errors.slice(0, 3), [
    { index: 0, href: null, reason: 'Invalid bookmark row.' },
    { index: 1, href: null, reason: 'Invalid bookmark row.' },
    { index: 2, href: 'not a URL', reason: 'Invalid bookmark URL.' },
  ])
  assert.equal(result.errors.at(-1)?.index, 99)
  assert.deepEqual(result.items.map(({ index }) => index), [105])

  const xml = await parseBookmarkImport('<posts><post href="https://example.com/" toread="false"/><post href="https://example.org/"/></posts>')
  const html = await parseBookmarkImport('<DL><DT><A>Missing href</A><DT><A HREF="https://example.com/" ADD_DATE="no-date">Bad date</A><DT><A HREF="https://example.org/">Valid</A></DL>')
  assert.deepEqual(xml.items.map(({ index }) => index), [1])
  assert.deepEqual(html.items.map(({ index }) => index), [2])
  assert.equal(xml.invalid_count, 1)
  assert.equal(html.invalid_count, 2)
})

test('HTML parsing leaves active content inert and does not resolve relative links against BASE', async () => {
  const html = `<!DOCTYPE NETSCAPE-Bookmark-file-1>
    <base href="https://example.com/">
    <body>
    <script>document.body.insertAdjacentHTML('beforeend', '<DL><DT><A HREF="https://example.net/">Injected</A></DL>')</script>
    <iframe src="https://example.com/iframe"></iframe>
    <DL><DT><A HREF="relative">Relative</A>
    <DT><A HREF="javascript:void(0)">Bad protocol</A>
    <DT><A HREF="https://example.org/" onclick="throw Error('not inert')">Kept</A>
    <DD><script>throw Error('not inert')</script><img src="https://example.com/image" onerror="throw Error('not inert')">A note</DL>`
  const result = await parseBookmarkImport(html)
  assert.equal(result.total_count, 3)
  assert.equal(result.invalid_count, 2)
  assert.deepEqual(result.items.map(({ bookmark }) => [bookmark.title, bookmark.note]), [['Kept', 'A note']])
})

test('ignores declaration text in XML comments but rejects a real declaration after them', async () => {
  const comment = '<!-- Documentation mentions <!DOCTYPE posts> and <!ENTITY example "text">. -->'
  const result = await parseBookmarkImport(`${comment}<posts>${comment}<post href="https://example.com/" description="Bread &amp; butter"/></posts>`)
  assert.equal(result.items[0]?.bookmark.title, 'Bread & butter')

  // A comment opener in a processing instruction must not hide the DTD that follows it.
  const dtd = '<!DOCTYPE posts [<!ENTITY example "expanded">]>'
  await assert.rejects(parseBookmarkImport(`<?xml version="1.0"?>${comment}<?note <!--?>${dtd}<posts>${comment}<post href="https://example.com/" description="&example;"/></posts>`), {
    name: 'BookmarkImportInputError',
    message: 'DTD and entity declarations are not allowed in bookmark XML.',
  })
})

test('rejects invalid containers and DTDs with fixed messages', async () => {
  await assert.rejects(parseBookmarkImport('["private input",'), { name: 'BookmarkImportInputError', message: 'Invalid Pinboard JSON export.' })
  await assert.rejects(parseBookmarkImport('{}', { format: 'pinboard-json' }), { name: 'BookmarkImportInputError', message: 'Expected a Pinboard JSON bookmark array.' })
  await assert.rejects(parseBookmarkImport('<posts><post href="private input"></posts>'), { name: 'BookmarkImportInputError', message: 'Invalid Pinboard XML export: expected a <posts> document.' })
  await assert.rejects(parseBookmarkImport('<not-posts/>', { format: 'pinboard-xml' }), { name: 'BookmarkImportInputError', message: 'Invalid Pinboard XML export: expected a <posts> document.' })
  await assert.rejects(parseBookmarkImport('<posts><unexpected/></posts>'), { name: 'BookmarkImportInputError', message: 'Invalid Pinboard XML export: expected <post> entries.' })
  await assert.rejects(parseBookmarkImport('<?xml version="1.0"?><!DOCTYPE posts SYSTEM "https://example.com/bookmarks.dtd"><posts/>'), { name: 'BookmarkImportInputError', message: 'DTD and entity declarations are not allowed in bookmark XML.' })
  await assert.rejects(parseBookmarkImport('<!DOCTYPE posts [<!ENTITY example "text">]><posts/>'), { name: 'BookmarkImportInputError', message: 'DTD and entity declarations are not allowed in bookmark XML.' })
  await assert.rejects(parseBookmarkImport('<!DOCTYPE NETSCAPE-Bookmark-file-1><h1>No list</h1>'), { name: 'BookmarkImportInputError', message: 'Invalid Netscape bookmark HTML export: expected a bookmark list.' })
  await assert.rejects(parseBookmarkImport('private input'), { name: 'BookmarkImportInputError', message: 'Unsupported bookmark import format.' })
})

test('rejects over-limit file size before parsing', async () => {
  const text = '🍞'.repeat(15 * 1024 * 1024 / 4 + 1)
  await assert.rejects(parseBookmarkImport(text), { name: 'BookmarkImportInputError', message: 'Bookmark import files are limited to 15 MiB.' })
})

test('supports empty exports and rejects files over the row limit regardless of row validity', async () => {
  for (const text of ['[]', '<posts/>', '<DL></DL>']) {
    const result = await parseBookmarkImport(text)
    assert.equal(result.total_count, 0)
    assert.deepEqual(result.items, [])
  }
  const count = 25_000
  const json = `[${'null,'.repeat(count - 1)}null]`
  assert.equal((await parseBookmarkImport(json)).total_count, count)
  const oversized = [
    `[${'null,'.repeat(count)}null]`,
    `<posts>${'<post/>'.repeat(count + 1)}</posts>`,
    `<DL>${'<DT><A></A>'.repeat(count + 1)}</DL>`,
  ]
  for (const text of oversized) {
    await assert.rejects(parseBookmarkImport(text), { name: 'BookmarkImportInputError', message: 'Bookmark imports are limited to 25,000 rows.' })
  }
})

test('rejects invalid options before spreading and caps extra tags', async () => {
  for (const raw of [null, [], '', false, 0, { format: 'unknown' }]) {
    const options = /** @type {TypeImportOptions} */ (/** @type {unknown} */ (raw))
    await assert.rejects(parseBookmarkImport('[]', options), BookmarkImportInputError)
  }

  const extraTags = Array.from({ length: MAX_IMPORT_EXTRA_TAGS }, (_, index) => `tag-${index}`)
  const text = '[{"href":"https://example.com/"}]'
  const result = await parseBookmarkImport(text, { extra_tags: extraTags })
  assert.deepEqual(result.items[0]?.bookmark.tags, extraTags)
  await assert.rejects(parseBookmarkImport(text, { extra_tags: [...extraTags, 'overflow'] }), {
    name: 'BookmarkImportInputError',
    message: 'Invalid bookmark import options.',
  })
})

test('bounds diagnostic hrefs and cleans the truncated text', async () => {
  const prefix = 'not a URL\0'.padEnd(MAX_IMPORT_ERROR_HREF_LENGTH - 1, 'x')
  const result = await parseBookmarkImport(JSON.stringify([{ href: `${prefix}🍞extra text` }]))
  assert.equal(result.invalid_count, 1)
  const href = result.errors[0]?.href
  assert.equal(href?.length, MAX_IMPORT_ERROR_HREF_LENGTH)
  assert.equal(href, `${prefix.replace('\0', '\uFFFD')}\uFFFD`)
})

test('bounds the number of enclosing Netscape HTML folders', async () => {
  /** @param {number} depth */
  const nestedHtml = (depth) => `<DL>${Array.from({ length: depth }, (_, index) => `<DT><H3>Folder ${index}</H3></DT><DL>`).join('')}
    <DT><A HREF="https://example.com/">Bookmark</A></DT>${'</DL>'.repeat(depth + 1)}`

  const limit = await parseBookmarkImport(nestedHtml(MAX_IMPORT_FOLDER_DEPTH))
  assert.equal(limit.items[0]?.bookmark.tags.length, MAX_IMPORT_FOLDER_DEPTH)
  await assert.rejects(parseBookmarkImport(nestedHtml(MAX_IMPORT_FOLDER_DEPTH + 1), { folders_as_tags: false }), {
    name: 'BookmarkImportInputError',
    message: `Bookmark folders are limited to ${MAX_IMPORT_FOLDER_DEPTH} levels of nesting.`,
  })
})

test('unexpected parser failures are not converted to input errors', async t => {
  const text = '["internal failure test"]'
  const failure = new Error('unexpected parser failure')
  const parse = JSON.parse
  /** @type {typeof JSON.parse} */
  const parseWithFailure = (input, reviver) => {
    if (input === text) throw failure
    return parse(input, reviver)
  }
  t.mock.method(JSON, 'parse', parseWithFailure)
  await assert.rejects(parseBookmarkImport(text), error => error === failure)
})
