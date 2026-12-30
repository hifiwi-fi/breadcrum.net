import SQL from '@nearform/sql'

/**
 * @import { PoolClient, QueryResult } from 'pg'
 * @import { ExportV1, ExportCollection } from '#resources/export/schemas/export-v1.schema.js'
 */

/**
 * @param {string} userId
 * @param {boolean} includeSensitive
 */
function projections (userId, includeSensitive) {
  const bookmarks = SQL`b.owner_id = ${userId} and (${includeSensitive} or not b.sensitive)`
  const feeds = SQL`f.owner_id = ${userId}`
  const tags = SQL`t.owner_id = ${userId} and (${includeSensitive} or exists (
    select 1 from bookmarks_tags bt join bookmarks b on b.id = bt.bookmark_id
    where bt.tag_id = t.id and ${bookmarks}
  ))`
  const archives = SQL`from archives a join bookmarks b on b.id = a.bookmark_id
    where a.owner_id = ${userId} and ${bookmarks}`
  const episodes = SQL`from episodes e join bookmarks b on b.id = e.bookmark_id
    join podcast_feeds f on f.id = e.podcast_feed_id
    where e.owner_id = ${userId} and ${bookmarks} and ${feeds}`
  return { bookmarks, feeds, tags, archives, episodes }
}

/** @param {PoolClient} client @param {string} userId */
export async function readAccount (client, userId) {
  /** @type {QueryResult<{ record: ExportV1['account'] }>} */
  const { rows } = await client.query(SQL`
    select row_to_json(record) as record from (
      select u.id, u.username, u.email, u.email_confirmed, u.newsletter_subscription,
        f.id as default_podcast_feed_id, u.created_at, u.updated_at
      from users u left join podcast_feeds f on f.id = u.default_podcast_feed_id and f.owner_id = u.id
      where u.id = ${userId}
    ) record
  `)
  return rows[0]?.record
}

/**
 * @param {PoolClient} client
 * @param {string} userId
 * @param {boolean} includeSensitive
 * @param {boolean} estimateBytes
 */
export async function readSummary (client, userId, includeSensitive, estimateBytes) {
  const p = projections(userId, includeSensitive)
  const bytes = estimateBytes
    ? SQL`, coalesce(sum(coalesce(octet_length(a.html_content), 0)::bigint + coalesce(octet_length(a.text_content), 0)), 0) as archive_content_bytes`
    : SQL`, 0::bigint as archive_content_bytes`
  /** @type {QueryResult<{ counts: ExportV1['counts'], archive_content_bytes: string }>} */
  const { rows } = await client.query(SQL`
    select json_build_object(
      'tags', (select count(*) from tags t where ${p.tags}),
      'podcast_feeds', (select count(*) from podcast_feeds f where ${p.feeds}),
      'bookmarks', (select count(*) from bookmarks b where ${p.bookmarks}),
      'archives', archive_stats.count,
      'episodes', (select count(*) ${p.episodes})
    ) as counts, archive_stats.archive_content_bytes
    from (select count(*) ${bytes} ${p.archives}) archive_stats
  `)
  const row = rows[0]
  if (!row) throw new Error('Missing export summary')
  return { counts: row.counts, archive_content_bytes: Number(row.archive_content_bytes) }
}

/**
 * Each cursor is consumed and closed before opening the next one in the same snapshot.
 * @template {ExportCollection} K
 * @param {PoolClient} client
 * @param {K} collection
 * @param {ReturnType<typeof SQL>} query
 * @param {AbortSignal} signal
 */
async function * readRows (client, collection, query, signal) {
  signal.throwIfAborted()
  await client.query(SQL`declare export_rows no scroll cursor for ${query}`)
  // Heavy content is fetched one row at a time, not one batch of article bodies.
  const fetch = collection === 'archives' || collection === 'episodes'
    ? 'fetch forward 1 from export_rows'
    : 'fetch forward 100 from export_rows'
  while (true) {
    signal.throwIfAborted()
    /** @type {QueryResult<{ record: ExportV1[K][number] }>} */
    const { rows } = await client.query(fetch)
    if (!rows.length) break
    for (const { record } of rows) {
      signal.throwIfAborted()
      yield record
    }
  }
  signal.throwIfAborted()
  await client.query('close export_rows')
}

