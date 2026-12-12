/// <reference lib="dom" />

/**
 * @import { TestContext } from 'node:test'
 * @import { TypeSourceRead } from '#routes/api/sources/schemas/schema-source-read.js'
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { environmentManager, QueryClient, QueryClientProvider } from '@tanstack/preact-query'
import { html } from 'htm/preact'
import { JSDOM } from 'jsdom'
import { render } from 'preact'
import { act } from 'preact/test-utils'
import { render as renderToString } from 'preact-render-to-string'
import { Header } from '#components/header/index.js'
import { defaultFrontendFlags } from '#plugins/api/flags/frontend-flags.js'
import { Page } from './client.js'

const site = 'https://blog.example.com/'
const rss = { feed_url: `${site}rss`, site_url: site, title: 'Example RSS', description: null, format: 'rss' }
const atom = { ...rss, feed_url: `${site}atom`, title: 'Example Atom', description: '<img src=x>', format: 'atom' }

/** @type {TypeSourceRead} */
const source = {
  id: 'follow-id',
  source_id: 'source-id',
  feed_url: atom.feed_url,
  site_url: site,
  title: atom.title,
  format: 'atom',
  enabled: true,
  baseline_completed_at: null,
  last_polled_at: null,
  last_success_at: null,
  next_poll_at: '2026-12-12T20:00:00.000Z',
  last_error: null,
  last_warning: null,
  quarantined_until: null,
  disabled: false,
}

/** @param {{ following?: boolean, disabled?: boolean, guest?: boolean }} [options] */
function view ({ following = true, disabled = false, guest = false } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } } })
  client.setQueryData(['flags', '/api'], { following })
  client.setQueryData(['user', '/api'], guest ? null : { id: 'owner', username: 'bread', disabled, email_confirmed: true })
  return {
    client,
    app: html`<${QueryClientProvider} client=${client}><${Header} /><${Page} /><//>`,
  }
}

