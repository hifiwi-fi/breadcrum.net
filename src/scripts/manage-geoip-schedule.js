/** @import { RuntimeConfig } from '#config/env-schema.js' */
import { PgBoss } from 'pg-boss'
import { loadConfig } from '#config/config.js'
import { createRefreshGeoipQueue, refreshGeoipQName } from '#resources/geoip/refresh-geoip-queue.js'
import { defaultBossOptions } from '#resources/pgboss/default-job-options.js'
import { createGeoipRefreshConfig } from '#workers/geoip/index.js'

/** @param {'enable' | 'disable'} action @param {RuntimeConfig} config */
export async function manageGeoipSchedule (action, config) {
  if (action === 'enable') {
    if (!config.GEOIP_REFRESH_ENABLED) throw new Error('Set GEOIP_REFRESH_ENABLED=true to enable the schedule')
    if (!config.GEOIP_REFRESH_CRON.trim()) throw new Error('GEOIP_REFRESH_CRON must not be empty')
    try {
      createGeoipRefreshConfig(config)
    } catch (err) {
      throw new Error('Check MaxMind credentials and GeoIP artifact storage configuration', { cause: err })
    }
  }

  const boss = new PgBoss({
    ...defaultBossOptions,
    connectionString: config.DATABASE_URL,
    connectionTimeoutMillis: config.PG_CONNECTION_TIMEOUT_MS,
    migrate: false,
    schedule: false,
    supervise: false,
  })
  boss.on('error', () => console.error('pg-boss connection error'))
  try {
    await boss.start()
    if (action === 'enable') {
      await createRefreshGeoipQueue(boss)
      // pg-boss validates the expression before upserting the shared row.
      await boss.schedule(refreshGeoipQName, config.GEOIP_REFRESH_CRON, undefined, { tz: 'UTC' })
    } else {
      await boss.unschedule(refreshGeoipQName)
    }
  } finally {
    await boss.stop({ graceful: false })
  }
}

if (import.meta.main) {
  const [action, ...extra] = process.argv.slice(2)
  if ((action !== 'enable' && action !== 'disable') || extra.length > 0) {
    console.error('Usage: node src/scripts/manage-geoip-schedule.js enable|disable')
    process.exitCode = 1
  } else {
    try {
      await manageGeoipSchedule(action, loadConfig('worker'))
      console.log(`GeoIP refresh schedule ${action}d`)
    } catch {
      console.error(`Could not ${action} the GeoIP refresh schedule. Check database settings${action === 'enable' ? ' and GeoIP refresh settings (including GEOIP_REFRESH_ENABLED and GEOIP_REFRESH_CRON)' : ''}.`)
      process.exitCode = 1
    }
  }
}
