/**
 * @import { FastifyPluginAsyncJsonSchemaToTs } from '@fastify/type-provider-json-schema-to-ts'
 * @import { QueryResult } from 'pg'
 */
import SQL from '@nearform/sql'
import { createCustomSubscription, getStripeCustomerId } from '#resources/billing/billing-queries.js'
import { withUserBillingLock } from '#resources/billing/with-user-billing-lock.js'
import { schemaAdminSubscriptionUpdate } from './schemas/schema-admin-subscription-update.js'

/**
 * Admin route to create or update a custom subscription for a specific user.
 * @type {FastifyPluginAsyncJsonSchemaToTs}
 * @returns {Promise<void>}
 */
export async function putAdminCustomSubscription (fastify, _opts) {
  fastify.put(
    '/custom-subscription',
    {
      preHandler: fastify.auth([
        fastify.verifyJWT,
        fastify.verifyAdmin,
      ], {
        relation: 'and',
      }),
      schema: {
        hide: true,
        body: schemaAdminSubscriptionUpdate,
        params: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
          },
          required: ['id'],
        },
        response: {
          202: {
            type: 'object',
            required: ['status'],
            properties: {
              status: { type: 'string', enum: ['updated'] },
            },
          },
        },
      },
    },
    async function putAdminCustomSubscriptionHandler (request, reply) {
      const { id: targetUserId } = request.params
      const {
        display_name: rawDisplayName,
        current_period_end: currentPeriodEnd
      } = request.body
      const displayName = rawDisplayName.trim()
      if (!displayName) {
        return reply.badRequest('display_name cannot be blank')
      }

      const result = await withUserBillingLock({
        pg: fastify.pg,
        userId: targetUserId,
        operation: async client => {
          const userQuery = SQL`
            select id
            from users
            where id = ${targetUserId}
            fetch first 1 rows only
          `
          /** @type {QueryResult<{ id: string }>} */
          const userResult = await client.query(userQuery)
          if (!userResult.rows[0]) {
            return /** @type {const} */ ({ kind: 'notFound', message: 'User not found' })
          }

          const customerId = await getStripeCustomerId({ pg: client, userId: targetUserId })
          if (customerId) {
            const stripe = fastify.billing.stripe
            if (!stripe) {
              return /** @type {const} */ ({ kind: 'internalError', message: 'Billing is not configured.' })
            }

            let activePlan = false
            let hasOpenSession = false

            try {
              for await (const subscription of stripe.subscriptions.list({
                customer: customerId,
                status: 'all',
                limit: 100,
              })) {
                if (
                  !['canceled', 'incomplete_expired'].includes(subscription.status) &&
                  subscription.items.data.some(item => item.price.lookup_key === fastify.config.STRIPE_PRICE_LOOKUP_KEY)
                ) {
                  activePlan = true
                  break
                }
              }
            } catch (err) {
              if (!isStripeResourceMissingError(err)) {
                throw err
              }
            }

            if (!activePlan) {
              try {
                const sessions = await stripe.checkout.sessions.list({
                  customer: customerId,
                  status: 'open',
                  limit: 1,
                })
                hasOpenSession = sessions.data.length > 0
              } catch (err) {
                if (!isStripeResourceMissingError(err)) {
                  throw err
                }
              }
            }

            if (activePlan || hasOpenSession) {
              return /** @type {const} */ ({ kind: 'conflict', message: 'Cannot replace an existing Stripe subscription with a custom grant.' })
            }
          }

          const subscriptionId = await createCustomSubscription({
            pg: client,
            subscription: {
              userId: targetUserId,
              status: 'active',
              planCode: 'yearly_paid',
              displayName,
              currentPeriodEnd: currentPeriodEnd ? new Date(currentPeriodEnd) : null,
            },
          })

          if (!subscriptionId) {
            return /** @type {const} */ ({ kind: 'conflict', message: 'Cannot replace an existing Stripe subscription with a custom grant.' })
          }

          return /** @type {const} */ ({ kind: 'ok' })
        },
      })

      if (result.kind === 'notFound') {
        return reply.notFound(result.message)
      }
      if (result.kind === 'internalError') {
        return reply.internalServerError(result.message)
      }
      if (result.kind === 'conflict') {
        return reply.conflict(result.message)
      }

      return reply.code(202).send({
        status: 'updated',
      })
    }
  )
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
