/**
 * @import { FastifyInstance } from 'fastify'
 * @import { PoolClient } from 'pg'
 * @import { Stripe } from 'stripe'
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { makeSyncSubscriptionP } from './sync-subscription.js'

/**
 * @param {object} [opts]
 * @param {Stripe | null} [opts.stripe]
 * @param {FastifyInstance['pg']} [opts.pg]
 */
function makeMockFastify ({ stripe = null, pg } = {}) {
  /** @type {Array<{ level: string, args: unknown[] }>} */
  const logs = []
  const childLogger = {
    info: (/** @type {unknown[]} */ ...args) => { logs.push({ level: 'info', args }) },
    warn: (/** @type {unknown[]} */ ...args) => { logs.push({ level: 'warn', args }) },
    error: (/** @type {unknown[]} */ ...args) => { logs.push({ level: 'error', args }) },
  }

  const fastify = /** @type {FastifyInstance} */ (/** @type {unknown} */ ({
    log: {
      child: () => childLogger,
    },
    billing: {
      provider: 'stripe',
      stripe,
    },
    config: {
      STRIPE_PRICE_LOOKUP_KEY: 'yearly_paid',
    },
    pg: pg ?? {
      async query () {
        return { rows: [] }
      },
      async transact (/** @type {(client: PoolClient) => Promise<unknown>} */ fn) {
        return fn(/** @type {PoolClient} */ (/** @type {unknown} */ ({
          async query () { return { rows: [] } },
        })))
      },
    },
  }))

  return { fastify, logs }
}

describe('makeSyncSubscriptionP', () => {
  it('syncs each job in the batch and logs completion', async () => {
    /** @type {string[]} */
    const listedCustomers = []
    const stripe = /** @type {Stripe} */ (/** @type {unknown} */ ({
      subscriptions: {
        list (/** @type {{ customer: string }} */ params) {
          listedCustomers.push(params.customer)
          return {
            async * [Symbol.asyncIterator] () {
              yield {
                id: `sub_for_${params.customer}`,
                status: 'active',
                items: {
                  data: [{
                    price: { id: 'price_1', lookup_key: 'yearly_paid' },
                    current_period_start: 1_800_000_000,
                    current_period_end: 1_831_536_000,
                  }],
                },
                latest_invoice: {
                  status: 'paid',
                  status_transitions: { paid_at: 1_800_000_000 },
                },
                default_payment_method: null,
                cancel_at: null,
                cancel_at_period_end: false,
                trial_end: null,
              }
            },
          }
        },
      },
    }))

    const pg = /** @type {FastifyInstance['pg']} */ (/** @type {unknown} */ ({
      async query () {
        return { rows: [{ user_id: 'user-1' }] }
      },
      async transact (/** @type {(client: PoolClient) => Promise<unknown>} */ fn) {
        return fn(/** @type {PoolClient} */ (/** @type {unknown} */ ({
          async query (/** @type {{ strings?: readonly string[] }} */ q) {
            const text = q.strings?.join(' ') ?? ''
            if (text.includes('select user_id')) return { rows: [{ user_id: 'user-1' }] }
            if (text.includes('insert into stripe_subscriptions')) return { rows: [{ subscription_id: 'sub-db-1' }] }
            return { rows: [] }
          },
        })))
      },
    }))

    const { fastify, logs } = makeMockFastify({ stripe, pg })
    const handler = makeSyncSubscriptionP({ fastify })

    await handler([
      /** @type {Parameters<typeof handler>[0][number]} */ ({
        id: 'job-1',
        name: 'sync-subscription',
        data: { customerId: 'cus_1' },
      }),
      /** @type {Parameters<typeof handler>[0][number]} */ ({
        id: 'job-2',
        name: 'sync-subscription',
        data: { customerId: 'cus_2' },
      }),
    ])

    assert.deepEqual(listedCustomers, ['cus_1', 'cus_2'])
    assert.equal(logs.filter(entry => entry.level === 'info').length, 2)
  })

  it('throws when fastify.billing.stripe is not configured', async () => {
    const { fastify } = makeMockFastify({ stripe: null })
    const handler = makeSyncSubscriptionP({ fastify })

    await assert.rejects(
      () => handler([
        /** @type {Parameters<typeof handler>[0][number]} */ ({
          id: 'job-missing-stripe',
          name: 'sync-subscription',
          data: { customerId: 'cus_1' },
        }),
      ]),
      /Billing is not configured/
    )
  })

  it('logs and rethrows errors from subscription sync', async () => {
    const stripe = /** @type {Stripe} */ (/** @type {unknown} */ ({
      subscriptions: {
        list () {
          return {
            async * [Symbol.asyncIterator] () {
              throw new Error('Stripe network failure')
            },
          }
        },
      },
    }))

    const client = {
      async query (/** @type {{ text?: string }} */ q) {
        const sql = typeof q === 'string' ? q : q.text ?? ''
        if (sql.includes('from stripe_customers')) {
          return { rows: [{ user_id: 'user-1' }] }
        }
        return { rows: [] }
      },
    }

    const pg = /** @type {FastifyInstance['pg']} */ (/** @type {unknown} */ ({
      async transact (/** @type {(c: typeof client) => Promise<void>} */ fn) {
        await fn(client)
      },
    }))

    const { fastify, logs } = makeMockFastify({ stripe, pg })
    const handler = makeSyncSubscriptionP({ fastify })

    await assert.rejects(
      () => handler([
        /** @type {Parameters<typeof handler>[0][number]} */ ({
          id: 'job-err',
          name: 'sync-subscription',
          data: { customerId: 'cus_err' },
        }),
      ]),
      /Stripe network failure/
    )

    const errorLogs = logs.filter(entry => entry.level === 'error')
    assert.equal(errorLogs.length, 1)
    assert.equal(errorLogs[0]?.args[1], 'Failed to sync subscription')
  })
})
