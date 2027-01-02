import assert from 'node:assert/strict'
import { test } from 'node:test'
import { config, createApp } from '#test/helper.js'
import { createTestUser } from '../user/auth-tokens/auth-tokens-test-utils.js'

test('logout revokes opaque bc_ak_ API keys', async t => {
  const app = await createApp(config({}))
  try {
    await t.test('deletes key and rejects subsequent use', async t => {
      const user = await createTestUser(app, t)
      if (!user) return

      const createRes = await app.inject({
        method: 'POST',
        url: '/api/user/auth-tokens',
        headers: { authorization: `Bearer ${user.token}` },
        payload: { note: 'Logout test key' },
      })
      assert.equal(createRes.statusCode, 201)
      const apiKey = createRes.json().token
      assert.match(apiKey, /^bc_ak_/)

      const beforeLogout = await app.inject({
        method: 'GET',
        url: '/api/user',
        headers: { authorization: `Bearer ${apiKey}` },
      })
      assert.equal(beforeLogout.statusCode, 200)

      const logoutRes = await app.inject({
        method: 'POST',
        url: '/api/logout',
        headers: { authorization: `Bearer ${apiKey}` },
      })
      assert.equal(logoutRes.statusCode, 200)
      assert.deepEqual(logoutRes.json(), { logged_out: true })

      const afterLogout = await app.inject({
        method: 'GET',
        url: '/api/user',
        headers: { authorization: `Bearer ${apiKey}` },
      })
      assert.equal(afterLogout.statusCode, 401)
    })
  } finally {
    await app.close()
  }
})
