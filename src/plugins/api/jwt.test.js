/** @import { QueryResult } from 'pg' */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { build, openOwnerClient } from '#test/helper.js'

test('a JWT is trusted only while its token row belongs to its user', async t => {
  const app = await build(t, {}, { logger: false })
  const ownerClient = await openOwnerClient(t)
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
  /** @type {string[]} */
  const userIds = []
  try {
    /** @type {QueryResult<{id: string, username: string}>} */
    const users = await ownerClient.query(`
      insert into users (username, email, password) values
        ($1, $2, 'not-a-login-password'),
        ($3, $4, 'not-a-login-password')
      returning id, username
    `, [
      `jwt_owner_${suffix}`,
      `jwt_owner_${suffix}@example.invalid`,
      `jwt_other_${suffix}`,
      `jwt_other_${suffix}@example.invalid`,
    ])
    const [owner, other] = users.rows
    assert.ok(owner && other)
    userIds.push(owner.id, other.id)

    /** @type {QueryResult<{jti: string}>} */
    const tokens = await ownerClient.query(
      "insert into auth_tokens (owner_id, source) values ($1, 'api') returning jti",
      [owner.id]
    )
    const token = tokens.rows[0]
    assert.ok(token)

    const authorization = `Bearer ${app.jwt.sign({ id: owner.id, username: owner.username, jti: token.jti })}`
    const request = { url: '/api/user', headers: { authorization } }
    assert.equal((await app.inject(request)).statusCode, 200)

    await ownerClient.query('update auth_tokens set owner_id = $1 where jti = $2', [other.id, token.jti])
    assert.equal((await app.inject(request)).statusCode, 401)
  } finally {
    if (userIds.length > 0) {
      await ownerClient.query('delete from users where id = any($1::uuid[])', [userIds])
    }
  }
})
