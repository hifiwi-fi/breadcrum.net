import Fastify from 'fastify'
import { detectFormat } from './detect-format.js'
import { BookmarkImportInputError, MAX_IMPORT_BYTES, MAX_IMPORT_ERRORS, MAX_IMPORT_ERROR_HREF_LENGTH } from './import-limits.js'
import { cleanImportText, normalizeImportBookmark, parseImportDate } from './normalize-import-bookmarks.js'
import { parseNetscapeHtml } from './parse-netscape-html.js'
import { parsePinboardJson } from './parse-pinboard-json.js'
import { parsePinboardXml } from './parse-pinboard-xml.js'
import { schemaImportBookmark } from './schemas/schema-import-bookmark.js'
import { schemaImportOptions } from './schemas/schema-import-job.js'
import { schemaNetscapeHtmlExport } from './schemas/schema-netscape-html.js'
import { schemaPinboardJsonExport } from './schemas/schema-pinboard-json.js'
import { schemaPinboardXmlExport } from './schemas/schema-pinboard-xml.js'

/**
 * @import { TypeImportBookmark } from './schemas/schema-import-bookmark.js'
 * @import { TypeImportFormat, TypeImportOptions, TypeImportRowError } from './schemas/schema-import-job.js'
 * @import { TypeNetscapeHtmlItem } from './schemas/schema-netscape-html.js'
 * @import { TypePinboardJsonItem } from './schemas/schema-pinboard-json.js'
 * @import { TypePinboardXmlPost } from './schemas/schema-pinboard-xml.js'
 * @import { SourceBookmark } from './normalize-import-bookmarks.js'
 * @import { JSONSchema } from 'json-schema-to-ts'
 *
 * @typedef {{ index: number, bookmark: TypeImportBookmark }} TypeImportItem
 * @typedef {{
 *   format: TypeImportFormat,
 *   total_count: number,
 *   duplicate_in_file_count: number,
 *   items: TypeImportItem[],
 *   errors: TypeImportRowError[],
 *   invalid_count: number,
 * }} TypeBookmarkImportResult
 */

/** @type {ReturnType<typeof createValidators> | undefined} */
let validators

async function createValidators () {
  // Reuse Fastify's Ajv and format plugins without depending on pnpm's transitive layout.
  const app = Fastify({
    ajv: { customOptions: { useDefaults: true, coerceTypes: false, removeAdditional: false, ownProperties: true } },
  })
  app.post('/', { schema: { body: schemaImportOptions } }, () => {})
  try {
    await app.ready()
    const compiler = app.validatorCompiler
    if (!compiler) throw new Error('Bookmark import validation is unavailable.')

    /**
     * @param {JSONSchema} schema
     * @returns {(data: unknown) => boolean}
     */
    const compile = (schema) => {
      const validate = compiler({ schema, method: 'POST', url: '/', httpPart: 'body' })
      return (data) => validate(data) === true
    }

    return {
      logger: app.log,
      options: /** @type {(data: unknown) => data is Required<TypeImportOptions>} */ (compile(schemaImportOptions)),
      json: /** @type {(data: unknown) => data is TypePinboardJsonItem} */ (compile(schemaPinboardJsonExport.items)),
      xml: /** @type {(data: unknown) => data is TypePinboardXmlPost} */ (compile(schemaPinboardXmlExport.properties.posts.items)),
      html: /** @type {(data: unknown) => data is TypeNetscapeHtmlItem} */ (compile(schemaNetscapeHtmlExport.properties.items.items)),
      canonical: compile(schemaImportBookmark),
    }
  } finally {
    await app.close()
  }
}

/**
 * Parse one export offline. Keep the first valid row for each final URL, in source order.
 * @param {string} text
 * @param {TypeImportOptions} [options]
 * @returns {Promise<TypeBookmarkImportResult>}
 */
