import { discoverFeed, validateFeed } from '#resources/sources/discover-feed.js'
import { createSourcesRoutes } from './sources-routes.js'

const sourcesRoutes = createSourcesRoutes({ discoverFeed, validateFeed })

/** @type {import('fastify').FastifyPluginAsync} */
export default async function routes (fastify, opts) {
  if (!fastify.config.SOURCES_ENABLED) return
  await sourcesRoutes(fastify, opts)
}
