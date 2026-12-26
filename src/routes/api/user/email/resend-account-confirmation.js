import { generateOneTimeToken } from '#lib/auth-tokens.js'
/**
 * @import { FastifyInstance } from 'fastify'
 * @import { PgClient } from '#resources/types/pg-client.js'
 */
import SQL from '@nearform/sql'
import { EMAIL_CONFIRM_TOKEN_EXP } from './email-confirm-tokens.js'

/**
 * @param  {object} params
 * @param  {string} params.userId
 * @param  {PgClient} params.client
 * @param  {FastifyInstance} params.fastify
 */
export async function resendAccountEmailVerificationHandler ({
  userId, client, fastify,
}) {
  const verifyQuery = SQL`
          select id, email, username, email_confirmed
          from users
          where id = ${userId}
          fetch first row only for update;
        `

  const results = await client.query(verifyQuery)
  const user = results.rows.pop()

  if (user.email_confirmed) {
    return /** @type {const} */ ({
      ok: false,
      message: 'Email is already confirmed',
    })
  }

  const { token: rawToken, storedToken } = generateOneTimeToken(fastify.config.AUTH_HASHED_TOKEN_ISSUANCE)
  const updates = [
    SQL`email_verify_token = ${storedToken}`,
    SQL`email_verify_token_exp = ${EMAIL_CONFIRM_TOKEN_EXP}`,
  ]

  const updateQuery = SQL`
          update users
          set ${SQL.glue(updates, ' , ')}
          where id = ${userId}
          returning username, email;
        `

  const queryResults = await client.query(updateQuery)
  const updatedUser = queryResults.rows.pop()

  return /** @type {const} */ ({
    ok: true,
    email: {
      sensitive: true,
      toEmail: updatedUser.email,
      subject: 'Verify your email address',
      text: verifyEmailBody({
        username: updatedUser.username,
        transport: fastify.config.TRANSPORT,
        host: fastify.config.HOST,
        token: rawToken,
      }),
    },
  })
}

/**
 * @param  {object} params Params for the email body
 * @param  {string} params.username
 * @param  { 'http' | 'https' } params.transport``
 * @param  {string} params.host
 * @param  {string} params.token
 * @returns { string } The body of the email
 */
export function verifyEmailBody ({ username, transport, host, token }) {
  return `Hi ${username},

Thanks for signing up for a Breadcrum.net account. Please verify your email address by clicking the link below.

${transport}://${host}/email_confirm?token=${token}

Thank you!`
}
