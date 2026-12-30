import { BookmarkImportInputError, checkImportRowCount } from './import-limits.js'

/**
 * @param {string} text
 * @returns {unknown[]}
 */
export function parsePinboardJson (text) {
  /** @type {unknown} */
  let data
  try {
    data = JSON.parse(text)
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    throw new BookmarkImportInputError('Invalid Pinboard JSON export.')
  }
  if (!Array.isArray(data)) throw new BookmarkImportInputError('Expected a Pinboard JSON bookmark array.')
  checkImportRowCount(data.length)
  return data
}
