/** @import { TypeImportFormat } from './schemas/schema-import-job.js' */

/**
 * @param {string} text
 * @returns {TypeImportFormat | null}
 */
export function detectFormat (text) {
  const start = text.replace(/^(?:\s+|<!--[\s\S]*?-->)+/, '')
  if (start.startsWith('[')) return 'pinboard-json'
  if (/^<!doctype\s+netscape-bookmark-file-1(?:\s|>)/i.test(start)) return 'netscape-html'
  if (/^(?:<\?xml\b|<posts(?=[\s/>])|<!doctype\s+posts\b)/i.test(start)) return 'pinboard-xml'
  if (/<(?:dl|dt)(?=[\s>])/i.test(start)) return 'netscape-html'
  return null
}
