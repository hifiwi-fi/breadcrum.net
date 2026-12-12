import { test, suite } from 'node:test'
import assert from 'node:assert'
/**
 * @import { Stripe } from 'stripe'
 */
import { build } from '../../../../../test/helper.js'
import { createTestUser, insertStripeCustomer } from '../../../billing/billing-test-utils.js'

const STRIPE_TEST_ENV = {
  STRIPE_SECRET_KEY: process.env['STRIPE_SECRET_KEY'] ?? 'sk_test_fakekeyfortesting00000000000',
  STRIPE_WEBHOOK_SECRET: process.env['STRIPE_WEBHOOK_SECRET'] ?? 'whsec_fakesecretfortesting000000000000',
}

await suite('DELETE /api/admin/users/:id', async () => {
  await test('auth and permission checks', async (t) => {
    const app = await build(t, STRIPE_TEST_ENV)

    await t.test('returns 401 when unauthenticated', async (t) => {
      const target = await createTestUser(app, t)

      const res = await app.inject({
        method: 'DELETE',
        url: `/api/admin/users/${target.userId}`,
      })

      assert.strictEqual(res.statusCode, 401, 'Should require authentication')
    })

    await t.test('returns 401 when non-admin user attempts delete', async (t) => {
      const attacker = await createTestUser(app, t)
      const target = await createTestUser(app, t)

      const res = await app.inject({
        method: 'DELETE',
        url: `/api/admin/users/${target.userId}`,
        headers: { authorization: `Bearer ${attacker.token}` },
      })

      assert.strictEqual(res.statusCode, 401, 'Non-admin should be rejected')
    })

    await t.test('returns 409 when admin attempts to delete themselves', async (t) => {
      const admin = await createTestUser(app, t, { admin: true })

      const res = await app.inject({
        method: 'DELETE',
        url: `/api/admin/users/${admin.userId}`,
        headers: { authorization: `Bearer ${admin.token}` },
      })

      assert.strictEqual(res.statusCode, 409, 'Admin should not be able to delete themselves')
    })
  })

  await test('Stripe cleanup: user with no Stripe customer', async (t) => {
    const app = await build(t, STRIPE_TEST_ENV)

    await t.test('deletes user successfully when no Stripe customer exists', async (t) => {
      const admin = await createTestUser(app, t, { admin: true })
      const target = await createTestUser(app, t)

      // No stripe_customers row for target — no Stripe API calls needed
      const res = await app.inject({
        method: 'DELETE',
        url: `/api/admin/users/${target.userId}`,
        headers: { authorization: `Bearer ${admin.token}` },
      })

      assert.strictEqual(res.statusCode, 200, 'Should delete user when no Stripe customer')
      const body = JSON.parse(res.payload)
      assert.strictEqual(body.status, 'ok')

      // User should no longer exist
      const userRow = await app.pg.query('SELECT id FROM users WHERE id = $1', [target.userId])
      assert.strictEqual(userRow.rows.length, 0, 'User should be deleted from DB')
    })
  })

  await test('Stripe cleanup: user with Stripe customer and fake key', async (t) => {
    const app = await build(t, STRIPE_TEST_ENV)
    const hasLiveStripeKey = (process.env['STRIPE_SECRET_KEY'] ?? '').startsWith('sk_test_') &&
      process.env['STRIPE_SECRET_KEY'] !== 'sk_test_fakekeyfortesting00000000000'

    await t.test('blocks deletion when Stripe API call fails with non-resource-missing error', async (t) => {
      if (hasLiveStripeKey) {
        t.skip('Using live Stripe key; skipping fake-key Stripe-error path test')
        return
      }

      const admin = await createTestUser(app, t, { admin: true })
      const target = await createTestUser(app, t)

      // Insert a Stripe customer mapping — causes Stripe API calls during deletion
      await insertStripeCustomer(app, t, { userId: target.userId })

      const res = await app.inject({
        method: 'DELETE',
        url: `/api/admin/users/${target.userId}`,
        headers: { authorization: `Bearer ${admin.token}` },
      })

      // Stripe rejects the fake key — this is a non-resource-missing error so deletion should be blocked
      assert.ok(
        res.statusCode === 500 || res.statusCode === 400,
        `Should fail when Stripe API call throws with fake key, got ${res.statusCode}`
      )

      // User should still exist (deletion was blocked)
      const userRow = await app.pg.query('SELECT id FROM users WHERE id = $1', [target.userId])
      assert.strictEqual(userRow.rows.length, 1, 'User should NOT be deleted when Stripe call fails')
    })
  })

  await test('Stripe cleanup: mocked Stripe behaviors', async (t) => {
    const app = await build(t, STRIPE_TEST_ENV)

    await t.test('cancels active subscriptions across paginated results, skips terminal statuses, and deletes customer', async (t) => {
      const admin = await createTestUser(app, t, { admin: true })
      const target = await createTestUser(app, t)
      await insertStripeCustomer(app, t, { userId: target.userId, stripeCustomerId: 'cus_paginated' })

      const originalStripe = app.billing.stripe
      t.after(() => {
        app.billing.stripe = originalStripe
      })

      const list = t.mock.fn(async (/** @type {{ starting_after?: string }} */ params) => {
        if (!params.starting_after) {
          return {
            has_more: true,
            data: [
              { id: 'sub_active_1', status: 'active' },
              { id: 'sub_canceled_1', status: 'canceled' },
              { id: 'sub_incomplete_expired_1', status: 'incomplete_expired' },
            ],
          }
        }
        return {
          has_more: false,
          data: [
            { id: 'sub_trialing_2', status: 'trialing' },
          ],
        }
      })
      const cancel = t.mock.fn(async (/** @type {string} */ _id) => ({}))
      const del = t.mock.fn(async (/** @type {string} */ _id) => ({ deleted: true }))

      app.billing.stripe = /** @type {Stripe} */ (/** @type {unknown} */ ({
        subscriptions: { list, cancel },
        customers: { del },
      }))

      const res = await app.inject({
        method: 'DELETE',
        url: `/api/admin/users/${target.userId}`,
        headers: { authorization: `Bearer ${admin.token}` },
      })

      assert.strictEqual(res.statusCode, 200)
      assert.deepStrictEqual(res.json(), { status: 'ok' })
      assert.strictEqual(list.mock.callCount(), 2)
      assert.strictEqual(list.mock.calls[1]?.arguments[0]?.starting_after, 'sub_incomplete_expired_1')
      assert.strictEqual(cancel.mock.callCount(), 2)
      assert.deepStrictEqual(
        cancel.mock.calls.map(call => call.arguments[0]),
        ['sub_active_1', 'sub_trialing_2']
      )
      assert.strictEqual(del.mock.callCount(), 1)
      assert.deepStrictEqual(del.mock.calls[0]?.arguments, ['cus_paginated'])

      const userRow = await app.pg.query('SELECT id FROM users WHERE id = $1', [target.userId])
      assert.strictEqual(userRow.rows.length, 0)
    })

    await t.test('continues deletion when Stripe returns resource_missing', async (t) => {
      const admin = await createTestUser(app, t, { admin: true })
      const target = await createTestUser(app, t)
      await insertStripeCustomer(app, t, { userId: target.userId, stripeCustomerId: 'cus_missing' })

      const originalStripe = app.billing.stripe
      t.after(() => {
        app.billing.stripe = originalStripe
      })

      const resourceMissing = () => Object.assign(new Error('No such resource'), {
        type: 'StripeInvalidRequestError',
        code: 'resource_missing',
      })

      const list = t.mock.fn(async () => ({
        has_more: false,
        data: [{ id: 'sub_gone', status: 'active' }],
      }))
      const cancel = t.mock.fn(async () => {
        throw resourceMissing()
      })
      const del = t.mock.fn(async () => {
        throw resourceMissing()
      })

      app.billing.stripe = /** @type {Stripe} */ (/** @type {unknown} */ ({
        subscriptions: { list, cancel },
        customers: { del },
      }))

      const res = await app.inject({
        method: 'DELETE',
        url: `/api/admin/users/${target.userId}`,
        headers: { authorization: `Bearer ${admin.token}` },
      })

      assert.strictEqual(res.statusCode, 200)
      assert.deepStrictEqual(res.json(), { status: 'ok' })
      assert.strictEqual(cancel.mock.callCount(), 1)
      assert.strictEqual(del.mock.callCount(), 1)

      const userRow = await app.pg.query('SELECT id FROM users WHERE id = $1', [target.userId])
      assert.strictEqual(userRow.rows.length, 0)
    })

    await t.test('continues deletion when a subscription is already canceled between list and cancel', async (t) => {
      const admin = await createTestUser(app, t, { admin: true })
      const target = await createTestUser(app, t)
      const { stripeCustomerId } = await insertStripeCustomer(app, t, { userId: target.userId })

      const originalStripe = app.billing.stripe
      t.after(() => {
        app.billing.stripe = originalStripe
      })

      const list = t.mock.fn(async () => ({
        has_more: false,
        data: [{ id: 'sub_raced_cancel', status: 'active' }],
      }))
      const cancel = t.mock.fn(async () => {
        throw Object.assign(new Error('No such subscription or already canceled'), {
          type: 'StripeInvalidRequestError',
        })
      })
      const retrieve = t.mock.fn(async (/** @type {string} */ id) => ({
        id,
        status: 'canceled',
      }))
      const del = t.mock.fn(async (/** @type {string} */ _id) => ({ deleted: true }))

      app.billing.stripe = /** @type {Stripe} */ (/** @type {unknown} */ ({
        subscriptions: { list, cancel, retrieve },
        customers: { del },
      }))

      const res = await app.inject({
        method: 'DELETE',
        url: `/api/admin/users/${target.userId}`,
        headers: { authorization: `Bearer ${admin.token}` },
      })

      assert.strictEqual(res.statusCode, 200)
      assert.deepStrictEqual(res.json(), { status: 'ok' })
      assert.strictEqual(cancel.mock.callCount(), 1)
      assert.strictEqual(retrieve.mock.callCount(), 1)
      assert.deepStrictEqual(retrieve.mock.calls[0]?.arguments, ['sub_raced_cancel'])
      assert.strictEqual(del.mock.callCount(), 1)
      assert.deepStrictEqual(del.mock.calls[0]?.arguments, [stripeCustomerId])

      const userRow = await app.pg.query('select id from users where id = $1', [target.userId])
      assert.strictEqual(userRow.rows.length, 0)
    })
  })
})
