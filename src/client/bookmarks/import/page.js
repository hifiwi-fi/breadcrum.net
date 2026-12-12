/** @import { SitePage } from '#client/types/site-page.js' */
import { html } from 'htm/preact'

/** @type {SitePage<'root'>} */
export default () => html`
  <h1>Import bookmarks</h1>
  <div id="bookmark-import-app"></div>
  <noscript>Enable JavaScript to import bookmarks.</noscript>
`
