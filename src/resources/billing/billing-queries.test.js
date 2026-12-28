/**
 * @import { Pool, QueryResult } from 'pg'
 * @import { TestContext } from 'node:test'
 * @import { PgClient } from '../types/pg-client.js'
 * @import { SyncStripeSubscriptionParams } from './billing-queries.js'
 */
import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import pg from 'pg'
import SQL from '@nearform/sql'
import { loadConfig } from '#config/config.js'
import {
  getStripeCustomerId,
  getUserIdByStripeCustomerId,
  upsertStripeCustomer,
  syncStripeSubscriptionToDb,
  createCustomSubscription,
  cancelStaleStripeSubscription,
} from './billing-queries.js'

/**
 * @param {(query: unknown) => Promise<{ rows: unknown[] }>} queryImpl
 */
function mockPg (queryImpl) {
  return /** @type {PgClient} */ (/** @type {unknown} */ ({
    query: queryImpl,
  }))
}

/**
 * @param {unknown} query
 * @returns {string}
 */
function getQueryText (query) {
  const sql = /** @type {{ strings?: readonly string[] }} */ (query)
  return sql.strings?.join(' ') ?? ''
}

/**
 * @param {Pool} pool
 * @param {TestContext} t
 * @returns {Promise<string>}
 */
async function createTestUser (pool, t) {
  const suffix = randomUUID().slice(0, 8)
  /** @type {QueryResult<{ id: string }>} */
  const result = await pool.query(SQL`
    insert into users (username, email, password)
    values (${`billing_test_${suffix}`}, ${`billing_${suffix}@test.example`}, ${'hashedpassword'})
    returning id
  `)
  const userId = result.rows[0]?.id
  assert.ok(userId, 'Expected test user id')
  t.after(async () => {
    await pool.query(SQL`delete from users where id = ${userId}`)
  })
  return userId
}

/**
 * @param {string} userId
 * @param {Partial<SyncStripeSubscriptionParams>} [overrides]
 */
function makeStripeSyncData (userId, overrides = {}) {
  return {
    userId,
    stripeSubscriptionId: `sub_${randomUUID().slice(0, 12)}`,
    status: 'active',
    planCode: 'yearly_paid',
    priceId: 'price_yearly',
    currentPeriodStart: new Date('2026-01-01T00:00:00Z'),
    currentPeriodEnd: new Date('2027-01-01T00:00:00Z'),
    cancelAt: null,
    cancelAtPeriodEnd: false,
    trialEnd: null,
    paymentMethodBrand: 'visa',
    paymentMethodLast4: '4242',
    latestInvoiceStatus: 'paid',
    latestInvoicePaidAt: new Date('2026-01-01T00:05:00Z'),
    latestInvoiceSettled: true,
    ...overrides,
  }
}

