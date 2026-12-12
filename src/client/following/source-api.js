/// <reference lib="dom" />

/**
 * @import { TypeSourceDiscover } from '#routes/api/sources/schemas/schema-source-discovery.js'
 * @import { TypeSourceCreate, TypeSourceUpdate } from '#routes/api/sources/schemas/schema-source-write.js'
 */

/**
 * @param {string} url
 * @param {AbortSignal} signal
 * @param {{ method: 'POST', body: TypeSourceDiscover | TypeSourceCreate } | { method: 'PUT', body: TypeSourceUpdate } | { method: 'DELETE' }} [action]
 */
export async function sourceRequest (url, signal, action) {
  const body = action && 'body' in action ? action.body : undefined
  const headers = new Headers({ accept: 'application/json' })
  const options = { method: action?.method ?? 'GET', headers, signal }
  if (body) headers.set('content-type', 'application/json')
  const response = await fetch(url, body ? { ...options, body: JSON.stringify(body) } : options)
  if (response.ok) return response

  const error = /** @type {{ message?: unknown } | null} */ (await response.json().catch(() => null))
  const message = typeof error?.message === 'string' && error.message
    ? error.message
    : `Sources request failed (${response.status}${response.statusText ? ` ${response.statusText}` : ''}).`
  throw new SourceRequestError(response.status, message)
}

export class SourceRequestError extends Error {
  /** @param {number} status @param {string} message */
  constructor (status, message) {
    super(message)
    this.status = status
  }
}
