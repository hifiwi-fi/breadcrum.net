import { test, suite } from 'node:test'
import assert from 'node:assert'
/**
 * @import { Stripe } from 'stripe'
 */
import { build } from '../../../test/helper.js'
import {
  createTestUser,
  enableBillingFlags,
  disableBillingFlag,
  insertCustomSubscription,
  insertStripeCustomer,
} from './billing-test-utils.js'

/**
 * @template T
 * @param {T[]} items
 */
async function * asyncIterable (items) {
  for (const item of items) {
    yield item
  }
}

const STRIPE_TEST_ENV = {
  STRIPE_SECRET_KEY: process.env['STRIPE_SECRET_KEY'] ?? 'sk_test_fakekeyfortesting00000000000',
  STRIPE_WEBHOOK_SECRET: process.env['STRIPE_WEBHOOK_SECRET'] ?? 'whsec_fakesecretfortesting000000000000',
}

// Tests below require a live or test-mode Stripe key that can make real API calls.
// They are skipped when only a fake key is present.
const hasLiveStripeKey = (process.env['STRIPE_SECRET_KEY'] ?? '').startsWith('sk_test_') &&
  process.env['STRIPE_SECRET_KEY'] !== 'sk_test_fakekeyfortesting00000000000'

await suite('POST /api/billing/checkout', async () => {
  await test('flag and auth gating', async (t) => {
    const app = await build(t, STRIPE_TEST_ENV)

    await t.test('returns 404 when billing_enabled flag is false', async (t) => {
      await disableBillingFlag(app)
      const user = await createTestUser(app, t)

      const res = await app.inject({
        method: 'POST',
        url: '/api/billing/checkout',
        headers: { authorization: `Bearer ${user.token}` },
      })

      assert.strictEqual(res.statusCode, 404, 'Should return 404 when billing disabled')
    })

    await t.test('returns 401 when unauthenticated', async (t) => {
      await enableBillingFlags(app, t)

      const res = await app.inject({
        method: 'POST',
        url: '/api/billing/checkout',
      })

      assert.strictEqual(res.statusCode, 401, 'Should require authentication')
    })

    await t.test('returns 401 with invalid token', async (t) => {
      await enableBillingFlags(app, t)

      const res = await app.inject({
        method: 'POST',
        url: '/api/billing/checkout',
        headers: { authorization: 'Bearer invalid-token' },
      })

      assert.strictEqual(res.statusCode, 401, 'Should reject invalid token')
    })

    await t.test('returns 401 for disabled user', async (t) => {
      await enableBillingFlags(app, t)
      const user = await createTestUser(app, t)
      await app.pg.query('UPDATE users SET disabled = true WHERE id = $1', [user.userId])

      const res = await app.inject({
        method: 'POST',
        url: '/api/billing/checkout',
        headers: { authorization: `Bearer ${user.token}` },
      })

      assert.strictEqual(res.statusCode, 401, 'Disabled user should be unauthorized for checkout')
    })
  })

  // Each Stripe integration test gets its own outer test() so build(t) cleanup
  // ordering is correct (subtest cleanups run before outer test's app.close).
  await test('active custom grants cannot open a Stripe checkout', async (t) => {
    const app = await build(t, STRIPE_TEST_ENV)

    await t.test('returns 409 before contacting Stripe', async (t) => {
      await enableBillingFlags(app, t)
      const user = await createTestUser(app, t)
      await insertCustomSubscription(app, t, { userId: user.userId })

      const response = await app.inject({
        method: 'POST',
        url: '/api/billing/checkout',
        headers: { authorization: `Bearer ${user.token}` },
      })

      assert.equal(response.statusCode, 409)
      const body = response.json()
      assert.equal(body.statusCode, 409)
      assert.equal(body.error, 'Conflict')
      assert.match(body.message, /custom subscription/)
    })

    await t.test('returns 409 before contacting Stripe when an active Stripe subscription exists in DB', async (t) => {
      await enableBillingFlags(app, t)
      const user = await createTestUser(app, t)

      const subResult = await app.pg.query(
        `INSERT INTO subscriptions (user_id, provider)
         VALUES ($1, 'stripe')
         RETURNING id`,
        [user.userId]
      )
      await app.pg.query(
        `INSERT INTO stripe_subscriptions (subscription_id, stripe_subscription_id, status, plan_code, latest_invoice_settled)
         VALUES ($1, 'sub_existing_db', 'active', 'yearly_paid', true)`,
        [subResult.rows[0].id]
      )
      t.after(async () => {
        await app.pg.query('DELETE FROM subscriptions WHERE user_id = $1', [user.userId])
      })

      const response = await app.inject({
        method: 'POST',
        url: '/api/billing/checkout',
        headers: { authorization: `Bearer ${user.token}` },
      })

      assert.equal(response.statusCode, 409)
      const body = response.json()
      assert.equal(body.statusCode, 409)
      assert.equal(body.error, 'Conflict')
      assert.match(body.message, /Stripe subscription already exists/)
    })
  })

  await test('mocked Stripe checkout flows', async (t) => {
    const app = await build(t, STRIPE_TEST_ENV)

    await t.test('returns 409 when a live non-terminal Stripe subscription exists for the configured lookup key', async (t) => {
      await enableBillingFlags(app, t)
      const user = await createTestUser(app, t)
      await insertStripeCustomer(app, t, { userId: user.userId, stripeCustomerId: 'cus_live_sub' })

      const originalStripe = app.billing.stripe
      t.after(() => {
        app.billing.stripe = originalStripe
      })

      const createSession = t.mock.fn(async () => ({ url: 'https://checkout.stripe.com/unused' }))
      app.billing.stripe = /** @type {Stripe} */ (/** @type {unknown} */ ({
        prices: {
          list: async () => ({ data: [{ id: 'price_123' }] }),
        },
        subscriptions: {
          list: () => asyncIterable([
            {
              id: 'sub_live_1',
              status: 'active',
              items: {
                data: [{ price: { lookup_key: app.config.STRIPE_PRICE_LOOKUP_KEY } }],
              },
            },
          ]),
        },
        checkout: {
          sessions: {
            list: async () => ({ data: [] }),
            expire: async () => ({}),
            create: createSession,
          },
        },
      }))

      const res = await app.inject({
        method: 'POST',
        url: '/api/billing/checkout',
        headers: { authorization: `Bearer ${user.token}` },
      })

      assert.strictEqual(res.statusCode, 409)
      const body = res.json()
      assert.strictEqual(body.statusCode, 409)
      assert.strictEqual(body.error, 'Conflict')
      assert.match(body.message, /Stripe subscription already exists/)
      assert.strictEqual(createSession.mock.callCount(), 0)
    })

    await t.test('expires stale open checkout sessions and creates a fresh checkout session', async (t) => {
      await enableBillingFlags(app, t)
      const user = await createTestUser(app, t)
      await insertStripeCustomer(app, t, { userId: user.userId, stripeCustomerId: 'cus_open_session' })

      const originalStripe = app.billing.stripe
      t.after(() => {
        app.billing.stripe = originalStripe
      })

      const expire = t.mock.fn(async (/** @type {string} */ id) => {
        if (id === 'cs_already_gone') {
          throw Object.assign(new Error('No such checkout session'), {
            type: 'StripeInvalidRequestError',
            code: 'resource_missing',
          })
        }
        return { id, status: 'expired' }
      })
      const createSession = t.mock.fn(async () => ({ url: 'https://checkout.stripe.com/c/pay/cs_fresh' }))

      app.billing.stripe = /** @type {Stripe} */ (/** @type {unknown} */ ({
        prices: {
          list: async () => ({ data: [{ id: 'price_123' }] }),
        },
        subscriptions: {
          list: () => asyncIterable([]),
        },
        checkout: {
          sessions: {
            list: async () => ({
              data: [
                { id: 'cs_stale_1', url: 'https://checkout.stripe.com/c/pay/cs_stale_1' },
                { id: 'cs_already_gone', url: 'https://checkout.stripe.com/c/pay/cs_already_gone' },
              ],
            }),
            expire,
            create: createSession,
          },
        },
      }))

      const res = await app.inject({
        method: 'POST',
        url: '/api/billing/checkout',
        headers: { authorization: `Bearer ${user.token}` },
      })

      assert.strictEqual(res.statusCode, 201)
      assert.deepStrictEqual(res.json(), { url: 'https://checkout.stripe.com/c/pay/cs_fresh' })
      assert.strictEqual(expire.mock.callCount(), 2)
      assert.deepStrictEqual(expire.mock.calls[0]?.arguments, ['cs_stale_1'])
      assert.deepStrictEqual(expire.mock.calls[1]?.arguments, ['cs_already_gone'])
      assert.strictEqual(createSession.mock.callCount(), 1)
    })

    await t.test('returns 409 when an open checkout session completes before it can be expired', async (t) => {
      await enableBillingFlags(app, t)
      const user = await createTestUser(app, t)
      await insertStripeCustomer(app, t, { userId: user.userId })

      const originalStripe = app.billing.stripe
      t.after(() => {
        app.billing.stripe = originalStripe
      })

      const expire = t.mock.fn(async () => {
        throw Object.assign(new Error('This Checkout Session is not in an open state'), {
          type: 'StripeInvalidRequestError',
        })
      })
      const retrieve = t.mock.fn(async (/** @type {string} */ id) => ({
        id,
        status: 'complete',
      }))
      const createSession = t.mock.fn(async () => ({ url: 'https://checkout.stripe.com/c/pay/cs_should_not_create' }))

      app.billing.stripe = /** @type {Stripe} */ (/** @type {unknown} */ ({
        prices: {
          list: async () => ({ data: [{ id: 'price_123' }] }),
        },
        subscriptions: {
          list: () => asyncIterable([]),
        },
        checkout: {
          sessions: {
            list: async () => ({
              data: [
                { id: 'cs_completed_race', url: 'https://checkout.stripe.com/c/pay/cs_completed_race' },
              ],
            }),
            expire,
            retrieve,
            create: createSession,
          },
        },
      }))

      const res = await app.inject({
        method: 'POST',
        url: '/api/billing/checkout',
        headers: { authorization: `Bearer ${user.token}` },
      })

      assert.strictEqual(res.statusCode, 409)
      const body = res.json()
      assert.strictEqual(body.statusCode, 409)
      assert.strictEqual(body.error, 'Conflict')
      assert.match(body.message, /Stripe subscription already exists/)
      assert.strictEqual(expire.mock.callCount(), 1)
      assert.strictEqual(retrieve.mock.callCount(), 1)
      assert.deepStrictEqual(retrieve.mock.calls[0]?.arguments, ['cs_completed_race'])
      assert.strictEqual(createSession.mock.callCount(), 0)
    })

    await t.test('creates Stripe customer with namespaced idempotency key and returns 201 URL on happy path', async (t) => {
      await enableBillingFlags(app, t)
      const user = await createTestUser(app, t)

      const originalStripe = app.billing.stripe
      t.after(() => {
        app.billing.stripe = originalStripe
      })

      const createCustomer = t.mock.fn(async (/** @type {Record<string, unknown>} */ _params, /** @type {{ idempotencyKey?: string }} */ _opts) => ({
        id: 'cus_brand_new_123',
      }))
      const createSession = t.mock.fn(async (/** @type {Record<string, unknown>} */ _params) => ({
        url: 'https://checkout.stripe.com/c/pay/cs_new_happy',
      }))

      app.billing.stripe = /** @type {Stripe} */ (/** @type {unknown} */ ({
        prices: {
          list: async () => ({ data: [{ id: 'price_happy' }] }),
        },
        customers: {
          create: createCustomer,
        },
        subscriptions: {
          list: () => asyncIterable([]),
        },
        checkout: {
          sessions: {
            list: async () => ({ data: [] }),
            expire: async () => ({}),
            create: createSession,
          },
        },
      }))

      const res = await app.inject({
        method: 'POST',
        url: '/api/billing/checkout',
        headers: { authorization: `Bearer ${user.token}` },
      })

      assert.strictEqual(res.statusCode, 201)
      assert.deepStrictEqual(res.json(), { url: 'https://checkout.stripe.com/c/pay/cs_new_happy' })
      assert.strictEqual(createCustomer.mock.callCount(), 1)
      assert.deepStrictEqual(createCustomer.mock.calls[0]?.arguments[1], {
        idempotencyKey: `create-customer:${user.userId}`,
      })

      const customerRow = await app.pg.query(
        'SELECT stripe_customer_id FROM stripe_customers WHERE user_id = $1',
        [user.userId]
      )
      assert.strictEqual(customerRow.rows[0]?.stripe_customer_id, 'cus_brand_new_123')
    })
  })

  await test('attempts Stripe price lookup and returns error with fake key', async (t) => {
    if (hasLiveStripeKey) {
      t.skip('Using live Stripe key; skipping fake-key error path test')
      return
    }

    const app = await build(t, STRIPE_TEST_ENV)

    await t.test('fake key Stripe error', async (t) => {
      await enableBillingFlags(app, t)
      const user = await createTestUser(app, t)

      const res = await app.inject({
        method: 'POST',
        url: '/api/billing/checkout',
        headers: { authorization: `Bearer ${user.token}` },
      })

      // Stripe rejects the fake key with an auth error, surfaced as 500
      assert.ok(
        res.statusCode === 500 || res.statusCode === 401,
        `Should return 500 or 401 when Stripe rejects fake key, got ${res.statusCode}`
      )
    })
  })

  await test('returns 201 with redirect URL when using real Stripe test key', async (t) => {
    if (!hasLiveStripeKey) {
      t.skip('STRIPE_SECRET_KEY not set to a real test-mode key; skipping live Stripe test')
      return
    }

    const app = await build(t, {
      STRIPE_SECRET_KEY: /** @type {string} */ (process.env['STRIPE_SECRET_KEY']),
      STRIPE_WEBHOOK_SECRET: /** @type {string} */ (process.env['STRIPE_WEBHOOK_SECRET']),
    })

    await t.test('live Stripe checkout', async (t) => {
      await enableBillingFlags(app, t)
      const user = await createTestUser(app, t)

      const res = await app.inject({
        method: 'POST',
        url: '/api/billing/checkout',
        headers: { authorization: `Bearer ${user.token}` },
      })

      assert.strictEqual(res.statusCode, 201, 'Should return 201')
      const body = JSON.parse(res.payload)
      assert.ok(body.url, 'Should return a checkout URL')
      assert.strictEqual(new URL(body.url).hostname, 'checkout.stripe.com', 'URL should be a Stripe checkout URL')
    })
  })
})
