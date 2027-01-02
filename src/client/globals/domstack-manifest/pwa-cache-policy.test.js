import assert from 'node:assert/strict'
import { test } from 'node:test'
import settings from './domstack-manifest.settings.js'
import { maxPrecacheBytes, serviceWorkerPolicyDefineName } from '../service-worker/service-worker-settings.js'

/** @import { DomstackManifestEntry } from '@domstack/static/types.js' */
/** @import { BreadcrumPwaManifestVars } from '../service-worker/service-worker-settings.js' */
/** @typedef {DomstackManifestEntry<BreadcrumPwaManifestVars>} Entry */

/** @param {string} url @param {Partial<Entry>} [overrides] @returns {Entry} */
function entry (url, overrides = {}) {
  return { url, kind: 'page', outputRelname: 'page/index.html', bytes: 100, revision: 'test-revision', static: true, ...overrides }
}

test('the offline manifest excludes dynamic, private and explicitly excluded outputs', () => {
  const { includeEntry } = settings
  assert.equal(includeEntry(entry('/bookmarks/')), true)
  for (const url of ['/api', '/api/user', '/admin/', '/blog/', '/feed.json', '/domstack-manifest.json', '/assets/app.js.map', '//elsewhere.test/static/', 'https://elsewhere.test/static/']) {
    assert.equal(includeEntry(entry(url)), false, url)
  }
  for (const kind of /** @type {const} */ (['metadata', 'sourcemap', 'service-worker'])) {
    assert.equal(includeEntry(entry('/file', { kind })), false, kind)
  }
  assert.equal(includeEntry(entry('/alias/', { outputRelname: 'admin/index.html' })), false)
  assert.equal(includeEntry(entry('/alias/', { sourceRelname: 'blog/page.md' })), false)
  assert.equal(includeEntry(entry('/account/', { manifestVars: { offline: false } })), false)
  assert.equal(includeEntry(entry('/docs/', { manifestVars: { precache: false } })), false)
})

test('the offline manifest injects only bounded static assets and requires a cached fallback', async () => {
  const hook = settings.hooks.manifestBuilt[0] ?? assert.fail('missing manifest hook')
  /** @type {Array<[string, unknown]>} */
  const defines = []
  const context = {
    dest: 'unused',
    manifest: {
      $schema: 'https://breadcrum.test/manifest.schema.json',
      version: 'build-1',
      generatedAt: '2026-12-12T00:00:00Z',
      entries: [
        entry('/offline/'),
        entry('/app.js', { integrity: 'sha256-test' }),
        entry('/large.js', { bytes: maxPrecacheBytes + 1 }),
        entry('/dynamic/', { static: false }),
        entry('/unrevisioned/', { revision: '' }),
        entry('/excluded/', { manifestVars: { precache: false } }),
      ]
    },
    defineServiceWorkerConstant: (/** @type {string} */ name, /** @type {unknown} */ value) => { defines.push([name, value]) },
    writeFile: async () => assert.fail('must not publish a separate manifest'),
  }
  await hook(context)
  assert.deepEqual(defines, [[serviceWorkerPolicyDefineName, {
    version: 'build-1',
    offlineFallbackUrl: '/offline/',
    precacheEntries: [{ url: '/offline/' }, { url: '/app.js', integrity: 'sha256-test' }],
  }]])
  await assert.rejects(async () => hook({ ...context, manifest: { ...context.manifest, policy: { offlineFallbackUrl: '/unbuilt/' } } }), /Offline fallback is missing/)
})
