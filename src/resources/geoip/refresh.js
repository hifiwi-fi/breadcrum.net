/** @import { GeoipStorage, GeoipManifest } from './storage.js' */
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AddressNotFoundError, Reader } from '@maxmind/geoip2-node'
import { downloadMaxMindDatabase, GeoipValidationError, sha256File } from './geoip-download.js'
import { getPreviousGeoipReleases } from './storage.js'

export { GeoipValidationError }

const editionId = 'GeoLite2-City'

/**
 * Download and publish a validated GeoLite2-City release, leaving the current
 * manifest untouched on a skip or before the release upload has completed.
 * Repair ignores MaxMind validators and reuploads even if the digest is unchanged.
 * @param {{ storage: GeoipStorage, accountId: string, licenseKey: string, repair?: boolean | undefined, signal?: AbortSignal | undefined }} options
 * @returns {Promise<'refreshed' | 'skipped'>}
 */
export async function refreshGeoip ({ storage, accountId, licenseKey, repair = false, signal }) {
  signal?.throwIfAborted()
  const current = await storage.getCurrentManifest(signal)
  signal?.throwIfAborted()
  const tempDir = await mkdtemp(join(tmpdir(), 'geoip-refresh-'))
  try {
    const result = await downloadMaxMindDatabase({
      accountId, licenseKey, editionId, tempDir, validators: repair ? undefined : current?.maxmind, signal,
    })
    if (!result) return 'skipped'
    const { mmdbPath, maxmind, archiveSha256 } = result

    signal?.throwIfAborted()
    const reader = await Reader.open(mmdbPath).catch(cause => {
      signal?.throwIfAborted()
      if ((/** @type {NodeJS.ErrnoException} */ (cause)).code) throw cause
      throw new GeoipValidationError('GeoIP database could not be opened.', { cause })
    })
    signal?.throwIfAborted()
    try {
      // city() checks the database edition before looking up the address.
      reader.city('0.0.0.0')
    } catch (cause) {
      if (!(cause instanceof AddressNotFoundError)) {
        throw new GeoipValidationError('GeoIP database does not support City lookups.', { cause })
      }
    }

    const sha256 = await sha256File(mmdbPath, signal)
    if (!repair && sha256 === current?.sha256) return 'skipped'

    // Reject validators the manifest cannot store before touching either release object.
    for (const [name, value] of Object.entries(maxmind)) {
      if (value !== undefined && (value.length === 0 || /[^\x20-\x7e\xa0-\xff]/.test(value))) {
        throw new GeoipValidationError(`Invalid GeoIP MaxMind ${name} validator.`)
      }
    }

    const { size } = await stat(mmdbPath)
    const release = { sha256, size, publishedAt: new Date().toISOString() }
    const metadata = { ...release, editionId, maxmind, archiveSha256 }
    /** @type {GeoipManifest} */
    const manifest = { ...release, editionId, maxmind, previousReleases: getPreviousGeoipReleases(release, current) }
    signal?.throwIfAborted()
    // Returning and repaired digests may have missing or damaged objects.
    await storage.uploadRelease(release, mmdbPath, metadata, signal)
    signal?.throwIfAborted()
    await storage.publishCurrentManifest(manifest, signal)
    return 'refreshed'
  } finally {
    await rm(tempDir, { recursive: true, force: true })
  }
}
