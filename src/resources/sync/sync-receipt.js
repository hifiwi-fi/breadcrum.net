import SQL from '@nearform/sql'

/**
 * @import { QueryResult } from 'pg'
 * @import { FastifyInstance } from 'fastify'
 * @import { PgClient } from '#resources/types/pg-client.js'
 * @import { JSONSchema } from 'json-schema-to-ts'
 */

export const syncReceiptHeaders = /** @type {const} @satisfies {JSONSchema} */ ({
  type: 'object',
  properties: {
    'idempotency-key': {
      type: 'string',
      format: 'uuid',
      description: '**Alpha (unstable).** Opt in to a retained sync receipt. Retry with the same operation UUID and request.',
    },
  },
})

/**
 * Look up a retained receipt before doing external work. A miss is not authoritative;
 * use withSyncReceipt to recheck under lock before applying the write.
 *
 * @template {object} T
 * @param {PgClient} pg
 * @param {FastifyInstance['httpErrors']} errors
 * @param {string} ownerId
 * @param {string} operationId
 * @param {unknown} intent
 * @returns {Promise<T | undefined>}
 */
export async function findSyncReceipt (pg, errors, ownerId, operationId, intent) {
  // Check account eligibility and the receipt in the same snapshot, without row or advisory locks.
  /** @type {QueryResult<{ matches: boolean | null, receipt: T | null }>} */
  const prior = await pg.query(SQL`
    select request_hash = sha256(convert_to(${JSON.stringify(intent)}::jsonb::text, 'utf8')) as matches, receipt
    from users
    left join sync_mutation_receipts on owner_id = users.id and operation_id = ${operationId.toLowerCase()}
    where users.id = ${ownerId} and not users.disabled
  `)
  const existing = prior.rows[0]
  if (!existing) throw errors.forbidden('Account is unavailable for sync.')
  if (existing.matches === false) throw errors.conflict('This operation ID already belongs to a different intent.')
  return existing.receipt ?? undefined
}

/**
 * Run a keyed sync write inside the caller's transaction with lifetime-bounded idempotency.
 * Replays the stored receipt if `(ownerId, operationId)` already succeeded with the same `intent`,
 * or fails with `409 Conflict` if the same key is reused for a different `intent`.
 *
 * @template {object} T
 * @param {PgClient} client - Active PostgreSQL transaction client.
 * @param {FastifyInstance['httpErrors']} errors - Fastify HTTP error constructors.
 * @param {string} ownerId - Authenticated account UUID.
 * @param {string} operationId - Client-supplied `Idempotency-Key` UUID.
 * @param {unknown} intent - Canonical JSON-serializable descriptor of the write (operation kind, target ID, body, query) hashed in Postgres via `jsonb` to detect conflicting reuse of `operationId`.
 * @param {(id: string) => Promise<T>} apply - Callback that executes the domain write and returns the receipt to persist.
 */
export async function withSyncReceipt (client, errors, ownerId, operationId, intent, apply) {
  const id = operationId.toLowerCase()
  // Postgres jsonb canonicalizes object key order while preserving array order.
  const intentJSON = JSON.stringify(intent)

  // Acquire the account FK lock before the domain locks taken by the mutation.
  const owner = await client.query(SQL`select id from users where id = ${ownerId} and not disabled for key share`)
  if (owner.rowCount === 0) throw errors.forbidden('Account is unavailable for sync.')

  // Serialize the first attempt and its retries without creating a placeholder receipt.
  await client.query(SQL`
    select pg_advisory_xact_lock(hashtextextended(
      'breadcrum:sync-mutation:' || ${ownerId}::uuid::text || ':' || ${id}::uuid::text, 0
    ))
  `)
  /** @type {T | undefined} */
  const existing = await findSyncReceipt(client, errors, ownerId, id, intent)
  if (existing) return existing

  const receipt = await apply(id)
  await client.query(SQL`
    insert into sync_mutation_receipts (owner_id, operation_id, request_hash, receipt)
    values (${ownerId}, ${id}, sha256(convert_to(${intentJSON}::jsonb::text, 'utf8')), ${receipt})
  `)
  return receipt
}
