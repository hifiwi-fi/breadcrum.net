import { test, suite } from 'node:test'
import { strict as assert } from 'node:assert'
import { buildWithGeoipFixture } from '#test/geoip-fixture.js'
import { createTestUser } from '../pgboss/pgboss-test-utils.js'

/**
 * @param {Record<string, unknown>} geoip
 */
function assertGeoipShape (geoip) {
  assert.ok(geoip, 'GeoIP data should be present')
  assert.strictEqual(typeof geoip, 'object')
  assert.ok('country_iso' in geoip)
  assert.ok('country_name' in geoip)
  assert.ok('flag_emoji' in geoip)
  assert.ok('region_iso' in geoip)
  assert.ok('region_name' in geoip)
  assert.ok('city_name' in geoip)
  assert.ok('time_zone' in geoip)
}

await suite('admin users geoip', async () => {
  await test('admin users geoip', async (t) => {
    const app = await buildWithGeoipFixture(t)

    await t.test('returns geoip enrichment for last seen and registration IPs', async (t) => {
      const adminUser = await createTestUser(app, t, { admin: true })

      await app.pg.query('update users set registration_ip = $1 where id = $2', ['192.0.2.1', adminUser.userId])
      await app.pg.query('update auth_tokens set ip = $1 where owner_id = $2', ['1.1.1.1', adminUser.userId])

      const response = await app.inject({
        method: 'GET',
        url: '/api/admin/users?per_page=50',
        headers: {
          authorization: `Bearer ${adminUser.token}`
        }
      })

      assert.equal(response.statusCode, 200)
      const body = response.json()

      const adminRecord = body.data.find((/** @type {{ id: string }} */ user) => user.id === adminUser.userId)
      assert.ok(adminRecord, 'Should include admin user record in response')

      assertGeoipShape(adminRecord.geoip)
      assertGeoipShape(adminRecord.registration_geoip)
      assert.equal(adminRecord.geoip.country_iso, 'US')
      assert.equal(adminRecord.registration_geoip.country_iso, 'CA')
    })
  })
})
