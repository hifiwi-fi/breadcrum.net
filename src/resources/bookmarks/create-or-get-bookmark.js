import SQL from '@nearform/sql'

/** @import { PoolClient, QueryResult } from 'pg' */

export const maxBookmarkTitleLength = 255

/**
 * @param {string | null | undefined} submittedTitle
 * @param {string} fallbackTitle
 */
export function getBookmarkCreateTitle (submittedTitle, fallbackTitle) {
  return Array.from(submittedTitle || fallbackTitle).slice(0, maxBookmarkTitleLength).join('')
}

/** @typedef {{ id: string, url: string, title: string | null }} BookmarkRow */

/**
 * Insert an owner bookmark or return the existing row without modifying it.
 * Pass an already normalized URL when appropriate; this helper only runs SQL.
 * Use a read committed transaction to keep the bookmark stable through related writes.
 *
 * @param {Pick<PoolClient, 'query'>} client
 * @param {object} params
 * @param {string} params.ownerId
 * @param {string} params.url
 * @param {string | null | undefined} [params.title]
 * @param {string | null | undefined} [params.summary]
 * @param {string | undefined} [params.note]
 * @param {boolean | undefined} [params.toread]
 * @param {boolean | undefined} [params.sensitive]
 * @param {string[]} [params.archiveUrls]
 * @param {string | null | undefined} [params.originalUrl]
 * @param {boolean} [params.done=false] Whether metadata resolution is already complete or not requested.
 * @returns {Promise<{ bookmark: BookmarkRow, created: boolean }>}
 */
export async function createOrGetBookmark (client, {
  ownerId,
  url,
  title,
  summary,
  note,
  toread = false,
  sensitive = false,
  archiveUrls = [],
  originalUrl,
  done = false,
}) {
  const find = SQL`
    select id, url, title
    from bookmarks
    where owner_id = ${ownerId} and url = ${url}
    for key share
  `

  for (;;) {
    // Existing bookmarks ignore create-only fields, even if PostgreSQL would reject them.
    /** @type {QueryResult<BookmarkRow>} */
    const existing = await client.query(find)
    const bookmark = existing.rows[0]
    if (bookmark) return { bookmark, created: false }

    /** @type {QueryResult<BookmarkRow>} */
    const inserted = await client.query(SQL`
      insert into bookmarks (
        url, title, note, toread, sensitive, archive_urls, summary, owner_id, original_url, done
      ) values (
        ${url}, ${getBookmarkCreateTitle(title, url)}, ${note ?? null}, ${toread}, ${sensitive},
        ${archiveUrls}, ${summary ?? null}, ${ownerId}, ${originalUrl ?? null}, ${done}
      )
      on conflict (owner_id, url) do nothing
      returning id, url, title
    `)
    const created = inserted.rows[0]
    if (created) return { bookmark: created, created: true }

    // Re-read in a new statement to see the concurrent winner, or retry if it disappeared.
  }
}
