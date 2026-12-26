/** @import { QueryResult } from 'pg' */
import { verifyOneTimeToken } from '#lib/auth-tokens.js'
/**
 * @import { FastifyReply } from 'fastify'
 * @import { PgClient } from '#resources/types/pg-client.js'
 */
import SQL from '@nearform/sql'

/**
 * @param  {object} params
 * @param  {string} params.userId
 * @param  {PgClient} params.client
 * @param  {FastifyReply} params.reply  [description]
 * @param  {string} params.token
 * @param  {Date} params.now
 * @returns {Promise<{
 *  status: 'ok'
 *  email: string
 *  updated: true
 *  confirmed: boolean
 * }>}
 */
export async function verifyEmailUpdateHandler ({
  userId, client, reply, token, now,
}) {
  const updateVerifyQuery = SQL`
    select id, email, username, email_confirmed, pending_email_update, pending_email_update_token, pending_email_update_token_exp
    from users
    where id = ${userId}
    fetch first row only for update;
  `

  /** @type {QueryResult<{pending_email_update: string | null, pending_email_update_token: string | null, pending_email_update_token_exp: Date | null}>} */
  const results = await client.query(updateVerifyQuery)
  const user = results.rows.pop()

  if (!user?.pending_email_update || !user.pending_email_update_token || !user.pending_email_update_token_exp) {
    return reply.unprocessableEntity('There is no pending email update')
  }

  if (!verifyOneTimeToken(token, user.pending_email_update_token)) {
    return reply.forbidden('Invalid email confirmation token, or a token for another user account')
  }

  if (now > user.pending_email_update_token_exp) {
    return reply.forbidden('Expired email update confirmation token')
  }

  const { rows } = await client.query(SQL`select breadcrum_auth.email_exists(${user.pending_email_update}) as taken`)
  const hasExistingUserEmail = rows[0]?.['taken'] === true

  if (hasExistingUserEmail) {
    return reply.forbidden('An account already exists with the new email address')
  }

  const updates = [
    SQL`email = ${user.pending_email_update}`,
    SQL`email_confirmed = true`,
    SQL`email_verify_token = null`,
    SQL`email_verify_token_exp = null`,
    SQL`pending_email_update = null`,
    SQL`pending_email_update_token = null`,
    SQL`pending_email_update_token_exp = null`,
  ]

  const updateQuery = SQL`
    update users
    set ${SQL.glue(updates, ' , ')}
    where id = ${userId}
    returning email, email_confirmed;
  `

  /** @type {QueryResult<{email: string, email_confirmed: boolean}>} */
  const queryResults = await client.query(updateQuery)
  const updatedUser = queryResults.rows.pop()
  if (!updatedUser) return reply.notFound('User not found')

  reply.code(202)

  return {
    status: 'ok',
    email: updatedUser.email,
    updated: true,
    confirmed: updatedUser.email_confirmed,
  }
}
