import { test, suite } from 'node:test'
import assert from 'node:assert'
import { randomUUID } from 'node:crypto'
/**
 * @import { Stripe } from 'stripe'
 */
import { build } from '#test/helper.js'
import {
  createTestUser,
  insertCustomSubscription,
  insertStripeCustomer,
} from '../../../billing/billing-test-utils.js'

const STRIPE_TEST_ENV = {
  STRIPE_SECRET_KEY: process.env['STRIPE_SECRET_KEY'] ?? 'sk_test_fakekeyfortesting00000000000',
  STRIPE_WEBHOOK_SECRET: process.env['STRIPE_WEBHOOK_SECRET'] ?? 'whsec_fakesecretfortesting000000000000',
}

/**
 * @template T
 * @param {T[]} items
 */
async function * asyncIterable (items) {
  for (const item of items) {
    yield item
  }
}

await suite('Admin user subscription & billing-sync routes', async () => {
  await test('authz checks', async (t) => {
    const app = await build(t, STRIPE_TEST_ENV)

    await t.test('rejects unauthenticated requests to custom-subscription and billing-sync', async (t) => {
      const target = await createTestUser(app, t)

      const putRes = await app.inject({
        method: 'PUT',
        url: `/api/admin/users/${target.userId}/custom-subscription`,
        payload: { display_name: 'Gift', current_period_end: null },
      })
      assert.strictEqual(putRes.statusCode, 401)

      const delRes = await app.inject({
        method: 'DELETE',
        url: `/api/admin/users/${target.userId}/custom-subscription`,
      })
      assert.strictEqual(delRes.statusCode, 401)

      const syncRes = await app.inject({
        method: 'POST',
        url: `/api/admin/users/${target.userId}/billing-sync`,
      })
      assert.strictEqual(syncRes.statusCode, 401)
    })

    await t.test('rejects non-admin requests to custom-subscription and billing-sync', async (t) => {
      const nonAdmin = await createTestUser(app, t)
      const target = await createTestUser(app, t)

      const putRes = await app.inject({
        method: 'PUT',
        url: `/api/admin/users/${target.userId}/custom-subscription`,
        headers: { authorization: `Bearer ${nonAdmin.token}` },
        payload: { display_name: 'Gift', current_period_end: null },
      })
      assert.strictEqual(putRes.statusCode, 401)

      const delRes = await app.inject({
        method: 'DELETE',
        url: `/api/admin/users/${target.userId}/custom-subscription`,
        headers: { authorization: `Bearer ${nonAdmin.token}` },
      })
      assert.strictEqual(delRes.statusCode, 401)

      const syncRes = await app.inject({
        method: 'POST',
        url: `/api/admin/users/${target.userId}/billing-sync`,
        headers: { authorization: `Bearer ${nonAdmin.token}` },
      })
      assert.strictEqual(syncRes.statusCode, 401)
    })
  })

  await test('PUT /api/admin/users/:id/custom-subscription', async (t) => {
    const app = await build(t, STRIPE_TEST_ENV)

    await t.test('returns 400 when display_name is whitespace-only', async (t) => {
      const admin = await createTestUser(app, t, { admin: true })
      const target = await createTestUser(app, t)

      const res = await app.inject({
        method: 'PUT',
        url: `/api/admin/users/${target.userId}/custom-subscription`,
        headers: { authorization: `Bearer ${admin.token}` },
        payload: { display_name: '   ', current_period_end: null },
      })

      assert.strictEqual(res.statusCode, 400)
    })

    await t.test('returns 404 when target user does not exist', async (t) => {
      const admin = await createTestUser(app, t, { admin: true })
      const missingUserId = randomUUID()

      const res = await app.inject({
        method: 'PUT',
        url: `/api/admin/users/${missingUserId}/custom-subscription`,
        headers: { authorization: `Bearer ${admin.token}` },
        payload: { display_name: 'Gift', current_period_end: null },
      })

      assert.strictEqual(res.statusCode, 404)
    })

    await t.test('returns 500 when user has a Stripe customer but Stripe is not configured', async (t) => {
      const admin = await createTestUser(app, t, { admin: true })
      const target = await createTestUser(app, t)
      await insertStripeCustomer(app, t, { userId: target.userId })

      const originalStripe = app.billing.stripe
      app.billing.stripe = null
      t.after(() => {
        app.billing.stripe = originalStripe
      })

      const res = await app.inject({
        method: 'PUT',
        url: `/api/admin/users/${target.userId}/custom-subscription`,
        headers: { authorization: `Bearer ${admin.token}` },
        payload: { display_name: 'Gift', current_period_end: null },
      })

      assert.strictEqual(res.statusCode, 500)
    })

    await t.test('returns 409 conflict when user has an active Stripe subscription', async (t) => {
      const admin = await createTestUser(app, t, { admin: true })
      const target = await createTestUser(app, t)
      await insertStripeCustomer(app, t, { userId: target.userId })

      const originalStripe = app.billing.stripe
      t.after(() => {
        app.billing.stripe = originalStripe
      })

      app.billing.stripe = /** @type {Stripe} */ (/** @type {unknown} */ ({
        subscriptions: {
          list: () => asyncIterable([
            {
              id: 'sub_active',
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
          },
        },
      }))

      const res = await app.inject({
        method: 'PUT',
        url: `/api/admin/users/${target.userId}/custom-subscription`,
        headers: { authorization: `Bearer ${admin.token}` },
        payload: { display_name: 'Gift', current_period_end: null },
      })

      assert.strictEqual(res.statusCode, 409)
      const body = res.json()
      assert.strictEqual(body.statusCode, 409)
      assert.strictEqual(body.error, 'Conflict')
      assert.match(body.message, /Cannot replace an existing Stripe subscription/)
    })

    await t.test('grants and updates a custom subscription on happy path', async (t) => {
      const admin = await createTestUser(app, t, { admin: true })
      const target = await createTestUser(app, t)

      const grantRes = await app.inject({
        method: 'PUT',
        url: `/api/admin/users/${target.userId}/custom-subscription`,
        headers: { authorization: `Bearer ${admin.token}` },
        payload: { display_name: 'Friends & Family', current_period_end: null },
      })

      assert.strictEqual(grantRes.statusCode, 202)
      assert.deepStrictEqual(grantRes.json(), { status: 'updated' })

      const periodEnd = '2028-01-01T00:00:00.000Z'
      const updateRes = await app.inject({
        method: 'PUT',
        url: `/api/admin/users/${target.userId}/custom-subscription`,
        headers: { authorization: `Bearer ${admin.token}` },
        payload: { display_name: 'Updated Grant', current_period_end: periodEnd },
      })

      assert.strictEqual(updateRes.statusCode, 202)
      assert.deepStrictEqual(updateRes.json(), { status: 'updated' })

      const subRow = await app.pg.query(
        `select cs.display_name, cs.current_period_end
         from subscriptions s
         join custom_subscriptions cs on cs.subscription_id = s.id
         where s.user_id = $1`,
        [target.userId]
      )
      assert.strictEqual(subRow.rows[0]?.display_name, 'Updated Grant')
      assert.strictEqual(subRow.rows[0]?.current_period_end?.toISOString(), periodEnd)
    })
  })

  await test('DELETE /api/admin/users/:id/custom-subscription', async (t) => {
    const app = await build(t, STRIPE_TEST_ENV)

    await t.test('deletes a custom subscription and returns 200', async (t) => {
      const admin = await createTestUser(app, t, { admin: true })
      const target = await createTestUser(app, t)
      await insertCustomSubscription(app, t, { userId: target.userId, displayName: 'Temp Grant' })

      const res = await app.inject({
        method: 'DELETE',
        url: `/api/admin/users/${target.userId}/custom-subscription`,
        headers: { authorization: `Bearer ${admin.token}` },
      })

      assert.strictEqual(res.statusCode, 200)
      assert.deepStrictEqual(res.json(), { status: 'deleted' })

      const subRow = await app.pg.query(
        'select id from subscriptions where user_id = $1',
        [target.userId]
      )
      assert.strictEqual(subRow.rows.length, 0)
    })
  })

  await test('POST /api/admin/users/:id/billing-sync', async (t) => {
    const app = await build(t, STRIPE_TEST_ENV)

    await t.test('returns 404 when user has no Stripe customer', async (t) => {
      const admin = await createTestUser(app, t, { admin: true })
      const target = await createTestUser(app, t)

      const res = await app.inject({
        method: 'POST',
        url: `/api/admin/users/${target.userId}/billing-sync`,
        headers: { authorization: `Bearer ${admin.token}` },
      })

      assert.strictEqual(res.statusCode, 404)
    })

    await t.test('syncs Stripe subscription and returns 200', async (t) => {
      const admin = await createTestUser(app, t, { admin: true })
      const target = await createTestUser(app, t)
      await insertStripeCustomer(app, t, { userId: target.userId })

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
        url: `/api/admin/users/${target.userId}/billing-sync`,
        headers: { authorization: `Bearer ${admin.token}` },
      })

      assert.strictEqual(res.statusCode, 200)
      assert.deepStrictEqual(res.json(), { status: 'synced' })
      assert.strictEqual(listSubscriptions.mock.callCount(), 1)
    })
  })
})
