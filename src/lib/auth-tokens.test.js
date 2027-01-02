import assert from 'node:assert/strict'
import { test } from 'node:test'
import { generateApiKey, generateOneTimeToken, hashToken, isApiKey, verifyOneTimeToken } from './auth-tokens.js'

test('API keys have a distinct bearer format and only expose a short display prefix', () => {
  const key = generateApiKey()
  assert.equal(isApiKey(key.token), true)
  assert.equal(isApiKey(key.prefix), false)
  assert.equal(isApiKey(key.token + '\n'), false)
  assert.equal(key.prefix, key.token.slice(0, 12))
  assert.equal(key.hash, hashToken(key.token))
})

test('one-time tokens store and verify only SHA-256 digests', () => {
  const fresh = generateOneTimeToken()
  assert.equal(fresh.storedToken, 'sha256:' + hashToken(fresh.token))
  assert.equal(verifyOneTimeToken(fresh.token, fresh.storedToken), true)
  assert.equal(verifyOneTimeToken(fresh.token, fresh.token), false)
  assert.equal(verifyOneTimeToken(hashToken(fresh.token), fresh.storedToken), false)
  assert.equal(verifyOneTimeToken(fresh.token, 'sha256:00'), false)
  assert.equal(verifyOneTimeToken(fresh.token, null), false)
})
