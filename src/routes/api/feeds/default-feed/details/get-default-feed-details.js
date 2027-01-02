import { withTenant } from '#lib/tenant-db.js'
import { feedProps, feedReadProps } from '../../schemas/feed-base.js'
import { getOrCreateDefaultFeed } from '#resources/feeds/default-feed-query.js'
import { feedDetailsHandler } from '../../_feed/details/feed-details-handler.js'

/**
 * @import { FastifyPluginAsyncJsonSchemaToTs } from '@fastify/type-provider-json-schema-to-ts'
 */

/**
 *
 * @type {FastifyPluginAsyncJsonSchemaToTs<{
 *   SerializerSchemaOptions: {
 *     deserialize: [{ pattern: { type: 'string'; format: 'date-time'; }; output: Date; }]
 *   }
 * }>}
 * @returns {Promise<void>}
 */
export async function getDefaultFeedDetails (fastify, _opts) {
  fastify.get(
    '/',
    {
      preHandler: fastify.auth([
        fastify.verifyJWT,
        fastify.notDisabled,
      ], {
        relation: 'and',
      }),
      schema: {
        tags: ['feeds'],
        response: {
          200: {
            type: 'object',
            properties: {
              data: {
                type: 'object',
                properties: {
                  ...feedProps.properties,
                  ...feedReadProps.properties
                },
              },
            },
          },
        },
      },
    },

    async function getDefaultFeedDetailsHandler (request, reply) {
      const userId = request.user.id
      const feedId = await withTenant(fastify.pg, userId, client => getOrCreateDefaultFeed({ userId, client }))

      return await feedDetailsHandler({
        fastify,
        request,
        reply,
        userId,
        feedId,
      })
    })
}
