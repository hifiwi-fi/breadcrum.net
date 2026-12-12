/**
 * @import { FastifyPluginAsyncJsonSchemaToTs } from '@fastify/type-provider-json-schema-to-ts'
 * @import { SchemaBookmarkRead } from './schemas/schema-bookmark-read.js'
 * @import { BookmarkCursor, BookmarkPageRow, GetBookmarksQueryParams } from './get-bookmarks-query.js'
 */

import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto'
import { getBookmarks } from './get-bookmarks-query.js'
import { addMillisecond } from './addMillisecond.js'
import { normalizeURL } from '#resources/bookmarks/normalize-url.js'

const maxCursorLength = 8192
const nonceLength = 12
const tagLength = 16
const cursorSchema = /** @type {const} */ ({
  type: 'string',
  minLength: 1,
  maxLength: maxCursorLength,
  pattern: '^[A-Za-z0-9_-]+$',
})

/** @typedef {'before' | 'after'} CursorDirection */

/**
 * @type {FastifyPluginAsyncJsonSchemaToTs<{
 *    SerializerSchemaOptions: {
 *      references: [ SchemaBookmarkRead ],
 *      deserialize: [{ pattern: { type: 'string'; format: 'date-time'; }; output: Date; }]
 *    }
 *  }>}
*/
export async function getBookmarksHandler (fastify) {
  const secret = fastify.config.JWT_SECRET
  if (secret === undefined) throw new Error('JWT_SECRET is required for bookmark pagination')
  const cursorKey = createHmac('sha256', secret).update('breadcrum:bookmark-cursor:v1').digest()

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
            before_cursor: {
              ...cursorSchema,
              description: 'Opaque pagination token from the previous response for older bookmarks.',
            },
            after_cursor: {
              ...cursorSchema,
              description: 'Opaque pagination token from the previous response for newer bookmarks.',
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
            before_cursor: {
              not: { anyOf: [{ required: ['before'] }, { required: ['after'] }, { required: ['after_cursor'] }, { required: ['url'] }] },
            },
            after_cursor: {
              not: { anyOf: [{ required: ['before'] }, { required: ['after'] }, { required: ['url'] }] },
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
                  before_cursor: { type: 'string', nullable: true },
                  after_cursor: { type: 'string', nullable: true },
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
        before_cursor: beforeToken,
        after_cursor: afterToken,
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
      try {
        if (beforeToken) bookmarkParams.beforeCursor = openCursor(cursorKey, userId, 'before', beforeToken)
        if (afterToken) bookmarkParams.afterCursor = openCursor(cursorKey, userId, 'after', afterToken)
      } catch {
        return reply.badRequest('Invalid bookmark cursor')
      }
      if (url) {
        try {
          const workingUrl = exactUrl ? url : (await normalizeURL(new URL(url), { cache: fastify.cache, followShorteners: false, logger: request.log })).toString()
          bookmarkParams.url = workingUrl
        } catch (err) {
          return reply.badRequest('Invalid URL format')
        }
      }

      const rows = await getBookmarks({ fastify, ...bookmarkParams })

      const older = Boolean(before || beforeToken)
      const newer = Boolean(after || afterToken)
      const top = !older && (!newer || rows.length <= perPage)
      const bottom = !newer && rows.length <= perPage

      if (rows.length > perPage) {
        if (newer) {
          rows.shift()
        } else {
          rows.pop()
        }
      }

      const next = bottom ? undefined : rows.at(-1)
      const prev = top ? undefined : rows[0]

      const response = {
        data: rows.map(({ cursor_created_at: _cursorCreatedAt, ...bookmark }) => bookmark),
        pagination: {
          before: next?.created_at ?? null,
          after: addMillisecond(prev?.created_at),
          before_cursor: next ? sealCursor(cursorKey, userId, 'before', next) : null,
          after_cursor: prev ? sealCursor(cursorKey, userId, 'after', prev) : null,
          top,
          bottom,
        },
      }

      return reply.code(200).send(response)
    }
  )
}

/** @param {Buffer} key @param {string} ownerId @param {CursorDirection} direction @param {BookmarkPageRow} row */
function sealCursor (key, ownerId, direction, { cursor_created_at: createdAt, title, url, id }) {
  // Keep private title/URL out of browser history and request logs, even if the token is copied.
  const nonce = randomBytes(nonceLength)
  const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: tagLength })
  cipher.setAAD(Buffer.from(`${ownerId}:${direction}`))
  const ciphertext = cipher.update(JSON.stringify({ createdAt, title, url, id }), 'utf8')
  const token = Buffer.concat([nonce, ciphertext, cipher.final(), cipher.getAuthTag()]).toString('base64url')
  return token.length <= maxCursorLength ? token : null
}

/** @param {Buffer} key @param {string} ownerId @param {CursorDirection} direction @param {string} token */
function openCursor (key, ownerId, direction, token) {
  const bytes = Buffer.from(token, 'base64url')
  if (bytes.length <= nonceLength + tagLength || bytes.toString('base64url') !== token) {
    throw new Error('Invalid bookmark cursor encoding')
  }

  const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, nonceLength), { authTagLength: tagLength })
  decipher.setAAD(Buffer.from(`${ownerId}:${direction}`))
  decipher.setAuthTag(bytes.subarray(-tagLength))
  const payload = Buffer.concat([decipher.update(bytes.subarray(nonceLength, -tagLength)), decipher.final()])
  // Only authenticated payloads issued by sealCursor reach JSON parsing or SQL.
  return /** @type {BookmarkCursor} */ (JSON.parse(payload.toString('utf8')))
}
