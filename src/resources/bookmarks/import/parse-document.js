import { JSDOM } from 'jsdom'

const { window } = new JSDOM()
const parser = new window.DOMParser()

/**
 * @param {string} text
 * @param {'text/html' | 'application/xml'} type
 */
export function parseDocument (text, type) {
  // DOMParser creates a detached document without a browsing context or resource loading.
  return parser.parseFromString(text, type)
}
