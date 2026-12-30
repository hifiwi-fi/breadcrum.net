import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseRoleFromEnvironment } from './role.js'

test('environment requires an explicit supported APP_ROLE', () => {
  for (const APP_ROLE of ['all', 'api', 'worker']) {
    assert.equal(parseRoleFromEnvironment({ APP_ROLE }), APP_ROLE)
  }
  for (const APP_ROLE of [undefined, '', 'web', 'API', ' worker', 'worker ', '--role=api']) {
    assert.throws(() => parseRoleFromEnvironment({ APP_ROLE }), /APP_ROLE is required and must be api, worker, or all/)
  }
})

test('ENV=production rejects combined mode regardless of NODE_ENV', () => {
  assert.throws(() => parseRoleFromEnvironment({ ENV: 'production', APP_ROLE: 'all' }), /APP_ROLE=all is not allowed in production/)
  for (const APP_ROLE of ['api', 'worker']) {
    assert.equal(parseRoleFromEnvironment({ ENV: 'production', APP_ROLE }), APP_ROLE)
  }
  assert.equal(parseRoleFromEnvironment({ APP_ROLE: 'all', ENV: 'development' }), 'all')
})
