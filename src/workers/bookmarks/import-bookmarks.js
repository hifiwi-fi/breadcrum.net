import SQL from '@nearform/sql'
import { createBookmark } from '#routes/api/bookmarks/put-bookmark-query.js'
import { putTagsQuery } from '#resources/tags/put-tags-query.js'
import { MAX_IMPORT_ERRORS } from '#resources/bookmarks/import/import-limits.js'

/**
 * @import { FastifyInstance } from 'fastify'
 * @import { PoolClient, QueryResult } from 'pg'
 * @import { WorkHandler } from 'pg-boss'
 * @import { ImportBookmarksData } from '#resources/bookmarks/import/import-bookmarks-queue.js'
 * @import { TypeImportItem } from '#resources/bookmarks/import/parse-bookmark-import.js'
 * @import { TypeImportOptions, TypeImportRowError } from '#resources/bookmarks/import/schemas/schema-import-job.js'
 * @typedef {{ items: TypeImportItem[] | null, remaining: number, options: TypeImportOptions, error_slots: number }} ImportChunk
 */

const chunkSize = 50

/** @param {{ fastify: FastifyInstance }} params @returns {WorkHandler<ImportBookmarksData, void>} */
export function makeImportBookmarksP ({ fastify }) {
  return async function importBookmarksP (jobs) {
    for (const { data: { importId, userId, parentRequestId }, signal } of jobs) {
      try {
        signal.throwIfAborted()
        const started = await fastify.pg.query(SQL`
          update bookmark_imports set status = 'processing'
          where id = ${importId} and owner_id = ${userId} and status = 'queued'
        `)
        if (started.rowCount) fastify.otel.bookmarkImportStartedCounter.add(1)

        while (true) {
          signal.throwIfAborted()
          const result = await fastify.pg.transact(pg => processChunk({ fastify, pg, importId, userId, signal }))
          if (!result) break
          const { created, updated, completed } = result
          if (created) fastify.otel.bookmarksImportedCounter.add(created, { outcome: 'created' })
          if (updated) fastify.otel.bookmarksImportedCounter.add(updated, { outcome: 'updated' })
          if (completed) {
            fastify.otel.bookmarkImportCompletedCounter.add(1)
            break
          }
        }
      } catch (err) {
        const code = databaseErrorCode(err)
        fastify.log.warn({ importId, parentRequestId, code }, 'Bookmark import attempt did not finish')
        // PostgreSQL errors can include bookmark URLs or notes in their details.
        throw new Error(code ? `Bookmark import attempt failed (${code})` : 'Bookmark import attempt failed')
      }
    }
  }
}

/** @param {{ fastify: FastifyInstance }} params @returns {WorkHandler<ImportBookmarksData, void>} */
export function makeFailedImportBookmarksP ({ fastify }) {
  return async function failedImportBookmarksP (jobs) {
    for (const { data: { importId, userId, parentRequestId }, signal } of jobs) {
      signal.throwIfAborted()
      const failed = await fastify.pg.query(SQL`
        update bookmark_imports
        set status = 'failed', completed_at = now(), payload = null,
            errors = case when jsonb_array_length(errors) < ${MAX_IMPORT_ERRORS}
              then errors || jsonb_build_array(jsonb_build_object(
                'index', coalesce((payload -> (processed_count - total_count + jsonb_array_length(payload)) ->> 'index')::integer, 0),
                'href', null,
                'reason', 'Bookmark import could not finish after retrying'
              )) else errors end
        where id = ${importId} and owner_id = ${userId} and status in ('queued', 'processing')
      `)
      if (failed.rowCount) {
        fastify.otel.bookmarkImportFailedCounter.add(1)
        fastify.log.warn({ importId, parentRequestId }, 'Bookmark import exhausted its attempts')
      }
    }
  }
}

