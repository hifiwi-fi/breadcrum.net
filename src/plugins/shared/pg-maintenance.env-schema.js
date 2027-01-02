/** @import { JSONSchema } from 'json-schema-to-ts' */

// Data only: this module must not import application or instrumented libraries.

export const maintenancePgEnvSchema = /** @type {const} @satisfies {JSONSchema} */ ({
  properties: {
    MAINTENANCE_DATABASE_URL: {
      type: 'string',
      default: 'postgres://breadcrum_maintenance_dev:breadcrum_dev@localhost/breadcrum',
      minLength: 1,
    },
  },
  required: ['MAINTENANCE_DATABASE_URL'],
})
