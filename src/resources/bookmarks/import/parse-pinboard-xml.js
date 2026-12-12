import { BookmarkImportInputError, checkImportRowCount } from './import-limits.js'
import { parseDocument } from './parse-document.js'

/** @param {string} text */
export function parsePinboardXml (text) {
  if (/<!\s*(?:doctype|entity)\b/i.test(text)) {
    throw new BookmarkImportInputError('DTD and entity declarations are not allowed in bookmark XML.')
  }

  // DOMParser represents XML syntax errors as a parsererror document.
  const root = parseDocument(text, 'application/xml').documentElement
  if (root.localName !== 'posts' || root.namespaceURI !== null) {
    throw new BookmarkImportInputError('Invalid Pinboard XML export: expected a <posts> document.')
  }
  checkImportRowCount(root.childElementCount)

  const posts = []
  for (let node = root.firstChild; node; node = node.nextSibling) {
    if (node.nodeType === node.COMMENT_NODE || node.nodeType === node.PROCESSING_INSTRUCTION_NODE) continue
    if (node.nodeType === node.TEXT_NODE && !node.textContent?.trim()) continue
    if (!isPost(node)) {
      throw new BookmarkImportInputError('Invalid Pinboard XML export: expected <post> entries.')
    }
    posts.push(Object.fromEntries(Array.from(node.attributes, ({ name, value }) => [name, value])))
  }

  return {
    user: root.getAttribute('user'),
    dt: root.getAttribute('dt'),
    tag: root.getAttribute('tag'),
    posts,
  }
}

/**
 * @param {Node} node
 * @returns {node is Element}
 */
function isPost (node) {
  if (node.nodeType !== node.ELEMENT_NODE) return false
  const element = /** @type {Element} */ (node)
  return element.localName === 'post' && element.namespaceURI === null && element.childElementCount === 0
}
