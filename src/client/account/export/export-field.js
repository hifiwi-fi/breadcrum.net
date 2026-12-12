/// <reference lib="dom" />

import { html } from 'htm/preact'
import { useState } from 'preact/hooks'
import { useQuery } from '@tanstack/preact-query'

/**
 * @import { FunctionComponent } from 'preact'
 * @import { ExportMeta } from '#routes/api/export/routes.js'
 */

/** @type {FunctionComponent<{ userId: string }>} */
export const ExportField = ({ userId }) => {
  const [sensitive, setSensitive] = useState(true)
  const [archiveContent, setArchiveContent] = useState(true)
  const [pretty, setPretty] = useState(false)
  const { data, isError } = useQuery({
    queryKey: ['export-meta', userId, sensitive],
    gcTime: 0,
    retry: false,
    queryFn: async ({ signal }) => {
      const response = await fetch(`/api/export/meta?include_sensitive=${sensitive}`, { signal })
      if (!response.ok) throw new Error('Could not load export preview')
      return /** @type {ExportMeta} */ (await response.json())
    },
  })

  return html`
    <dt>Data export</dt>
    <dd>
      <p>Download a backup of your Breadcrum data. The file contains private account information; keep it somewhere safe.</p>
      <p role="status">${data
        ? `${data.counts.bookmarks.toLocaleString()} bookmarks, ${data.counts.tags.toLocaleString()} tags, ${data.counts.podcast_feeds.toLocaleString()} podcast feeds, ${data.counts.archives.toLocaleString()} archives, and ${data.counts.episodes.toLocaleString()} episodes. Archive bodies add about ${data.archive_content_bytes.toLocaleString()} bytes before JSON encoding and compression; without bodies they add 0 bytes.`
        : isError ? 'Preview unavailable. You can still download your data.' : 'Loading export preview…'}</p>
      <form method="get" action="/api/export" target="_blank" rel="noopener">
        <p><label>Format <select name="format">
          ${data
            ? data.formats.map(format => html`<option key=${format.id} value=${format.id}>${format.label}${format.lossless ? ' (lossless)' : ''}</option>`)
            : html`<option value="json">Breadcrum JSON v1 (lossless)</option>`}
        </select></label></p>
        <input type="hidden" name="include_sensitive" value=${String(sensitive)} />
        <input type="hidden" name="include_archive_content" value=${String(archiveContent)} />
        <input type="hidden" name="pretty" value=${String(pretty)} />
        <p><label><input type="checkbox" checked=${sensitive} onChange=${() => setSensitive(!sensitive)} /> Include sensitive bookmarks</label></p>
        <p><label><input type="checkbox" checked=${archiveContent} onChange=${() => setArchiveContent(!archiveContent)} /> Include archived HTML and text</label></p>
        <p><label><input type="checkbox" checked=${pretty} onChange=${() => setPretty(!pretty)} /> Pretty-print JSON</label></p>
        <button type="submit">Download data</button>
      </form>
      <p><a href="/docs/account/#data-export">About data export</a></p>
    </dd>
  `
}
