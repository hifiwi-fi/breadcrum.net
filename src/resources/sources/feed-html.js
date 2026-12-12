import { defaultTreeAdapter as tree, parseFragment } from 'parse5'

/** @import { DefaultTreeAdapterTypes } from 'parse5' */

/** @param {number} maxNodes */
export function boundedHtmlTree (maxNodes) {
  let nodes = 0
  /** @type {typeof tree} */
  const adapter = {
    ...tree,
    createElement (tag, namespace, attrs) {
      nodes += 1 + attrs.length
      if (nodes > maxNodes) throw new Error('Feed HTML exceeds structural limits')
      return tree.createElement(tag, namespace, attrs)
    },
  }
  return adapter
}

/** @param {string} body */
export function looksLikeHtml (body) {
  // Do not reinterpret malformed feed XML, OPML, or JSON as HTML.
  const prefix = body.replace(/^(?:\s|<!--[\s\S]*?-->|<\?xml\s[^?]*\?>)+/i, '').slice(0, 128)
  return /^<(?:!doctype\s+html\b|(?:html|head|body|link|meta|base|title|script|style|noscript|main|header|footer|section|article|nav|aside|div|p|a|ul|ol|table|h[1-6])\b)/i.test(prefix)
}

const omitted = new Set(['script', 'style', 'iframe', 'object', 'embed', 'template', 'noscript', 'svg', 'math'])
const blocks = new Set(['br', 'hr', 'p', 'div', 'li', 'tr', 'td', 'section', 'article', 'blockquote', 'pre', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'])

/**
 * @param {DefaultTreeAdapterTypes.ParentNode} root
 * @param {(node: DefaultTreeAdapterTypes.ChildNode) => boolean | void} visit
 * @param {(node: DefaultTreeAdapterTypes.ChildNode) => void} [leave]
 */
export function walkHtml (root, visit, leave) {
  /** @type {{ nodes: DefaultTreeAdapterTypes.ChildNode[], index: number, parent?: DefaultTreeAdapterTypes.Element }[]} */
  const stack = [{ nodes: root.childNodes, index: 0 }]
  while (stack.length) {
    const frame = stack[stack.length - 1]
    if (!frame) break
    const node = frame.nodes[frame.index++]
    if (!node) {
      stack.pop()
      if (frame.parent) leave?.(frame.parent)
    } else if (visit(node) !== false && tree.isElementNode(node) && node.childNodes.length) {
      stack.push({ nodes: node.childNodes, index: 0, parent: node })
    } else {
      leave?.(node)
    }
  }
}

/** @param {string} value */
function htmlText (value) {
  /** @type {string[]} */
  const parts = []
  walkHtml(parseFragment(value, { treeAdapter: boundedHtmlTree(10_000) }), node => {
    if (tree.isElementNode(node)) {
      if (omitted.has(node.tagName)) return false
      if (blocks.has(node.tagName)) parts.push(' ')
    } else if (tree.isTextNode(node)) {
      parts.push(node.value)
    }
  }, node => {
    if (tree.isElementNode(node) && blocks.has(node.tagName)) parts.push(' ')
  })
  return parts.join('')
}

/** @param {string | undefined} value @param {number} max @param {boolean} [markup] */
export function plainText (value, max, markup = true) {
  if (!value) return null
  const text = (markup && /[<&]/.test(value) ? htmlText(value) : value)
    .replace(/\s+/gu, ' ')
    .replace(/\p{Cc}/gu, '')
    .normalize('NFC').trim()
  return boundText(text, max)
}

/** @param {string} text @param {number} max */
export function boundText (text, max) {
  let end = 0
  let length = 0
  for (const character of text) {
    if (length++ === max) break
    end += character.length
  }
  return text.slice(0, end).trim() || null
}
