/**
 * @import { FastifyInstance } from 'fastify'
 * @import { TestContext } from 'node:test'
 * @import { QueryResult } from 'pg'
 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { hashToken } from '#lib/auth-tokens.js'
import { config, createApp } from '#test/helper.js'
import { integrationFixture } from '#test/integration-fixture.js'
import { createTestUser } from '../auth-tokens/auth-tokens-test-utils.js'

test('account links store only digests in hashed issuance mode and can be consumed once', async t => {
  const fixture = await integrationFixture(t)
  const app = await createApp({
    ...config({
      AUTH_HASHED_TOKEN_ISSUANCE: true,
      DATABASE_URL: fixture.databaseUrl,
      REDIS_CACHE_URL: fixture.redisUrl,
    }),
    serverOptions: { logger: false },
  })
  try {
    await t.test('issue and consume account links', t => verifyAccountLinks(t, app))
  } finally {
    await app.close()
    await fixture.assertDisconnected()
  }
})

/**
 * @param {TestContext} t
 * @param {FastifyInstance} app
 */
async function verifyAccountLinks (t, app) {
  const mail = new Map()
  app.sendEmail = async ({ subject, text }) => {
    const token = /[?&]token=([a-f0-9]{64})/.exec(text)?.[1]
    if (token) mail.set(subject, token)
    return undefined
  }

  const user = await createTestUser(app, t)
  assert.ok(user)
  const headers = { authorization: `Bearer ${user.token}` }
  const readTokens = async () => {
    /** @type {QueryResult<{email_verify_token: string | null, pending_email_update_token: string | null, password_reset_token: string | null}>} */
    const result = await app.pg.query(`
      select email_verify_token, pending_email_update_token, password_reset_token
      from users where id = $1
    `, [user.userId])
    const row = result.rows[0]
    assert.ok(row)
    return row
  }

  const confirm = '/api/user/email:verify'
  const registration = mail.get('Verify your account email address')
  assert.ok(registration)
  assert.equal((await readTokens()).email_verify_token, 'sha256:' + hashToken(registration))

  // An outstanding plaintext link remains valid after the operational backfill.
  await app.pg.query('update users set email_verify_token = $1 where id = $2', [registration, user.userId])
  const backfill = await readFile(new URL('../../../../scripts/backfill-one-time-token-hashes.sql', import.meta.url), 'utf8')
  await app.pg.query(backfill)
  await app.pg.query(backfill)
  assert.equal((await readTokens()).email_verify_token, 'sha256:' + hashToken(registration))
  assert.equal((await app.inject({
    method: 'POST',
    url: confirm,
    headers,
    payload: {
      token: hashToken(registration), update: false,
    }
  })).statusCode, 403)
  assert.equal((await app.inject({
    method: 'POST',
    url: confirm,
    headers,
    payload: {
      token: registration, update: false,
    }
  })).statusCode, 202)
  assert.equal((await readTokens()).email_verify_token, null)

  const email = `updated-${user.email}`
  assert.equal((await app.inject({
    method: 'POST', url: '/api/user/email', headers, payload: { email },
  })).statusCode, 202)
  const update = mail.get('Verify your updated email address')
  assert.ok(update)
  assert.equal((await readTokens()).pending_email_update_token, 'sha256:' + hashToken(update))
  assert.equal((await app.inject({
    method: 'POST',
    url: confirm,
    headers,
    payload: {
      token: update, update: true,
    }
  })).statusCode, 202)
  assert.equal((await readTokens()).pending_email_update_token, null)

  assert.equal((await app.inject({
    method: 'POST', url: '/api/user/password:reset', payload: { email },
  })).statusCode, 202)
  const reset = mail.get('Password reset request')
  assert.ok(reset)
  assert.equal((await readTokens()).password_reset_token, 'sha256:' + hashToken(reset))
  const request = {
    method: /** @type {const} */ ('POST'),
    url: '/api/user/password',
    payload: { userId: user.userId, password: 'NewPassword123!', token: reset },
  }
  const attempts = await Promise.all([app.inject(request), app.inject(request)])
  assert.deepEqual(attempts.map(response => response.statusCode).sort(), [202, 403])
  assert.equal((await readTokens()).password_reset_token, null)
}
