import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { DomStack, testBuild } from '@domstack/static'
import { JSDOM } from 'jsdom'

/** @import { TestContext } from 'node:test' */
/** @import { Results } from '@domstack/static/lib/builder.js' */
/** @import { AtomJSONFeed } from 'jsonfeed-to-rss/types.js' */

/**
 * @typedef {{ id: string, title: string, url: string, date_published: string, content_html: string }} FeedItem
 * @typedef {Pick<AtomJSONFeed, 'title' | 'version' | 'authors'> & { home_page_url: string, items: FeedItem[] }} Feed
 */

const origin = 'https://build.example.test'

/** @param {Results} results */
function assertSuccessful (results) {
  assert.deepEqual(results.siteData.errors, [])

  assert.ok(results.pageBuildResults, 'page build report exists')
  assert.deepEqual(results.pageBuildResults.errors, [])
  assert.deepEqual(results.staticResults?.errors ?? [], [])
  assert.deepEqual(results.copyResults?.errors ?? [], [])
  assert.ok(results.pageBuildResults.outputs.length > 0)
}

/** @param {string} html */
function assertRootOnce (html) {
  assert.equal(html.match(/<!doctype html>/gi)?.length, 1)
  assert.equal(html.match(/<html\b/gi)?.length, 1)
  assert.equal(html.match(/<head>/g)?.length, 1)
  assert.equal(html.match(/<body\b/g)?.length, 1)
  assert.equal(html.match(/class="bc-main"/g)?.length, 1)
  const document = JSDOM.fragment(html)
  const styles = [...document.querySelectorAll('link[rel="stylesheet"]')].map(link => link.getAttribute('href'))
  assert.ok(styles.length > 0)
  assert.equal(new Set(styles).size, styles.length, 'each inherited stylesheet appears once')
  return document
}

/** @param {string} xml @param {string} selector */
function xmlText (xml, selector) {
  const dom = new JSDOM(xml, { contentType: 'text/xml' })
  try {
    return [...dom.window.document.querySelectorAll(selector)].map(node => node.textContent)
  } finally {
    dom.window.close()
  }
}

/** @param {string} contents @returns {Feed} */
function parseFeed (contents) {
  return JSON.parse(contents)
}

