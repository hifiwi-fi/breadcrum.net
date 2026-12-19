import { createHash } from 'node:crypto'
import SQL from '@nearform/sql'
import { parsePublicUrl } from './feed-url.js'

/** @import { PoolClient, QueryResult } from 'pg' */
/** @import { FeedEntry } from './parse-feed.js' */

/** @param {string} kind @param {string} value */
function identityHash (kind, value) {
  return createHash('sha256').update(`v1:${kind}:${Buffer.byteLength(value)}:${value}`).digest('hex')
}

/** @param {URL} url */
function canonicalIdentityUrl (url) {
  // Treat ordinary HTTP/HTTPS spellings as equivalent without rewriting the bookmark URL.
  return url.port ? url.href : url.href.replace(/^http:/, 'https:')
}

/** @param {string} id */
function guidHash (id) {
  let canonical = id
  if (/^https?:\/\//i.test(id)) {
    try {
      canonical = canonicalIdentityUrl(parsePublicUrl(id, { allowFragment: true }))
    } catch {
      // An opaque GUID does not need to be a valid URL.
    }
  }
  return identityHash('guid', canonical)
}

/** @param {FeedEntry} left @param {FeedEntry} right */
function compareEntries (left, right) {
  if (left.url !== right.url) return left.url < right.url ? -1 : 1
  if (left.reported_id === right.reported_id) return 0
  if (!left.reported_id) return 1
  if (!right.reported_id) return -1
  return left.reported_id < right.reported_id ? -1 : 1
}

/** @typedef {{ entry: FeedEntry, urlHash: string, guidHashes: string[], fingerprint: string }} Candidate */

/** @param {FeedEntry[]} entries Normalized output from the bounded feed parser. */
export function prepareEntryIdentities (entries) {
  /** @type {Map<string, Candidate>} */
  const urls = new Map()
  /** @type {Map<string, string>} */
  const guids = new Map()
  const conflictingGuids = new Set()
  const conflictingUrls = new Set()
  for (const entry of entries) {
    const url = canonicalIdentityUrl(parsePublicUrl(entry.url, { allowFragment: true }))
    const urlHash = identityHash('url', url)
    const fingerprint = identityHash('content', JSON.stringify([
      entry.title, entry.summary, entry.author_name, entry.reported_published_time,
    ]))
    const guid = entry.reported_id ? guidHash(entry.reported_id) : null
    if (guid) {
      const previousUrl = guids.get(guid)
      if (previousUrl && previousUrl !== urlHash) conflictingGuids.add(guid)
      guids.set(guid, urlHash)
    }
    const candidate = urls.get(url)
    if (!candidate) {
      urls.set(url, { entry, urlHash, guidHashes: guid ? [guid] : [], fingerprint })
    } else if (candidate.fingerprint !== fingerprint) {
      conflictingUrls.add(url)
    } else {
      if (guid && !candidate.guidHashes.includes(guid)) candidate.guidHashes.push(guid)
      if (compareEntries(entry, candidate.entry) < 0) candidate.entry = entry
    }
  }
  /** @type {Candidate[]} */
  const candidates = []
  for (const url of [...urls.keys()].sort()) {
    const candidate = urls.get(url)
    if (!candidate || conflictingUrls.has(url)) continue
    candidate.guidHashes = candidate.guidHashes.filter(guid => !conflictingGuids.has(guid)).sort()
    candidates.push(candidate)
  }
  return { candidates, guidConflicts: conflictingGuids.size, urlConflicts: conflictingUrls.size }
}

/** @typedef {{ source_entry_id: string, kind: string, value_hash: string, url: string, content_fingerprint: string }} Alias */

/**
 * Resolve and persist entries with the shared source row already locked by the caller.
 * @param {PoolClient} pg
 * @param {string} sourceId
 * @param {Candidate[]} candidates
 * @param {number} maxNew
 */
