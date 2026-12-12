/**
 * @import { FastifyInstance } from 'fastify'
 * @import { PgClient } from '../types/pg-client.js'
 */
import SQL from '@nearform/sql'

/**
 * Acquires the per-user transaction advisory lock (namespace 1).
 * @param {PgClient} client
 * @param {string} userId
 * @returns {Promise<void>}
 */
export async function acquireUserBillingLock (client, userId) {
  await client.query(SQL`select pg_advisory_xact_lock(1, hashtext(${userId}))`)
}

/**
 * Acquires the per-customer transaction advisory lock (namespace 3).
 * @param {PgClient} client
 * @param {string} customerId
 * @returns {Promise<void>}
 */
export async function acquireCustomerBillingLock (client, customerId) {
  await client.query(SQL`select pg_advisory_xact_lock(3, hashtext(${customerId}))`)
}

/**
 * Runs a billing operation while holding a per-user transaction advisory lock.
 * @template Result
 * @param {{ pg: FastifyInstance['pg'], userId: string, operation: (client: PgClient) => Promise<Result> }} params
 * @returns {Promise<Result>}
 */
export async function withUserBillingLock ({ pg, userId, operation }) {
  return pg.transact(async client => {
    await acquireUserBillingLock(client, userId)
    return operation(client)
  })
}
