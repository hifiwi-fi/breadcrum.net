import { test, suite } from 'node:test'
import assert from 'node:assert'

import { getBookmarkCreateTitle, maxBookmarkTitleLength } from './put-bookmarks.js'

suite('bookmark create title derivation', () => {
  test('falls back to the URL when the submitted title is empty', () => {
    const url = 'https://example.com/article'

    assert.strictEqual(getBookmarkCreateTitle('', url), url)
  })

  test('truncates long fallback URLs to the database title limit', () => {
    const longUrl = `https://example.com/${'a'.repeat(300)}`
    const title = getBookmarkCreateTitle(undefined, longUrl)

    assert.strictEqual(Array.from(title).length, maxBookmarkTitleLength)
    assert.strictEqual(title, Array.from(longUrl).slice(0, maxBookmarkTitleLength).join(''))
  })

  test('truncates long submitted titles to the database title limit', () => {
    const longTitle = '🍞'.repeat(300)
    const title = getBookmarkCreateTitle(longTitle, 'https://example.com')

    assert.strictEqual(Array.from(title).length, maxBookmarkTitleLength)
    assert.strictEqual(title, '🍞'.repeat(maxBookmarkTitleLength))
  })
})

import { build } from '../../../test/helper.js'
import {
  createTestUser,
  enableBillingFlags,
  insertCustomSubscription,
} from '../billing/billing-test-utils.js'

const STRIPE_TEST_ENV = {
  STRIPE_SECRET_KEY: process.env['STRIPE_SECRET_KEY'] ?? 'sk_test_fakekeyfortesting00000000000',
  STRIPE_WEBHOOK_SECRET: process.env['STRIPE_WEBHOOK_SECRET'] ?? 'whsec_fakesecretfortesting000000000000',
}

/**
 * @param {import('fastify').FastifyInstance} app
 * @param {string} token
 * @param {string} [url]
 */
async function createBookmark (app, token, url = `https://example.com/${Date.now()}`) {
  return app.inject({
    method: 'PUT',
    url: '/api/bookmarks/',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    payload: { url, title: 'Test Bookmark' },
  })
}

