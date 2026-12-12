import { getBookmarkCreateTitle } from '#routes/api/bookmarks/put-bookmarks.js'
import { tagProps } from '#routes/api/tags/schemas/tags-base.js'
import { normalizeURL } from '../normalize-url.js'

/**
 * @import { FastifyBaseLogger } from 'fastify'
 * @import { TypeImportBookmark } from './schemas/schema-import-bookmark.js'
 * @import { TypeImportOptions } from './schemas/schema-import-job.js'
 *
 * @typedef {object} SourceBookmark
 * @property {string} href
 * @property {string} title
 * @property {string | null} note
 * @property {string[]} tags
 * @property {boolean} toread
 * @property {boolean} private
 * @property {string | null} created_at
 */

/**
 * @param {SourceBookmark} row
 * @param {Required<TypeImportOptions>} options
 * @param {FastifyBaseLogger} logger
 * @returns {Promise<TypeImportBookmark | string>} Canonical bookmark or a safe row error reason.
 */
export async function normalizeImportBookmark (row, options, logger) {
  const href = row.href.trim()
  if (!href.isWellFormed() || href.includes('\0')) return 'Invalid bookmark URL.'
  const parsed = URL.parse(href)
  if (!parsed) return 'Invalid bookmark URL.'
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return 'Bookmark URL must use HTTP or HTTPS.'
  if (row.created_at !== null && !/^\d{4}-/.test(row.created_at)) return 'Invalid bookmark timestamp.'

  const url = options.normalize_urls
    ? (await normalizeURL(parsed, { followShorteners: false, logger })).href
    : href
  const title = cleanImportText(row.title)
  const note = row.note === null ? null : cleanImportText(row.note)
  const tags = new Map()
  for (const raw of [...row.tags, ...options.extra_tags]) {
    const trimmed = cleanImportText(raw).trim()
    const key = trimmed.toLowerCase()
    const tag = options.lowercase_tags ? key : trimmed
    if (tag && !tags.has(key) && Array.from(tag).length <= tagProps.maxLength) tags.set(key, tag)
  }

  return {
    url,
    original_url: url === href ? null : href,
    title: getBookmarkCreateTitle(title.trim() ? title : undefined, url),
    note: note?.trim() ? note : null,
    tags: [...tags.values()],
    toread: row.toread,
    starred: false,
    sensitive: options.private_as_sensitive && row.private,
    created_at: row.created_at,
  }
}

/** @param {string} text */
export function cleanImportText (text) {
  // PostgreSQL text and jsonb cannot store NUL or unpaired surrogate code units.
  return text.toWellFormed().replaceAll('\0', '\uFFFD')
}

/**
 * @param {string | null | undefined} text
 * @param {'iso' | 'epoch'} kind
 */
export function parseImportDate (text, kind) {
  if (text == null) return null
  let timestamp
  if (kind === 'epoch') {
    const epoch = Number(text)
    timestamp = epoch >= 1e15 ? Math.floor(epoch / 1000) : epoch * 1000
  } else {
    timestamp = Date.parse(text)
  }
  const date = new Date(timestamp)
  return Number.isFinite(date.getTime()) ? date.toISOString() : ''
}
