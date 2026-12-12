import { schemaBillingSession } from './schemas/schema-billing-session.js'
import {
  getStripeCustomerId,
  getUserBillingProfile,
  upsertStripeCustomer,
} from '#resources/billing/billing-queries.js'
import { withUserBillingLock } from '#resources/billing/with-user-billing-lock.js'
import { getLatestSubscription, isSubscriptionActive } from './subscriptions.js'

/**
 * @import { FastifyPluginAsyncJsonSchemaToTs } from '@fastify/type-provider-json-schema-to-ts'
 */

/**
 * @type {FastifyPluginAsyncJsonSchemaToTs}
 */
export async function postBillingCheckout (fastify, _opts) {
  fastify.post(
    '/checkout',
    {
      preHandler: fastify.auth([fastify.verifyJWT, fastify.notDisabled], {
        relation: 'and',
      }),
      schema: {
        tags: ['billing'],
        response: {
          201: schemaBillingSession,
        },
      },
    },
    async function postBillingCheckoutHandler (request, reply) {
      const { billing_enabled: billingEnabled } = await fastify.getFlags({
        frontend: true,
        backend: false,
      })

      if (!billingEnabled) {
        return reply.notFound()
      }

      const stripe = fastify.billing.stripe
      if (!stripe) {
        return reply.internalServerError('Billing is not configured.')
      }

      const lookupKey = fastify.config.STRIPE_PRICE_LOOKUP_KEY
      if (!lookupKey) {
        return reply.internalServerError('Billing is not configured.')
      }

      const userId = request.user.id

      const precheckSubscription = await getLatestSubscription({
        pg: fastify.pg,
        userId,
      })
      const precheckConflict = getSubscriptionCheckoutConflict(precheckSubscription)
      if (precheckConflict) {
        return reply.conflict(precheckConflict)
      }

      const prices = await stripe.prices.list({
        lookup_keys: [lookupKey],
        limit: 1,
      })
      const price = prices.data[0]
      if (!price) {
        return reply.internalServerError('Price not found for lookup key.')
      }

      /**
       * @param {string} customerId
       */
      const createCheckoutSessionForCustomer = async (customerId) => {
        for await (const sub of stripe.subscriptions.list({
          customer: customerId,
          status: 'all',
        })) {
          const hasMatchingPlan = sub.items.data.some(item => item.price.lookup_key === lookupKey)
          if (!['canceled', 'incomplete_expired'].includes(sub.status) && hasMatchingPlan) {
            return /** @type {const} */ ({ kind: 'conflict', message: 'A Stripe subscription already exists; use the billing portal to manage it.' })
          }
        }

        const openSessions = await stripe.checkout.sessions.list({
          customer: customerId,
          status: 'open',
          limit: 100,
        })
        for (const openSession of openSessions.data) {
          try {
            await stripe.checkout.sessions.expire(openSession.id)
          } catch (err) {
            if (!isIgnorableCheckoutExpireError(err)) {
              throw err
            }
            if (!isStripeResourceMissingError(err)) {
              try {
                const retrieved = await stripe.checkout.sessions.retrieve(openSession.id)
                if (retrieved.status === 'complete') {
                  return /** @type {const} */ ({ kind: 'conflict', message: 'A Stripe subscription already exists; use the billing portal to manage it.' })
                }
              } catch (retrieveErr) {
                if (!isStripeResourceMissingError(retrieveErr)) {
                  throw retrieveErr
                }
              }
            }
          }
        }

        const baseUrl = `${fastify.config.TRANSPORT}://${fastify.config.HOST}`
        const successUrl = `${baseUrl}/account/?billing=success`
        const cancelUrl = `${baseUrl}/account/?billing=cancel`

        const session = await stripe.checkout.sessions.create({
          mode: 'subscription',
          customer: customerId,
          allow_promotion_codes: true,
          line_items: [
            {
              price: price.id,
              quantity: 1,
            },
          ],
          success_url: successUrl,
          cancel_url: cancelUrl,
          client_reference_id: userId,
          subscription_data: {
            metadata: {
              user_id: userId,
            },
          },
        })

        if (!session.url) {
          return /** @type {const} */ ({ kind: 'internalError', message: 'Checkout session missing URL.' })
        }

        return /** @type {const} */ ({ kind: 'ok', url: session.url })
      }

      let result = await withUserBillingLock({
        pg: fastify.pg,
        userId,
        operation: async client => {
          const existingSubscription = await getLatestSubscription({
            pg: client,
            userId,
          })
          const existingConflict = getSubscriptionCheckoutConflict(existingSubscription)
          if (existingConflict) {
            return /** @type {const} */ ({ kind: 'conflict', message: existingConflict })
          }

          const existingCustomerId = await getStripeCustomerId({
            pg: client,
            userId,
          })

          if (!existingCustomerId) {
            const profile = await getUserBillingProfile({
              pg: client,
              userId,
            })

            if (!profile) {
              return /** @type {const} */ ({ kind: 'notFound', message: 'User not found' })
            }

            const customer = await stripe.customers.create({
              email: profile.email,
              name: profile.username,
              metadata: {
                user_id: userId,
              },
            }, {
              idempotencyKey: `create-customer:${userId}`,
            })

            const customerId = await upsertStripeCustomer({
              pg: client,
              userId,
              stripeCustomerId: customer.id,
            })

            // Commit the new customer mapping before creating the checkout session so a later Stripe failure does not roll it back.
            return /** @type {const} */ ({ kind: 'created', customerId })
          }

          return createCheckoutSessionForCustomer(existingCustomerId)
        },
      })

      if (result.kind === 'created') {
        const createdCustomerId = result.customerId
        result = await withUserBillingLock({
          pg: fastify.pg,
          userId,
          operation: async client => {
            const existingSubscription = await getLatestSubscription({
              pg: client,
              userId,
            })
            const existingConflict = getSubscriptionCheckoutConflict(existingSubscription)
            if (existingConflict) {
              return /** @type {const} */ ({ kind: 'conflict', message: existingConflict })
            }

            const customerId = await getStripeCustomerId({
              pg: client,
              userId,
            }) ?? createdCustomerId

            return createCheckoutSessionForCustomer(customerId)
          },
        })
      }

      if (result.kind === 'conflict') {
        return reply.conflict(result.message)
      }
      if (result.kind === 'notFound') {
        return reply.notFound(result.message)
      }
      if (result.kind === 'internalError') {
        return reply.internalServerError(result.message)
      }

      return reply.code(201).send({
        url: result.url,
      })
    }
  )
}

