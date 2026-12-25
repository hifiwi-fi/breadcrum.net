/** @import { QueryResult } from 'pg' */
import { tenantDb } from '#lib/tenant-db.js'
/** @import { TypeFeedRead } from '../../schemas/schema-feed-read.js' */
import { getFeedUrl } from '../../feed-urls.js'
import { getFeedQuery } from '../feed-query.js'
import { getFeedWithDefaults } from '../../feed-defaults.js'

/**
 * @import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify'
 */

/**
 * Handles feed details requests
 * @param {Object} params
 * @param {FastifyInstance} params.fastify
 * @param {FastifyRequest} params.request - Fastify request object (unused)
 * @param {FastifyReply} params.reply
 * @param {string} params.userId
 * @param {string} params.feedId
 */
export async function feedDetailsHandler ({
  fastify,
  request: _request,
  reply,
  userId,
  feedId,
}) {
  const feedQuery = getFeedQuery({
    ownerId: userId,
    feedId,
    // @ts-expect-error - perPage is not in the expected type
    perPage: 1,
  })

  /** @type {QueryResult<Omit<TypeFeedRead, "created_at" | "updated_at"> & {created_at: Date, updated_at?: Date}>} */
  const feedResults = await tenantDb(fastify.pg, userId).query(feedQuery)
  const feed = feedResults.rows.pop()

  if (!feed) {
    return reply.notFound('feed not found')
  }

  const transport = fastify.config.TRANSPORT
  const host = fastify.config.HOST

  return {
    data: {
      ...getFeedWithDefaults({ feed, transport, host }),
      feed_url: getFeedUrl({
        transport,
        host,
        userId,
        token: feed.token,
        feedId: feed.id,
      }),
    },
  }
}
