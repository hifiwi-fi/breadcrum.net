import { withTenant } from '#lib/tenant-db.js'
import SQL from '@nearform/sql'
import { normalizeURL } from '#resources/bookmarks/normalize-url.js'
import { isYouTubeUrl } from '@bret/is-youtube-url'
import { createEpisode } from '#resources/episodes/episode-query-create.js'
import { youtubeRetryOptions } from '#resources/episodes/resolve-episode-queue.js'
import { createArchive } from '#resources/archives/archive-query-create.js'
import { getBookmark } from '../get-bookmarks-query.js'

/**
 * @import { FastifyPluginAsyncJsonSchemaToTs } from '@fastify/type-provider-json-schema-to-ts'
 * @import { SchemaBookmarkUpdate } from '../schemas/schema-bookmark-update.js'
 * @import { SchemaBookmarkRead } from '../schemas/schema-bookmark-read.js'
 */

/**
 * @type {FastifyPluginAsyncJsonSchemaToTs<{
 * ValidatorSchemaOptions: {
 * references: [
 *       SchemaBookmarkUpdate
 *  ]
 }
 * SerializerSchemaOptions: {
 *    references: [
 *       SchemaBookmarkRead
 *     ],
 *    deserialize: [{
 *       pattern: {
 *         type: "string"
 *         format: "date-time"
 *       }
 *       output: Date
 *     }]
 }
* }>}
 */