/** @param {TestContext} t */
export async function fullSite (t) {
  const build = await testBuild(join(process.cwd(), 'src', 'client'))
  t.after(() => build.cleanup())
  assertSuccessful(build.results)
  assert.deepEqual(build.results.esbuildResults.errors, [])
  const report = build.results.pageBuildResults
  assert.ok(report)
  const feed = parseFeed(await build.readOutput('feed.json'))

  await t.test('indexable pages declare one clean canonical URL in the head', async () => {
    const sitemap = xmlText(await build.readOutput('sitemap.xml'), 'url > loc')
    const pages = /** @type {const} */ ([['index.html', '/'], ['docs/index.html', '/docs/']])
    for (const [output, path] of pages) {
      const dom = new JSDOM(await build.readOutput(output))
      try {
        const { document } = dom.window
        const links = document.querySelectorAll('link[rel="canonical"]')
        assert.equal(links.length, 1, output)
        assert.equal(links[0]?.parentElement, document.head, output)
        assert.equal(links[0]?.getAttribute('href'), `${origin}${path}`)
        assert.equal(document.head.querySelector('meta[property="og:url"]')?.getAttribute('content'), `${origin}${path}`)
        assert.ok(sitemap.includes(`${origin}${path}`), output)
      } finally {
        dom.window.close()
      }
    }
  })

  await t.test('generated archives retain URLs, titles, noindex, entries and one parent/root', async () => {
    const generated = report.report.pages.filter(page => page.pagesFilePath?.endsWith('/blog/archives.pages.js'))
    assert.equal(generated.length, 4)
    const blog = assertRootOnce(await build.readOutput('blog/index.html'))
    for (const year of ['2023', '2024', '2025', '2026']) {
      const output = `blog/${year}/index.html`
      const page = generated.find(page => page.outputs.some(entry => entry.outputRelname === output))
      assert.ok(page, output)
      assert.deepEqual(page.layoutNames, ['root', 'blog-index', 'blog-auto-index'])
      const archive = assertRootOnce(await build.readOutput(output))
      assert.equal(archive.querySelector('title')?.textContent, `All ${year} Blog Posts | Breadcrum`)
      assert.equal(archive.querySelectorAll('h1').length, 1)
      assert.equal(archive.querySelector('h1')?.textContent, `All ${year} Blog Posts`)
      assert.equal(archive.querySelector('meta[name="robots"]')?.getAttribute('content'), 'noindex,nofollow')
      assert.equal(archive.querySelectorAll('link[rel="canonical"]').length, 0)
      assert.equal(archive.querySelectorAll('link[href*="blog-index.layout"]').length, 1)
      assert.equal(blog.querySelectorAll(`.archive-list a[href="/blog/${year}/"]`).length, 1)
      const expectedEntries = report.report.pages
        .filter(page => page.layoutNames.includes('article'))
        .flatMap(page => page.outputs)
        .filter(entry => entry.kind === 'page' && entry.outputRelname.startsWith(`blog/${year}/`))
        .map(entry => `/${entry.outputRelname.replace(/index\.html$/, '')}`)
        .sort()
      assert.deepEqual([...archive.querySelectorAll('.blog-entry-link')].map(link => link.getAttribute('href')).sort(), expectedEntries)
      for (const item of feed.items.filter(item => new URL(item.url).pathname.startsWith(`/blog/${year}/`))) {
        const path = new URL(item.url).pathname
        assert.equal(archive.querySelector(`.blog-entry-link[href="${path}"]`)?.textContent, item.title)
        assert.equal(blog.querySelector(`.blog-entry-link[href="${path}"]`)?.textContent, item.title)
      }
    }
  })

  await t.test('docs and articles inherit their wrappers without duplicate content or giscus', async () => {
    const docs = assertRootOnce(await build.readOutput('docs/index.html'))
    assert.equal(docs.querySelectorAll('article[itemtype="http://schema.org/TechArticle"]').length, 1)
    assert.equal(docs.querySelectorAll('.bc-docs-main').length, 1)
    assert.equal(docs.querySelectorAll('.bc-docs-edit-link').length, 2, 'one header and one footer edit link')
    for (const link of docs.querySelectorAll('.bc-docs-edit-link')) {
      assert.equal(link.getAttribute('href'), 'https://github.com/hifiwi-fi/breadcrum.net/blob/master/src/client/docs/README.md')
    }
    assert.equal(docs.querySelectorAll('link[href*="docs.layout"]').length, 1)
    assert.equal(docs.querySelectorAll('giscus-widget').length, 0)
    const article = assertRootOnce(await build.readOutput('blog/2025/frontend-rewrite/index.html'))
    assert.equal(article.querySelectorAll('article.bc-article').length, 1)
    assert.equal(article.querySelectorAll('article .e-content').length, 1)
    assert.equal(article.querySelectorAll('giscus-widget#comments').length, 1)
    assert.equal(article.querySelectorAll('link[href*="article.layout"]').length, 1)
    assert.equal(article.querySelectorAll('script[src*="article.layout"]').length, 1)
    assert.match(article.querySelector('.e-content')?.textContent ?? '', /frontend codebase has been fully rewritten/)
  })

  await t.test('JSON/Atom feeds and sitemap contain published content, not drafts or noindex archives', async () => {
    assert.equal(feed.title, 'Breadcrum')
    assert.equal(feed.version, 'https://jsonfeed.org/version/1.1')
    assert.equal(feed.home_page_url, origin)
    assert.ok(feed.authors?.[0]?.name)
    assert.equal(Object.hasOwn(feed, 'author'), false)
    assert.equal(feed.items.length, 10)
    assert.equal(new Set(feed.items.map(item => item.url)).size, feed.items.length)
    const atom = await build.readOutput('feed.xml')
    assert.deepEqual(xmlText(atom, 'feed > id'), [`${origin}/feed.xml`])
    assert.deepEqual(xmlText(atom, 'feed > author > name'), [feed.authors[0].name])
    assert.deepEqual(xmlText(atom, 'entry > id'), feed.items.map(item => item.id))
    assert.deepEqual(xmlText(atom, 'entry > title'), feed.items.map(item => item.title))
    assert.deepEqual(xmlText(atom, 'entry > content[type="html"]'), feed.items.map(item => item.content_html))
    const sitemap = xmlText(await build.readOutput('sitemap.xml'), 'url > loc')
    assert.equal(new Set(sitemap).size, sitemap.length)
    assert.ok(sitemap.includes(`${origin}/docs/`))
    for (const item of feed.items) {
      assert.ok(item.url.startsWith(`${origin}/blog/`))
      assert.ok(sitemap.includes(item.url), item.url)
      assert.ok(item.content_html.length > 0)
      assert.doesNotMatch(item.content_html, /<html\b|<giscus-widget\b/)
    }
    assert.ok(!sitemap.includes(`${origin}/blog/`))
    for (const year of ['2023', '2024', '2025', '2026']) {
      assert.ok(!sitemap.includes(`${origin}/blog/${year}/`))
    }
    assert.doesNotMatch(JSON.stringify(feed), /2025-retrospective/)
    assert.ok(!sitemap.includes(`${origin}/blog/2026/2025-retrospective/`))
  })

  await t.test('native worker embeds a static precache without publishing the build manifest', async () => {
    const files = await readdir(build.dest, { recursive: true })
    assert.deepEqual(files.filter(file => /(?:^|\/)service-worker[^/]*\.js$/.test(file)), ['service-worker.js'])
    const manifest = build.results.domstackManifest
    assert.ok(manifest)
    await assert.rejects(build.readOutput('domstack-manifest.json'), { code: 'ENOENT' })
    const worker = await build.readOutput('service-worker.js')
    assert.ok(worker.includes(manifest.version))
    assert.ok(worker.includes('/offline/'))
    /** @type {string[]} */
    const listeners = []
    runInNewContext(worker, {
      /** @param {string} name */
      addEventListener (name) { listeners.push(name) },
    }, { timeout: 1000 })
    assert.deepEqual(listeners, ['install', 'activate', 'fetch', 'message'])
    assert.ok(manifest.entries.some(entry => entry.url === '/offline/'))
    assert.ok(!manifest.entries.some(entry => /^\/(api|admin|blog)(\/|$)/.test(entry.url)))
    const webmanifest = JSON.parse(await build.readOutput('manifest.webmanifest'))
    assert.equal(webmanifest.name, 'Breadcrum')
    assert.equal(webmanifest.start_url, '/bookmarks')
    assert.equal(webmanifest.share_target.action, '/bookmarks/add?jump=close')
    assert.equal(webmanifest.share_target.method, 'GET')
    assert.equal(webmanifest.share_target.enctype, 'application/x-www-form-urlencoded')
    assert.ok(files.includes(webmanifest.icons[0].src.slice(1)))
  })

  await t.test('worker writes cannot recreate the precache after opt-out', async () => {
    const optIn = 'breadcrum-static-pwa-opt-in'
    const cacheLock = 'breadcrum-static-pwa:cache'
    const cacheNames = new Set([optIn])
    const writeStarted = Promise.withResolvers()
    const finishWrite = Promise.withResolvers()
    let pending = Promise.resolve()
    let cacheOpens = 0
    const locks = {
      /** @param {string} name @param {() => Promise<void>} callback */
      request (name, callback) {
        assert.equal(name, cacheLock)
        const next = pending.then(callback)
        pending = next.catch(() => {})
        return next
      },
    }
    /** @type {{ data: { type: string }, waitUntil: (promise: Promise<void>) => void }} */
    const message = { data: { type: 'ENSURE_PRECACHE' }, waitUntil: () => {} }
    /** @type {((event: typeof message) => void) | undefined} */
    let restore
    runInNewContext(await build.readOutput('service-worker.js'), {
      /** @param {string} name @param {(event: typeof message) => void} listener */
      addEventListener (name, listener) { if (name === 'message') restore = listener },
      navigator: { locks },
      caches: {
        has: async (/** @type {string} */ name) => cacheNames.has(name),
        match: async () => undefined,
        open: async (/** @type {string} */ name) => {
          cacheOpens++
          cacheNames.add(name)
          return { addAll: async () => { writeStarted.resolve(undefined); await finishWrite.promise } }
        },
      },
      AbortSignal,
      Request: class {},
    }, { timeout: 1000 })
    assert.ok(restore)
    const firstRestore = Promise.withResolvers()
    restore({ ...message, waitUntil: promise => firstRestore.resolve(promise) })
    await writeStarted.promise

    const revoked = locks.request(cacheLock, async () => { cacheNames.clear() })
    const lateRestore = Promise.withResolvers()
    restore({ ...message, waitUntil: promise => lateRestore.resolve(promise) })
    finishWrite.resolve(undefined)
    await Promise.all([firstRestore.promise, revoked, lateRestore.promise])
    assert.deepEqual([...cacheNames], [])
    assert.equal(cacheOpens, 1)
  })

  await t.test('watch builds emit a cleanup-only service worker', async () => {
    const dest = await mkdtemp(join(tmpdir(), 'breadcrum-watch-'))
    const watcher = new DomStack(join(process.cwd(), 'src', 'client'), dest)
    try {
      const results = await watcher.watch({ serve: false })
      assertSuccessful(results)
      assert.equal(results.domstackManifest, undefined)
      /** @type {Map<string, (event: { waitUntil: (promise: Promise<unknown>) => void }) => void>} */
      const listeners = new Map()
      const cacheNames = new Set(['breadcrum-static-pwa-opt-in', 'breadcrum-static-pwa-precache-old', 'unrelated-cache'])
      let unregistered = false
      runInNewContext(await readFile(join(dest, 'service-worker.js'), 'utf8'), {
        /** @param {string} name @param {(event: { waitUntil: (promise: Promise<unknown>) => void }) => void} listener */
        addEventListener (name, listener) { listeners.set(name, listener) },
        caches: { keys: async () => [...cacheNames], delete: (/** @type {string} */ name) => cacheNames.delete(name) },
        navigator: {},
        registration: { unregister: async () => { unregistered = true } },
      }, { timeout: 1000 })
      assert.deepEqual([...listeners.keys()], ['install', 'activate'])
      /** @type {Promise<unknown> | undefined} */
      let activation
      listeners.get('activate')?.({ waitUntil: (/** @type {Promise<unknown>} */ promise) => { activation = promise } })
      assert.ok(activation)
      await activation
      assert.deepEqual([...cacheNames], ['unrelated-cache'])
      assert.equal(unregistered, true)
    } finally {
      await watcher.stopWatching()
      await rm(dest, { recursive: true, force: true })
    }
  })
}
