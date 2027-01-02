/// <reference lib="dom" />

/** @import { PwaPreference } from './service-worker/service-worker-settings.js' */
import { signal } from '@preact/signals'
import { normalizePwaPreference } from './service-worker/service-worker-settings.js'

const storageKey = 'breadcrum:offline-pwa'
const preference = signal(readPwaPreference())
export const pwaPreference = /** @type {Readonly<typeof preference>} */ (preference)

export function readPwaPreference () {
  try {
    return normalizePwaPreference(globalThis.localStorage?.getItem(storageKey))
  } catch {
    return 'default'
  }
}

/** @param {PwaPreference} value */
export function setPwaPreference (value) {
  window.localStorage.setItem(storageKey, value)
  preference.value = value
}

if (typeof window !== 'undefined') {
  window.addEventListener('storage', event => {
    if (event.key === storageKey || event.key === null) preference.value = readPwaPreference()
  })
}