export async function putBookmark (fastify, _opts) {
  fastify.put('/', {
    preHandler: fastify.auth([
      fastify.verifyJWT,
      fastify.notDisabled,
    ], {
      relation: 'and',
    }),
    schema: {
      tags: ['bookmarks'],
      querystring: {
        type: 'object',
        properties: {
          normalize: {
            type: 'boolean',
            default: true,
            description: 'Normalize URLs when updating them.',
          },
          exact_url: {
            type: 'boolean',
            default: false,
            description: 'Skip normalization and use the submitted URL as-is.',
          },
        },
      },
      params: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
        },
        required: ['id'],
      },
      body: {
        type: 'object',
        $ref: 'schema:breadcrum:bookmark:update',
        minProperties: 1,
      },
      response: {
        200: {
          type: 'object',
          description: 'Existing bookmarks are returned unmodified',
          properties: {
            status: { type: 'string', enum: ['updated'] },
            site_url: { type: 'string' },
            data: {
              $ref: 'schema:breadcrum:bookmark:read',
            },
          },
        },
      },
    },
  },
  async function putBookmarkHandler (request, reply) {
    /** @type {Array<() => Promise<unknown>>} */
    const jobs = []
    const response = await withTenant(fastify.pg, request.user.id, async client => {
      const userId = request.user.id
      const bookmarkId = request.params.id
      const bookmark = request.body

      const { normalize, exact_url: exactUrl } = request.query
      const shouldNormalize = exactUrl ? false : normalize

      // Check if bookmark exists:
      const bookmarkQuery = SQL`
              select url from bookmarks
              WHERE id = ${bookmarkId}
              AND owner_id =${userId};
            `
      const bookmarkResults = await client.query(bookmarkQuery)
      /** @type {{ url: string } | undefined} */
      const existingBookmark = bookmarkResults.rows[0]
      if (!existingBookmark) {
        return reply.notFound(`bookmark ${bookmarkId} not found for user ${userId}`)
      }

      /** @type {SQL.SqlStatement[]} */
      const updates = []

      if (bookmark.url != null) {
        if (shouldNormalize) {
          try {
            const submittedUrlString = bookmark.url
            const submittedUrl = new URL(submittedUrlString)
            const normalizedUrl = await normalizeURL(submittedUrl, { cache: fastify.cache, logger: request.log })
            bookmark.url = normalizedUrl.toString()
            const originalUrl = normalizedUrl.toString() === submittedUrlString ? null : submittedUrlString
            updates.push(SQL`url = ${bookmark.url}`)
            updates.push(SQL`original_url = ${originalUrl}`)
          } catch (err) {
            return reply.badRequest('Invalid URL format')
          }
        } else {
          updates.push(SQL`url = ${bookmark.url}`)
          updates.push(SQL`original_url = ${null}`)
        }
      }

      if (bookmark.archive_urls != null) {
        if (shouldNormalize) {
          try {
            const normalizedArchiveUrls = await Promise.all(
              bookmark.archive_urls.map(async (archiveUrl) => {
                const normalized = await normalizeURL(new URL(archiveUrl), { cache: fastify.cache, logger: request.log })
                return normalized.toString()
              })
            )
            bookmark.archive_urls = normalizedArchiveUrls
          } catch (err) {
            return reply.badRequest('Invalid archive URL format')
          }
        }
        updates.push(SQL`archive_urls = ${bookmark.archive_urls}`)
      }

      if (shouldNormalize && bookmark.createEpisode?.url) {
        try {
          const normalizedEpisodeUrl = await normalizeURL(new URL(bookmark.createEpisode.url), { cache: fastify.cache, logger: request.log })
          bookmark.createEpisode.url = normalizedEpisodeUrl.toString()
        } catch (err) {
          return reply.badRequest('Invalid episode URL format')
        }
      }

      if (shouldNormalize && bookmark.createArchive && typeof bookmark.createArchive === 'object' && bookmark.createArchive.url) {
        try {
          const normalizedArchiveUrl = await normalizeURL(new URL(bookmark.createArchive.url), { cache: fastify.cache, logger: request.log })
          bookmark.createArchive.url = normalizedArchiveUrl.toString()
        } catch (err) {
          return reply.badRequest('Invalid archive URL format')
        }
      }

      if (bookmark.title != null) updates.push(SQL`title = ${bookmark.title}`)
      if (bookmark.note != null) updates.push(SQL`note = ${bookmark.note}`)
      if (bookmark.summary != null) updates.push(SQL`summary = ${bookmark.summary}`)
      if (bookmark.starred != null) updates.push(SQL`starred = ${bookmark.starred}`)
      if (bookmark.toread != null) updates.push(SQL`toread = ${bookmark.toread}`)
      if (bookmark.sensitive != null) updates.push(SQL`sensitive = ${bookmark.sensitive}`)

      if (updates.length > 0) {
        const query = SQL`
          UPDATE bookmarks
          SET ${SQL.glue(updates, ' , ')}
          WHERE id = ${bookmarkId}
            AND owner_id =${userId};
          `

        await client.query(query)
      }

      if (Array.isArray(bookmark.tags)) {
        if (bookmark.tags.length > 0) {
          const createTags = SQL`
          INSERT INTO tags (name, owner_id)
          VALUES
             ${SQL.glue(
                bookmark.tags.map(tag => SQL`(${tag},${userId})`),
                ' , '
              )}
          ON CONFLICT (name, owner_id)
          DO UPDATE
            SET name = EXCLUDED.name
          returning id, name, created_at, updated_at;
          `

          const tagsResults = await client.query(createTags)

          const applyTags = SQL`
          INSERT INTO bookmarks_tags (bookmark_id, tag_id, owner_id)
          VALUES
            ${SQL.glue(
              tagsResults.rows.map(tag => SQL`(${bookmarkId}, ${tag.id}, ${userId})`),
              ' , '
            )}
          ON CONFLICT (bookmark_id, tag_id)
          DO NOTHING;
          `

          await client.query(applyTags)
          fastify.otel.tagAppliedCounter.add(tagsResults.rows.length)

          const removeOldTags = SQL`
          DELETE FROM bookmarks_tags
          WHERE bookmark_id = ${bookmarkId}
            AND owner_id = ${userId}
            AND tag_id NOT IN (${SQL.glue(tagsResults.rows.map(tag => SQL`${tag.id}`), ', ')})
        `

          const removeResults = await client.query(removeOldTags)
          fastify.otel.tagRemovedCounter.add(removeResults.rows.length)
        } else {
          const removeAllTags = SQL`
          DELETE FROM bookmarks_tags
          WHERE bookmark_id = ${bookmarkId}
            AND owner_id = ${userId}
        `

          await client.query(removeAllTags)
        }
      }

      fastify.otel.bookmarkEditCounter.add(1)

      // Look up the newly created bookmark instead of trying to re-assemble it here.
      const updatedBookmark = await getBookmark({
        fastify,
        pg: client,
        ownerId: userId,
        bookmarkId,
        sensitive: true,
        perPage: 1,
      })

      if (!updatedBookmark) throw new Error('Something wen\'t wrong retreiving the newly updated bookmark')

      if (bookmark?.createEpisode) {
        const { id: episodeId, medium: episodeMedium, url: episodeURL } = await createEpisode({
          client,
          userId,
          bookmarkId,
          type: bookmark.createEpisode.type,
          medium: bookmark.createEpisode.medium,
          url: bookmark.createEpisode.url ?? updatedBookmark.url,
        })

        const isYouTube = isYouTubeUrl(new URL(episodeURL))
        const retryOptions = isYouTube ? youtubeRetryOptions : undefined

        fastify.otel.episodeCounter.add(1)

        const resolveEpisodeData = {
          userId,
          bookmarkTitle: updatedBookmark.title,
          episodeId,
          url: episodeURL,
          medium: episodeMedium,
          parentRequestId: request.id,
        }

        const resolveEpisodePayload = retryOptions
          ? { data: resolveEpisodeData, options: retryOptions }
          : { data: resolveEpisodeData }

        jobs.push(() => fastify.pgboss.queues.resolveEpisodeQ.send(resolveEpisodePayload))
      }

      if (bookmark.createArchive) {
        const archiveUrl = (bookmark.createArchive === true)
          ? updatedBookmark.url
          : bookmark.createArchive?.url ?? updatedBookmark.url
        const { id: archiveId, url: archiveURL } = await createArchive({
          client,
          userId,
          bookmarkId: updatedBookmark.id,
          bookmarkTitle: updatedBookmark.title ?? updatedBookmark.url,
          url: archiveUrl,
          extractionMethod: 'server',
        })

        fastify.otel.archiveCounter.add(1)

        jobs.push(() => fastify.pgboss.queues.resolveArchiveQ.send({
          data: {
            url: archiveURL,
            userId,
            archiveId,
            parentRequestId: request.id,
          }
        }))
      }

      reply.status(200)

      return /** @type { const } */({
        status: 'updated',
        site_url: `${fastify.config.TRANSPORT}://${fastify.config.HOST}/bookmarks/b?id=${updatedBookmark.id}`,
        data: updatedBookmark,
      })
    })
    for (const enqueue of jobs) await enqueue()
    return response
  })
}
