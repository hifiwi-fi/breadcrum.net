/// <reference lib="dom" />

import { test, suite } from 'node:test'
import assert from 'node:assert/strict'
import { Page } from './client.js'
import { html } from 'htm/preact'
import { render as renderToString } from 'preact-render-to-string'
import { render } from 'preact'
import { act } from 'preact/test-utils'
import { JSDOM } from 'jsdom'
import { QueryClient, QueryClientProvider } from '@tanstack/preact-query'
import { QueryProvider } from '#client/lib/query-provider.js'
import { state } from '#hooks/state.js'

suite('Admin Flags Page Tests', () => {
  test('Admin flags page component renders without errors', async () => {
    let rendered
    assert.doesNotThrow(() => {
      rendered = renderToString(html`<${QueryProvider}><${Page} /><//>`)
    }, 'page renders without error')
    assert.strictEqual(typeof rendered, 'string', 'page renders to string')
  })

  test('integer flags render as number inputs with step and min, and validate on save', async t => {
    const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/admin/flags/' })
    /** @type {Array<[string, PropertyDescriptor | undefined]>} */
    const descriptors = ['window', 'document', 'HTMLInputElement'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)])
    Object.defineProperty(globalThis, 'window', { configurable: true, value: dom.window })
    Object.defineProperty(globalThis, 'document', { configurable: true, value: dom.window.document })
    Object.defineProperty(globalThis, 'HTMLInputElement', { configurable: true, value: dom.window.HTMLInputElement })

    const container = dom.window.document.querySelector('#root')
    assert.ok(container)

    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } } })
    const previousUser = state.user
    t.after(async () => {
      await act(() => { render(null, container) })
      client.clear()
      state.user = previousUser
      dom.window.close()
      for (const [key, descriptor] of descriptors) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor)
        else Reflect.deleteProperty(globalThis, key)
      }
    })

    const mockUser = { id: 'admin-user-1' }
    client.setQueryData(['user', state.apiUrl], mockUser)
    client.setQueryData(['admin-flags', state.apiUrl, mockUser.id], {
      free_bookmarks_per_month: 10,
    })

    const fetchMock = t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }))

    await act(async () => {
      render(html`<${QueryClientProvider} client=${client}><${Page} /><//>`, container)
    })

    const form = container.querySelector('form')
    assert.ok(form)
    const input = /** @type {HTMLInputElement | null} */ (container.querySelector('input[name="free_bookmarks_per_month"]'))
    assert.ok(input)
    assert.equal(input.getAttribute('type'), 'number')
    assert.equal(input.getAttribute('step'), '1')
    assert.equal(input.getAttribute('min'), '0')

    /** @param {string} value */
    const submitWith = async (value) => {
      input.value = value
      await act(async () => {
        form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }))
      })
    }

    // Empty string is rejected
    await submitWith('')
    assert.match(container.querySelector('.bc-admin-flags-error')?.textContent ?? '', /Invalid numeric value/)
    assert.equal(fetchMock.mock.callCount(), 0)

    // Float is rejected for integer flag
    await submitWith('2.5')
    assert.match(container.querySelector('.bc-admin-flags-error')?.textContent ?? '', /must be an integer/)
    assert.equal(fetchMock.mock.callCount(), 0)

    // Negative number below minimum is rejected
    await submitWith('-1')
    assert.match(container.querySelector('.bc-admin-flags-error')?.textContent ?? '', /must be at least 0/)
    assert.equal(fetchMock.mock.callCount(), 0)

    // Valid integer succeeds and sends numeric value
    await submitWith('25')
    assert.equal(container.querySelector('.bc-admin-flags-error'), null)
    const putCall = fetchMock.mock.calls.find(call => call.arguments[1]?.method === 'put')
    assert.ok(putCall)
    const body = JSON.parse(/** @type {string} */ (putCall.arguments[1]?.body))
    assert.equal(body.free_bookmarks_per_month, 25)
  })
})
