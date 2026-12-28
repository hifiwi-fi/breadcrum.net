/**
 * @import { FastifyPluginAsyncJsonSchemaToTs } from '@fastify/type-provider-json-schema-to-ts'
 */
import { getStripeCustomerId } from '#resources/billing/billing-queries.js'
import { syncStripeSubscription } from '#resources/billing/sync.js'

/**
 * Admin route to trigger a billing subscription sync for a specific user from Stripe.
 * @type {FastifyPluginAsyncJsonSchemaToTs}
 * @returns {Promise<void>}
 */
export async function postAdminBillingSync (fastify, _opts) {
  fastify.post(
    '/billing-sync',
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
              status: { type: 'string', enum: ['synced'] },
            },
          },
        },
      },
    },
    async function postAdminBillingSyncHandler (request, reply) {
      const { id: targetUserId } = request.params

      const customerId = await getStripeCustomerId({
        pg: fastify.pg,
        userId: targetUserId,
      })

      if (!customerId) {
        return reply.notFound('No Stripe customer found for this user')
      }

      const stripe = fastify.billing.stripe
      if (!stripe) {
        return reply.internalServerError('Billing is not configured.')
      }

      await syncStripeSubscription({
        stripe,
        pg: fastify.pg,
        customerId,
        lookupKey: fastify.config.STRIPE_PRICE_LOOKUP_KEY,
      })

      return reply.code(200).send({
        status: 'synced',
      })
    }
  )
}