export async function parseBookmarkImport (text, options = {}) {
  if (typeof text !== 'string') throw new BookmarkImportInputError('Expected bookmark import text.')
  if (Buffer.byteLength(text) > MAX_IMPORT_BYTES) throw new BookmarkImportInputError('Bookmark import files are limited to 15 MiB.')
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new BookmarkImportInputError('Invalid bookmark import options.')
  }
  text = text.replace(/^\uFEFF/, '').trim()
  const settings = { ...options }
  const validate = await (validators ??= createValidators())
  if (!validate.options(settings)) throw new BookmarkImportInputError('Invalid bookmark import options.')
  const format = settings.format === 'auto' ? detectFormat(text) : settings.format
  if (!format) throw new BookmarkImportInputError('Unsupported bookmark import format.')

  // The readers verify or construct the document containers. Validate each source row
  // independently so an invalid entry does not invalidate the entire export.
  const rows = format === 'pinboard-json'
    ? parsePinboardJson(text)
    : format === 'pinboard-xml' ? parsePinboardXml(text).posts : parseNetscapeHtml(text).items

  /** @type {TypeBookmarkImportResult} */
  const result = { format, total_count: rows.length, duplicate_in_file_count: 0, items: [], errors: [], invalid_count: 0 }
  const seen = new Set()
  let stagedBytes = 0
  for (const [index, raw] of rows.entries()) {
    const row = adaptRow(raw, format, settings, validate)
    let bookmark = row ? await normalizeImportBookmark(row, settings, validate.logger) : 'Invalid bookmark row.'
    if (typeof bookmark !== 'string' && !validate.canonical(bookmark)) bookmark = 'Invalid normalized bookmark.'
    if (typeof bookmark === 'string') {
      result.invalid_count++
      if (result.errors.length < MAX_IMPORT_ERRORS) {
        const href = raw && typeof raw === 'object' && 'href' in raw && typeof raw.href === 'string'
          ? cleanImportText(raw.href.slice(0, MAX_IMPORT_ERROR_HREF_LENGTH))
          : null
        result.errors.push({ index, href, reason: bookmark })
      }
    } else if (seen.has(bookmark.url)) {
      result.duplicate_in_file_count++
    } else {
      const item = { index, bookmark }
      // Folder and extra tags can repeat on every row and make the staged data much larger than the upload.
      stagedBytes += Buffer.byteLength(JSON.stringify(item)) + 1
      if (stagedBytes > 32 * 1024 * 1024) {
        throw new BookmarkImportInputError('Normalized bookmark imports are limited to 32 MiB. Split the file or use fewer extra tags.')
      }
      seen.add(bookmark.url)
      result.items.push(item)
    }
  }
  return result
}

/**
 * @param {unknown} raw
 * @param {TypeImportFormat} format
 * @param {Required<TypeImportOptions>} options
 * @param {Awaited<ReturnType<typeof createValidators>>} validate
 * @returns {SourceBookmark | null}
 */
function adaptRow (raw, format, options, validate) {
  if (format === 'netscape-html') {
    if (!validate.html(raw)) return null
    const toread = raw.toread === '1'
    const tags = (raw.tags ?? '').split(',').map(tag => tag.trim()).filter(Boolean)
    if (options.strip_synthetic_toread_tag && toread && tags.at(-1) === 'toread') tags.pop()
    if (options.folders_as_tags) tags.push(...raw.folders)
    return {
      href: raw.href,
      title: raw.title,
      note: raw.note,
      tags,
      toread,
      private: raw.private === '1',
      created_at: parseImportDate(raw.add_date, 'epoch'),
    }
  }

  const json = format === 'pinboard-json' && validate.json(raw) ? raw : null
  const xml = format === 'pinboard-xml' && validate.xml(raw) ? raw : null
  const post = json ?? xml
  if (!post) return null
  return {
    href: post.href,
    title: post.description,
    note: post.extended,
    tags: (json?.tags ?? xml?.tag ?? '').split(/\s+/),
    toread: post.toread === 'yes',
    private: post.shared === 'no',
    created_at: parseImportDate(post.time, 'iso'),
  }
}
