/** @import { QueryResult } from 'pg' */
import { generateOneTimeToken } from '#lib/auth-tokens.js'
/**
 * @import { FastifyInstance } from 'fastify'
 * @import { PgClient } from '#resources/types/pg-client.js'
 */

import SQL from '@nearform/sql'
import { EMAIL_CONFIRM_TOKEN_EXP } from './email-confirm-tokens.js'
import { verifyEmailSubject, verifyEmailUpdateBody } from './post-email.js'

/**
 * @param  {object} params
 * @param  {string} params.userId
 * @param  {PgClient} params.client
 * @param  {FastifyInstance} params.fastify
 */
export async function resendPendingEmailVerificationHandler ({
  userId, client, fastify,
}) {
  const verifyQuery = SQL`
          select id, email, username, pending_email_update
          from users
          where id = ${userId}
          fetch first row only for update;
        `

  /** @type {QueryResult<{email_confirmed: boolean, pending_email_update: string | null}>} */
  const results = await client.query(verifyQuery)
  const user = results.rows.pop()

  if (!user?.pending_email_update) {
    return /** @type {const} */ ({
      ok: false,
      kind: 'unprocessableEntity',
      message: 'No email updates pending',
    })
  }

  const { token: rawToken, storedToken } = generateOneTimeToken(fastify.config.AUTH_HASHED_TOKEN_ISSUANCE)
  const updates = [
    SQL`pending_email_update_token = ${storedToken}`,
    SQL`pending_email_update_token_exp = ${EMAIL_CONFIRM_TOKEN_EXP}`,
  ]

  const updateQuery = SQL`
          update users
          set ${SQL.glue(updates, ' , ')}
          where id = ${userId}
          returning username, email, pending_email_update;
        `

  /** @type {QueryResult<{email: string, username: string, pending_email_update: string}>} */
  const queryResults = await client.query(updateQuery)
  const updatedUser = queryResults.rows.pop()
  if (!updatedUser) {
    return /** @type {const} */ ({
      ok: false,
      kind: 'notFound',
      message: 'User not found',
    })
  }

  return /** @type {const} */ ({
    ok: true,
    email: {
      sensitive: true,
      toEmail: updatedUser.pending_email_update,
      subject: verifyEmailSubject,
      text: verifyEmailUpdateBody({
        username: updatedUser.username,
        transport: fastify.config.TRANSPORT,
        host: fastify.config.HOST,
        token: rawToken,
        oldEmail: updatedUser.email,
        newEmail: updatedUser.pending_email_update,
      }),
    },
  })
}
