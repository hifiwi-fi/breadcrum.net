import { Worker } from 'node:worker_threads'
import { BookmarkImportInputError, MAX_IMPORT_BYTES } from './import-limits.js'

/**
 * @import { TypeImportOptions } from './schemas/schema-import-job.js'
 * @import { TypeBookmarkImportResult } from './parse-bookmark-import.js'
 * @import { BookmarkImportWorkerResponse } from './parse-bookmark-import.worker.js'
 */

const PARSE_TIMEOUT_MS = 15_000
let busy = false

export class BookmarkImportOverloadError extends Error {
  /** @override */
  name = 'BookmarkImportOverloadError'

  constructor () {
    super('The bookmark import parser is busy. Try again shortly.')
  }
}

/**
 * Parse one UTF-8 export in a disposable worker. Callers retain ownership of bytes.
 * Only one worker can run per process; concurrent calls are rejected rather than queued.
 * @param {Uint8Array} bytes
 * @param {TypeImportOptions} [options]
 * @returns {Promise<TypeBookmarkImportResult>}
 */
export async function parseBookmarkImportOffThread (bytes, options) {
  if (!(bytes instanceof Uint8Array)) throw new BookmarkImportInputError('Expected bookmark import bytes.')
  if (bytes.byteLength > MAX_IMPORT_BYTES) throw new BookmarkImportInputError('Bookmark import files are limited to 15 MiB.')
  if (busy) throw new BookmarkImportOverloadError()

  busy = true
  try {
    // Transfer only a dedicated copy of the view, not a caller-owned or pooled backing buffer.
    const input = new Uint8Array(bytes)
    const worker = new Worker(new URL('./parse-bookmark-import.worker.js', import.meta.url), {
      workerData: { bytes: input, options },
      transferList: [input.buffer],
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 192, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 },
    })
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timeout
    try {
      return await new Promise((resolve, reject) => {
        timeout = setTimeout(() => reject(new BookmarkImportInputError('Bookmark export took too long to parse. Split the file and try again.')), PARSE_TIMEOUT_MS)
        worker.once('message', (/** @type {BookmarkImportWorkerResponse} */ response) => {
          if (response.ok) resolve(response.result)
          else reject(new BookmarkImportInputError(response.message))
        })
        worker.once('messageerror', reject)
        worker.once('error', (/** @type {NodeJS.ErrnoException} */ error) => {
          reject(error.code === 'ERR_WORKER_OUT_OF_MEMORY'
            ? new BookmarkImportInputError('Bookmark export is too large or complex to parse. Split the file and try again.')
            : error)
        })
        worker.once('exit', code => reject(new Error(`Bookmark import worker exited without a result (code ${code}).`)))
      })
    } finally {
      clearTimeout(timeout)
      await worker.terminate()
    }
  } finally {
    busy = false
  }
}
