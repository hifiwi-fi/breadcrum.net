import { schemaSourceParams } from './schemas/source-base.js'
import { schemaSourceDiscover, schemaSourceDiscoveryResponse } from './schemas/schema-source-discovery.js'
import { schemaSourceList, schemaSourceRead } from './schemas/schema-source-read.js'
import { schemaSourceConflict, schemaSourceCreate, schemaSourceUpdate } from './schemas/schema-source-write.js'
import { followSource, getSource, listSources, setSourceEnabled, unfollowSource } from './sources-queries.js'

/**
 * @import { FastifyPluginAsyncJsonSchemaToTs } from '@fastify/type-provider-json-schema-to-ts'
 * @import { preHandlerAsyncHookHandler } from 'fastify'
 * @import { TypeSourceCandidate } from './schemas/schema-source-discovery.js'
 * @typedef {FastifyPluginAsyncJsonSchemaToTs<{
 *   SerializerSchemaOptions: { deserialize: [{ pattern: { type: 'string'; format: 'date-time' }; output: Date | null }] }
 * }>} SourcesPlugin
 */

/**
 * @param {{discoverFeed: (url: string) => Promise<TypeSourceCandidate[]>, validateFeed: (url: string) => Promise<TypeSourceCandidate>}} discovery
 * @returns {SourcesPlugin}
 */
export function createSourcesRoutes ({ discoverFeed, validateFeed }) {
  return async function sourcesRoutes (fastify) {
    const limit = fastify.config.SOURCES_MAX_PER_USER
    const tags = ['sources']
    const authenticated = fastify.auth([fastify.verifyJWT])
    const canMutate = fastify.auth([fastify.verifyJWT, fastify.notDisabled], { relation: 'and' })
    const checkOwnerLimit = fastify.createRateLimit?.({
      max: 5,
      timeWindow: '1 minute',
      keyGenerator: request => `sources:owner:${request.user.id}`,
    })

    /** @type {preHandlerAsyncHookHandler} */
    const limitOwner = async (request, reply) => {
      if (!checkOwnerLimit) return
      // The route's onRequest hook already ran the IP limiter, so use the manual check.
      const result = await checkOwnerLimit(request)
      if (!result.isAllowed && result.isExceeded) {
        reply.header('retry-after', result.ttlInSeconds)
        return reply.tooManyRequests('Too many source requests. Try again in a minute.')
      }
    }

    fastify.get('/', {
      preHandler: authenticated,
      schema: { tags, response: { 200: schemaSourceList } },
    }, async (request, reply) => {
      const sources = await listSources(fastify.pg, request.user.id)
      return reply.code(200).send({ sources, count: sources.length, limit })
    })

    fastify.get('/:id', {
      preHandler: authenticated,
      schema: { tags, params: schemaSourceParams, response: { 200: schemaSourceRead } },
    }, async (request, reply) => {
      const source = await getSource(fastify.pg, request.user.id, request.params.id)
      if (!source) return reply.notFound('Followed source not found')
      return reply.code(200).send(source)
    })

    fastify.post('/discover', {
      preHandler: [canMutate, limitOwner],
      config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
      schema: { tags, body: schemaSourceDiscover, response: { 200: schemaSourceDiscoveryResponse } },
    }, async (request, reply) => {
      let candidates
      try {
        candidates = await discoverFeed(request.body.url)
      } catch {
        return reply.unprocessableEntity('Unable to discover a public RSS or Atom feed at this URL')
      }
      return reply.code(200).send({ candidates })
    })

    fastify.post('/', {
      preHandler: [canMutate, limitOwner],
      config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
      schema: { tags, body: schemaSourceCreate, response: { 201: schemaSourceRead, 409: schemaSourceConflict } },
    }, async (request, reply) => {
      let candidate
      try {
        candidate = await validateFeed(request.body.feed_url)
      } catch {
        return reply.unprocessableEntity('Unable to validate this public RSS or Atom feed')
      }
      const result = await fastify.pg.transact(client => followSource(client, request.user.id, candidate, limit))
      if ('forbidden' in result) return reply.forbidden()
      if ('conflict' in result) {
        return reply.code(409).send({
          statusCode: 409,
          error: 'Conflict',
          code: result.conflict,
          message: result.conflict === 'SOURCE_ALREADY_FOLLOWED'
            ? 'You already follow this source'
            : 'You have reached the limit for followed sources',
          limit,
        })
      }
      return reply.code(201).send(result.source)
    })

    fastify.put('/:id', {
      // Fastify's default coercion can otherwise interpret null as false.
      preValidation: async (request, reply) => {
        if (typeof request.body?.enabled !== 'boolean') return reply.badRequest('enabled must be a boolean')
      },
      preHandler: canMutate,
      schema: { tags, params: schemaSourceParams, body: schemaSourceUpdate, response: { 200: schemaSourceRead } },
    }, async (request, reply) => {
      const source = await setSourceEnabled(fastify.pg, request.user.id, request.params.id, request.body.enabled)
      if (!source) return reply.notFound('Followed source not found')
      return reply.code(200).send(source)
    })

    fastify.delete('/:id', {
      preHandler: canMutate,
      schema: { tags, params: schemaSourceParams },
    }, async (request, reply) => {
      if (!await unfollowSource(fastify.pg, request.user.id, request.params.id)) {
        return reply.notFound('Followed source not found')
      }
      return reply.code(204).send()
    })
  }
}
