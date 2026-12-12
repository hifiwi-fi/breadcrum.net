import { parentPort, workerData } from 'node:worker_threads'
import { BookmarkImportInputError } from './import-limits.js'

/**
 * @import { TypeImportOptions } from './schemas/schema-import-job.js'
 * @import { TypeBookmarkImportResult } from './parse-bookmark-import.js'
 * @typedef {{ ok: true, result: TypeBookmarkImportResult } | { ok: false, message: string }} BookmarkImportWorkerResponse
 */

if (!parentPort) throw new Error('Bookmark import parser requires a worker thread.')
const { bytes, options } = /** @type {{ bytes: Uint8Array, options?: TypeImportOptions }} */ (workerData)
parentPort.postMessage(await parse(bytes, options))

/**
 * @param {Uint8Array} bytes
 * @param {TypeImportOptions} [options]
 * @returns {Promise<BookmarkImportWorkerResponse>}
 */
async function parse (bytes, options) {
  let text
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch (error) {
    if (!(error instanceof TypeError)) throw error
    return { ok: false, message: 'Bookmark export files must be UTF-8.' }
  }

  const { parseBookmarkImport } = await import('./parse-bookmark-import.js')
  try {
    return { ok: true, result: await parseBookmarkImport(text, options) }
  } catch (error) {
    if (!(error instanceof BookmarkImportInputError)) throw error
    return { ok: false, message: error.message }
  }
}