await suite('PUT /api/bookmarks/ — quota enforcement', async () => {
  await test('subscriptions_required: false — no quota regardless of count', async (t) => {
    const app = await build(t, STRIPE_TEST_ENV)

    await t.test('allows bookmark creation when subscriptions_required is false', async (t) => {
      // billing_enabled with subscriptions_required: false (default)
      await enableBillingFlags(app, t, { freeBookmarksPerMonth: 1 })
      const user = await createTestUser(app, t)

      // Create 2 bookmarks even though limit is 1 — quota not enforced
      const res1 = await createBookmark(app, user.token)
      assert.strictEqual(res1.statusCode, 201, 'First bookmark should be created')

      const res2 = await createBookmark(app, user.token)
      // quota not enforced when subscriptions_required is false
      assert.ok(
        res2.statusCode === 201 || res2.statusCode === 200,
        `Second bookmark should succeed (no quota), got ${res2.statusCode}: ${res2.payload}`
      )
    })
  })

  await test('subscriptions_required: true — concurrent requests cannot exceed quota', async (t) => {
    const app = await build(t, STRIPE_TEST_ENV)

    await t.test('only one concurrent create succeeds at the limit', async (t) => {
      await enableBillingFlags(app, t, { subscriptionsRequired: true, freeBookmarksPerMonth: 1 })
      const user = await createTestUser(app, t)

      const responses = await Promise.all(
        Array.from({ length: 4 }, (_value, index) =>
          createBookmark(app, user.token, `https://example.com/concurrent-${Date.now()}-${index}`)
        )
      )

      assert.equal(responses.filter(response => response.statusCode === 201).length, 1)
      assert.equal(responses.filter(response => response.statusCode === 402).length, 3)
    })
  })

  await test('subscriptions_required: true — free user quota', async (t) => {
    const app = await build(t, STRIPE_TEST_ENV)

    await t.test('allows bookmark when free user is below the limit', async (t) => {
      await enableBillingFlags(app, t, { subscriptionsRequired: true, freeBookmarksPerMonth: 5 })
      const user = await createTestUser(app, t)

      const res = await createBookmark(app, user.token)
      assert.strictEqual(res.statusCode, 201, 'Should create bookmark when under limit')
    })

    await t.test('returns 402 when free user is at the limit', async (t) => {
      await enableBillingFlags(app, t, { subscriptionsRequired: true, freeBookmarksPerMonth: 1 })
      const user = await createTestUser(app, t)

      // Use up the 1-bookmark limit
      const first = await createBookmark(app, user.token)
      assert.strictEqual(first.statusCode, 201, 'First bookmark should be created')

      // Next create should hit the quota
      const second = await createBookmark(app, user.token)
      assert.strictEqual(second.statusCode, 402, 'Should return 402 when free limit reached')
      const body = JSON.parse(second.payload)
      assert.ok(body.error, 'Should include error message')
    })

    await t.test('deduplicating or updating an existing bookmark succeeds even at quota', async (t) => {
      await enableBillingFlags(app, t, { subscriptionsRequired: true, freeBookmarksPerMonth: 1 })
      const user = await createTestUser(app, t)
      const url = `https://example.com/dedupe-${Date.now()}`

      const first = await createBookmark(app, user.token, url)
      assert.strictEqual(first.statusCode, 201, 'First bookmark should be created')

      const dedupe = await createBookmark(app, user.token, url)
      assert.strictEqual(dedupe.statusCode, 200, 'Re-putting existing URL at quota should return 200 nochange')
      assert.strictEqual(dedupe.json().status, 'nochange')

      const updateRedirect = await app.inject({
        method: 'PUT',
        url: '/api/bookmarks/?update=true',
        headers: {
          authorization: `Bearer ${user.token}`,
          'content-type': 'application/json',
        },
        payload: { url, title: 'Updated Title' },
      })
      assert.strictEqual(updateRedirect.statusCode, 308, 'Updating existing URL at quota should redirect with 308')
    })

    await t.test('expired custom grant returns 402 at quota', async (t) => {
      await enableBillingFlags(app, t, { subscriptionsRequired: true, freeBookmarksPerMonth: 1 })
      const user = await createTestUser(app, t)
      await insertCustomSubscription(app, t, {
        userId: user.userId,
        displayName: 'Expired Grant',
        currentPeriodEnd: new Date('2020-01-01T00:00:00.000Z'),
      })

      const first = await createBookmark(app, user.token, `https://example.com/expired-1-${Date.now()}`)
      assert.strictEqual(first.statusCode, 201)

      const second = await createBookmark(app, user.token, `https://example.com/expired-2-${Date.now()}`)
      assert.strictEqual(second.statusCode, 402, 'Expired custom grant should not bypass quota')
    })

    await t.test('unsettled Stripe invoice returns 402 at quota', async (t) => {
      await enableBillingFlags(app, t, { subscriptionsRequired: true, freeBookmarksPerMonth: 1 })
      const user = await createTestUser(app, t)

      const subResult = await app.pg.query(
        `INSERT INTO subscriptions (user_id, provider)
         VALUES ($1, 'stripe')
         RETURNING id`,
        [user.userId]
      )
      await app.pg.query(
        `INSERT INTO stripe_subscriptions (
          subscription_id,
          stripe_subscription_id,
          status,
          plan_code,
          current_period_start,
          current_period_end,
          latest_invoice_status,
          latest_invoice_settled
        )
        VALUES ($1, 'sub_unsettled', 'active', 'yearly_paid', now() - interval '1 day', now() + interval '30 days', 'open', false)`,
        [subResult.rows[0].id]
      )
      t.after(async () => {
        await app.pg.query('DELETE FROM subscriptions WHERE user_id = $1', [user.userId])
      })

      const first = await createBookmark(app, user.token, `https://example.com/unsettled-1-${Date.now()}`)
      assert.strictEqual(first.statusCode, 201)

      const second = await createBookmark(app, user.token, `https://example.com/unsettled-2-${Date.now()}`)
      assert.strictEqual(second.statusCode, 402, 'Unsettled Stripe invoice should not bypass quota')
    })
  })

  await test('subscriptions_required: true — subscribed user bypasses quota', async (t) => {
    const app = await build(t, STRIPE_TEST_ENV)

    await t.test('subscribed user can create bookmarks beyond the free limit', async (t) => {
      await enableBillingFlags(app, t, { subscriptionsRequired: true, freeBookmarksPerMonth: 1 })
      const user = await createTestUser(app, t)

      // Grant a custom subscription (active, no expiry)
      await insertCustomSubscription(app, t, { userId: user.userId })

      // Use up what would be the free limit
      const first = await createBookmark(app, user.token)
      assert.strictEqual(first.statusCode, 201, 'First bookmark should be created')

      // Subscribed user should not be blocked
      const second = await createBookmark(app, user.token)
      assert.ok(
        second.statusCode === 201 || second.statusCode === 200,
        `Subscribed user should not be blocked by quota, got ${second.statusCode}: ${second.payload}`
      )
    })
  })
})
