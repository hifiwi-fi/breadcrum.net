import multipart from '@fastify/multipart'
import fp from 'fastify-plugin'
import { MAX_IMPORT_BYTES } from '#resources/bookmarks/import/import-limits.js'

export default fp(async function multipartPlugin (fastify) {
  await fastify.register(multipart, {
    limits: {
      files: 1,
      fileSize: MAX_IMPORT_BYTES + 1,
      fields: 1,
      fieldNameSize: 32,
      fieldSize: 16 * 1024,
      parts: 3,
    },
  })
}, { name: 'multipart' })
