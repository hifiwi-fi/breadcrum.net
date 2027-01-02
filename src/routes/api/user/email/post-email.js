import { generateOneTimeToken } from '#lib/auth-tokens.js'
/**
 * @import { FastifyPluginAsyncJsonSchemaToTs } from '@fastify/type-provider-json-schema-to-ts'
 */

import SQL from '@nearform/sql'
import { EMAIL_CONFIRM_TOKEN_EXP } from './email-confirm-tokens.js'
import { userEditableUserProps } from '../schemas/user-base.js'
import { resolveEmail } from 'resolve-email'

/**
 * Update the email address by setting a pending_email_update field.
 * @type {FastifyPluginAsyncJsonSchemaToTs}
 */
export async function postEmailRoute (fastify, _opts) {
  fastify.post(
    '/',
    {
      preHandler: fastify.auth([fastify.verifyJWT]),
      config: {
        rateLimit: {
          max: 5,
          timeWindow: '1 minute',
        },
      },
      schema: {
        tags: ['user'],
        body: {
          type: 'object',
          additionalProperties: false,
          properties: {
            email: userEditableUserProps.properties.email,
          },
          required: ['email'],
        },
        response: {
          202: {
            type: 'object',
            additionalProperties: false,
            properties: {
              status: {
                type: 'string', enum: ['ok']
              },
              oldEmail: { type: 'string', format: 'email' },
              newEmail: { type: 'string', format: 'email' },
              message: { type: 'string' },
            },
          },
          409: {
            type: 'object',
            required: ['statusCode', 'error', 'message'],
            properties: {
              statusCode: { type: 'integer' },
              error: { type: 'string' },
              message: { type: 'string' },
            },
          },
          422: {
            type: 'object',
            required: ['statusCode', 'error', 'message'],
            properties: {
              statusCode: { type: 'integer' },
              error: { type: 'string' },
              message: { type: 'string' },
            },
          },
        },
      },
    },
    async function postEmailHandler (request, reply) {
      const tx = await fastify.pg.transact(async client => {
        const userId = request.user.id
        const { email } = request.body

        const existingUserEmailQuery = SQL`
          select id, email
          from users
          where email = ${email}
          fetch first row only;
        `

        const results = await client.query(existingUserEmailQuery)
        const hasExistingUserEmail = results.rows.length > 0

        if (hasExistingUserEmail) {
          return /** @type {const} */ ({
            ok: false,
            kind: 'conflict',
            message: 'An account already exists with the requested email address',
          })
        }

        // Check if the new email is blackholed
        const blackholeCheckQuery = SQL`
          select email, disabled
          from email_blackhole
          where email = ${email} and disabled = true
          fetch first row only;
        `

        const blackholeResults = await client.query(blackholeCheckQuery)
        const isBlackholed = blackholeResults.rows.length > 0

        if (isBlackholed) {
          return /** @type {const} */ ({
            ok: false,
            kind: 'unprocessableEntity',
            message: 'This email address cannot be used due to previous delivery issues. Please try a different email address or contact support@breadcrum.net for assistance.',
          })
        }

        // Only validate email if EMAIL_VALIDATION is enabled
        if (fastify.config.EMAIL_VALIDATION) {
          const { emailResolves, mxRecords, error: emailError } = await resolveEmail(email)

          request.log[emailError ? 'error' : 'info']({
            email,
            emailResolves,
            mxRecords,
            emailError,
          })

          if (!emailResolves) {
            return /** @type {const} */ ({
              ok: false,
              kind: 'unprocessableEntity',
              message: 'There are problems with this email address, please try a different one.',
            })
          }
        }

        const { token: rawToken, storedToken } = generateOneTimeToken()
        const updates = [
          SQL`pending_email_update = ${email}`,
          SQL`pending_email_update_token = ${storedToken}`,
          SQL`pending_email_update_token_exp = ${EMAIL_CONFIRM_TOKEN_EXP}`,
        ]

        const updateQuery = SQL`
          update users
          set ${SQL.glue(updates, ' , ')}
          where id = ${userId}
          returning username, email, pending_email_update;
        `

        const queryResults = await client.query(updateQuery)
        const updatedUser = queryResults.rows.pop()

        return /** @type {const} */ ({ ok: true, updatedUser, rawToken })
      })

      if (!tx.ok) {
        if (tx.kind === 'conflict') {
          return reply.code(409).send({ statusCode: 409, error: 'Conflict', message: tx.message })
        }
        return reply.code(422).send({ statusCode: 422, error: 'Unprocessable Entity', message: tx.message })
      }

      const { updatedUser, rawToken } = tx
      const verifyEmailSendJob = fastify.sendEmail({
        sensitive: true,
        toEmail: updatedUser.pending_email_update,
        subject: 'Verify your updated email address',
        text: verifyEmailUpdateBody({
          username: updatedUser.username,
          host: fastify.config.HOST,
          transport: fastify.config.TRANSPORT,
          token: rawToken,
          oldEmail: updatedUser.email,
          newEmail: updatedUser.pending_email_update,
        }),
      })

      const notifyEmailSendJob = fastify.sendEmail({
        toEmail: updatedUser.email,
        subject: verifyEmailSubject,
        text: notifyOldEmailBody({
          username: updatedUser.username,
          oldEmail: updatedUser.email,
          newEmail: updatedUser.pending_email_update,
        }),
      })

      reply.code(202).send({
        status: 'ok',
        oldEmail: updatedUser.email,
        newEmail: updatedUser.pending_email_update,
        message: 'The newEmail will replace the active oldEmail after the user clicks the confirmation link sent to their newEmail addreess.',
      })

      await reply
      // Request finished

      await Promise.all([
        verifyEmailSendJob,
        notifyEmailSendJob,
      ])
    }
  )
}

export const verifyEmailSubject = 'Email update request notificaiton'

/**
 * @param {object} params
 * @param  {'http' | 'https'} params.transport
 * @param  {string} params.oldEmail
 * @param  {string} params.newEmail
 * @param  {string} params.username
 * @param  {string} params.host
 * @param  {string} params.token
 * @return {string}
 */
export function verifyEmailUpdateBody ({ transport, oldEmail, newEmail, username, host, token }) {
  return `Hi ${username},

If you requested to change your Breadcrum.net account email address from ${oldEmail} to ${newEmail}, click the following link to confirm the change.

${transport}://${host}/email_confirm?token=${token}&update=${true}

If you did not request this change, please immediately change your password and contact support@breadcrum.net

Thank you!`
}

/**
 * @param {object} params
 * @param  {string} params.oldEmail
 * @param  {string} params.newEmail
 * @param  {string} params.username
 * @return {string}
 */
function notifyOldEmailBody ({ username, oldEmail, newEmail }) {
  return `Hi ${username},

If you requested to change your Breadcrum.net account email address from ${oldEmail} to ${newEmail}, please check your inbox for ${newEmail} for a confirmation link to finish the email update process.

If you did not request this change, please immediately change your password and contact support@breadcrum.net

Thank you!`
}