export async function persistSourceEntries (pg, sourceId, candidates, maxNew) {
  /** @type {string[]} */
  const inserted = []
  let skipped = 0
  let guidConflicts = 0
  let metadataUpdates = 0
  if (!candidates.length) return { inserted, skipped, guidConflicts, metadataUpdates }

  /** @type {QueryResult<Alias>} */
  const aliases = await pg.query(SQL`
    select a.source_entry_id, a.kind, a.value_hash, e.url, e.content_fingerprint
    from source_entry_identities a join source_entries e on e.id = a.source_entry_id
    where a.source_id = ${sourceId}
      and ((a.kind = 'url' and a.value_hash = any(${candidates.map(c => c.urlHash)}::text[]))
        or (a.kind = 'guid' and a.value_hash = any(${candidates.flatMap(c => c.guidHashes)}::text[])))
  `)
  const byUrl = new Map(aliases.rows.filter(alias => alias.kind === 'url').map(alias => [alias.value_hash, alias]))
  const byGuid = new Map(aliases.rows.filter(alias => alias.kind === 'guid').map(alias => [alias.value_hash, alias]))

  /** @type {QueryResult<{value_hash: string}>} */
  const suppressed = await pg.query(SQL`
    select value_hash from source_suppressed_entry_urls
    where source_id = ${sourceId} and value_hash = any(${candidates.map(c => c.urlHash)}::text[])
  `)
  const previouslySuppressed = new Set(suppressed.rows.map(row => row.value_hash))
  const overBudget = []
  for (const { entry, urlHash, guidHashes, fingerprint } of candidates) {
    let existing = byUrl.get(urlHash)
    const compatibleGuids = guidHashes.filter(hash => {
      const alias = byGuid.get(hash)
      if (!alias) return true
      if (identityHash('url', canonicalIdentityUrl(new URL(alias.url))) === urlHash &&
          (!existing || existing.source_entry_id === alias.source_entry_id)) {
        existing ??= alias
        return true
      }
      guidConflicts++
      return false
    })
    let entryId = existing?.source_entry_id
    if (!entryId) {
      if (previouslySuppressed.has(urlHash)) continue
      if (inserted.length >= maxNew) {
        skipped++
        overBudget.push(urlHash)
        continue
      }
      /** @type {QueryResult<{ id: string }>} */
      const saved = await pg.query(SQL`
        insert into source_entries (source_id, url, reported_id, title, summary, author_name,
          reported_published_time, published_time, published_time_source, content_fingerprint)
        values (${sourceId}, ${entry.url}, ${entry.reported_id}, ${entry.title}, ${entry.summary}, ${entry.author_name},
          ${entry.reported_published_time}, ${entry.published_time}, ${entry.published_time_source}, ${fingerprint})
        returning id
      `)
      entryId = saved.rows[0]?.id
      if (!entryId) throw new Error('Unable to insert source entry')
      const claimed = await pg.query(SQL`
        insert into source_entry_identities (source_id, source_entry_id, kind, value_hash)
        values (${sourceId}, ${entryId}, 'url', ${urlHash}) on conflict do nothing
      `)
      if (claimed.rowCount) {
        inserted.push(entryId)
      } else {
        // The URL alias is authoritative even if another writer did not take the source lock.
        await pg.query(SQL`delete from source_entries where id = ${entryId}`)
        /** @type {QueryResult<Alias>} */
        const winner = await pg.query(SQL`
          select a.source_entry_id, a.kind, a.value_hash, e.url, e.content_fingerprint
          from source_entry_identities a join source_entries e on e.id = a.source_entry_id
          where a.source_id = ${sourceId} and a.kind = 'url' and a.value_hash = ${urlHash}
        `)
        existing = winner.rows[0]
        if (!existing) throw new Error('Unable to resolve source entry alias')
        entryId = existing.source_entry_id
      }
    } else if (!byUrl.has(urlHash)) {
      await pg.query(SQL`
        insert into source_entry_identities (source_id, source_entry_id, kind, value_hash)
        values (${sourceId}, ${entryId}, 'url', ${urlHash}) on conflict do nothing
      `)
    }
    if (existing) {
      if (existing.content_fingerprint !== fingerprint) metadataUpdates++
      await pg.query(SQL`
        update source_entries set title = ${entry.title}, summary = ${entry.summary}, author_name = ${entry.author_name},
          content_fingerprint = ${fingerprint}, last_seen_at = now()
        where id = ${entryId}
      `)
    }
    if (compatibleGuids.length) {
      await pg.query(SQL`
        insert into source_entry_identities (source_id, source_entry_id, kind, value_hash)
        select ${sourceId}::uuid, ${entryId}::uuid, 'guid', value_hash
        from unnest(${compatibleGuids}::text[]) as hashes(value_hash)
        on conflict do nothing
      `)
    }
  }
  if (overBudget.length) {
    await pg.query(SQL`
      insert into source_suppressed_entry_urls (source_id, value_hash)
      select ${sourceId}::uuid, value_hash from unnest(${overBudget}::text[]) as hashes(value_hash)
      on conflict do nothing
    `)
  }
  return { inserted, skipped, guidConflicts, metadataUpdates }
}
