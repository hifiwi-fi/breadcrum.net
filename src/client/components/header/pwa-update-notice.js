/// <reference lib="dom" />

/** @import { FunctionComponent } from 'preact' */
import { html } from 'htm/preact'
import { applyPwaUpdate, dismissPwaUpdate, pwaUpdateAvailable } from '#client/globals/pwa-runtime.js'

/** @type {FunctionComponent} */
export const PwaUpdateNotice = () => {
  if (!pwaUpdateAvailable.value) return null

  return html`
    <div class="bc-header-service-notice bc-header-service-notice--pwa-update" role="status">
      <span>App update available.</span>
      <button type="button" class="bc-header-service-notice-dismiss" onClick=${applyPwaUpdate}>Apply now</button>
      <button type="button" class="bc-header-service-notice-dismiss" onClick=${dismissPwaUpdate}>Later</button>
    </div>
  `
}
