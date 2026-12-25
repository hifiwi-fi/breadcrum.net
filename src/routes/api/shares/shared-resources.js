import SQL from '@nearform/sql'
import { tenantDb } from '#lib/tenant-db.js'

/**
 * @import { FastifyInstance } from 'fastify'
 * @import { QueryResult } from 'pg'
 * @typedef {'bookmarks' | 'archives'} ResourceKind
 * @typedef {{id: string, url: string, title: string | null, created_at: Date, updated_at: Date | null}} SharedResource
 * @typedef {SharedResource & {
 *   extraction_method: 'server' | 'client', ready: boolean,
 *   text_content: string | null
 * }} SharedArchive
 */

/**
 * @param {FastifyInstance} fastify
 * @param {string} userId
 * @param {{kind: ResourceKind, resourceId?: string, after?: string, size: number, content?: boolean}} params
 */
export async function readSharedResources (fastify, userId, { kind, resourceId, after, size, content = false }) {
  const db = tenantDb(fastify.pg, userId)
  if (kind === 'archives') {
    /** @type {QueryResult<SharedArchive>} */
    const result = await db.query(SQL`
      select * from breadcrum_sharing.archives(${resourceId ?? null}, ${after ?? null}, ${size}, ${content})
    `)
    return { bookmarks: [], archives: result.rows }
  }
  /** @type {QueryResult<SharedResource>} */
  const result = await db.query(SQL`
    select * from breadcrum_sharing.bookmarks(${resourceId ?? null}, ${after ?? null}, ${size})
  `)
  return { bookmarks: result.rows, archives: [] }
}
