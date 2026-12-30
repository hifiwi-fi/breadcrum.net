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
 * @param {Array<string>} params.tags - List of tags to associate with the bookmark.
 * @param {boolean} [params.preserveExistingCasing=false] - Reuse existing tags without updating their names.
 */
export async function putTagsQuery ({
  fastify,
  pg,
  userId,
  bookmarkId,
  tags,
  preserveExistingCasing = false,
}) {
  pg = pg ?? /** @type {FastifyInstance & { pg: PgClient }} */ (fastify).pg

  if (!pg) throw new Error('A postgres client is required')
  if (tags.length === 0) return

  const createTags = SQL`
    insert into tags (name, owner_id)
    select distinct on (tag::citext) tag::citext, ${userId}::uuid
    from unnest(${tags}::text[]) with ordinality as input(tag, position)
    order by tag::citext, position
    on conflict (name, owner_id) ${preserveExistingCasing ? SQL`do nothing` : SQL`do update set name = excluded.name`}
    returning id;`

  /** @type {QueryResult<{ id: string | null }>} */
  const inserted = await pg.query(createTags)
  // A fresh statement sees tags committed by concurrent inserts that won the conflict.
  /** @type {QueryResult<{ id: string | null }>} */
  const tagsResults = preserveExistingCasing
    ? await pg.query(SQL`
        select (select id from tags where owner_id = ${userId} and name = input.name for key share) as id
        from (select distinct unnest(${tags}::text[])::citext as name) as input
        order by input.name
      `)
    : inserted
  if (tagsResults.rows.some(tag => tag.id === null)) throw new Error('A tag disappeared while applying bookmark tags')

  const applyTags = SQL`
    insert into bookmarks_tags (bookmark_id, tag_id, owner_id)
    values
    ${SQL.glue(
      tagsResults.rows.map(tag => SQL`(${bookmarkId}, ${tag.id}, ${userId})`),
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
