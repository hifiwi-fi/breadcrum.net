import SQL from '@nearform/sql'
import { putTagsQuery } from '#resources/tags/put-tags-query.js'

/**
 * @import { FastifyInstance } from 'fastify'
 * @import { PoolClient, QueryResult } from 'pg'
 * @import { TypeBookmarkRead } from './schemas/schema-bookmark-read.js'
 */

/**
 * @typedef {Pick<TypeBookmarkRead, 'id' | 'url'> & { title: string, summary: string | null }} CreatedBookmark
 */

/**
 * Create a bookmark and apply tags to it. Returns a simple bookmark object.
 *
 * @function createBookmark
 * @exports
 * @param {Object} params - Parameters to shape the query.
 * @param {FastifyInstance} params.fastify - Fastify instance, used for logging and other utilities.
 * @param {PoolClient} params.pg - PostgreSQL connection or transaction client for executing the query.
 * @param {string} params.url - URL of the bookmark to be created.
 * @param {string | undefined} [params.title] - Title of the bookmark, defaults to the URL if not provided.
 * @param {string | undefined} [params.note] - Optional note associated with the bookmark.
 * @param {boolean | undefined} [params.toread=false] - Flag indicating if the bookmark is marked to read later.
 * @param {boolean | undefined} [params.sensitive=false] - Flag indicating if the bookmark is marked as sensitive.
 * @param {boolean | undefined} [params.starred=false] - Flag indicating if the bookmark is starred.
 * @param {Array<string>} [params.archiveUrls=[]] - List of archived URLs, defaults to an empty array.
 * @param {string | undefined} [params.summary] - Optional summary of the bookmark.
 * @param {string} params.userId - UUID of the user creating the bookmark (must be provided).
 * @param {string | null | undefined} [params.originalUrl] - The originally submitted URL prior to normalization, if it differs
 * @param {boolean | undefined} [params.meta=false] - Metadata flag for the bookmark, defaults to false.
 * @param {Array<string> | undefined} [params.tags] - List of tags to associate with the bookmark.
 * @param {boolean | undefined} [params.keepExisting=false] - Return no row if a concurrent create won the URL.
 * @throws {Error} Throws an error if userId is not provided.
 * @returns {Promise<CreatedBookmark | undefined>} The created bookmark, if inserted.
 */
export async function createBookmark ({
  fastify,
  pg,
  url,
  title,
  note,
  toread,
  sensitive,
  starred,
  archiveUrls = [],
  summary,
  userId,
  originalUrl,
  meta,
  tags,
  keepExisting = false,
}) {
  const createBookmarkQuery = SQL`
    insert into bookmarks (
      url,
      title,
      note,
      toread,
      sensitive,
      starred,
      archive_urls,
      summary,
      owner_id,
      original_url,
      done
    )
    select
      ${url} as url,
      ${title ?? url ?? null} as title,
      ${note ?? null} as note,
      ${toread ?? false} as toread,
      ${sensitive ?? false} as sensitive,
      ${starred ?? false} as starred,
      ${archiveUrls.length > 0 ? archiveUrls : SQL`'{}'`} as archive_urls,
      ${summary ?? null} as summary,
      ${userId} as owner_id,
      ${originalUrl ?? null} as original_url,
      ${meta === false} as done
    ${keepExisting ? SQL`on conflict (owner_id, url) do nothing` : SQL``}
    returning
      id,
      url,
      title,
      summary;
  `

  /** @type {QueryResult<CreatedBookmark>} */
  const results = await pg.query(createBookmarkQuery)
  const bookmark = results.rows[0]

  if (bookmark && tags?.length) {
    await putTagsQuery({
      fastify,
      pg,
      userId,
      bookmarkId: bookmark.id,
      tags,
    })
  }

  return bookmark
}