/** @param {{ fastify: FastifyInstance, pg: PoolClient, importId: string, userId: string, signal: AbortSignal }} params */
async function processChunk ({ fastify, pg, importId, userId, signal }) {
  // Parser-handled rows already count as processed but are not in the payload.
  /** @type {QueryResult<ImportChunk>} */
  const { rows: [chunk] } = await pg.query(SQL`
    select jsonb_path_query_array(payload, '$[$start to $end]',
             jsonb_build_object('start', offset_count, 'end', offset_count + ${chunkSize}::integer - 1)) as items,
           total_count - processed_count as remaining, options,
           ${MAX_IMPORT_ERRORS}::integer - jsonb_array_length(errors) as error_slots
    from bookmark_imports
    cross join lateral (select processed_count - total_count + jsonb_array_length(payload) as offset_count) as cursor
    where id = ${importId} and owner_id = ${userId} and status = 'processing'
    for update of bookmark_imports
  `)
  if (!chunk) return
  signal.throwIfAborted()

  const { items, remaining } = chunk
  if (!items || items.length !== Math.min(chunkSize, remaining)) {
    throw new Error('Staged bookmark import counts do not match the payload')
  }

  /** @type {QueryResult<{ id: string, url: string }>} */
  const existing = await pg.query(SQL`
    select id, url from bookmarks
    where owner_id = ${userId} and url = any(${items.map(({ bookmark }) => bookmark.url)}::text[])
    order by id
    for update
  `)
  const existingIds = new Map(existing.rows.map(({ url, id }) => [url, id]))
  const mode = chunk.options.duplicate_mode ?? 'skip'
  let created = 0
  let skipped = 0
  let updated = 0
  let errorCount = 0
  /** @type {TypeImportRowError[]} */
  const errors = []

  for (const { index, bookmark } of items) {
    signal.throwIfAborted()
    const bookmarkId = existingIds.get(bookmark.url)
    if (bookmarkId && mode === 'skip') {
      skipped++
      continue
    }

    await pg.query('savepoint import_bookmark')
    try {
      if (bookmarkId) {
        if (mode === 'update') {
          await pg.query(SQL`
            update bookmarks
            set title = ${bookmark.title ?? bookmark.url}, note = ${bookmark.note},
                toread = ${bookmark.toread}, starred = ${bookmark.starred}, sensitive = ${bookmark.sensitive},
                original_url = coalesce(${bookmark.original_url}, original_url)
            where id = ${bookmarkId} and owner_id = ${userId}
          `)
        }
        await putTagsQuery({ fastify, pg, userId, bookmarkId, tags: bookmark.tags })
      } else {
        await createBookmark({
          fastify,
          pg,
          userId,
          url: bookmark.url,
          originalUrl: bookmark.original_url,
          title: bookmark.title ?? undefined,
          note: bookmark.note,
          toread: bookmark.toread,
          starred: bookmark.starred,
          sensitive: bookmark.sensitive,
          createdAt: bookmark.created_at ? new Date(bookmark.created_at) : undefined,
          tags: bookmark.tags,
          meta: false,
        })
      }
      if (bookmarkId) updated++
      else created++
    } catch (err) {
      const code = databaseErrorCode(err)
      // Only row data errors are skippable. Infrastructure failures, deadlocks and
      // uniqueness races undo the chunk so pg-boss can retry with a fresh lookup.
      if (!code?.startsWith('22') && code !== '23514' && code !== '54000') throw err
      await pg.query('rollback to savepoint import_bookmark')
      errorCount++
      if (errors.length < chunk.error_slots) {
        errors.push({ index, href: (bookmark.original_url ?? bookmark.url).slice(0, 1024).toWellFormed(), reason: 'Bookmark data could not be saved' })
      }
    }
    await pg.query('release savepoint import_bookmark')
  }

  const completed = items.length === remaining
  signal.throwIfAborted()
  await pg.query(SQL`
    update bookmark_imports
    set processed_count = processed_count + ${items.length},
        created_count = created_count + ${created}, updated_count = updated_count + ${updated},
        skipped_count = skipped_count + ${skipped}, error_count = error_count + ${errorCount},
        errors = errors || ${JSON.stringify(errors)}::jsonb,
        status = case when ${completed}::boolean then 'completed' else status end,
        completed_at = case when ${completed}::boolean then now() else completed_at end,
        payload = case when ${completed}::boolean then null else payload end
    where id = ${importId} and owner_id = ${userId}
  `)
  signal.throwIfAborted()
  return { created, updated, completed }
}

/** @param {unknown} err */
function databaseErrorCode (err) {
  if (err instanceof Error && 'code' in err && typeof err.code === 'string') return err.code
}