describe('billing-queries', () => {
  it('getStripeCustomerId returns stripe customer id for existing user', async () => {
    const mock = mockPg(async () => ({ rows: [{ stripe_customer_id: 'cus_123' }] }))

    const customerId = await getStripeCustomerId({
      pg: mock,
      userId: 'user-1',
    })

    assert.equal(customerId, 'cus_123')
  })

  it('getStripeCustomerId returns undefined when no mapping exists', async () => {
    const mock = mockPg(async () => ({ rows: [] }))

    const customerId = await getStripeCustomerId({
      pg: mock,
      userId: 'missing-user',
    })

    assert.equal(customerId, undefined)
  })

  it('getUserIdByStripeCustomerId returns user id for existing stripe customer', async () => {
    const mock = mockPg(async () => ({ rows: [{ user_id: 'user-abc' }] }))

    const userId = await getUserIdByStripeCustomerId({
      pg: mock,
      stripeCustomerId: 'cus_abc',
    })

    assert.equal(userId, 'user-abc')
  })

  it('upsertStripeCustomer returns customer id from upsert result', async () => {
    const mock = mockPg(async () => ({ rows: [{ stripe_customer_id: 'cus_saved' }] }))

    const customerId = await upsertStripeCustomer({
      pg: mock,
      userId: 'user-1',
      stripeCustomerId: 'cus_saved',
    })

    assert.equal(customerId, 'cus_saved')
  })

  it('syncStripeSubscriptionToDb issues one atomic query and returns boolean', async () => {
    /** @type {unknown[]} */
    const queries = []
    const mock = mockPg(async (query) => {
      queries.push(query)
      return { rows: [{ subscription_id: 'sub-row-1' }] }
    })

    const written = await syncStripeSubscriptionToDb({
      pg: mock,
      data: makeStripeSyncData('user-1', { stripeSubscriptionId: 'sub_stripe_1' }),
    })

    assert.equal(written, true)
    assert.equal(queries.length, 1)
    const queryText = getQueryText(queries[0])
    assert.match(queryText, /delete from custom_subscriptions cs/)
    assert.match(queryText, /where subscriptions\.provider = 'stripe'/)
    assert.match(queryText, /returning subscription_id/)
    assert.doesNotMatch(queryText, /delete from subscriptions/)
  })

  it('createCustomSubscription writes supertype and subtype atomically', async () => {
    /** @type {unknown[]} */
    const queries = []
    const mock = mockPg(async (query) => {
      queries.push(query)
      return { rows: [{ id: 'sub-custom-1' }] }
    })

    const subscriptionId = await createCustomSubscription({
      pg: mock,
      subscription: {
        userId: 'user-1',
        status: 'active',
        planCode: 'yearly_paid',
        displayName: 'Gift',
        currentPeriodEnd: null,
      },
    })

    assert.equal(subscriptionId, 'sub-custom-1')
    assert.equal(queries.length, 1)
    const queryText = getQueryText(queries[0])
    assert.match(queryText, /delete from stripe_subscriptions ss/)
    assert.match(queryText, /ss\.status not in \('canceled', 'incomplete_expired'\)/)
    assert.doesNotMatch(queryText, /delete from subscriptions/)
  })

  it('cancelStaleStripeSubscription executes cancellation update query', async () => {
    /** @type {unknown[]} */
    const queries = []
    const mock = mockPg(async (query) => {
      queries.push(query)
      return { rows: [] }
    })

    await cancelStaleStripeSubscription({ pg: mock, userId: 'user-1' })

    assert.equal(queries.length, 1)
    const queryText = getQueryText(queries[0])
    assert.match(queryText, /cancel_at_period_end = false/)
    assert.match(queryText, /cancel_at = null/)
    assert.match(queryText, /latest_invoice_settled = false/)
  })
})

