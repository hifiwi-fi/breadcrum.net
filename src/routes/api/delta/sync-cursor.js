import { createHmac, timingSafeEqual } from 'node:crypto'
import SQL from '@nearform/sql'

/**
 * @import { QueryResult } from 'pg'
 * @import { PgClient } from '#resources/types/pg-client.js'
 * @typedef {{ id: string, secret: Buffer }} CursorKey
 * @typedef {{ ownerId: string, generation: number }} CursorOwner
 * @typedef {{ kind: 'bootstrap', after: string, start: string } | { kind: 'changes', after: string, bound: string | null }} Cursor
 * @typedef {{ statusCode: 400 | 410, code: 'invalid_sync_cursor' | 'sync_reset_required', message: string }} CursorError
 * @typedef {{ ok: true, cursor: Cursor } | { ok: false, error: CursorError }} ReadCursorResult
 */

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const revision = /^(0|[1-9][0-9]{0,18})$/
const maxRevision = 9223372036854775807n

/**
 * Build a handled cursor error payload for HTTP `400` or `410` responses.
 *
 * @param {400 | 410} statusCode
 * @returns {CursorError}
 */
export function cursorError (statusCode) {
  if (statusCode === 410) {
    return {
      statusCode: 410,
      code: 'sync_reset_required',
      message: 'Start a fresh sync from bootstrap.',
    }
  }
  return {
    statusCode: 400,
    code: 'invalid_sync_cursor',
    message: 'Invalid sync cursor or page token.',
  }
}

/** @param {CursorKey} key @param {CursorOwner} owner @param {Cursor} cursor */
export function signCursor (key, owner, cursor) {
  const payload = Buffer.from(JSON.stringify([
    owner.ownerId, owner.generation, cursor.kind, cursor.after,
    cursor.kind === 'bootstrap' ? cursor.start : cursor.bound,
  ])).toString('base64url')
  const unsigned = `v1.${key.id}.${payload}`
  return `${unsigned}.${signature(key, unsigned)}`
}

/**
 * Verify and decode an opaque sync cursor or bootstrap page token.
 *
 * @param {PgClient} client
 * @param {CursorKey} activeKey
 * @param {CursorOwner} owner
 * @param {string} token
 * @returns {Promise<ReadCursorResult>}
 */
export async function readCursor (client, activeKey, owner, token) {
  const [version, id, payload, mac, ...extra] = token.split('.')
  if (version !== 'v1' || !id || !uuid.test(id) || !payload || !/^[\w-]+$/.test(payload) ||
    !mac || !/^[\w-]{43}$/.test(mac) || extra.length) {
    return { ok: false, error: cursorError(400) }
  }
  const key = id === activeKey.id ? activeKey : await getRetiredKey(client, id)
  if (!key || !timingSafeEqual(Buffer.from(mac), Buffer.from(signature(key, `v1.${id}.${payload}`)))) {
    return { ok: false, error: cursorError(400) }
  }

  /** @type {unknown} */
  let decoded
  try {
    decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
  } catch {
    return { ok: false, error: cursorError(400) }
  }
  if (!Array.isArray(decoded) || decoded.length !== 5) {
    return { ok: false, error: cursorError(400) }
  }
  const [ownerId, generation, kind, after, bound] = /** @type {unknown[]} */ (decoded)
  if (ownerId !== owner.ownerId) return { ok: false, error: cursorError(400) }
  if (generation !== owner.generation) return { ok: false, error: cursorError(410) }

  if (kind === 'bootstrap' && typeof after === 'string' && uuid.test(after) && isRevision(bound)) {
    return { ok: true, cursor: { kind, after, start: bound } }
  }
  if (kind === 'changes' && isRevision(after) &&
    (bound === null || (isRevision(bound) && BigInt(after) <= BigInt(bound)))) {
    return { ok: true, cursor: { kind, after, bound } }
  }
  return { ok: false, error: cursorError(400) }
}

/** @param {unknown} value @returns {value is string} */
function isRevision (value) {
  return typeof value === 'string' && revision.test(value) && BigInt(value) <= maxRevision
}

/** @param {CursorKey} key @param {string} unsigned */
function signature (key, unsigned) {
  return createHmac('sha256', key.secret).update(unsigned).digest('base64url')
}

/** @param {PgClient} client @param {string} id */
async function getRetiredKey (client, id) {
  /** @type {QueryResult<CursorKey>} */
  const result = await client.query(SQL`select id, secret from sync_cursor_keys where id = ${id}`)
  return result.rows[0]
}
