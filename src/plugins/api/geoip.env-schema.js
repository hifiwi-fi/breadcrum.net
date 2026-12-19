/** @import { JSONSchema } from 'json-schema-to-ts' */

// Data only: this module must not import application or instrumented libraries.

export const geoipStorageEnvSchema = /** @type {const} @satisfies {JSONSchema} */ ({
  properties: {
    GEOIP_STORAGE_DRIVER: { type: 'string', enum: ['local', 'b2'], default: 'local' },
    GEOIP_STORAGE_PREFIX: { type: 'string', minLength: 1, default: 'geoip' },
    GEOIP_STORE_DIR: { type: 'string', minLength: 1, default: 'data/geoip-store' },
    GEOIP_B2_BUCKET: { type: 'string' },
    GEOIP_B2_ENDPOINT: { type: 'string' },
    GEOIP_B2_REGION: { type: 'string' },
  },
  required: [],
})

export const geoipEnvSchema = /** @type {const} @satisfies {JSONSchema} */ ({
  properties: {
    GEOIP_BOOTSTRAP_ENABLED: { type: 'boolean', default: true },
    GEOIP_DATA_DIR: { type: 'string', minLength: 1, default: 'data/geoip' },
    GEOIP_B2_READ_ACCESS_KEY_ID: { type: 'string' },
    GEOIP_B2_READ_SECRET_ACCESS_KEY: { type: 'string' },
  },
  required: [],
})
