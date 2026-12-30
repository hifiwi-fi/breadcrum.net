import fp from 'fastify-plugin'
import nodemailer from 'nodemailer'
import SQL from '@nearform/sql'

/**
 * @import { Transporter } from 'nodemailer'
 * @import SMTPTransport from 'nodemailer/lib/smtp-transport/index.js'
 */

export { emailEnvSchema } from './email.env-schema.js'

/**
 * This plugins adds nodemailer
 *
 * @see https://github.com/nodemailer/nodemailer
 */
export default fp(async function (fastify, _) {
  /**
   * @type {Transporter | undefined}
   */
  let transport
  const emailSendingEnabled = fastify.config.EMAIL_SENDING === true
  const transportConfig = [
    ['SMTP_HOST', fastify.config.SMTP_HOST],
    ['SMTP_PORT', fastify.config.SMTP_PORT],
    ['SMTP_SECURE', fastify.config.SMTP_SECURE],
    ['SMTP_USER', fastify.config.SMTP_USER],
    ['SMTP_PASS', fastify.config.SMTP_PASS],
  ]
  const missingTransportConfig = transportConfig
    .filter(([key, value]) => {
      if (key === 'SMTP_SECURE') {
        return value === undefined || value === null
      }
      return value === undefined || value === null || value === ''
    })
    .map(([key]) => key)

  if (missingTransportConfig.length > 0) {
    fastify.log.warn({
      emailSendingEnabled,
      missingTransportConfig,
    }, 'SMTP transport not configured due to missing settings.')
  }

  if (emailSendingEnabled && missingTransportConfig.length === 0) {
    /** @type {SMTPTransport.Options} */
    const opts = {
      host: fastify.config.SMTP_HOST,
      port: fastify.config.SMTP_PORT,
      secure: fastify.config.SMTP_SECURE,
      auth: {
        user: fastify.config.SMTP_USER,
        pass: fastify.config.SMTP_PASS,
      },
      logger: fastify.log,
      pool: false, // Throws errors when the pool times out
    }
    transport = nodemailer.createTransport(opts)
  }

  if (fastify.config.ENV === 'production' && !transport) {
    throw new Error('SMTP transport must be configured in production (set EMAIL_SENDING=true and SMTP_* settings)')
  }

  /**
   * Adds an unsubscribe line to a text email
   * @param {Object} options
   * @param {string} options.text    The text boy of the email
   * @param {string} options.toEmail The email address to unsubscribe
   */
  function addUnsubscribeLine ({ text, toEmail }) {
    const formatted = (
      text.trim() +
          '\n\n' +
          `Click here to unsubscribe: ${fastify.config.TRANSPORT}://${fastify.config.HOST}/unsubscribe?email=${toEmail}` +
          '\n'
    )
    return formatted
  }

  fastify.decorate('sendEmail',
    /**
     * Send an email
     * @param {Object} options
     * @param {string} options.text    The text boy of the email
     * @param {string} options.toEmail The email address to sent to
     * @param {string} options.subject The email subject
     * @param {boolean} [options.sensitive] Whether the message contains a credential
     * @param {boolean} [options.includeUnsubscribe] Whether to include an unsubscribe link
     */
    async function sendEmail ({
      toEmail,
      subject,
      text,
      includeUnsubscribe,
      sensitive = false,
    }) {
      if (transport) {
      // If A transport is configured
        try {
          const blackholeResults = await fastify.pg.query(SQL`
            select email, bounce_count, disabled
            from email_blackhole
            where email = ${toEmail}
            fetch first row only;
          `)
          if (blackholeResults.rows.length === 0 || blackholeResults.rows[0].disabled === false) {
            const results = await transport.sendMail({
              from: `"Breadcrum.net 🥖" <${fastify.config.APP_EMAIL}>`,
              to: toEmail,
              subject,
              text: includeUnsubscribe ? addUnsubscribeLine({ text, toEmail }) : text,
              headers: {
                'List-Unsubscribe': `<${fastify.config.TRANSPORT}://${fastify.config.HOST}/api/user/email/unsubscribe?email=${toEmail}>`,
                'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
              },
            })
            fastify.log.info({ toEmail, messageId: results.messageId }, `Sent email: ${toEmail}`)
            return results
          } else {
            fastify.log.warn({ toEmail, subject }, `Skipping message to blackholed email address: ${toEmail}`)
          }
        } catch (err) {
        // Never throw, just log
          fastify.log.error(new Error('Error sending email', { cause: err }))
        }
      } else {
        fastify.log.warn({ toEmail, subject, ...(!sensitive && { text }) }, 'No SMTP transport configured')
      }
    })
}, {
  name: 'email',
  dependencies: ['env', 'pg'],
})
