import { BookmarkImportInputError, checkImportRowCount, MAX_IMPORT_FOLDER_DEPTH } from './import-limits.js'
import { parseDocument } from './parse-document.js'

/**
 * @typedef {object} HtmlBookmarkRow
 * @property {string | null} href
 * @property {string} title
 * @property {string | null} note
 * @property {string | null} add_date
 * @property {string | null} last_modified
 * @property {string | null} private
 * @property {string | null} toread
 * @property {string | null} tags
 * @property {string[]} folders
 *
 * @typedef {{ folders: string[], folder: string, bookmark: HtmlBookmarkRow | null }} ListState
 * @typedef {{ element: Element, list: ListState, inList: boolean, entry: 'dt' | 'dd' | null }} WalkFrame
 */

const HTML_NAMESPACE = 'http://www.w3.org/1999/xhtml'
const ignoredElements = new Set(['script', 'style', 'template', 'iframe', 'object', 'embed', 'noscript'])

/** @param {string} text */
export function parseNetscapeHtml (text) {
  const document = parseDocument(text, 'text/html')

  /** @type {HtmlBookmarkRow[]} */
  const items = []
  /** @type {WalkFrame[]} */
  const stack = []
  if (document.body.firstElementChild) {
    stack.push({ element: document.body.firstElementChild, list: newList([]), inList: false, entry: null })
  }
  let foundList = false

  // Unclosed DT/DD tags can put a nested DL inside the preceding entry.
  // Share state between entries in the same list, but not across child lists.
  for (let frame = stack.pop(); frame; frame = stack.pop()) {
    const { element } = frame
    let { list, inList, entry } = frame
    if (element.nextElementSibling) stack.push({ ...frame, element: element.nextElementSibling })
    const tag = element.localName
    if (element.namespaceURI !== HTML_NAMESPACE || ignoredElements.has(tag)) continue

    if (tag === 'dl') {
      list.bookmark = null
      const folder = list.folder
      list.folder = ''
      if (folder && list.folders.length >= MAX_IMPORT_FOLDER_DEPTH) {
        throw new BookmarkImportInputError(`Bookmark folders are limited to ${MAX_IMPORT_FOLDER_DEPTH} levels of nesting.`)
      }
      list = newList(folder ? [...list.folders, folder] : list.folders)
      foundList = inList = true
      entry = null
    } else if (tag === 'dt') {
      list.bookmark = null
      list.folder = ''
      entry = 'dt'
    } else if (tag === 'h3' && entry === 'dt') {
      list.folder = readText(element).trim()
      continue
    } else if (tag === 'dd') {
      if (list.bookmark) list.bookmark.note = readText(element).trim()
      list.bookmark = null
      entry = 'dd'
    } else if (tag === 'a' && (entry === 'dt' || (entry === null && inList))) {
      checkImportRowCount(items.length + 1)
      list.folder = ''
      list.bookmark = {
        href: element.getAttribute('href'),
        title: readText(element),
        note: null,
        add_date: element.getAttribute('add_date'),
        last_modified: element.getAttribute('last_modified'),
        private: element.getAttribute('private'),
        toread: element.getAttribute('toread'),
        tags: element.getAttribute('tags'),
        folders: list.folders,
      }
      items.push(list.bookmark)
      continue
    } else if (tag === 'hr') {
      list.bookmark = null
      list.folder = ''
    }
    if (element.firstElementChild) stack.push({ element: element.firstElementChild, list, inList, entry })
  }

  if (!foundList && items.length === 0) throw new BookmarkImportInputError('Invalid Netscape bookmark HTML export: expected a bookmark list.')
  return { title: document.querySelector('title')?.textContent ?? null, items }
}

/**
 * @param {string[]} folders
 * @returns {ListState}
 */
function newList (folders) {
  return { folders, bookmark: null, folder: '' }
}

/** @param {Element} element */
function readText (element) {
  const walker = element.ownerDocument.createTreeWalker(element, 5, {
    acceptNode (node) {
      if (node.nodeType === node.TEXT_NODE) return 1 // FILTER_ACCEPT
      const child = /** @type {Element} */ (node)
      const tag = child.localName
      if (child.namespaceURI !== HTML_NAMESPACE || tag === 'dl' || ignoredElements.has(tag)) return 2 // FILTER_REJECT
      return tag === 'br' ? 1 : 3 // FILTER_SKIP for formatting elements
    },
  })
  const parts = []
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    parts.push(node.nodeType === node.TEXT_NODE ? node.nodeValue : '\n')
  }
  return parts.join('')
}
