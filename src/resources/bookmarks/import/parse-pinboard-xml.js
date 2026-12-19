import { BookmarkImportInputError, checkImportRowCount } from './import-limits.js'
import { parseDocument } from './parse-document.js'

/** @param {string} text */
export function parsePinboardXml (text) {
  rejectXmlDeclarations(text)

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

/** @param {string} text */
function rejectXmlDeclarations (text) {
  // Skip only XML constructs whose contents are literal, before passing any input to DOMParser.
  const opener = /<[!?]/g
  const declaration = /<!\s*(?:doctype|entity)\b/iy
  for (let match = opener.exec(text); match; match = opener.exec(text)) {
    const start = match.index
    declaration.lastIndex = start
    if (declaration.test(text)) {
      throw new BookmarkImportInputError('DTD and entity declarations are not allowed in bookmark XML.')
    }
    /** @type {[string, string] | undefined} */
    let literal
    if (text.startsWith('<!--', start)) literal = ['<!--', '-->']
    else if (text.startsWith('<![CDATA[', start)) literal = ['<![CDATA[', ']]>']
    else if (match[0] === '<?') literal = ['<?', '?>']
    if (literal) {
      const [prefix, suffix] = literal
      const end = text.indexOf(suffix, start + prefix.length)
      if (end === -1) throw new BookmarkImportInputError('Invalid Pinboard XML export: expected a <posts> document.')
      opener.lastIndex = end + suffix.length
    }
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
