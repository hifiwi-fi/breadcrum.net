/**
 * @import { FastifyBaseLogger, FastifyInstance } from 'fastify'
 * @import { PoolClient } from 'pg'
 * @import { Stripe } from 'stripe'
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { syncStripeSubscription } from './sync.js'

/**
 * @param {object} [overrides]
 */
function makeStripeSubscription (overrides = {}) {
  return {
    id: 'sub_1',
    status: 'active',
    items: {
      data: [{
        price: { id: 'price_1', lookup_key: 'annual' },
        current_period_start: 1_800_000_000,
        current_period_end: 1_831_536_000,
      }],
    },
    latest_invoice: {
      status: 'paid',
      status_transitions: { paid_at: 1_800_000_000 },
    },
    default_payment_method: null,
    cancel_at: null,
    cancel_at_period_end: false,
    trial_end: null,
    ...overrides,
  }
}

/**
 * Creates a mock Stripe client whose `subscriptions.list()` returns an async iterable
 * over the provided pages (each page is an array of subscription objects).
 *
 * @param {Array<Array<object>>} pages
 * @param {() => void} [onList]
 */
function makeMockStripe (pages, onList) {
  return /** @type {Stripe} */ (/** @type {unknown} */ ({
    subscriptions: {
      list () {
        onList?.()
        return {
          async * [Symbol.asyncIterator] () {
            for (const page of pages) {
              for (const item of page) {
                yield item
              }
            }
          },
        }
      },
    },
  }))
}

/**
 * @param {unknown} query
 * @returns {string}
 */
function getQueryText (query) {
  return /** @type {{ strings?: readonly string[] }} */ (query).strings?.join(' ') ?? ''
}

/**
 * @param {unknown} query
 * @returns {unknown[]}
 */
function getQueryValues (query) {
  return /** @type {{ values?: unknown[] }} */ (query).values ?? []
}

/**
 * @param {{
 *   userId?: string | null,
 *   verifiedUserId?: string | null,
 *   syncWriteResult?: boolean,
 *   onStep?: (step: string) => void,
 * }} [opts]
 */
function makeMockPg ({ userId = 'user-1', verifiedUserId = userId, syncWriteResult = true, onStep } = {}) {
  /** @type {unknown[]} */
  const queries = []
  let transactCount = 0
  let mappingLookupCount = 0

  /** @param {unknown} query */
  async function runQuery (query) {
    queries.push(query)
    const text = getQueryText(query)
    if (text.includes('pg_advisory_xact_lock(3,')) {
      onStep?.('lock-customer')
      return { rows: [] }
    }
    if (text.includes('pg_advisory_xact_lock(1,')) {
      onStep?.('lock-user')
      return { rows: [] }
    }
    if (text.includes('select user_id')) {
      mappingLookupCount++
      const resolvedUserId = mappingLookupCount === 1 ? userId : verifiedUserId
      onStep?.(mappingLookupCount === 1 ? 'mapping-initial' : 'mapping-verified')
      return { rows: resolvedUserId ? [{ user_id: resolvedUserId }] : [] }
    }
    if (text.includes('update stripe_subscriptions')) {
      onStep?.('cancel-stale')
      return { rows: [] }
    }
    if (text.includes('insert into stripe_subscriptions')) {
      onStep?.('write')
      return { rows: syncWriteResult ? [{ subscription_id: 'sub-db-1' }] : [] }
    }
    return { rows: [] }
  }

  const client = {
    query: (/** @type {unknown} */ q) => runQuery(q),
  }

  const pg = /** @type {FastifyInstance['pg']} */ (/** @type {unknown} */ ({
    query: (/** @type {unknown} */ q) => runQuery(q),
    async transact (/** @type {(client: PoolClient) => Promise<unknown>} */ callback) {
      transactCount++
      onStep?.('tx-start')
      const result = await callback(/** @type {PoolClient} */ (/** @type {unknown} */ (client)))
      onStep?.('tx-end')
      return result
    },
  }))

  return { pg, queries, getTransactCount: () => transactCount }
}

