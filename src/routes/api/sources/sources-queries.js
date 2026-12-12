import SQL from '@nearform/sql'

/**
 * @import { PoolClient, QueryResult } from 'pg'
 * @import { PgClient } from '#resources/types/pg-client.js'
 * @import { TypeSourceCandidate } from './schemas/schema-source-discovery.js'
 * @import { TypeSourceConflict } from './schemas/schema-source-write.js'
 * @import { TypeSourceRead } from './schemas/schema-source-read.js'
 * @typedef {'baseline_completed_at' | 'last_polled_at' | 'last_success_at' | 'quarantined_until'} NullableDates
 * @typedef {Omit<TypeSourceRead, NullableDates | 'next_poll_at'> & Record<NullableDates, Date | null> & { next_poll_at: Date }} SourceRow
 * @typedef {{ source: SourceRow } | { conflict: TypeSourceConflict['code'] } | { forbidden: true }} FollowResult
 */

const sourceProjection = SQL`
  f.id, f.source_id, f.enabled, f.baseline_completed_at,
  s.feed_url, s.site_url, s.title, s.format,
  s.last_polled_at, s.last_success_at,
  greatest(s.next_poll_at, s.quarantined_until) as next_poll_at,
  s.last_error, s.last_warning, s.quarantined_until, s.disabled
`

/** @param {PgClient} pg @param {string} ownerId */
export async function listSources (pg, ownerId) {
  /** @type {QueryResult<SourceRow>} */
  const result = await pg.query(SQL`
    select ${sourceProjection}
    from source_follows f join sources s on s.id = f.source_id
    where f.owner_id = ${ownerId}
    order by f.created_at desc, f.id desc
  `)
  return result.rows
}

/** @param {PgClient} pg @param {string} ownerId @param {string} id */
export async function getSource (pg, ownerId, id) {
  /** @type {QueryResult<SourceRow>} */
  const result = await pg.query(SQL`
    select ${sourceProjection}
    from source_follows f join sources s on s.id = f.source_id
    where f.owner_id = ${ownerId} and f.id = ${id}
  `)
  return result.rows[0]
}

/**
 * Must be called inside a transaction, after network validation.
 * @param {PoolClient} pg
 * @param {string} ownerId
 * @param {TypeSourceCandidate} candidate
 * @param {number} limit
 * @returns {Promise<FollowResult>}
 */
export async function followSource (pg, ownerId, candidate, limit) {
  // Serialize limit checks and inserts for this owner, including when they have no follows yet.
  const owner = await pg.query(SQL`
    select id from users where id = ${ownerId} and not disabled for update
  `)
  if (!owner.rowCount) return { forbidden: true }

  /** @type {QueryResult<{count: number, already_followed: boolean}>} */
  const usage = await pg.query(SQL`
    select count(*)::int as count, coalesce(bool_or(s.feed_url = ${candidate.feed_url}), false) as already_followed
    from source_follows f join sources s on s.id = f.source_id
    where f.owner_id = ${ownerId}
  `)
  const row = usage.rows[0]
  if (!row) throw new Error('Unable to count source follows')
  if (row.already_followed) return { conflict: 'SOURCE_ALREADY_FOLLOWED' }
  if (row.count >= limit) return { conflict: 'SOURCE_LIMIT_REACHED' }

  // Lock the shared source on conflict so orphan cleanup cannot remove it before the follow is inserted.
  /** @type {QueryResult<{id: string}>} */
  const shared = await pg.query(SQL`
    insert into sources (feed_url, site_url, title, description, format)
    values (${candidate.feed_url}, ${candidate.site_url}, ${candidate.title}, ${candidate.description}, ${candidate.format})
    on conflict (feed_url) do update set orphaned_at = null
    returning id
  `)
  const source = shared.rows[0]
  if (!source) throw new Error('Unable to resolve shared source')

  /** @type {QueryResult<SourceRow>} */
  const inserted = await pg.query(SQL`
    with followed as (
      insert into source_follows (owner_id, source_id) values (${ownerId}, ${source.id})
      on conflict (owner_id, source_id) do nothing
      returning id, source_id, enabled, baseline_completed_at
    )
    select ${sourceProjection}
    from followed f join sources s on s.id = f.source_id
  `)
  const follow = inserted.rows[0]
  return follow ? { source: follow } : { conflict: 'SOURCE_ALREADY_FOLLOWED' }
}

/** @param {PgClient} pg @param {string} ownerId @param {string} id @param {boolean} enabled */
export async function setSourceEnabled (pg, ownerId, id, enabled) {
  /** @type {QueryResult<SourceRow>} */
  const result = await pg.query(SQL`
    with updated as (
      update source_follows
      set enabled = ${enabled},
          baseline_completed_at = case when not enabled and ${enabled} then null else baseline_completed_at end
      where owner_id = ${ownerId} and id = ${id}
      returning id, source_id, enabled, baseline_completed_at
    )
    select ${sourceProjection}
    from updated f join sources s on s.id = f.source_id
  `)
  return result.rows[0]
}

/** @param {PgClient} pg @param {string} ownerId @param {string} id */
export async function unfollowSource (pg, ownerId, id) {
  const result = await pg.query(SQL`
    delete from source_follows where owner_id = ${ownerId} and id = ${id}
  `)
  return result.rowCount === 1
}
