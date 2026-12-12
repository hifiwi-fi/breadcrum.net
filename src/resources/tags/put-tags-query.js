import SQL from '@nearform/sql'

/**
 * @import { FastifyInstance } from 'fastify'
 * @import { PgClient } from '../types/pg-client.js'
 * @import { QueryResult } from 'pg'
 */

/**
 * Put tags on a bookmark query
 *
 * @function putTagsQuery
 * @exports
 * @param {Object} params - Parameters to shape the query.
 * @param {FastifyInstance} params.fastify - Fastify instance, used for logging and other utilities.
 * @param {PgClient?} [params.pg] - PostgreSQL connection or transaction client for executing the query.
 * @param {string} params.userId - UserID of the owner
 * @param {string} params.bookmarkId - The Bookmark ID to add tags to
 * @param {Array<string>} params.tags- List of tags to associate with the bookmark.
 */
export async function putTagsQuery ({
  fastify,
  pg,
  userId,
  bookmarkId,
  tags,
}) {
  pg = pg ?? /** @type {FastifyInstance & { pg: PgClient }} */ (fastify).pg

  if (!pg) throw new Error('A postgres client is required')
  if (tags.length === 0) return

  const createTags = SQL`
    insert into tags (name, owner_id)
    select distinct on (tag::citext) tag::citext, ${userId}::uuid
    from unnest(${tags}::text[]) with ordinality as input(tag, position)
    order by tag::citext, position
    on conflict (name, owner_id)
    do update
    set name = excluded.name
    returning id, name, created_at, updated_at;`

  /** @type {QueryResult<{ id: string, name: string, created_at: Date, updated_at: Date }>} */
  const tagsResults = await pg.query(createTags)

  const applyTags = SQL`
    insert into bookmarks_tags (bookmark_id, tag_id)
    values
    ${SQL.glue(
      tagsResults.rows.map(tag => SQL`(${bookmarkId},${tag.id})`),
      ' , '
    )}
    on conflict (bookmark_id, tag_id) do nothing;`

  await pg.query(applyTags)

  // @ts-expect-error TODO: Fix this ignore
  if (fastify?.prom?.tagAppliedCounter?.inc) {
    // @ts-expect-error TODO: Fix this ignore
    fastify?.prom?.tagAppliedCounter?.inc?.(tagsResults.rows.length)
  }
}
