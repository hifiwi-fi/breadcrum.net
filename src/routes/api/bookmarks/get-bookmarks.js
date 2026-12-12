/**
 * @import { FastifyPluginAsyncJsonSchemaToTs } from '@fastify/type-provider-json-schema-to-ts'
 * @import { SchemaBookmarkRead } from './schemas/schema-bookmark-read.js'
 * @import { GetBookmarksQueryParams } from './get-bookmarks-query.js'
 */

import { getBookmarks } from './get-bookmarks-query.js'
import { addMillisecond } from './addMillisecond.js'
import { normalizeURL } from '#resources/bookmarks/normalize-url.js'

/**
 * @type {FastifyPluginAsyncJsonSchemaToTs<{
 *    SerializerSchemaOptions: {
 *      references: [ SchemaBookmarkRead ],
 *      deserialize: [{ pattern: { type: 'string'; format: 'date-time'; }; output: Date; }]
 *    }
 *  }>}
*/
export async function getBookmarksHandler (fastify) {
  fastify.get(
    '/',
    {
      preHandler: fastify.auth([fastify.verifyJWT]),
      schema: {
        tags: ['bookmarks'],

        querystring: {
          type: 'object',
          properties: {
            before: {
              type: 'string',
              format: 'date-time',
            },
            after: {
              type: 'string',
              format: 'date-time',
            },
            before_id: {
              type: 'string',
              format: 'uuid',
              description: 'Use with before to page from the exact bookmark position. If unavailable, use the date boundary.',
            },
            after_id: {
              type: 'string',
              format: 'uuid',
              description: 'Use with after to page from the exact bookmark position. If unavailable, use the date boundary.',
            },
            per_page: {
              type: 'integer',
              minimum: 1,
              maximum: 200,
              default: 20,
            },
            url: {
              type: 'string',
              format: 'uri',
            },
            exact_url: {
              type: 'boolean',
              default: false,
            },
            tag: {
              type: 'string', minLength: 1, maxLength: 255,
            },
            sensitive: {
              type: 'boolean',
              default: false,
            },
            starred: {
              type: 'boolean',
              default: false,
            },
            toread: {
              type: 'boolean',
              default: false,
            },
          },
          dependencies: {
            before: { allOf: [{ not: { required: ['after', 'url'] } }] },
            after: { allOf: [{ not: { required: ['before', 'url'] } }] },
            before_id: {
              required: ['before'],
              not: { anyOf: [{ required: ['after'] }, { required: ['url'] }] },
            },
            after_id: {
              required: ['after'],
              not: { anyOf: [{ required: ['before'] }, { required: ['url'] }] },
            },
          },
        },

        response: {
          200: {
            type: 'object',
            unevaluatedProperties: false,
            properties: {
              data: {
                type: 'array',
                items: {
                  $ref: 'schema:breadcrum:bookmark:read',
                }
              },
              pagination: {
                type: 'object',
                properties: {
                  before: { type: ['string'], nullable: true, format: 'date-time' },
                  after: { type: ['string'], nullable: true, format: 'date-time' },
                  before_id: { type: 'string', nullable: true, format: 'uuid' },
                  after_id: { type: 'string', nullable: true, format: 'uuid' },
                  top: { type: 'boolean' },
                  bottom: { type: 'boolean' },
                },
              },
            },
          },
        },
      },

    },
    // Get Bookmarks
    async function getBookmarksHandler (request, reply) {
      const userId = request.user.id
      const {
        before,
        after,
        before_id: beforeId,
        after_id: afterId,
        per_page: perPage,
        url,
        exact_url: exactUrl,
        tag,
        sensitive,
        starred,
        toread,
      } = request.query

      /** @type {GetBookmarksQueryParams} */
      const bookmarkParams = {
        ownerId: userId,
        sensitive,
        starred,
        toread,
        perPage: perPage + 1,
      }

      if (tag) bookmarkParams.tag = tag
      if (before) bookmarkParams.before = before
      if (after) bookmarkParams.after = after
      if (beforeId) bookmarkParams.beforeId = beforeId
      if (afterId) bookmarkParams.afterId = afterId
      if (url) {
        try {
          const workingUrl = exactUrl ? url : (await normalizeURL(new URL(url), { cache: fastify.cache, followShorteners: false, logger: request.log })).toString()
          bookmarkParams.url = workingUrl
        } catch (err) {
          return reply.badRequest('Invalid URL format')
        }
      }

      const rows = await getBookmarks({ fastify, ...bookmarkParams })

      const top = Boolean(
        (!before && !after) ||
        (after && rows.length <= perPage)
      )
      const bottom = Boolean(
        (before && rows.length <= perPage) ||
        (!before && !after && rows.length <= perPage)
      )

      if (rows.length > perPage) {
        if (after) {
          rows.shift()
        } else {
          rows.pop()
        }
      }

      const nextPage = bottom ? null : rows.at(-1)?.created_at ?? null
      const prevPage = top ? null : addMillisecond(rows[0]?.created_at)

      const response = {
        data: rows,
        pagination: {
          before: nextPage,
          after: prevPage,
          before_id: bottom ? null : rows.at(-1)?.id ?? null,
          after_id: top ? null : rows[0]?.id ?? null,
          top,
          bottom,
        },
      }

      return reply.code(200).send(response)
    }
  )
}
