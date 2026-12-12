import SQL from '@nearform/sql'

/** @import { FastifyInstance } from 'fastify' */
/** @import { QueryResult } from 'pg' */

/**
 * @param {Pick<FastifyInstance, 'pg' | 'log'> & {
 *   config: { SOURCE_POLL_BATCH_SIZE: number },
 *   pollSourceQ: { send: (job: { sourceId: string, leaseToken: string }) => Promise<unknown> }
 * }} fastify
 */
export async function dispatchSourcePolls (fastify) {
  /** @type {QueryResult<{ sourceId: string, leaseToken: string }>} */
  const claimed = await fastify.pg.query(SQL`
    with due as (
      select s.id from sources s
      where not s.disabled and s.next_poll_at <= now()
        and (s.quarantined_until is null or s.quarantined_until <= now())
        and not exists (select 1 from source_poll_fanout j where j.source_id = s.id)
        and exists (select 1 from source_follows f where f.source_id = s.id and f.enabled)
      order by s.next_poll_at, s.id
      fetch first ${fastify.config.SOURCE_POLL_BATCH_SIZE} rows only
      for update of s skip locked
    )
    update sources s set next_poll_at = now() + interval '5 minutes', dispatch_token = gen_random_uuid()
    from due where s.id = due.id
    returning s.id as "sourceId", s.dispatch_token as "leaseToken"
  `)
  let errors = 0
  for (const { sourceId, leaseToken } of claimed.rows) {
    try {
      await fastify.pollSourceQ.send({ sourceId, leaseToken })
    } catch {
      // The queue may have accepted the job before the error. Let the lease expire rather than revoking it.
      errors++
      fastify.log.warn({ sourceId }, 'Unable to enqueue source poll')
    }
  }
  const result = { claimed: claimed.rows.length, errors }
  fastify.log.debug(result, 'Dispatched source polls')
  return result
}
