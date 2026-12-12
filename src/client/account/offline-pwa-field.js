/// <reference lib="dom" />

/** @import { FunctionComponent } from 'preact' */
import { html } from 'htm/preact'
import { useState } from 'preact/hooks'
import { pwaPreference } from '#client/globals/pwa-preference.js'
import { applyPwaPreference } from '#client/globals/pwa-runtime.js'
import { normalizePwaPreference } from '#client/globals/service-worker/service-worker-settings.js'

/** @type {FunctionComponent} */
export const OfflinePwaField = () => {
  const [saving, setSaving] = useState(false)
  const [failed, setFailed] = useState(false)

  /** @param {Event} event */
  const changePreference = async event => {
    const select = event.currentTarget
    if (!(select instanceof HTMLSelectElement)) return
    const value = normalizePwaPreference(select.value)
    select.value = pwaPreference.value
    setSaving(true)
    setFailed(false)
    try {
      await applyPwaPreference(value)
    } catch (err) {
      console.error('Could not save the offline PWA preference:', err)
      setFailed(true)
    } finally {
      setSaving(false)
    }
  }

  return html`
    <dt><label for="offline-pwa-preference">Offline PWA</label></dt>
    <dd>
      <select id="offline-pwa-preference" aria-describedby="offline-pwa-description"
        value=${pwaPreference.value} onChange=${changePreference} disabled=${saving}>
        <option value="default">Default (off)</option>
        <option value="enabled">Enabled</option>
        <option value="disabled">Disabled</option>
      </select>
      <div id="offline-pwa-description">Applies to this browser. Only the static app shell is available offline.</div>
      ${saving ? html`<div role="status">Applying offline PWA setting…</div>` : null}
      ${failed ? html`<div class="error-box" role="alert">Could not save the offline PWA setting. Your previous choice is still selected.</div>` : null}
    </dd>
  `
}
