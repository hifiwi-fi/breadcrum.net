/** @import { JSONSchema } from 'json-schema-to-ts' */

// Data only: this module must not import application or instrumented libraries.

export const apiPgEnvSchema = /** @type {const} @satisfies {JSONSchema} */ ({
  properties: {
    DATABASE_URL: {
      type: 'string',
      default: 'postgres://breadcrum_app_dev:breadcrum_dev@localhost/breadcrum',
      minLength: 1,
    },
  },
  required: ['DATABASE_URL'],
})
