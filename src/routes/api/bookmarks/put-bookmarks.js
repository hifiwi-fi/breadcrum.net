/* eslint-disable camelcase */
/**
 * @import { SchemaBookmarkCreate } from './schemas/schema-bookmark-create.js'
 * @import { FastifyPluginAsyncJsonSchemaToTs } from '@fastify/type-provider-json-schema-to-ts'
 * @import { SchemaBookmarkRead } from './schemas/schema-bookmark-read.js'
 */
import { withTenant } from '#lib/tenant-db.js'
import { oneLineTrim } from 'common-tags'
import { getBookmark } from './get-bookmarks-query.js'
import { createBookmark } from './put-bookmark-query.js'
import { normalizeURL } from '#resources/bookmarks/normalize-url.js'

export const maxBookmarkTitleLength = 255

/**
 * Derive a bookmark title that satisfies the database title length constraint.
 *
 * @param {string | undefined} submittedTitle
 * @param {string} fallbackTitle
 * @returns {string}
 */
export function getBookmarkCreateTitle (submittedTitle, fallbackTitle) {
  const title = submittedTitle || fallbackTitle
  return Array.from(title).slice(0, maxBookmarkTitleLength).join('')
}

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
        note,
        toread,
        sensitive,
        tags = [],
        archive_urls = [],
        summary,
      } = request.body

      const submittedUrlString = request.body.url
      const submittedTitle = request.body.title

      let submittedUrl
      try {
        submittedUrl = new URL(submittedUrlString)
      } catch (err) {
        return reply.badRequest('Invalid URL format')
      }

      const {
        update,
        meta,
        episode,
        archive,
        normalize,
        exact_url: exactUrl,
      } = request.query

      const shouldNormalize = exactUrl ? false : normalize

      // This will be the one possibly slow step
      // This needs to happen on create for de-dupe behavior
      const workingUrl = shouldNormalize ? await normalizeURL(submittedUrl, { cache: fastify.cache, logger: request.log }) : submittedUrl
      const workingUrlString = shouldNormalize ? workingUrl.toString() : submittedUrlString

      /** @type {Array<() => Promise<unknown>>} */
      const jobs = []
      const outcome = await withTenant(fastify.pg, userId, async client => {
        const maybeResult = await getBookmark({
          fastify,
          pg: client,
          ownerId: userId,
          url: workingUrlString,
          sensitive: true,
          perPage: 1,
        })

        if (maybeResult) {
          if (update) {
            return /** @type {const} */ ({ kind: 'redirect', id: maybeResult.id })
          }
          return /** @type {const} */ ({ kind: 'nochange', bookmark: maybeResult })
        }

        // Title will fallback to just being the URL on create
        const workingTitle = getBookmarkCreateTitle(submittedTitle, workingUrlString)

        const bookmark = await createBookmark({
          fastify,
          pg: client,
          url: workingUrlString,
          title: workingTitle,
          note,
          toread,
          sensitive,
          archiveUrls: archive_urls,
          summary,
          userId,
          originalUrl: shouldNormalize && workingUrlString !== submittedUrlString ? submittedUrlString : null,
          meta,
          tags
        })

        fastify.otel.bookmarkCreatedCounter.add(1)

        if (meta || episode || archive) {
          jobs.push(() => fastify.pgboss.queues.resolveBookmarkQ.send({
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
          }))
        }

        // Look up the newly created bookmark instead of trying to re-assemble it here.
        const createdBookmark = await getBookmark({
          fastify,
          pg: client,
          ownerId: userId,
          bookmarkId: bookmark.id,
          sensitive: true,
          perPage: 1,
        })

        if (!createdBookmark) {
          throw new Error('Bookmark was not created')
        }

        return /** @type {const} */ ({ kind: 'created', bookmark: createdBookmark })
      })

      if (outcome.kind === 'redirect') {
        return reply.redirect(`/api/bookmarks/${outcome.id}`, 308)
      }
      if (outcome.kind === 'nochange') {
        return reply.status(200).send(/** @type {const} */ ({
          status: 'nochange',
          site_url: `${fastify.config.TRANSPORT}://${fastify.config.HOST}/bookmarks/b?id=${outcome.bookmark.id}`,
          data: outcome.bookmark,
        }))
      }

      for (const enqueue of jobs) await enqueue()

      return reply.status(201).send(/** @type {const} */ ({
        status: 'created',
        site_url: `${fastify.config.TRANSPORT}://${fastify.config.HOST}/bookmarks/b?id=${outcome.bookmark.id}`,
        data: outcome.bookmark,
      }))
    }
  )
}
