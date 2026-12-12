/// <reference lib="dom" />

/**
 * @import { FunctionComponent } from 'preact'
 * @import { TypeImportJobRead, TypeImportRowError } from '#resources/bookmarks/import/schemas/schema-import-job.js'
 * @import { TypeImportBookmark } from '#resources/bookmarks/import/schemas/schema-import-bookmark.js'
 * @import { TypeImportPreview } from '#routes/api/bookmarks/imports/import-preview.schema.js'
 */

import { html } from 'htm/preact'
import { tc } from '#client/lib/typed-component.js'

export const formatLabels = /** @type {const} */ ({
  auto: 'Auto-detect',
  'pinboard-json': 'Pinboard JSON',
  'pinboard-xml': 'Pinboard XML',
  'netscape-html': 'Netscape HTML',
})

export const statusLabels = /** @type {const} */ ({
  queued: 'Queued',
  processing: 'Processing',
  completed: 'Completed',
  failed: 'Failed',
  cancelled: 'Cancelled',
})

/** @type {FunctionComponent<{ errors: readonly TypeImportRowError[], heading: string }>} */
const RowErrors = ({ errors, heading }) => errors.length > 0
  ? html`
    <h3>${heading}</h3>
    <ul>
      ${errors.map(({ index, href, reason }, i) => html`
        <li key=${i}>Row ${index + 1}${href ? ` (${href})` : ''}: ${reason}</li>
      `)}
    </ul>
  `
  : null

/** @type {FunctionComponent<{ bookmark: TypeImportBookmark }>} */
const SampleRow = ({ bookmark }) => html`
  <tr>
    <td>${bookmark.title ?? 'Untitled'}</td>
    <td>
      ${bookmark.url}
      ${bookmark.original_url && bookmark.original_url !== bookmark.url
        ? html`<small><br />Original: ${bookmark.original_url}</small>`
        : null}
    </td>
    <td>${bookmark.tags.join(', ') || '—'}</td>
    <td>${bookmark.note ?? '—'}</td>
  </tr>
`

/** @type {FunctionComponent<{ preview: TypeImportPreview }>} */
export const PreviewResults = ({ preview }) => html`
  <section aria-labelledby="import-preview-heading">
    <h3 id="import-preview-heading">Preview results</h3>
    <p role="status">Detected format: ${formatLabels[preview.format]}. No bookmarks have been imported yet.</p>
    <dl>
      <dt>Total rows</dt><dd>${preview.total_count}</dd>
      <dt>New bookmarks</dt><dd>${Math.max(0, preview.valid_count - preview.already_existing_count)}</dd>
      <dt>Already in your bookmarks</dt><dd>${preview.already_existing_count}</dd>
      <dt>Duplicates in this file</dt><dd>${preview.duplicate_in_file_count}</dd>
      <dt>Invalid rows</dt><dd>${preview.invalid_count}</dd>
    </dl>
    ${preview.sample_items.length > 0
? html`
      <div class="bc-import-table" role="region" aria-label="Sample bookmarks" tabindex="0">
        <table>
          <caption>Sample bookmarks (up to 5)</caption>
          <thead><tr><th scope="col">Title</th><th scope="col">URL</th><th scope="col">Tags</th><th scope="col">Note</th></tr></thead>
          <tbody>${preview.sample_items.slice(0, 5).map(bookmark => tc(SampleRow, { bookmark }, bookmark.url))}</tbody>
        </table>
      </div>
    `
: null}
    ${tc(RowErrors, { errors: preview.warnings, heading: 'Preview warnings' })}
  </section>
`

/** @param {TypeImportJobRead | undefined} job */
export function isActive (job) {
  return job?.status === 'queued' || job?.status === 'processing'
}

/** @type {FunctionComponent<{ job: TypeImportJobRead }>} */
export const JobResults = ({ job }) => html`
  <h2 id="import-progress-heading">3. Import progress and results</h2>
  <p>${job.filename ?? 'Bookmark import'}</p>
  <p role="status">Status: ${statusLabels[job.status]}</p>
  <label class="bc-import-progress">
    ${job.processed_count} of ${job.total_count} processed
    <progress value=${job.processed_count} max=${Math.max(1, job.total_count)} />
  </label>
  <dl>
    <dt>Created</dt><dd>${job.created_count}</dd>
    <dt>Updated</dt><dd>${job.updated_count}</dd>
    <dt>Skipped</dt><dd>${job.skipped_count}</dd>
    <dt>Errors</dt><dd>${job.error_count}</dd>
  </dl>
  ${!isActive(job) && job.error_count > job.errors.length ? html`<p>Showing ${job.errors.length} of ${job.error_count} errors.</p>` : null}
  ${tc(RowErrors, { errors: job.errors, heading: 'Import errors' })}
  ${!isActive(job) ? html`<p><a href="/bookmarks/">View your bookmarks</a></p>` : null}
`
