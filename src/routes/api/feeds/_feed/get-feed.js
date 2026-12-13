import { getRss } from './get-rss.js'
import { getFeedQuery } from './feed-query.js'
import { getEpisodesQuery } from '../../episodes/episode-query-get.js'
import { getFeedUrl, getFeedHtmlUrl, getFeedImageUrl } from '../feed-urls.js'
import { getFeedTitle, getFeedDescription } from '../feed-defaults.js'
import { getBookmarksUrl } from '../../bookmarks/bookmarks-urls.js'
import { getBookmarkUrl } from '../../bookmarks/_id/bookmark-urls.js'
import { getEpisodeUrl, getEpisodePermalinkUrl } from './episode/_episode/episode-urls.js'

/**
 * @import { FastifyPluginAsyncJsonSchemaToTs } from '@fastify/type-provider-json-schema-to-ts'
 * @import { QueryResult } from 'pg'
 * @import { JSONFeedWithExtensions } from 'jsonfeed-to-rss/types.js'
 * @import { TypeEpisodeRead } from '../../episodes/schemas/schema-episode-read.js'
 * @import { TypeFeedRead } from '../schemas/schema-feed-read.js'
 * @typedef {Pick<TypeFeedRead, 'id' | 'explicit' | 'token' | 'default_feed'> & {
 *   title: string | null, description: string | null, image_url: string | null, owner_name: string
 * }} FeedRow
 * @typedef {Pick<Required<TypeEpisodeRead>, 'id' | 'url' | 'created_at' | 'display_title'> & {
 *   bookmark: TypeEpisodeRead['bookmark'] & { id: string },
 *   size_in_bytes: number | null, duration_in_seconds: string | null,
 *   src_type: string | null, ext: string | null, text_content: string | null,
 *   thumbnail: string | null, mime_type: string | null, filename: string | null
 * }} EpisodeRow
 */

/**
 *
 * @type {FastifyPluginAsyncJsonSchemaToTs}
 * @returns {Promise<void>}
 */
