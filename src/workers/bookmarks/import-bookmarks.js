import SQL from '@nearform/sql'
import { createBookmark } from '#routes/api/bookmarks/put-bookmark-query.js'
import { putTagsQuery } from '#resources/tags/put-tags-query.js'
import { MAX_IMPORT_ERRORS } from '#resources/bookmarks/import/import-limits.js'
import { importBookmarksQName, importBookmarksFailedQName } from '#resources/bookmarks/import/import-bookmarks-queue.js'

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
        ${failImportSet('Bookmark import could not finish after retrying')}
        where id = ${importId} and owner_id = ${userId} and status in ('queued', 'processing')
      `)
      if (failed.rowCount) {
        fastify.otel.bookmarkImportFailedCounter.add(1)
        fastify.log.warn({ importId, parentRequestId }, 'Bookmark import exhausted its attempts')
      }
    }
  }
}

/** @param {string} reason */
function failImportSet (reason) {
  return SQL`
    set status = 'failed', completed_at = now(), payload = null,
        errors = case when jsonb_array_length(errors) < ${MAX_IMPORT_ERRORS}
          then errors || jsonb_build_array(jsonb_build_object(
            'index', coalesce((payload -> (processed_count - total_count + jsonb_array_length(payload)) ->> 'index')::integer, 0),
            'href', null,
            'reason', ${reason}::text
          )) else errors end
  `
}

/** @param {{ fastify: FastifyInstance }} params @returns {WorkHandler<Record<string, never>, void>} */
export function makeReconcileBookmarkImportsP ({ fastify }) {
  return async function reconcileBookmarkImportsP (jobs) {
    for (const { signal } of jobs) {
      const batchSize = 100
      while (true) {
        signal.throwIfAborted()
        // Read both queues in one snapshot: pg-boss moves failures to the dead-letter
        // queue atomically. Match payloads to also cover old jobs and dead-letter copies.
        // Allow an attempt's worth of time after the last progress update, and skip
        // staging rows locked by workers or another reconciler.
        const { rowCount } = await fastify.pg.query(SQL`
          with orphaned as (
            select i.id, i.owner_id
            from bookmark_imports i
            where i.status in ('queued', 'processing')
              and i.updated_at < now() - interval '15 minutes'
              and not exists (
                select 1 from pgboss_v11.job j
                where j.name in (${importBookmarksQName}, ${importBookmarksFailedQName})
                  and j.state in ('created', 'retry', 'active')
                  and j.data ->> 'importId' = i.id::text
                  and j.data ->> 'userId' = i.owner_id::text
              )
            order by i.updated_at, i.id
            fetch first ${batchSize} rows only
            for update of i skip locked
          )
          update bookmark_imports i
          ${failImportSet('Bookmark import could not finish because its queue job is no longer available')}
          from orphaned
          where i.id = orphaned.id and i.owner_id = orphaned.owner_id
        `)
        if (rowCount) {
          fastify.otel.bookmarkImportFailedCounter.add(rowCount)
          fastify.log.warn({ count: rowCount }, 'Reconciled stranded bookmark imports')
        }
        if (rowCount !== batchSize) break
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
    let bookmarkId = existingIds.get(bookmark.url)
    if (bookmarkId && mode === 'skip') {
      skipped++
      continue
    }

    const exists = bookmarkId !== undefined
    await pg.query('savepoint import_bookmark')
    try {
      if (bookmarkId) {
        if (mode === 'update') {
          await pg.query(SQL`
            update bookmarks
            set title = ${bookmark.title ?? bookmark.url}, note = ${bookmark.note},
                toread = ${bookmark.toread},
                sensitive = sensitive or ${Boolean(chunk.options.private_as_sensitive && bookmark.sensitive)},
                original_url = coalesce(${bookmark.original_url}, original_url)
            where id = ${bookmarkId} and owner_id = ${userId}
          `)
        }
      } else {
        const createdBookmark = await createBookmark({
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
          meta: false,
        })
        bookmarkId = createdBookmark.id
      }
      await putTagsQuery({ fastify, pg, userId, bookmarkId, tags: bookmark.tags, preserveExistingCasing: true })
      if (exists) updated++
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
