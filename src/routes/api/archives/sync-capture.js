import SQL from '@nearform/sql'
import { createArchive } from '#resources/archives/archive-query-create.js'

/**
 * @import { FastifyInstance, FastifyRequest } from 'fastify'
 * @import { PoolClient, QueryResult } from 'pg'
 * @import { ArchiveSyncReceipt } from './schemas/schema-archive-sync-receipt.js'
 */

/**
 * Create a server-extracted archive snapshot for a bookmark and enqueue its pg-boss resolution job
 * inside the caller's transaction, returning a sync receipt.
 *
 * @param {object} params
 * @param {PoolClient} params.client
 * @param {FastifyInstance} params.fastify
 * @param {FastifyRequest} params.request
 * @param {string} params.bookmarkId
 * @param {string} params.operationId
 * @param {string | undefined} params.archiveURL - Pre-normalized explicit archive URL, or `undefined` to capture the bookmark's own URL.
 * @returns {Promise<ArchiveSyncReceipt>}
 */
export async function syncArchiveCapture ({
  client,
  fastify,
  request,
  bookmarkId,
  operationId,
  archiveURL,
}) {
  const ownerId = request.user.id
  /** @type {QueryResult<{url: string, title: string | null}>} */
  const result = await client.query(SQL`
    select url, title from bookmarks
    where id = ${bookmarkId} and owner_id = ${ownerId}
    for key share
  `)
  const bookmark = result.rows[0]
  if (!bookmark) {
    return { operation_id: operationId, bookmark_id: bookmarkId, archive_id: null, outcome: 'bookmark_missing' }
  }

  const url = archiveURL ?? bookmark.url

  const archive = await createArchive({
    client,
    userId: ownerId,
    bookmarkId,
    bookmarkTitle: bookmark.title ?? bookmark.url,
    extractionMethod: 'server',
    url,
  })
  const job = await fastify.pgboss.queues.resolveArchiveQ.send({
    data: { url: archive.url, userId: ownerId, archiveId: archive.id, parentRequestId: request.id },
    options: { db: { executeSql: (sql, values) => client.query(sql, values) } },
  })
  if (!job) throw fastify.httpErrors.serviceUnavailable('Could not enqueue archive capture.')
  return { operation_id: operationId, bookmark_id: bookmarkId, archive_id: archive.id, outcome: 'archive_created' }
}