export async function getFeed (fastify, _opts) {
  fastify.get(
    '/',
    {
      preHandler: fastify.auth([
        [fastify.verifyJWT, fastify.notDisabled],
        [fastify.basicAuth, fastify.notDisabled],
      ], {
        relation: 'or',
      }),
      schema: {
        tags: ['feeds'],
        params: {
          type: 'object',
          properties: {
            feed: {
              type: 'string',
              format: 'uuid',
            },
          },
          required: ['feed'],
        },
        querystring: {
          type: 'object',
          properties: {
            format: {
              enum: ['json', 'rss'],
            },
          },
        },
      },
    },
    async function getFeedHandler (request, reply) {
      const feedTokenUser = request.feedTokenUser

      const userId = feedTokenUser?.userId ?? request?.user?.id
      if (!userId) return reply.unauthorized('Missing authenticated feed userId')

      const { feed: feedId } = request.params
      const { format } = request.query
      const accept = request.accepts()

      const episodesQuery = getEpisodesQuery({
        ownerId: userId,
        feedId,
        sensitive: true,
        ready: true,
        perPage: 100,
      })

      const feedQuery = getFeedQuery({ feedId, ownerId: userId })

      /** @type {[QueryResult<EpisodeRow>, QueryResult<FeedRow>]} */
      const [episodesResults, feedResults] = await Promise.all([
        fastify.pg.query(episodesQuery),
        fastify.pg.query(feedQuery),
      ])

      const pf = feedResults.rows.pop()
      if (!pf) {
        return reply.notFound(`podcast feed ${feedId} not found`)
      }

      // Default to the token the user passes
      // If for some reason they were able to bypass auth with a bad token, don't
      // hand out good tokens.
      const token = feedTokenUser?.token ?? pf.token

      const episodes = episodesResults.rows

      const transport = fastify.config.TRANSPORT
      const host = fastify.config.HOST

      const image = getFeedImageUrl({ transport, host, imageUrl: pf.image_url ?? undefined })

      /** @type {JSONFeedWithExtensions} */
      const jsonfeed = {
        version: 'https://jsonfeed.org/version/1.1',
        title: getFeedTitle({ title: pf.title ?? undefined }),
        home_page_url: getFeedHtmlUrl({ transport, host, feedId }),
        description: getFeedDescription({ description: pf.description ?? undefined, defaultFeed: pf.default_feed }),
        icon: image,
        favicon: image,
        feed_url: getFeedUrl({ transport, host, userId, token, feedId: pf.id }),
        authors: [{
          name: pf.owner_name,
          url: getBookmarksUrl({ transport, host }),
          avatar: image,
        }],
        _itunes: {
          explicit: pf.explicit,
          block: true,
        },
        _breadcrum: {
          default_feed: pf.default_feed,
        },
        items: episodes.length > 0
          ? episodes.map(ep => {
            const fallbackMimeType = ep.src_type && ep.ext
              ? `${ep.src_type}/${ep.ext === 'm4a' ? 'mp4' : ep.ext === 'mp3' ? 'mpeg' : ep.ext}`
              : undefined

            const episodePermalink = getEpisodePermalinkUrl({ transport, host, episodeId: ep.id })
            const bookmarkPermalink = getBookmarkUrl({ transport, host, bookmarkId: ep.bookmark.id })

            const baseText = ep.text_content ?? ep.bookmark.note
            const linkText = `\n\n- Episode source: ${ep.url}\n- Episode page: ${episodePermalink}\n- Bookmark: ${bookmarkPermalink}`
            const contentText = baseText ? `${baseText}${linkText}` : linkText.trimStart()

            return {
              id: ep.id,
              url: bookmarkPermalink,
              title: ep.display_title,
              content_text: contentText,
              date_published: ep.created_at.toISOString(),
              ...(ep.thumbnail ? { image: ep.thumbnail } : {}),
              attachments: [{
                url: getEpisodeUrl({ transport, host, userId, token, feedId: pf.id, episodeId: ep.id }),
                mime_type: ep.mime_type ?? fallbackMimeType ?? 'application/octet-stream',
                ...(ep.filename ? { title: ep.filename } : {}),
                ...(ep.size_in_bytes != null ? { size_in_bytes: ep.size_in_bytes } : {}),
                ...(ep.duration_in_seconds != null ? { duration_in_seconds: Number(ep.duration_in_seconds) } : {}),
              }],
            }
          })
          : [{ // Placeholder show so people can subscribe to empty feeds.
              id: `breadcrum.net:episode:placeholder:${feedId}:${userId}`,
              url: `${transport}://${host}/bookmarks`,
              title: 'Breadcum.net placeholder episode',
              content_text: 'This episode will disapear when you create your first breadcrum episode. Its added so that you can subscribe to your podcast feed URL before you add any episodes.',
              date_published: '2022-09-24T19:30:24.654Z',
              attachments: [{
                url: getEpisodeUrl({ transport, host, userId, token, feedId: pf.id, episodeId: 'placeholder' }),
                mime_type: 'video/mp4',
                title: 'never-gonna-give-you-up.mp4',
                duration_in_seconds: 212,
              }],
            }],
      }

      // Querystring overrides accept header
      if (format) {
        switch (format) {
          case 'rss': {
            reply.type('application/rss+xml')
            const rss = getRss(jsonfeed)
            return rss
          }
          case 'json':
          default: {
            return jsonfeed
          }
        }
      }

      // Different defaults for when the qs is not defined
      switch (accept.type(['rss', 'json'])) {
        case 'json': {
          reply.type('application/json')
          return jsonfeed
        }
        case 'rss':
        default: {
          reply.type('application/rss+xml')
          const rss = getRss(jsonfeed)
          return rss
        }
      }
    }
  )
}
