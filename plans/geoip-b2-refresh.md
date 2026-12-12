# GeoIP refresh through Backblaze B2

The worker refreshes `GeoLite2-City` from MaxMind, and the API reads the published artifact directly from local or B2 storage at startup.
ASN is out of scope.
Production provisioning and cutover have not been performed.

## How it works

- `src/workers/geoip/index.js` runs the `refresh-geoip` job registered by `src/plugins/worker/pgboss.js`.
- `src/resources/geoip/refresh.js` checks MaxMind validators, verifies the archive checksum, extracts and opens the City MMDB, and hashes the database itself.
- `src/resources/geoip/storage.js` uploads the MMDB and metadata under a content-addressed key, then publishes `current.json` last. A failure before publication leaves the existing pointer in place.
- `src/plugins/api/geoip.js` validates the size, SHA-256, and City database before atomically replacing the local file. If the current release fails, the API can try retained releases without replacing a usable cache with an older fallback. If there is no usable database, startup continues without GeoIP lookups.

The default object prefix is `geoip/GeoLite2-City/`:

```text
geoip/GeoLite2-City/current.json
geoip/GeoLite2-City/releases/<mmdb-sha256>/GeoLite2-City.mmdb
geoip/GeoLite2-City/releases/<mmdb-sha256>/metadata.json
```

The pointer records the current digest, size, object keys, MaxMind validators, and up to two distinct previous known-good releases.
The worker does not delete objects; a bucket lifecycle rule that expires current versions by age could delete a still-referenced database when MaxMind has no updates.
If cleanup is needed, pause writers, read the current pointer, preserve every referenced object, and remove only unreferenced releases after a grace period for readers holding an older pointer.
B2 lifecycle rules can separately expire old *versions* of rewritten keys without expiring the current version of a referenced key.

## Configuration

| Scope | Setting | Default / purpose |
| --- | --- | --- |
| Shared | `GEOIP_STORAGE_DRIVER` | `local`; set to `b2` on both roles for B2 |
| Shared | `GEOIP_STORAGE_PREFIX` | `geoip` |
| Shared | `GEOIP_STORE_DIR` | `data/geoip-store`; filesystem artifact store, separate from the API cache |
| Shared | `GEOIP_B2_BUCKET`, `GEOIP_B2_ENDPOINT`, `GEOIP_B2_REGION` | Required for B2; use the bucket's HTTPS S3-compatible endpoint and region |
| Worker | `GEOIP_REFRESH_ENABLED` | `false`; enables consumption, not the shared schedule |
| Schedule command | `GEOIP_REFRESH_CRON` | `0 5 * * *` (05:00 UTC); applied by `manage-geoip-schedule enable` |
| Worker | `MAXMIND_ACCOUNT_ID`, `MAXMIND_LICENSE_KEY` | Required for MaxMind refresh |
| Worker | `GEOIP_B2_WRITE_ACCESS_KEY_ID`, `GEOIP_B2_WRITE_SECRET_ACCESS_KEY` | B2 reader/writer for the GeoIP bucket and prefix; no delete access needed |
| API | `GEOIP_BOOTSTRAP_ENABLED` | `true`; set to `false` to use only a pre-seeded local cache |
| API | `GEOIP_DATA_DIR` | `data/geoip`; contains `GeoLite2-City.mmdb` |
| API | `GEOIP_B2_READ_ACCESS_KEY_ID`, `GEOIP_B2_READ_SECRET_ACCESS_KEY` | B2 read-only key for the GeoIP bucket and prefix |

Worker startup never edits the shared pg-boss schedule, so a rolling restart or an incompletely configured replica cannot remove or overwrite it.
Production refresh requires B2; the local driver is intended for development.
The API ignores worker-only settings and never uses MaxMind credentials or the B2 write key.
Separate variable names do not isolate app-wide Fly secrets from other process groups; provide credentials with role-scoped delivery, or use separate apps if strict secret isolation is required.

## Local development and validation

The default local store and disabled refresh work without credentials.
To populate local storage once, provide MaxMind credentials in the environment or the root `.env`, then run `pnpm run refresh-geoip`.
The command defaults to local storage even if `GEOIP_STORAGE_DRIVER=b2` is set in the environment.
Restart the API to bootstrap the published local artifact.
A running API watches its local file for atomic replacement, but does not poll the artifact store; a new B2 release takes effect when the API next starts.
Fastify CLI inspection reads only the existing API cache and does not bootstrap from artifact storage.

Run the focused tests without external credentials:

```sh
node --test --test-reporter=dot src/resources/geoip src/plugins/api/geoip.test.js src/test/runtime/worker-activation.test.js
```

## Rollout and rollback

1. In an authorized rollout, create a private B2 bucket and prefix-scoped application keys. Grant the worker key `listFiles`, `readFiles`, and `writeFiles`; grant the API key `listFiles` and `readFiles` only.
2. Confirm there are no existing writers, or follow the pause procedure below. Supply the worker settings and run `pnpm run refresh-geoip --b2` against the intended bucket. This explicitly writes to B2 and bypasses queue exclusivity.
3. Verify `current.json` and its referenced objects. Start a staging API with the read key and an empty `GEOIP_DATA_DIR`, and verify an actual GeoIP lookup, not just application health.
4. Configure the production API to read the seeded bucket before relying on the new image on clean machines. Enable `GEOIP_REFRESH_ENABLED` for the consumers, then run `pnpm run manage-geoip-schedule enable` once against the target pg-boss database. Check `breadcrum_geoip_refresh_jobs` and `breadcrum_geoip_refresh_seconds` for failures.

The credentialed smoke test and production rollout must be run separately; normal CI uses deterministic fixtures, mock MaxMind/S3 responses, and local storage.
Release and deploy jobs still pre-seed the image from MaxMind as a transitional fallback; remove that path and its build credentials after validating B2 cutover.

### Pause, repair, and rollback

1. Run `pnpm run manage-geoip-schedule disable` to remove the shared schedule. This does not cancel dispatched, queued, retrying, or active jobs.
2. With consumption still enabled, let dispatched and active work drain. Use the live `/api/admin/pgboss/states` counts for `refresh-geoip`, not the cached queue summary. Disable GeoIP consumption across all replicas and wait for old worker processes and in-flight handlers to exit; an empty queue alone is not a write barrier. Make sure no one-shot writer is running before editing the pointer, and check for any late-enqueued jobs before re-enabling consumption.
3. If the manifest is intact but its current object is missing or corrupted, run `pnpm run refresh-geoip --b2 --repair`. This bypasses both MaxMind validators and the same-digest skip and uploads a fully validated release before updating the pointer.
4. To roll back instead, promote a retained release in `current.json`, including its digest, size, keys, and timestamp. Remove it from `previousReleases` and clear `maxmind` validators so a later refresh rechecks upstream. Restart API instances and keep the schedule disabled until it is safe to accept upstream again.

Manifest writes are atomic, but not conditional; scheduled refresh, one-shot refresh, and manual pointer edits must not overlap.
If a manifest PUT times out or loses its response, re-read `current.json` before assuming cutover did not happen.

## References

- [Backblaze B2 S3-compatible endpoints](https://www.backblaze.com/docs/cloud-storage-call-the-s3-compatible-api)
- [Backblaze B2 application keys](https://www.backblaze.com/docs/cloud-storage-application-keys)
- [MaxMind database download and update docs](https://support.maxmind.com/knowledge-base/articles/download-and-update-maxmind-databases)
