/**
 * @import { FastifyBaseLogger, FastifyInstance } from 'fastify'
 * @import { Stripe as StripeType } from 'stripe'
 */

import {
  getUserIdByStripeCustomerId,
  syncStripeSubscriptionToDb,
  cancelStaleStripeSubscription,
} from './billing-queries.js'
import {
  acquireCustomerBillingLock,
  acquireUserBillingLock,
} from './with-user-billing-lock.js'

/**
 * @typedef {object} SyncParams
 * @property {StripeType} stripe
 * @property {FastifyInstance['pg']} pg
 * @property {string} customerId
 * @property {string} lookupKey
 * @property {FastifyBaseLogger | undefined} [log]
 */

/**
 * Fetches the latest subscription state from Stripe and upserts it into the DB.
 * This is the single source of truth for subscription state — called from
 * webhooks, the success sync endpoint, and background reconciliation.
 *
 * Uses a single atomic CTE query to upsert both:
 * 1. Generic `subscriptions` row (provider identity only)
 * 2. `stripe_subscriptions` row (Stripe-specific lifecycle + payment details)
 *
 * If Stripe returns no subscription for the customer, any existing local
 * stripe subscription row is marked as canceled.
 *
 * @param {SyncParams} params
 * @returns {Promise<void>}
 */
export async function syncStripeSubscription ({ stripe, pg, customerId, lookupKey, log }) {
  await pg.transact(async client => {
    await acquireCustomerBillingLock(client, customerId)

    const initialUserId = await getUserIdByStripeCustomerId({
      pg: client,
      stripeCustomerId: customerId,
    })

    if (!initialUserId) {
      return
    }

    /** @type {StripeType.Subscription | null} */
    let subscription = null
    let bestRank = Infinity

    for await (const candidate of stripe.subscriptions.list({
      customer: customerId,
      status: 'all',
      expand: ['data.latest_invoice', 'data.default_payment_method'],
    })) {
      if (
        ['canceled', 'incomplete_expired'].includes(candidate.status) ||
        !candidate.items.data.some(item => item.price.lookup_key === lookupKey)
      ) {
        continue
      }

      const rank = getSubscriptionRank(candidate)
      if (rank < bestRank) {
        subscription = candidate
        bestRank = rank
      }
    }

    await acquireUserBillingLock(client, initialUserId)

    const verifiedUserId = await getUserIdByStripeCustomerId({
      pg: client,
      stripeCustomerId: customerId,
    })

    if (!verifiedUserId || verifiedUserId !== initialUserId) {
      return
    }

    if (!subscription) {
      await cancelStaleStripeSubscription({ pg: client, userId: verifiedUserId })
      return
    }

    const item = subscription.items.data.find(item => item.price.lookup_key === lookupKey)
    if (!item) {
      throw new Error(`Stripe subscription ${subscription.id} has no configured billing price`)
    }
    const priceId = item.price.id
    const planCode = 'yearly_paid'
    const currentPeriodStart = toDate(item?.current_period_start)
    const currentPeriodEnd = toDate(item?.current_period_end)
    const latestInvoice = subscription.latest_invoice && typeof subscription.latest_invoice === 'object'
      ? subscription.latest_invoice
      : null
    const latestInvoiceStatus = latestInvoice?.status ?? null
    const latestInvoicePaidAt = toDate(latestInvoice?.status_transitions?.paid_at)
    const latestInvoiceSettled = latestInvoiceStatus === 'paid'

    /** @type {string | null} */
    let paymentMethodBrand = null
    /** @type {string | null} */
    let paymentMethodLast4 = null

    const pm = subscription.default_payment_method
    if (pm && typeof pm === 'object' && 'card' in pm && pm.card) {
      paymentMethodBrand = pm.card.brand ?? null
      paymentMethodLast4 = pm.card.last4 ?? null
    }

    const synced = await syncStripeSubscriptionToDb({
      pg: client,
      data: {
        userId: verifiedUserId,
        stripeSubscriptionId: subscription.id,
        status: subscription.status,
        planCode,
        priceId,
        currentPeriodStart,
        currentPeriodEnd,
        cancelAt: toDate(subscription.cancel_at),
        cancelAtPeriodEnd: subscription.cancel_at_period_end ?? false,
        trialEnd: toDate(subscription.trial_end),
        paymentMethodBrand,
        paymentMethodLast4,
        latestInvoiceStatus,
        latestInvoicePaidAt,
        latestInvoiceSettled,
      },
    })

    if (!synced) {
      log?.warn(
        { customerId, userId: verifiedUserId, stripeSubscriptionId: subscription.id },
        'Skipped writing live Stripe subscription because an active custom grant exists'
      )
    }
  })
}

/**
 * Ranks non-terminal Stripe subscriptions deterministically:
 * 0: active/trialing with paid latest_invoice
 * 1: active/trialing
 * 2: past_due
 * 3: unpaid/paused
 * 4: incomplete
 * 5: any other non-terminal status
 *
 * @param {StripeType.Subscription} candidate
 * @returns {number}
 */
function getSubscriptionRank (candidate) {
  const latestInvoiceStatus = candidate.latest_invoice && typeof candidate.latest_invoice === 'object'
    ? candidate.latest_invoice.status
    : null

  if (candidate.status === 'active' || candidate.status === 'trialing') {
    return latestInvoiceStatus === 'paid' ? 0 : 1
  }
  if (candidate.status === 'past_due') return 2
  if (candidate.status === 'unpaid' || candidate.status === 'paused') return 3
  if (candidate.status === 'incomplete') return 4
  return 5
}

/**
 * @param {number | null | undefined} epochSeconds
 * @returns {Date | null}
 */
function toDate (epochSeconds) {
  if (epochSeconds == null) return null
  return new Date(epochSeconds * 1000)
}
