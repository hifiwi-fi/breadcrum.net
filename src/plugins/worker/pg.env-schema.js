/** @import { JSONSchema } from 'json-schema-to-ts' */

// Data only: this module must not import application or instrumented libraries.

export const workerPgEnvSchema = /** @type {const} @satisfies {JSONSchema} */ ({
  properties: {
    WORKER_DATABASE_URL: {
      type: 'string',
      default: 'postgres://breadcrum_worker_dev:breadcrum_dev@localhost/breadcrum',
      minLength: 1,
    },
  },
  required: ['WORKER_DATABASE_URL'],
})