describe('billing-queries (postgres)', () => {
  /** @type {Pool} */
  let pool

  before(() => {
    const { DATABASE_URL } = loadConfig('worker')
    pool = new pg.Pool({ connectionString: DATABASE_URL })
  })

  after(async () => {
    await pool.end()
  })

  it('inserts and updates a Stripe subscription atomically', async (t) => {
    const client = await pool.connect()
    t.after(() => client.release())

    const userId = await createTestUser(pool, t)
    const initial = makeStripeSyncData(userId)

    const inserted = await syncStripeSubscriptionToDb({ pg: client, data: initial })
    assert.equal(inserted, true)

    /** @type {QueryResult<{ provider: string, stripe_subscription_id: string, status: string, payment_method_last4: string }>} */
    const afterInsert = await client.query(SQL`
      select s.provider, ss.stripe_subscription_id, ss.status, ss.payment_method_last4
      from subscriptions s
      join stripe_subscriptions ss on ss.subscription_id = s.id
      where s.user_id = ${userId}
    `)
    assert.equal(afterInsert.rows.length, 1)
    assert.equal(afterInsert.rows[0]?.provider, 'stripe')
    assert.equal(afterInsert.rows[0]?.stripe_subscription_id, initial.stripeSubscriptionId)
    assert.equal(afterInsert.rows[0]?.status, 'active')
    assert.equal(afterInsert.rows[0]?.payment_method_last4, '4242')

    const updated = await syncStripeSubscriptionToDb({
      pg: client,
      data: makeStripeSyncData(userId, {
        stripeSubscriptionId: initial.stripeSubscriptionId,
        status: 'past_due',
        paymentMethodLast4: '1111',
        latestInvoiceStatus: 'open',
        latestInvoiceSettled: false,
      }),
    })
    assert.equal(updated, true)

    /** @type {QueryResult<{ status: string, payment_method_last4: string, latest_invoice_settled: boolean }>} */
    const afterUpdate = await client.query(SQL`
      select ss.status, ss.payment_method_last4, ss.latest_invoice_settled
      from subscriptions s
      join stripe_subscriptions ss on ss.subscription_id = s.id
      where s.user_id = ${userId}
    `)
    assert.equal(afterUpdate.rows[0]?.status, 'past_due')
    assert.equal(afterUpdate.rows[0]?.payment_method_last4, '1111')
    assert.equal(afterUpdate.rows[0]?.latest_invoice_settled, false)
  })

  it('allows an expired custom subscription to transition to Stripe', async (t) => {
    const client = await pool.connect()
    t.after(() => client.release())

    const userId = await createTestUser(pool, t)
    const customSubId = await createCustomSubscription({
      pg: client,
      subscription: {
        userId,
        status: 'active',
        planCode: 'yearly_paid',
        displayName: 'Expired Promo',
        currentPeriodEnd: new Date(Date.now() - 60_000),
      },
    })
    assert.ok(customSubId)

    const stripeData = makeStripeSyncData(userId)
    const written = await syncStripeSubscriptionToDb({ pg: client, data: stripeData })
    assert.equal(written, true)

    /** @type {QueryResult<{ provider: string }>} */
    const supertype = await client.query(SQL`
      select provider from subscriptions where user_id = ${userId}
    `)
    assert.equal(supertype.rows[0]?.provider, 'stripe')

    /** @type {QueryResult<{ count: number }>} */
    const customCount = await client.query(SQL`
      select count(*)::int as count from custom_subscriptions where subscription_id = ${customSubId}
    `)
    assert.equal(customCount.rows[0]?.count, 0)

    /** @type {QueryResult<{ stripe_subscription_id: string }>} */
    const stripeRow = await client.query(SQL`
      select stripe_subscription_id from stripe_subscriptions where subscription_id = ${customSubId}
    `)
    assert.equal(stripeRow.rows[0]?.stripe_subscription_id, stripeData.stripeSubscriptionId)
  })

  it('protects an active custom subscription from being overwritten by Stripe sync', async (t) => {
    const client = await pool.connect()
    t.after(() => client.release())

    const userId = await createTestUser(pool, t)
    const customSubId = await createCustomSubscription({
      pg: client,
      subscription: {
        userId,
        status: 'active',
        planCode: 'yearly_paid',
        displayName: 'Lifetime Grant',
        currentPeriodEnd: null,
      },
    })
    assert.ok(customSubId)

    const written = await syncStripeSubscriptionToDb({
      pg: client,
      data: makeStripeSyncData(userId),
    })
    assert.equal(written, false)

    /** @type {QueryResult<{ provider: string, display_name: string }>} */
    const customRow = await client.query(SQL`
      select s.provider, cs.display_name
      from subscriptions s
      join custom_subscriptions cs on cs.subscription_id = s.id
      where s.user_id = ${userId}
    `)
    assert.equal(customRow.rows[0]?.provider, 'custom')
    assert.equal(customRow.rows[0]?.display_name, 'Lifetime Grant')

    /** @type {QueryResult<{ count: number }>} */
    const stripeCount = await client.query(SQL`
      select count(*)::int as count from stripe_subscriptions where subscription_id = ${customSubId}
    `)
    assert.equal(stripeCount.rows[0]?.count, 0)
  })

  it('allows a canceled Stripe subscription to transition to a custom subscription', async (t) => {
    const client = await pool.connect()
    t.after(() => client.release())

    const userId = await createTestUser(pool, t)
    const inserted = await syncStripeSubscriptionToDb({
      pg: client,
      data: makeStripeSyncData(userId, { status: 'canceled' }),
    })
    assert.equal(inserted, true)

    const customSubId = await createCustomSubscription({
      pg: client,
      subscription: {
        userId,
        status: 'active',
        planCode: 'yearly_paid',
        displayName: 'Friends & Family',
        currentPeriodEnd: null,
      },
    })
    assert.ok(customSubId)

    /** @type {QueryResult<{ provider: string, display_name: string }>} */
    const customRow = await client.query(SQL`
      select s.provider, cs.display_name
      from subscriptions s
      join custom_subscriptions cs on cs.subscription_id = s.id
      where s.user_id = ${userId}
    `)
    assert.equal(customRow.rows[0]?.provider, 'custom')
    assert.equal(customRow.rows[0]?.display_name, 'Friends & Family')

    /** @type {QueryResult<{ count: number }>} */
    const stripeCount = await client.query(SQL`
      select count(*)::int as count from stripe_subscriptions where subscription_id = ${customSubId}
    `)
    assert.equal(stripeCount.rows[0]?.count, 0)
  })

  it('protects an active Stripe subscription from being overwritten by a custom subscription', async (t) => {
    const client = await pool.connect()
    t.after(() => client.release())

    const userId = await createTestUser(pool, t)
    const stripeData = makeStripeSyncData(userId, { status: 'active' })
    const inserted = await syncStripeSubscriptionToDb({ pg: client, data: stripeData })
    assert.equal(inserted, true)

    const customSubId = await createCustomSubscription({
      pg: client,
      subscription: {
        userId,
        status: 'active',
        planCode: 'yearly_paid',
        displayName: 'Should Not Overwrite',
        currentPeriodEnd: null,
      },
    })
    assert.equal(customSubId, undefined)

    /** @type {QueryResult<{ provider: string, stripe_subscription_id: string }>} */
    const stripeRow = await client.query(SQL`
      select s.provider, ss.stripe_subscription_id
      from subscriptions s
      join stripe_subscriptions ss on ss.subscription_id = s.id
      where s.user_id = ${userId}
    `)
    assert.equal(stripeRow.rows[0]?.provider, 'stripe')
    assert.equal(stripeRow.rows[0]?.stripe_subscription_id, stripeData.stripeSubscriptionId)
  })

  it('cancelStaleStripeSubscription marks active Stripe subscription canceled and resets flags', async (t) => {
    const client = await pool.connect()
    t.after(() => client.release())

    const userId = await createTestUser(pool, t)
    await syncStripeSubscriptionToDb({
      pg: client,
      data: makeStripeSyncData(userId, {
        status: 'active',
        cancelAt: new Date('2027-01-01T00:00:00Z'),
        cancelAtPeriodEnd: true,
        latestInvoiceSettled: true,
      }),
    })

    await cancelStaleStripeSubscription({ pg: client, userId })

    /** @type {QueryResult<{ status: string, cancel_at: Date | null, cancel_at_period_end: boolean, latest_invoice_settled: boolean }>} */
    const row = await client.query(SQL`
      select ss.status, ss.cancel_at, ss.cancel_at_period_end, ss.latest_invoice_settled
      from subscriptions s
      join stripe_subscriptions ss on ss.subscription_id = s.id
      where s.user_id = ${userId}
    `)
    assert.equal(row.rows[0]?.status, 'canceled')
    assert.equal(row.rows[0]?.cancel_at, null)
    assert.equal(row.rows[0]?.cancel_at_period_end, false)
    assert.equal(row.rows[0]?.latest_invoice_settled, false)
  })
})