describe('syncStripeSubscription', () => {
  it('acquires customer lock before reading Stripe, then acquires user lock and re-verifies mapping before writing', async () => {
    /** @type {string[]} */
    const order = []
    const { pg, queries } = makeMockPg({ onStep: step => order.push(step) })
    const stripe = makeMockStripe([[makeStripeSubscription()]], () => order.push('stripe-read'))

    await syncStripeSubscription({
      stripe,
      pg,
      customerId: 'cus_1',
      lookupKey: 'annual',
    })

    assert.deepEqual(order, [
      'tx-start',
      'lock-customer',
      'mapping-initial',
      'stripe-read',
      'lock-user',
      'mapping-verified',
      'write',
      'tx-end',
    ])
    const writeValues = getQueryValues(queries.at(-1))
    assert.ok(writeValues.includes('yearly_paid'))
    assert.ok(writeValues.includes('sub_1'))
  })

  it('returns early without writing when the user is deleted concurrently before user lock is acquired', async () => {
    /** @type {string[]} */
    const order = []
    const { pg } = makeMockPg({
      userId: 'user-1',
      verifiedUserId: null,
      onStep: step => order.push(step),
    })
    const stripe = makeMockStripe([[makeStripeSubscription()]], () => order.push('stripe-read'))

    await syncStripeSubscription({
      stripe,
      pg,
      customerId: 'cus_1',
      lookupKey: 'annual',
    })

    assert.deepEqual(order, [
      'tx-start',
      'lock-customer',
      'mapping-initial',
      'stripe-read',
      'lock-user',
      'mapping-verified',
      'tx-end',
    ])
  })

  it('returns early for an unknown customer without calling Stripe', async () => {
    let stripeCalled = false
    const { pg, getTransactCount } = makeMockPg({ userId: null })
    const stripe = makeMockStripe([[]], () => { stripeCalled = true })

    await syncStripeSubscription({
      stripe,
      pg,
      customerId: 'cus_unknown',
      lookupKey: 'annual',
    })

    assert.equal(stripeCalled, false)
    assert.equal(getTransactCount(), 1)
  })

  it('cancels stale local Stripe subscription when Stripe has no matching live subscription', async () => {
    /** @type {string[]} */
    const order = []
    const { pg } = makeMockPg({ onStep: step => order.push(step) })
    const stripe = makeMockStripe([[
      makeStripeSubscription({ id: 'sub_canceled', status: 'canceled' }),
      makeStripeSubscription({ id: 'sub_expired', status: 'incomplete_expired' }),
      makeStripeSubscription({
        id: 'sub_other_plan',
        status: 'active',
        items: {
          data: [{
            price: { id: 'price_other', lookup_key: 'other_key' },
            current_period_start: 1_800_000_000,
            current_period_end: 1_831_536_000,
          }],
        },
      }),
    ]])

    await syncStripeSubscription({
      stripe,
      pg,
      customerId: 'cus_1',
      lookupKey: 'annual',
    })

    assert.ok(order.includes('cancel-stale'))
    assert.ok(!order.includes('write'))
  })

  it('ranks active over incomplete subscriptions', async () => {
    const { pg, queries } = makeMockPg()
    const stripe = makeMockStripe([[
      makeStripeSubscription({ id: 'sub_incomplete', status: 'incomplete' }),
      makeStripeSubscription({ id: 'sub_active', status: 'active' }),
    ]])

    await syncStripeSubscription({
      stripe,
      pg,
      customerId: 'cus_1',
      lookupKey: 'annual',
    })

    const writeValues = getQueryValues(queries.at(-1))
    assert.ok(writeValues.includes('sub_active'))
    assert.ok(!writeValues.includes('sub_incomplete'))
  })

  it('ranks active over past_due and paid active over unpaid active', async () => {
    const { pg, queries } = makeMockPg()
    const stripe = makeMockStripe([[
      makeStripeSubscription({ id: 'sub_past_due', status: 'past_due' }),
      makeStripeSubscription({
        id: 'sub_active_open',
        status: 'active',
        latest_invoice: { status: 'open', status_transitions: { paid_at: null } },
      }),
      makeStripeSubscription({
        id: 'sub_active_paid',
        status: 'active',
        latest_invoice: { status: 'paid', status_transitions: { paid_at: 1_800_000_000 } },
      }),
    ]])

    await syncStripeSubscription({
      stripe,
      pg,
      customerId: 'cus_1',
      lookupKey: 'annual',
    })

    const writeValues = getQueryValues(queries.at(-1))
    assert.ok(writeValues.includes('sub_active_paid'))
  })

  it('ignores non-matching lookup_key even when active with a paid invoice', async () => {
    const { pg, queries } = makeMockPg()
    const stripe = makeMockStripe([[
      makeStripeSubscription({
        id: 'sub_wrong_key',
        status: 'active',
        items: {
          data: [{
            price: { id: 'price_wrong', lookup_key: 'monthly' },
            current_period_start: 1_800_000_000,
            current_period_end: 1_831_536_000,
          }],
        },
      }),
      makeStripeSubscription({ id: 'sub_past_due_match', status: 'past_due' }),
    ]])

    await syncStripeSubscription({
      stripe,
      pg,
      customerId: 'cus_1',
      lookupKey: 'annual',
    })

    const writeValues = getQueryValues(queries.at(-1))
    assert.ok(writeValues.includes('sub_past_due_match'))
    assert.ok(!writeValues.includes('sub_wrong_key'))
  })

  it('paginates across multiple pages from stripe.subscriptions.list', async () => {
    const { pg, queries } = makeMockPg()
    const stripe = makeMockStripe([
      [makeStripeSubscription({ id: 'sub_page1_incomplete', status: 'incomplete' })],
      [makeStripeSubscription({ id: 'sub_page2_active', status: 'active' })],
    ])

    await syncStripeSubscription({
      stripe,
      pg,
      customerId: 'cus_1',
      lookupKey: 'annual',
    })

    const writeValues = getQueryValues(queries.at(-1))
    assert.ok(writeValues.includes('sub_page2_active'))
  })

  it('extracts card brand and last4 from expanded default_payment_method', async () => {
    const { pg, queries } = makeMockPg()
    const stripe = makeMockStripe([[
      makeStripeSubscription({
        id: 'sub_card',
        default_payment_method: {
          id: 'pm_123',
          card: {
            brand: 'mastercard',
            last4: '8888',
          },
        },
      }),
    ]])

    await syncStripeSubscription({
      stripe,
      pg,
      customerId: 'cus_1',
      lookupKey: 'annual',
    })

    const writeValues = getQueryValues(queries.at(-1))
    assert.ok(writeValues.includes('mastercard'))
    assert.ok(writeValues.includes('8888'))
  })

  it('logs a warning when a live Stripe subscription is skipped due to an active custom grant', async () => {
    const { pg } = makeMockPg({ syncWriteResult: false })
    const stripe = makeMockStripe([[makeStripeSubscription({ id: 'sub_skipped' })]])
    /** @type {Array<{ obj: unknown, msg: string }>} */
    const warnings = []
    const log = /** @type {FastifyBaseLogger} */ (/** @type {unknown} */ ({
      warn (/** @type {unknown} */ obj, /** @type {string} */ msg) {
        warnings.push({ obj, msg })
      },
    }))

    await syncStripeSubscription({
      stripe,
      pg,
      customerId: 'cus_1',
      lookupKey: 'annual',
      log,
    })

    assert.equal(warnings.length, 1)
    assert.match(warnings[0]?.msg ?? '', /active custom grant/i)
  })

  it('propagates Stripe API errors without acquiring user lock or writing to the database', async () => {
    /** @type {string[]} */
    const order = []
    const { pg } = makeMockPg({ onStep: step => order.push(step) })
    const stripe = /** @type {Stripe} */ (/** @type {unknown} */ ({
      subscriptions: {
        list () {
          return {
            async * [Symbol.asyncIterator] () {
              throw new Error('Stripe rate limit exceeded')
            },
          }
        },
      },
    }))

    await assert.rejects(
      () => syncStripeSubscription({
        stripe,
        pg,
        customerId: 'cus_1',
        lookupKey: 'annual',
      }),
      /Stripe rate limit exceeded/
    )
    assert.deepEqual(order, ['tx-start', 'lock-customer', 'mapping-initial'])
  })
})
