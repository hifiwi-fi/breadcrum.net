/** @import { SitePage } from '#client/types/site-page.js' */
import { html } from 'htm/preact'

/** @type {SitePage<'root'>} */
export default () => {
  return html`
    <div class="bc-cache-inspector">
      <h2>Cache Inspector</h2>
      <p>Loading Cache Storage details…</p>
    </div>
  `
}
