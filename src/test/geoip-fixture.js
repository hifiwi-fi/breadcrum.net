/** @import { TestContext } from 'node:test' */
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build } from './helper.js'

/**
 * Encode the small strings, integers, and maps used by this City fixture.
 * @typedef {string | number | { [key: string]: MmdbValue }} MmdbValue
 * @param {MmdbValue} value
 * @returns {Buffer}
 */
function encode (value) {
  if (typeof value === 'string') return Buffer.concat([Buffer.from([0x40 | Buffer.byteLength(value)]), Buffer.from(value)])
  if (typeof value === 'number') return Buffer.from([0xa1, value])
  const entries = Object.entries(value)
  return Buffer.concat([Buffer.from([0xe0 | entries.length]), ...entries.flatMap(([key, entry]) => [encode(key), encode(entry)])])
}

/** @param {TestContext} t */
export async function buildWithGeoipFixture (t) {
  const dir = await mkdtemp(join(tmpdir(), 'breadcrum-route-geoip-'))
  t.after(() => rm(dir, { recursive: true, force: true }))

  const left = encode({ country: { iso_code: 'US', names: { en: 'United States' } } })
  const right = encode({ country: { iso_code: 'CA', names: { en: 'Canada' } } })
  const tree = Buffer.alloc(6)
  // One 24-bit IPv4 node splits the address space into two /1s. Data pointers start at node_count + 16.
  tree.writeUIntBE(17, 0, 3)
  tree.writeUIntBE(17 + left.length, 3, 3)
  const database = Buffer.concat([
    tree, Buffer.alloc(16), left, right,
    Buffer.from('abcdef4d61784d696e642e636f6d', 'hex'),
    encode({ record_size: 24, node_count: 1, ip_version: 4, database_type: 'GeoLite2-City', binary_format_major_version: 2 }),
  ])
  await writeFile(join(dir, 'GeoLite2-City.mmdb'), database)

  return build(t, { GEOIP_DATA_DIR: dir, GEOIP_BOOTSTRAP_ENABLED: false })
}
