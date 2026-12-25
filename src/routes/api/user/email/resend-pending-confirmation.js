/** @import { QueryResult } from 'pg' */
import { generateOneTimeToken } from '#lib/auth-tokens.js'
/**
 * @import { FastifyInstance, FastifyReply } from 'fastify'
 * @import { PgClient } from '#resources/types/pg-client.js'
 */

import SQL from '@nearform/sql'
import { EMAIL_CONFIRM_TOKEN_EXP } from './email-confirm-tokens.js'
import { verifyEmailSubject, verifyEmailUpdateBody } from './post-email.js'

/**
 * @param  {object} params
 * @param  {string} params.userId
 * @param  {PgClient} params.client
 * @param  {FastifyReply} params.reply  [description]
 * @param  {FastifyInstance} params.fastify
 */
export async function resendPendingEmailVerificationHandler ({
  userId, client, reply, fastify,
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
    return reply.unprocessableEntity('No email updates pending')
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
  if (!updatedUser) return reply.notFound('User not found')

  await client.query('commit')
  const emailSendJob = fastify.sendEmail({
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
  })

  reply.code(202)
  reply.send({
    status: 'ok',
  })

  await reply
  // Request finished

  await emailSendJob
}