/** @param {TestContext} t @param {typeof fetch} fetchSources @param {Parameters<typeof view>[0]} [options] */
async function mount (t, fetchSources, options) {
  const dom = new JSDOM('<main></main>', { url: 'https://breadcrum.example/following/' })
  const container = dom.window.document.querySelector('main')
  assert.ok(container)
  const root = container
  const globals = ['window', 'document'].map(key => /** @type {const} */ ([key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  Object.defineProperty(globalThis, 'window', { configurable: true, value: dom.window })
  Object.defineProperty(globalThis, 'document', { configurable: true, value: dom.window.document })
  const { client, app } = view(options)
  t.mock.method(console, 'log', () => {})
  const fetchMock = t.mock.method(globalThis, 'fetch', fetchSources)
  const unmount = () => act(() => render(null, root))
  t.after(async () => {
    await unmount()
    client.clear()
    dom.window.close()
    for (const [key, descriptor] of globals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
  })
  await act(() => render(app, root))

  /** @param {string} label */
  function button (label) {
    const match = [...root.querySelectorAll('button')].find(button => button.textContent === label)
    assert.ok(match, `Missing button: ${label}`)
    return match
  }

  /** @param {string} url */
  async function discover (url) {
    const input = root.querySelector('input[name="url"]')
    assert.ok(input instanceof dom.window.HTMLInputElement)
    await act(() => {
      input.value = url
      input.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    })
    await act(() => button('Discover feeds').click())
  }

  /** @param {RegExp} pattern */
  async function waitForText (pattern) {
    await t.waitFor(() => assert.match(root.textContent ?? '', pattern))
  }

  return { root, button, discover, waitForText, fetchMock, unmount }
}

/** @param {TypeSourceRead[]} sources @param {number} limit */
function list (sources, limit) {
  return Response.json({ sources, count: sources.length, limit })
}

test('Following defaults off and does not expose navigation or data to guests', () => {
  assert.equal(defaultFrontendFlags.following.default, false)
  const { app } = view({ guest: true })
  const output = renderToString(app)
  assert.doesNotMatch(output, /href="\/following\/"/)
  assert.match(output, /Sign in/)
})

test('rollout flag gates both the signed-in navigation and direct page access', async t => {
  const { root, fetchMock } = await mount(t, async url => { throw new Error(`Unexpected request: ${url}`) }, { following: false })
  assert.match(root.textContent ?? '', /Following is currently unavailable/)
  assert.equal(root.querySelector('a[href="/following/"]'), null)
  assert.ok(root.querySelector('a[href="/feeds/"]'))
  assert.equal(fetchMock.mock.callCount(), 0)
})

test('shows unavailable if a previously enabled Sources API is now missing', async t => {
  const ui = await mount(t, async () => Response.json({ message: 'Route not found' }, { status: 404 }))
  await ui.waitForText(/Following is currently unavailable/)
  assert.doesNotMatch(ui.root.textContent ?? '', /Route not found|Retry/)
  assert.equal(ui.root.querySelector('input[name="url"]'), null)
})

test('refreshes polling state without user action and stops refreshing on unmount', async t => {
  const originalIsServer = environmentManager.isServer()
  environmentManager.setIsServer(() => false)
  t.after(() => environmentManager.setIsServer(() => originalIsServer))
  t.mock.timers.enable({ apis: ['setInterval'] })

  let entry = source
  const ui = await mount(t, async (url, init) => {
    assert.equal(url, '/api/sources')
    assert.equal(init?.method, 'GET')
    return list([entry], 4)
  })
  await ui.waitForText(/Waiting for the first poll/)
  const polledAt = '2026-12-12T20:00:00.000Z'
  entry = {
    ...source,
    baseline_completed_at: polledAt,
    last_success_at: polledAt,
    last_polled_at: polledAt,
    next_poll_at: '2026-12-12T20:15:00.000Z',
  }
  await act(() => t.mock.timers.tick(30_000))
  await ui.waitForText(/Following 1 of 4 sources/)
  await t.waitFor(() => {
    assert.doesNotMatch(ui.root.textContent ?? '', /Waiting for the first poll/)
    assert.deepEqual([...ui.root.querySelectorAll('time')].map(time => time.dateTime), [polledAt, entry.next_poll_at])
  })
  assert.equal(ui.fetchMock.mock.callCount(), 2)

  await ui.unmount()
  await act(() => t.mock.timers.tick(60_000))
  assert.equal(ui.fetchMock.mock.callCount(), 2)
})

test('discovers multiple feeds, follows only the chosen feed, and uses the API limit', async t => {
  /** @type {PromiseWithResolvers<Response>} */
  const initialList = Promise.withResolvers()
  /** @type {PromiseWithResolvers<Response>} */
  const discovery = Promise.withResolvers()
  /** @type {PromiseWithResolvers<Response>} */
  const creation = Promise.withResolvers()
  let created = false
  const ui = await mount(t, async (url, init) => {
    if (url === '/api/sources' && init?.method === 'GET') return created ? list([source], 1) : initialList.promise
    if (url === '/api/sources/discover' && init?.method === 'POST') {
      assert.equal(init.body, JSON.stringify({ url: site }))
      return discovery.promise
    }
    if (url === '/api/sources' && init?.method === 'POST') {
      assert.equal(init.body, JSON.stringify({ feed_url: atom.feed_url }))
      const response = await creation.promise
      created = true
      return response
    }
    throw new Error(`Unexpected request: ${init?.method} ${url}`)
  })

  assert.ok(ui.root.querySelector('a[href="/following/"]'))
  assert.match(ui.root.textContent ?? '', /Loading followed sources/)
  initialList.resolve(list([], 1))
  await ui.waitForText(/Following 0 of 1 sources/)
  assert.match(ui.root.textContent ?? '', /blog\.example\.com.*youtube\.com\/@YouTube/s)
  await ui.discover(site)
  assert.equal(ui.button('Discovering feeds…').disabled, true)
  discovery.resolve(Response.json({ candidates: [rss, atom] }))
  await ui.waitForText(/Choose a feed to follow/)
  assert.equal(ui.button('Follow source').disabled, true)
  const radios = [...ui.root.querySelectorAll('input')].filter(input => input.type === 'radio')
  assert.equal(radios.length, 2)
  assert.equal(ui.root.querySelector('img[src="x"]'), null)
  assert.equal(ui.fetchMock.mock.callCount(), 2, 'discovery must not create a follow')
  const selected = radios[1]
  assert.ok(selected)
  await act(() => selected.click())
  await act(() => ui.button('Follow source').click())
  assert.match(ui.root.textContent ?? '', /Following source…/)
  creation.resolve(Response.json(source, { status: 201 }))
  await ui.waitForText(/Following 1 of 1 sources/)
  assert.match(ui.root.textContent ?? '', /first successful poll establishes a baseline and won’t import existing posts/)
  assert.equal(ui.button('Discover feeds').disabled, true)
  assert.match(ui.root.textContent ?? '', /reached your source limit/)
})

test('shows API list and discovery errors, no results, and single-feed confirmation', async t => {
  const responses = [
    Response.json({ message: 'Sources are not available here' }, { status: 503 }),
    list([], 4),
    Response.json({ message: 'No public feed could be reached' }, { status: 422 }),
    Response.json({ candidates: [] }),
    Response.json({ candidates: [rss] }),
    Response.json({ message: 'You already follow this source' }, { status: 409 }),
  ]
  const ui = await mount(t, async () => {
    const response = responses.shift()
    assert.ok(response)
    return response
  })
  await ui.waitForText(/Sources are not available here/)
  await act(() => ui.button('Retry').click())
  await ui.waitForText(/Following 0 of 4 sources/)
  await ui.discover(site)
  await ui.waitForText(/No public feed could be reached/)
  await ui.discover(site)
  await ui.waitForText(/No RSS or Atom feeds found/)
  await ui.discover(site)
  await ui.waitForText(/Feed found/)
  assert.equal(ui.button('Follow source').disabled, false)
  await act(() => ui.button('Follow source').click())
  await ui.waitForText(/You already follow this source/)
})

test('renders polling details and sends pause, resume, and confirmed unfollow for the follow ID', async t => {
  let entry = /** @type {TypeSourceRead | null} */ ({
    ...source,
    site_url: 'javascript:void(0)',
    last_success_at: '2026-12-12T19:00:00.000Z',
    last_error: 'Feed is unreachable',
    last_warning: 'Invalid entry skipped',
  })
  const changes = [false, true]
  const ui = await mount(t, async (url, init) => {
    if (url === '/api/sources') {
      assert.equal(init?.method, 'GET')
      return list(entry ? [entry] : [], 4)
    }
    assert.equal(url, '/api/sources/follow-id')
    if (init?.method === 'PUT') {
      assert.ok(entry)
      const enabled = changes.shift()
      assert.notEqual(enabled, undefined)
      assert.equal(init.body, JSON.stringify({ enabled }))
      entry = { ...entry, enabled: Boolean(enabled) }
      return Response.json(entry)
    }
    assert.equal(init?.method, 'DELETE')
    entry = null
    return new Response(null, { status: 204 })
  })
  await ui.waitForText(/Enabled \(atom\)/)
  assert.match(ui.root.textContent ?? '', /Latest error.*Feed is unreachable.*Latest warning.*Invalid entry skipped/s)
  assert.deepEqual([...ui.root.querySelectorAll('time')].map(time => time.dateTime), ['2026-12-12T19:00:00.000Z', source.next_poll_at])
  assert.equal(ui.root.querySelector('a[href^="javascript:"]'), null)
  await act(() => ui.button('Pause').click())
  await ui.waitForText(/Paused \(atom\)/)
  await act(() => ui.button('Resume').click())
  await ui.waitForText(/Enabled \(atom\)/)
  assert.deepEqual(changes, [])
  const beforeConfirm = ui.fetchMock.mock.callCount()
  await act(() => ui.button('Unfollow').click())
  assert.match(ui.root.textContent ?? '', /Existing bookmarks, archives, and episodes will be kept/)
  await act(() => ui.button('Cancel').click())
  assert.equal(ui.fetchMock.mock.callCount(), beforeConfirm)
  await act(() => ui.button('Unfollow').click())
  await act(() => ui.button('Confirm unfollow').click())
  await ui.waitForText(/Following 0 of 4 sources/)
  assert.equal(ui.fetchMock.mock.callCount(), beforeConfirm + 2)
})

test('disabled accounts can view disabled sources but cannot discover or mutate', async t => {
  const ui = await mount(t, async (url, init) => {
    assert.equal(url, '/api/sources')
    assert.equal(init?.method, 'GET')
    return list([{ ...source, disabled: true }], 4)
  }, { disabled: true })
  await ui.waitForText(/Disabled \(atom\)/)
  assert.match(ui.root.textContent ?? '', /Your account is disabled/)
  assert.equal(ui.root.querySelector('input[name="url"]'), null)
  assert.equal(ui.root.querySelector('.bc-following-source button'), null)
})

test('unmounting aborts in-flight discovery', async t => {
  /** @type {AbortSignal | null | undefined} */
  let signal
  const ui = await mount(t, async (url, init) => {
    if (url === '/api/sources') return list([], 2)
    assert.equal(url, '/api/sources/discover')
    signal = init?.signal
    assert.ok(signal)
    return new Promise((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(signal?.reason), { once: true })
    })
  })
  await ui.waitForText(/Following 0 of 2 sources/)
  await ui.discover(site)
  assert.equal(signal?.aborted, false)
  await ui.unmount()
  assert.equal(signal?.aborted, true)
})
