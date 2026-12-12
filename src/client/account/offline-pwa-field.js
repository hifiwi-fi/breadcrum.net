/// <reference lib="dom" />

/** @import { FunctionComponent } from 'preact' */
import { html } from 'htm/preact'
import { pwaPreference, setPwaPreference } from '#client/globals/pwa-preference.js'
import { normalizePwaPreference } from '#client/globals/service-worker/service-worker-settings.js'

/** @type {FunctionComponent} */
export const OfflinePwaField = () => {
  /** @param {Event} event */
  const changePreference = event => {
    if (event.currentTarget instanceof HTMLSelectElement) {
      setPwaPreference(normalizePwaPreference(event.currentTarget.value))
    }
  }

  return html`
    <dt><label for="offline-pwa-preference">Offline PWA</label></dt>
    <dd>
      <select id="offline-pwa-preference" aria-describedby="offline-pwa-description"
        value=${pwaPreference.value} onChange=${changePreference}>
        <option value="default">Default (off)</option>
        <option value="enabled">Enabled</option>
        <option value="disabled">Disabled</option>
      </select>
      <div id="offline-pwa-description">Applies to this browser. Only the static app shell is available offline.</div>
    </dd>
  `
}
