/** @import { FastifyReply } from 'fastify' */
import fp from 'fastify-plugin'
import path from 'path'

const __dirname = import.meta.dirname
const publicRoot = path.join(__dirname, '../../../public')

/**
 * This plugins adds fastify-static
 *
 * @see https://github.com/fastify/fastify-static
 */
export default fp(async function (fastify, _) {
  const staticOpts = {
    redirect: true,
    maxAge: fastify.config.ENV === 'production' ? 600000 : 0,
    lastModified: true,
    setHeaders: setStaticHeaders,
  }

  fastify.register(import('@fastify/static'), {
    logLevel: 'silent',
    root: publicRoot,
    prefix: '/',
    ...staticOpts,
  })

  // Admin Routes auth protection
  fastify.register(async function (fastify, _) {
    fastify.addHook('preHandler', fastify.auth([
      fastify.verifyJWT,
      fastify.verifyAdmin,
    ], {
      relation: 'and',
    }))
    fastify.register(import('@fastify/static'), {
      logLevel: 'silent',
      root: path.join(publicRoot, 'admin'),
      prefix: '/',
      ...staticOpts,
    })
  }, { prefix: '/admin' })
}, {
  name: 'static',
  dependencies: ['compress', 'auth', 'jwt', 'helmet'],
})

/**
 * @param {FastifyReply} reply
 * @param {string} filepath
 */
function setStaticHeaders (reply, filepath) {
  const relname = path.relative(publicRoot, filepath).split(path.sep).join('/')

  // Browsers perform service worker update checks against this stable URL.
  // Do not let the static server or an intermediate cache hide a fresh worker.
  if (relname === 'service-worker.js') {
    reply.header('Cache-Control', 'no-cache, no-store, must-revalidate')
    return
  }

  if (relname === 'manifest.webmanifest') reply.header('Cache-Control', 'no-cache')
}
