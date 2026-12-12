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

await suite('POST /api/billing/sync', async () => {
  await test('flag and auth gating', async (t) => {
    const app = await build(t, STRIPE_TEST_ENV)

    await t.test('returns 404 when billing_enabled flag is false', async (t) => {
      await disableBillingFlag(app)
      const user = await createTestUser(app, t)
      await insertStripeCustomer(app, t, { userId: user.userId })

      const res = await app.inject({
        method: 'POST',
        url: '/api/billing/sync',
        headers: { authorization: `Bearer ${user.token}` },
      })

      assert.strictEqual(res.statusCode, 404, 'Should return 404 when billing disabled')
    })

    await t.test('returns 401 when unauthenticated', async (t) => {
      await enableBillingFlags(app, t)

      const res = await app.inject({
        method: 'POST',
        url: '/api/billing/sync',
      })

      assert.strictEqual(res.statusCode, 401, 'Should require authentication')
    })

    await t.test('returns 401 with invalid token', async (t) => {
      await enableBillingFlags(app, t)

      const res = await app.inject({
        method: 'POST',
        url: '/api/billing/sync',
        headers: { authorization: 'Bearer invalid-token' },
      })

      assert.strictEqual(res.statusCode, 401, 'Should reject invalid token')
    })

    await t.test('returns 404 when user has no Stripe customer mapping', async (t) => {
      await enableBillingFlags(app, t)
      const user = await createTestUser(app, t)

      const res = await app.inject({
        method: 'POST',
        url: '/api/billing/sync',
        headers: { authorization: `Bearer ${user.token}` },
      })

      assert.strictEqual(res.statusCode, 404, 'Should return 404 when no Stripe customer found')
    })

    await t.test('allows disabled user to sync their Stripe subscription', async (t) => {
      await enableBillingFlags(app, t)
      const user = await createTestUser(app, t)
      await app.pg.query('UPDATE users SET disabled = true WHERE id = $1', [user.userId])
      await insertStripeCustomer(app, t, { userId: user.userId, stripeCustomerId: 'cus_disabled_sync' })

      const originalStripe = app.billing.stripe
      t.after(() => {
        app.billing.stripe = originalStripe
      })

      const listSubscriptions = t.mock.fn(() => asyncIterable([]))
      app.billing.stripe = /** @type {Stripe} */ (/** @type {unknown} */ ({
        subscriptions: {
          list: listSubscriptions,
        },
      }))

      const res = await app.inject({
        method: 'POST',
        url: '/api/billing/sync',
        headers: { authorization: `Bearer ${user.token}` },
      })

      assert.strictEqual(res.statusCode, 200, 'Disabled user should be allowed to sync')
      assert.deepStrictEqual(res.json(), { synced: true })
      assert.strictEqual(listSubscriptions.mock.callCount(), 1)
    })
  })

  // Each Stripe integration test gets its own outer test() so build(t) cleanup
  // ordering is correct (subtest cleanups run before outer test's app.close).
  await test('returns 500 when Stripe sync fails', async (t) => {
    const app = await build(t, STRIPE_TEST_ENV)

    await t.test('surfaces Stripe API error as 500', async (t) => {
      await enableBillingFlags(app, t)
      const user = await createTestUser(app, t)
      await insertStripeCustomer(app, t, { userId: user.userId })

      const originalStripe = app.billing.stripe
      t.after(() => {
        app.billing.stripe = originalStripe
      })

      const listSubscriptions = t.mock.fn(() => ({
        async * [Symbol.asyncIterator] () {
          throw Object.assign(new Error('Invalid API Key provided'), {
            type: 'StripeAuthenticationError',
          })
        },
      }))
      app.billing.stripe = /** @type {Stripe} */ (/** @type {unknown} */ ({
        subscriptions: {
          list: listSubscriptions,
        },
      }))

      const res = await app.inject({
        method: 'POST',
        url: '/api/billing/sync',
        headers: { authorization: `Bearer ${user.token}` },
      })

      assert.strictEqual(res.statusCode, 500)
      assert.strictEqual(listSubscriptions.mock.callCount(), 1)
    })
  })
})