/**
 * @param {Awaited<ReturnType<typeof getLatestSubscription>>} existingSubscription
 * @returns {string | null}
 */
function getSubscriptionCheckoutConflict (existingSubscription) {
  if (existingSubscription?.provider === 'custom' && isSubscriptionActive(existingSubscription)) {
    return 'An active custom subscription already grants access.'
  }
  if (
    existingSubscription?.provider === 'stripe' &&
    existingSubscription.status &&
    !['canceled', 'incomplete_expired'].includes(existingSubscription.status)
  ) {
    return 'A Stripe subscription already exists; use the billing portal to manage it.'
  }
  return null
}

/**
 * @param {unknown} err
 * @returns {boolean}
 */
function isStripeResourceMissingError (err) {
  if (!err || typeof err !== 'object') return false

  const stripeErr = /** @type {{ type?: unknown, code?: unknown, raw?: { code?: unknown } }} */ (err)
  return stripeErr.type === 'StripeInvalidRequestError' &&
    (stripeErr.code === 'resource_missing' || stripeErr.raw?.code === 'resource_missing')
}

/**
 * @param {unknown} err
 * @returns {boolean}
 */
function isIgnorableCheckoutExpireError (err) {
  if (!err || typeof err !== 'object') return false

  const stripeErr = /** @type {{ type?: unknown, code?: unknown, message?: unknown, raw?: { code?: unknown, message?: unknown } }} */ (err)
  if (stripeErr.type !== 'StripeInvalidRequestError') return false

  if (isStripeResourceMissingError(err)) return true

  const message = typeof stripeErr.message === 'string'
    ? stripeErr.message
    : (typeof stripeErr.raw?.message === 'string' ? stripeErr.raw.message : '')
  return /already expired|not in an open state|cannot expire/i.test(message)
}