/**
 * @param {PoolClient} client
 * @param {string} userId
 * @param {boolean} includeSensitive
 * @param {boolean} includeArchiveContent
 * @param {AbortSignal} signal
 */
export function readCollections (client, userId, includeSensitive, includeArchiveContent, signal) {
  const p = projections(userId, includeSensitive)
  const bodies = includeArchiveContent ? SQL`, a.html_content, a.text_content` : SQL``
  // Stored diagnostics can contain stack traces and internal request details.
  const bookmarkError = SQL`case when b.error <> '' then 'Processing failed' else b.error end as error`
  const archiveError = SQL`case when a.error <> '' then 'Processing failed' else a.error end as error`
  const episodeError = SQL`case when e.error <> '' then 'Processing failed' else e.error end as error`
  // Keep exact values if a PostgreSQL bigint cannot be represented safely as a JS number.
  const length = SQL`case when a.length between -9007199254740991 and 9007199254740991 then to_json(a.length) else to_json(a.length::text) end`
  const size = SQL`case when e.size_in_bytes between -9007199254740991 and 9007199254740991 then to_json(e.size_in_bytes) else to_json(e.size_in_bytes::text) end`
  const duration = SQL`case when e.duration_in_seconds between -9007199254740991 and 9007199254740991 then to_json(e.duration_in_seconds) else to_json(e.duration_in_seconds::text) end`

  return {
    tags: readRows(client, 'tags', SQL`select row_to_json(record) as record from (
      select t.id, t.name, t.created_at, t.updated_at from tags t where ${p.tags} order by t.name, t.id
    ) record`, signal),
    podcast_feeds: readRows(client, 'podcast_feeds', SQL`select row_to_json(record) as record from (
      select f.id, f.title, f.description, f.image_url, f.explicit, f.created_at, f.updated_at,
        coalesce(f.id = u.default_podcast_feed_id, false) as default_feed
      from podcast_feeds f join users u on u.id = f.owner_id where ${p.feeds} order by f.created_at, f.id
    ) record`, signal),
    bookmarks: readRows(client, 'bookmarks', SQL`select row_to_json(record) as record from (
      select b.id, b.url, b.original_url, b.title, b.note, b.summary, b.starred, b.toread, b.sensitive,
        b.archive_urls, b.done, ${bookmarkError}, b.created_at, b.updated_at,
        array(select t.name from bookmarks_tags bt join tags t on t.id = bt.tag_id
          where bt.bookmark_id = b.id and t.owner_id = ${userId} order by t.name, t.id) as tags
      from bookmarks b where ${p.bookmarks} order by b.created_at, b.id
    ) record`, signal),
    archives: readRows(client, 'archives', SQL`select row_to_json(record) as record from (
      select a.id, a.bookmark_id, a.url, a.title, a.site_name, a.excerpt, a.byline,
        a.direction, a.language, a.published_time, ${length} as length, a.extraction_method,
        a.done, a.ready, ${archiveError}, a.created_at, a.updated_at ${bodies}
      ${p.archives} order by a.created_at, a.id
    ) record`, signal),
    episodes: readRows(client, 'episodes', SQL`select row_to_json(record) as record from (
      select e.id, e.bookmark_id, e.podcast_feed_id, e.url, e.title, e.type, e.medium,
        ${size} as size_in_bytes, ${duration} as duration_in_seconds, e.mime_type, e.explicit,
        e.author_name, e.author_url, e.filename, e.ext, e.src_type, e.thumbnail, e.oembed,
        e.published_time, e.text_content, e.done, e.ready, ${episodeError}, e.created_at, e.updated_at
      ${p.episodes} order by e.created_at, e.id
    ) record`, signal),
  }
}
