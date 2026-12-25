import SQL from '@nearform/sql'
import { userEditableUserProps } from '../../schemas/user-base.js'

/**
 * @import { FastifyPluginAsyncJsonSchemaToTs } from '@fastify/type-provider-json-schema-to-ts'
 */

/**
 * Unsubscribe an email address no matter what
 * @type {FastifyPluginAsyncJsonSchemaToTs}
 * @returns {Promise<void>}
 */
export default async function unsubscribeEmailRoute (fastify, _opts) {
  fastify.route({
    url: '/',
    method: [
      'POST',
      'GET',
    ],
    schema: {
      tags: ['user'],
      querystring: {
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
          },
        },
      },
    },
    handler: async function unsubscribeEmailHandler (request, _reply) {
      const { email } = request.query
      await fastify.pg.query(SQL`select breadcrum_auth.unsubscribe(${email})`)
      return /** @type {const} */ ({ status: 'ok' })
    },
  })
}
