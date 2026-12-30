/** @import { JSONSchema } from 'json-schema-to-ts' */

// Data only: this module must not import application or instrumented libraries.

export const pgbossSharedEnvSchema = /** @type {const} @satisfies {JSONSchema} */ ({
  properties: {
    PGBOSS_DATABASE_URL: {
      type: 'string',
      default: 'postgres://breadcrum_pgboss_dev:breadcrum_dev@localhost/breadcrum',
      minLength: 1,
    },
  },
  required: ['PGBOSS_DATABASE_URL'],
})
