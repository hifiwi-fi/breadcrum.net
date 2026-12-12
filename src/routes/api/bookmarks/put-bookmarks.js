/* eslint-disable camelcase */
/**
 * @import { SchemaBookmarkCreate } from './schemas/schema-bookmark-create.js'
 * @import { FastifyPluginAsyncJsonSchemaToTs } from '@fastify/type-provider-json-schema-to-ts'
 * @import { SchemaBookmarkRead } from './schemas/schema-bookmark-read.js'
 */
import { oneLineTrim } from 'common-tags'
import { getBookmark } from './get-bookmarks-query.js'
import { createOrGetBookmark } from '#resources/bookmarks/create-or-get-bookmark.js'
import { normalizeURL } from '#resources/bookmarks/normalize-url.js'
import { putTagsQuery } from '#resources/tags/put-tags-query.js'

export { getBookmarkCreateTitle, maxBookmarkTitleLength } from '#resources/bookmarks/create-or-get-bookmark.js'

/**
 * @type {FastifyPluginAsyncJsonSchemaToTs<{
 *   SerializerSchemaOptions: {
 *     references: [ SchemaBookmarkRead ],
 *     deserialize: [{ pattern: { type: 'string'; format: 'date-time'; }; output: Date; }]
 *   }
 * }>}
 */
export async function putBookmarks (fastify, _opts) {
  fastify.put(
    '/',
    {
      preHandler: fastify.auth([
        fastify.verifyJWT,
        fastify.notDisabled,
      ], {
        relation: 'and',
      }),
      schema: ({
        tags: ['bookmarks'],
        body: /** @type {SchemaBookmarkCreate} */ (fastify.getSchema('schema:breadcrum:bookmark:create')),
        querystring: {
          type: 'object',
          properties: {
            update: {
              type: 'boolean',
              default: false,
              description: oneLineTrim`
              If set to true, bookmarks that already exist at URL are redirected
              to to the specific bookmark endpoint which will process the
              request as a bookmark update. Otherwise, this creates or returns
              the existing bookmark.
            `,
            },
            meta: {
              type: 'boolean',
              default: true,
              description: 'Extract page metadata on the server. User provided fields take precedence.',
            },
            episode: {
              type: 'boolean',
              default: true,
              description: 'Determines if an episode is optimistically created',
            },
            archive: {
              type: 'boolean',
              default: true,
              description: 'Determines if an archive is optimistically created',
            },
            normalize: {
              type: 'boolean',
              default: true,
              description: 'Normalize URLs when looking them up or creating them.',
            },
            exact_url: {
              type: 'boolean',
              default: false,
              description: 'Skip normalization and use the submitted URL as-is.',
            },
          }
        },
        response: {
          201: {
            type: 'object',
            description: 'Newly created bookmarks are returned in full',
            properties: {
              status: { enum: ['created'] },
              site_url: { type: 'string' },
              data: {
                $ref: 'schema:breadcrum:bookmark:read',
              },
            },
          },
          200: {
            type: 'object',
            description: 'Existing bookmarks are returned unmodified',
            properties: {
              status: { enum: ['nochange'] },
              site_url: { type: 'string' },
              data: {
                $ref: 'schema:breadcrum:bookmark:read',
              },
            },
          },
        },
      }),
    },
    async function createBookmarkHandler (request, reply) {
      const userId = request.user.id
      const {
        url: submittedUrlString,
        title: submittedTitle,
        note,
        toread,
        sensitive,
        tags = [],
        archive_urls = [],
        summary,
      } = request.body

      let submittedUrl
      try {
        submittedUrl = new URL(submittedUrlString)
      } catch (err) {
        return reply.badRequest('Invalid URL format')
      }

      const { update, meta, episode, archive, normalize, exact_url: exactUrl } = request.query
      const shouldNormalize = !exactUrl && normalize
      // Shortener expansion can perform network requests, so normalize before opening the transaction.
      const workingUrlString = shouldNormalize
        ? (await normalizeURL(submittedUrl, { cache: fastify.cache, logger: request.log })).toString()
        : submittedUrlString

      return fastify.pg.transact(async client => {
        const { bookmark, created } = await createOrGetBookmark(client, {
          ownerId: userId,
          url: workingUrlString,
          title: submittedTitle,
          note,
          toread,
          sensitive,
          archiveUrls: archive_urls,
          summary,
          originalUrl: shouldNormalize && workingUrlString !== submittedUrlString ? submittedUrlString : null,
          done: meta === false,
        })

        if (!created) {
          if (update) {
            reply.redirect(`/api/bookmarks/${bookmark.id}`, 308)
            return
          }

          const existingBookmark = await getBookmark({
            fastify,
            pg: client,
            ownerId: userId,
            bookmarkId: bookmark.id,
            sensitive: true,
            perPage: 1,
          })
          if (!existingBookmark) throw new Error('Existing bookmark was not found')

          return reply.code(200).send({
            status: 'nochange',
            site_url: `${fastify.config.TRANSPORT}://${fastify.config.HOST}/bookmarks/b?id=${bookmark.id}`,
            data: existingBookmark,
          })
        }

        if (tags.length > 0) {
          await putTagsQuery({ fastify, pg: client, userId, bookmarkId: bookmark.id, tags })
        }

        // Commit bookmark create for background job lookup
        await client.query('commit')
        fastify.otel.bookmarkCreatedCounter.add(1)

        if (meta || episode || archive) {
          await fastify.pgboss.queues.resolveBookmarkQ.send({
            data: {
              userId,
              url: workingUrlString,
              bookmarkId: bookmark.id,
              resolveBookmark: meta,
              resolveEpisode: episode,
              resolveArchive: archive,
              parentRequestId: request.id,
              userProvidedMeta: {
                // If submittedTitle is null, this is treated as a signal
                // to resolve it when resolveBookmark is true.
                title: submittedTitle,
                tags,
                summary,
              }
            }
          })
        }

        // Look up the newly created bookmark instead of trying to re-assemble it here.
        const createdBookmark = await getBookmark({
          fastify,
          ownerId: userId,
          bookmarkId: bookmark.id,
          sensitive: true,
          perPage: 1,
        })

        if (!createdBookmark) {
          throw new Error('Bookmark was not created')
        }

        await reply.status(201).send(/** @type {const} */ ({
          status: 'created',
          site_url: `${fastify.config.TRANSPORT}://${fastify.config.HOST}/bookmarks/b?id=${bookmark.id}`,
          data: createdBookmark,
        }))
      })
    }
  )
}
