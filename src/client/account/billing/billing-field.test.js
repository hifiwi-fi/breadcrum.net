/// <reference lib="dom" />

/** @import { TypeBillingSubscriptionReadClient } from '#routes/api/billing/schemas/schema-billing-subscription-read.js' */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { html } from 'htm/preact'
import { render } from 'preact'
import { act } from 'preact/test-utils'
import { JSDOM } from 'jsdom'
import { QueryClient, QueryClientProvider, QueryObserver } from '@tanstack/preact-query'
import { state } from '#hooks/state.js'
import { BillingField, syncCheckoutBilling } from './billing-field.js'

/** @param {boolean} active @returns {TypeBillingSubscriptionReadClient} */
function billing (active) {
  return {
    active,
    subscription: { provider: 'stripe', display_name: null, status: 'active', current_period_end: null, cancel_at: null, cancel_at_period_end: false, trial_end: null, payment_method: null },
    usage: { bookmarks_this_month: 0, bookmarks_limit: null, window_start: '2026-10-01T00:00:00.000Z', window_end: '2026-11-01T00:00:00.000Z' },
  }
}

for (const active of [true, false]) {
  test(`checkout notice reflects freshly fetched active=${active}`, async t => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } })
    t.after(() => client.clear())
    // Seed the opposite state to ensure the notice is not based on cached billing.
    client.setQueryData(['billing'], billing(!active))
    const observer = new QueryObserver(client, { queryKey: ['billing'], queryFn: async () => billing(active) })
    const fetchMock = t.mock.method(globalThis, 'fetch', async () => new Response('{}', { status: 200 }))
    const notice = await syncCheckoutBilling('/api', observer.refetch)
    assert.equal(notice, active ? 'Subscription activated.' : 'Checkout completed. Paid access is pending confirmation.')
    assert.equal(fetchMock.mock.calls[0]?.arguments[0], '/api/billing/sync')
    assert.equal(fetchMock.mock.calls[0]?.arguments[1]?.method, 'post')
    assert.ok(fetchMock.mock.calls[0]?.arguments[1]?.signal instanceof AbortSignal)
  })
}

test('failed sync HTTP responses cannot produce an activation notice', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response('Sync unavailable', { status: 503, statusText: 'Service Unavailable' }))
  const refetch = t.mock.fn(async () => { throw new Error('Must not refetch after failed sync') })
  await assert.rejects(syncCheckoutBilling('/api', refetch), /503 Service Unavailable: Sync unavailable/)
  assert.equal(refetch.mock.callCount(), 0)
})

for (const failure of [new Error('Network unavailable'), new DOMException('Sync timed out', 'TimeoutError')]) {
  test(`failed sync request: ${failure.message}`, async t => {
    t.mock.method(globalThis, 'fetch', async () => { throw failure })
    await assert.rejects(syncCheckoutBilling('/api', async () => { throw new Error('Must not refetch') }), failure)
  })
}

test('failed refetch cannot report activation from stale active billing', async t => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } })
  t.after(() => client.clear())
  client.setQueryData(['billing'], billing(true))
  const observer = new QueryObserver(client, { queryKey: ['billing'], queryFn: async () => { throw new Error('Billing refresh failed') } })
  t.mock.method(globalThis, 'fetch', async () => new Response('{}', { status: 200 }))
  await assert.rejects(syncCheckoutBilling('/api', observer.refetch), /Billing refresh failed/)
})

test('BillingField renders trial_end for trialing subscriptions and handles null payment method last4', async t => {
  const dom = new JSDOM('<dl></dl>')
  /** @type {Array<[string, PropertyDescriptor | undefined]>} */
  const descriptors = ['window', 'document'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)])
  Object.defineProperty(globalThis, 'window', { configurable: true, value: dom.window })
  Object.defineProperty(globalThis, 'document', { configurable: true, value: dom.window.document })
  const container = dom.window.document.querySelector('dl')
  assert.ok(container)

  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } } })
  t.after(async () => {
    await act(() => { render(null, container) })
    client.clear()
    dom.window.close()
    for (const [key, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
  })

  const trialEnd = '2026-11-15T00:00:00.000Z'
  /** @type {TypeBillingSubscriptionReadClient} */
  const trialingBilling = {
    active: true,
    subscription: {
      provider: 'stripe',
      display_name: null,
      status: 'trialing',
      current_period_end: '2027-11-15T00:00:00.000Z',
      cancel_at: null,
      cancel_at_period_end: false,
      trial_end: trialEnd,
      payment_method: { brand: 'link', last4: null },
    },
    usage: { bookmarks_this_month: 0, bookmarks_limit: null, window_start: '2026-10-01T00:00:00.000Z', window_end: '2026-11-01T00:00:00.000Z' },
  }

  client.setQueryData(['flags', state.apiUrl], { billing_enabled: true })
  client.setQueryData(['billing', state.apiUrl], trialingBilling)

  await act(async () => {
    render(html`<${QueryClientProvider} client=${client}><${BillingField} /><//>`, container)
  })

  const text = container.textContent ?? ''
  assert.match(text, /Status:\s*Trialing/)
  assert.ok(text.includes(`Trial ends: ${new Date(trialEnd).toLocaleDateString()}`))
  assert.ok(text.includes('Payment: link'))
  assert.ok(!text.includes('ending in'))
})

test('BillingField omits limit in usage display when bookmarks_limit is null', async t => {
  const dom = new JSDOM('<dl></dl>')
  /** @type {Array<[string, PropertyDescriptor | undefined]>} */
  const descriptors = ['window', 'document'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)])
  Object.defineProperty(globalThis, 'window', { configurable: true, value: dom.window })
  Object.defineProperty(globalThis, 'document', { configurable: true, value: dom.window.document })
  const container = dom.window.document.querySelector('dl')
  assert.ok(container)

  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } } })
  t.after(async () => {
    await act(() => { render(null, container) })
    client.clear()
    dom.window.close()
    for (const [key, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
  })

  /** @type {TypeBillingSubscriptionReadClient} */
  const freeUnlimitedBilling = {
    active: false,
    subscription: {
      provider: null,
      display_name: null,
      status: null,
      current_period_end: null,
      cancel_at: null,
      cancel_at_period_end: false,
      trial_end: null,
      payment_method: null,
    },
    usage: {
      bookmarks_this_month: 3,
      bookmarks_limit: null,
      window_start: '2026-10-01T00:00:00.000Z',
      window_end: '2026-11-01T00:00:00.000Z',
    },
  }

  client.setQueryData(['flags', state.apiUrl], { billing_enabled: true, subscriptions_required: false })
  client.setQueryData(['billing', state.apiUrl], freeUnlimitedBilling)

  await act(async () => {
    render(html`<${QueryClientProvider} client=${client}><${BillingField} /><//>`, container)
  })

  const text = container.textContent ?? ''
  assert.ok(text.includes('Usage: 3 bookmarks this month'))
  assert.ok(!text.includes('of  bookmarks'))
})
