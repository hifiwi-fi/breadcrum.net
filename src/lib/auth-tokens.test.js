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

test('one-time tokens accept outstanding legacy links and hashed links', () => {
  const old = generateOneTimeToken(false)
  const fresh = generateOneTimeToken(true)
  assert.equal(old.storedToken, old.token)
  assert.equal(fresh.storedToken, 'sha256:' + hashToken(fresh.token))
  assert.equal(verifyOneTimeToken(old.token, old.storedToken), true)
  assert.equal(verifyOneTimeToken(fresh.token, fresh.storedToken), true)
  assert.equal(verifyOneTimeToken(hashToken(fresh.token), fresh.storedToken), false)
  assert.equal(verifyOneTimeToken(old.token, fresh.storedToken), false)
  assert.equal(verifyOneTimeToken(fresh.token, 'sha256:00'), false)
  assert.equal(verifyOneTimeToken(fresh.token, null), false)
})
