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

/** @param {boolean} hashAtRest */
export function generateOneTimeToken (hashAtRest) {
  const token = randomBytes(32).toString('hex')
  return { token, storedToken: hashAtRest ? digestPrefix + hashToken(token) : token }
}

/**
 * Accept links issued before hashed issuance was enabled.
 * @param {string} token
 * @param {string | null | undefined} storedToken
 */
export function verifyOneTimeToken (token, storedToken) {
  if (!storedToken || !tokenHex.test(token)) return false

  const hashed = storedToken.startsWith(digestPrefix)
  const expected = hashed ? storedToken.slice(digestPrefix.length) : storedToken
  if (!tokenHex.test(expected)) return false
  const actual = hashed ? hashToken(token) : token
  return timingSafeEqual(Buffer.from(actual, 'hex'), Buffer.from(expected, 'hex'))
}
