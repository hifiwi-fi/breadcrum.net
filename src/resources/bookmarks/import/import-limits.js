export const MAX_IMPORT_ROWS = 25_000
export const MAX_IMPORT_ERRORS = 100
export const MAX_IMPORT_BYTES = 15 * 1024 * 1024
export const MAX_IMPORT_ERROR_HREF_LENGTH = 1024
export const MAX_IMPORT_FOLDER_DEPTH = 32
export const MAX_IMPORT_EXTRA_TAGS = 100

export class BookmarkImportInputError extends Error {
  /** @override */
  name = 'BookmarkImportInputError'
}

/** @param {number} count */
export function checkImportRowCount (count) {
  if (count > MAX_IMPORT_ROWS) throw new BookmarkImportInputError('Bookmark imports are limited to 25,000 rows.')
}
