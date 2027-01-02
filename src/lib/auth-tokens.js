import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'

export const apiKeyPrefix = 'bc_ak_'
const digestPrefix = 'sha256:'
const tokenHex = /^[a-f0-9]{64}$/

/** @param {string} token */
export function hashToken (token) {
  return createHash('sha256').update(token).digest('hex')
}

export function generateApiKey () {
  const token = apiKeyPrefix + randomBytes(32).toString('base64url')
  return { token, hash: hashToken(token), prefix: token.slice(0, 12) }
}

/** @param {string} token */
export function isApiKey (token) {
  return /^bc_ak_[A-Za-z0-9_-]{43}$/.test(token)
}

export function generateOneTimeToken () {
  const token = randomBytes(32).toString('hex')
  return { token, storedToken: digestPrefix + hashToken(token) }
}

/**
 * Verify a one-time account token against its stored SHA-256 digest.
 * @param {string} token
 * @param {string | null | undefined} storedToken
 */
export function verifyOneTimeToken (token, storedToken) {
  if (!storedToken || !tokenHex.test(token) || !storedToken.startsWith(digestPrefix)) return false

  const expected = storedToken.slice(digestPrefix.length)
  if (!tokenHex.test(expected)) return false
  return timingSafeEqual(Buffer.from(hashToken(token), 'hex'), Buffer.from(expected, 'hex'))
}
