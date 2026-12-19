import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate as flushEvents } from 'node:timers/promises'
import { cachePrefix, pwaOptInCache, serviceWorkerScope, serviceWorkerUrl } from './service-worker/service-worker-settings.js'

const origin = 'https://breadcrum.test'
const preferenceKey = 'breadcrum:offline-pwa'

test('the runtime retries an opted-in worker, handles updates, and revokes caching before saving opt-out', async t => {
  const savedEnv = process.env['DOMSTACK_MANIFEST_ENABLED']
  process.env['DOMSTACK_MANIFEST_ENABLED'] = 'true'
  t.after(() => {
    if (savedEnv === undefined) delete process.env['DOMSTACK_MANIFEST_ENABLED']
    else process.env['DOMSTACK_MANIFEST_ENABLED'] = savedEnv
  })

  const values = new Map([[preferenceKey, 'unrecognized']])
  const names = new Set(['unrelated', `${cachePrefix}-precache-legacy`])
  const windowEvents = new EventTarget()
  const active = Object.assign(new EventTarget(), { postMessage: t.mock.fn() })
  const waiting = Object.assign(new EventTarget(), {
    postMessage: t.mock.fn((/** @type {{type: string}} */ message, /** @type {MessagePort[]} */ ports) => {
      assert.equal(message.type, 'SKIP_WAITING')
      ports[0]?.postMessage(false)
      ports[0]?.close()
    })
  })
  let registerFails = true
  let saveFails = false
  let holdDelete = false
  const deleteStarted = Promise.withResolvers()
  const releaseDelete = Promise.withResolvers()
  const registration = Object.assign(new EventTarget(), {
    scope: `${origin}${serviceWorkerScope}`,
    active,
    installing: active,
    waiting,
    update: t.mock.fn(async () => {}),
    unregister: t.mock.fn(async () => true),
  })
  const serviceWorker = Object.assign(new EventTarget(), {
    controller: active,
    getRegistration: async () => registration,
    register: t.mock.fn(async (/** @type {string} */ script, /** @type {RegistrationOptions} */ options) => {
      assert.equal(script, serviceWorkerUrl)
      assert.deepEqual(options, { scope: serviceWorkerScope, updateViaCache: 'none' })
      if (registerFails) throw new Error('registration failed')
      return registration
    }),
  })
  const localStorage = {
    getItem: (/** @type {string} */ key) => values.get(key),
    setItem: (/** @type {string} */ key, /** @type {string} */ value) => {
      if (saveFails) throw new DOMException('storage unavailable', 'QuotaExceededError')
      values.set(key, value)
    },
  }
  const globals = {
    window: Object.assign(windowEvents, { localStorage, location: new URL(origin), MessageChannel }),
    localStorage,
    document: Object.assign(new EventTarget(), { visibilityState: 'visible' }),
    navigator: {
      onLine: true,
      serviceWorker,
      locks: { request: (/** @type {string} */ _name, /** @type {() => Promise<unknown>} */ callback) => callback() },
    },
    caches: {
      keys: async () => [...names],
      open: async (/** @type {string} */ name) => names.add(name),
      delete: async (/** @type {string} */ name) => {
        if (holdDelete && name === pwaOptInCache) {
          deleteStarted.resolve(undefined)
          await releaseDelete.promise
        }
        names.delete(name)
      },
    },
  }
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous)
      else Reflect.deleteProperty(globalThis, key)
    })
  }
  t.mock.method(console, 'error', () => {})
  const { applyPwaPreference, applyPwaUpdate, dismissPwaUpdate, initializePwa, pwaUpdateAvailable, pwaUpdateFailed } = await import('./pwa-runtime.js')
  const { pwaPreference } = await import('./pwa-preference.js')
  assert.equal(pwaPreference.value, 'default')
  await initializePwa()
  await flushEvents()
  assert.equal(serviceWorker.register.mock.callCount(), 0)
  assert.deepEqual([...names], ['unrelated'])

  await applyPwaPreference('enabled')
  await flushEvents()
  assert.equal(serviceWorker.register.mock.callCount(), 1)
  assert.equal(pwaUpdateAvailable.value, false)
  registerFails = false
  windowEvents.dispatchEvent(new Event('online'))
  await flushEvents()
  assert.equal(serviceWorker.register.mock.callCount(), 2)
  assert.ok(names.has(pwaOptInCache))
  assert.equal(pwaUpdateAvailable.value, true)
  assert.equal(registration.update.mock.callCount(), 1)
  globals.document.dispatchEvent(new Event('visibilitychange'))
  assert.equal(registration.update.mock.callCount(), 1, 'visibility update checks are throttled')
  windowEvents.dispatchEvent(new Event('online'))
  assert.equal(registration.update.mock.callCount(), 2, 'reconnecting checks immediately')
  assert.deepEqual(active.postMessage.mock.calls.at(-1)?.arguments, [{ type: 'ENSURE_PRECACHE' }])

  const failed = Promise.withResolvers()
  const unsubscribe = pwaUpdateFailed.subscribe(value => { if (value) failed.resolve(undefined) })
  t.after(unsubscribe)
  applyPwaUpdate()
  const timer = AbortSignal.timeout(2000)
  await Promise.race([
    failed.promise,
    new Promise((_resolve, reject) => timer.addEventListener('abort', () => reject(timer.reason), { once: true })),
  ])
  assert.equal(waiting.postMessage.mock.callCount(), 1)
  assert.equal(pwaUpdateAvailable.value, true)
  dismissPwaUpdate()
  assert.equal(pwaUpdateAvailable.value, false)

  holdDelete = true
  const optOut = applyPwaPreference('disabled')
  await deleteStarted.promise
  assert.equal(values.get(preferenceKey), 'enabled')
  assert.ok(names.has(pwaOptInCache))
  holdDelete = false
  releaseDelete.resolve(undefined)
  await optOut
  await flushEvents()
  assert.equal(values.get(preferenceKey), 'disabled')
  assert.equal(pwaPreference.value, 'disabled')
  assert.deepEqual([...names], ['unrelated'])
  assert.ok(registration.unregister.mock.callCount() > 0)

  saveFails = true
  await assert.rejects(applyPwaPreference('enabled'), { name: 'QuotaExceededError' })
  assert.equal(pwaPreference.value, 'disabled')
  values.delete(preferenceKey)
  windowEvents.dispatchEvent(Object.assign(new Event('storage'), { key: preferenceKey }))
  assert.equal(pwaPreference.value, 'default')
  await flushEvents()
})
