import SQL from '@nearform/sql'
import { getStripeCustomerId } from '#resources/billing/billing-queries.js'
import { withUserBillingLock } from '#resources/billing/with-user-billing-lock.js'

/**
 * @import { Stripe } from 'stripe'
 * @import { FastifyPluginAsyncJsonSchemaToTs } from '@fastify/type-provider-json-schema-to-ts'
 */

/**
 * @type {FastifyPluginAsyncJsonSchemaToTs}
 */
export async function deleteAdminUser (fastify, _opts) {
  fastify.delete(
    '/',
    {
      preHandler: fastify.auth([
        fastify.verifyJWT,
        fastify.verifyAdmin,
      ], {
        relation: 'and',
      }),
      schema: {
        hide: true,
        params: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
          },
          required: ['id'],
        },
        response: {
          200: {
            type: 'object',
            required: ['status'],
            properties: {
              status: { type: 'string', enum: ['ok'] },
            },
          },
        },
      },
    },
    // DELETE user as an admin
    async function deleteAdminUserHandler (request, reply) {
      const userId = request.user.id
      const { id: targetUserId } = request.params

      if (userId === targetUserId) {
        return reply.conflict('You can\'t delete yourself this way')
      }

      const result = await withUserBillingLock({
        pg: fastify.pg,
        userId: targetUserId,
        operation: async client => {
          // Cancel Stripe resources before deleting user.
          // DB cascade removes local rows, but Stripe would otherwise keep billing.
          const customerId = await getStripeCustomerId({
            pg: client,
            userId: targetUserId,
          })

          if (customerId) {
            const stripe = fastify.billing.stripe
            if (!stripe) {
              return /** @type {const} */ ({ kind: 'internalError', message: 'Billing is not configured.' })
            }

            try {
              await cancelAllStripeSubscriptions({
                stripe,
                customerId,
              })
            } catch (err) {
              if (!isStripeResourceMissingError(err)) {
                request.log.error({ err, targetUserId, customerId }, 'Failed to cancel Stripe subscriptions during user deletion')
                return /** @type {const} */ ({ kind: 'internalError', message: 'Failed to cancel Stripe subscriptions during user deletion.' })
              }
              request.log.info({ targetUserId, customerId }, 'Stripe customer missing while canceling subscriptions; continuing user deletion')
            }

            try {
              await stripe.customers.del(customerId)
            } catch (err) {
              if (!isStripeResourceMissingError(err)) {
                request.log.error({ err, targetUserId, customerId }, 'Failed to delete Stripe customer during user deletion')
                return /** @type {const} */ ({ kind: 'internalError', message: 'Failed to delete Stripe customer during user deletion.' })
              }
              request.log.info({ targetUserId, customerId }, 'Stripe customer already deleted; continuing user deletion')
            }
          }

          const query = SQL`
            delete from users
            where id = ${targetUserId};
          `

          await client.query(query)

          return /** @type {const} */ ({ kind: 'ok' })
        },
      })

      if (result.kind === 'internalError') {
        return reply.internalServerError(result.message)
      }

      return reply.code(200).send({
        status: 'ok',
      })
    }
  )
}

/**
 * @param {object} params
 * @param {Stripe} params.stripe
 * @param {string} params.customerId
 * @returns {Promise<void>}
 */
async function cancelAllStripeSubscriptions ({ stripe, customerId }) {
  /** @type {string | undefined} */
  let startingAfter

  while (true) {
    const page = await stripe.subscriptions.list({
      customer: customerId,
      status: 'all',
      limit: 100,
      ...(startingAfter ? { starting_after: startingAfter } : {}),
    })

    for (const subscription of page.data) {
      if (['canceled', 'incomplete_expired'].includes(subscription.status)) continue

      try {
        await stripe.subscriptions.cancel(subscription.id)
      } catch (err) {
        if (isStripeResourceMissingError(err)) continue
        if (!isStripeInvalidRequestError(err)) throw err

        try {
          const retrieved = await stripe.subscriptions.retrieve(subscription.id)
          if (['canceled', 'incomplete_expired'].includes(retrieved.status)) {
            continue
          }
        } catch (retrieveErr) {
          if (isStripeResourceMissingError(retrieveErr)) continue
          throw retrieveErr
        }

        throw err
      }
    }

    if (!page.has_more || page.data.length < 1) return
    startingAfter = page.data[page.data.length - 1]?.id
    if (!startingAfter) return
  }
}

/**
 * @param {unknown} err
 * @returns {boolean}
 */
function isStripeInvalidRequestError (err) {
  if (!err || typeof err !== 'object') return false

  const stripeErr = /** @type {{ type?: unknown }} */ (err)
  return stripeErr.type === 'StripeInvalidRequestError'
}

/**
 * @param {unknown} err
 * @returns {boolean}
 */
function isStripeResourceMissingError (err) {
  if (!isStripeInvalidRequestError(err)) return false

  const stripeErr = /** @type {{ code?: unknown, raw?: { code?: unknown } }} */ (err)
  return stripeErr.code === 'resource_missing' || stripeErr.raw?.code === 'resource_missing'
}
