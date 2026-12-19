/**
 * @import { FastifyInstance } from 'fastify'
 * @import { WorkHandler } from 'pg-boss'
 * @import { RuntimeConfig } from '#config/env-schema.js'
 */
import { createGeoipStorage } from '#resources/geoip/storage.js'
import { GeoipValidationError, refreshGeoip } from '#resources/geoip/refresh.js'

/** @param {RuntimeConfig} config */
export function createGeoipRefreshConfig (config) {
  if ((config.ENV === 'production' || config.NODE_ENV === 'production') && config.GEOIP_STORAGE_DRIVER !== 'b2') {
    throw new Error('Production GeoIP refresh requires GEOIP_STORAGE_DRIVER=b2')
  }
  const accountId = config.MAXMIND_ACCOUNT_ID?.trim()
  const licenseKey = config.MAXMIND_LICENSE_KEY?.trim()
  if (!accountId || !licenseKey) throw new Error('MaxMind account ID and license key are required')
  return {
    accountId,
    licenseKey,
    storage: createGeoipStorage({
      ...config,
      GEOIP_B2_ACCESS_KEY_ID: config.GEOIP_B2_WRITE_ACCESS_KEY_ID,
      GEOIP_B2_SECRET_ACCESS_KEY: config.GEOIP_B2_WRITE_SECRET_ACCESS_KEY,
    }),
  }
}

/**
 * @param {FastifyInstance} fastify
 * @param {ReturnType<typeof createGeoipRefreshConfig>} options
 * @returns {WorkHandler<unknown>}
 */
export function makeGeoipRefreshProcessor (fastify, options) {
  const outcomes = fastify.otel.meter.createCounter('breadcrum_geoip_refresh_jobs', {
    description: 'GeoIP refresh jobs by outcome',
  })
  const duration = fastify.otel.meter.createHistogram('breadcrum_geoip_refresh_seconds', {
    description: 'GeoIP refresh job duration',
    unit: 's',
  })
  return async jobs => {
    for (const { id, signal } of jobs) {
      const start = performance.now()
      let outcome = 'failed'
      try {
        outcome = await refreshGeoip({ ...options, signal })
        fastify.log.info({ jobId: id, outcome }, 'GeoIP refresh finished')
      } catch (err) {
        if (err instanceof GeoipValidationError) outcome = 'validation-failed'
        if (signal.aborted) outcome = 'aborted'
        fastify.log.warn({ jobId: id, outcome }, 'GeoIP refresh did not complete')
        // pg-boss and Sentry persist errors; SDK errors can include signed URLs or headers.
        throw new Error(`GeoIP refresh: ${outcome}`)
      } finally {
        outcomes.add(1, { outcome })
        duration.record((performance.now() - start) / 1000, { outcome })
      }
    }
  }
}
