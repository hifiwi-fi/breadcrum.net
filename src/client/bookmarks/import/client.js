/// <reference lib="dom" />

/**
 * @import { FunctionComponent } from 'preact'
 * @import { TypeImportOptions, TypeImportJobRead } from '#resources/bookmarks/import/schemas/schema-import-job.js'
 * @import { TypeImportPreview } from '#routes/api/bookmarks/imports/import-preview.schema.js'
 * @typedef {{ file: File, options: TypeImportOptions }} ImportUpload
 */

import { html } from 'htm/preact'
import cn from 'classnames'
import { useEffect, useMemo, useState } from 'preact/hooks'
import { useMutation, useQuery, useQueryClient } from '@tanstack/preact-query'
import { useUser } from '#hooks/useUser.js'
import { useLSP } from '#hooks/useLSP.js'
import { mountPage } from '#client/lib/mount-page.js'
import { tc } from '#client/lib/typed-component.js'
import { formatLabels, isActive, JobResults, PreviewResults, statusLabels } from './results.js'

class ImportRequestError extends Error {
  /** @param {number} status @param {string} message */
  constructor (status, message) {
    super(message)
    this.status = status
  }
}

/** @param {ImportUpload} upload */
function uploadBody ({ file, options }) {
  const body = new FormData()
  body.set('options', JSON.stringify(options))
  body.set('file', file)
  return body
}

/** @param {HTMLFormElement} form @returns {TypeImportOptions} */
function readOptions (form) {
  const fields = new FormData(form)
  return {
    format: /** @type {NonNullable<TypeImportOptions['format']>} */ (fields.get('format')),
    duplicate_mode: /** @type {NonNullable<TypeImportOptions['duplicate_mode']>} */ (fields.get('duplicate_mode')),
    normalize_urls: fields.has('normalize_urls'),
    private_as_sensitive: fields.has('private_as_sensitive'),
    lowercase_tags: fields.has('lowercase_tags'),
    extra_tags: String(fields.get('extra_tags') ?? '').split(',').map(tag => tag.trim()).filter(Boolean),
    folders_as_tags: fields.has('folders_as_tags'),
    strip_synthetic_toread_tag: fields.has('strip_synthetic_toread_tag'),
  }
}

/** @type {FunctionComponent<{ userId: string, apiUrl: string }>} */
const ImportBookmarks = ({ userId, apiUrl }) => {
  const queryClient = useQueryClient()
  const historyKey = useMemo(() => ['bookmark-imports', apiUrl, userId], [apiUrl, userId])
  const [file, setFile] = useState(/** @type {File | null} */ (null))
  const [fileError, setFileError] = useState('')
  const [dragging, setDragging] = useState(false)
  const [selectedId, setSelectedId] = useState(/** @type {string | null} */ (null))

  /** @template T @param {string} path @param {RequestInit} [init] @returns {Promise<T>} */
  async function requestImport (path, init) {
    const response = await fetch(`${apiUrl}/bookmarks/imports${path}`, {
      ...init,
      headers: { accept: 'application/json' },
    })
    if (response.ok) return response.json()
    if (response.status === 401) {
      const userKey = ['user', apiUrl]
      await queryClient.cancelQueries({ queryKey: userKey })
      queryClient.setQueryData(userKey, null)
    }
    /** @type {{ message?: unknown } | null} */
    const error = await response.json().catch(() => null)
    throw new ImportRequestError(response.status, typeof error?.message === 'string'
      ? error.message
      : `The import request failed (${response.status}).`)
  }

  const history = useQuery({
    queryKey: historyKey,
    queryFn: (/** @type {{ signal: AbortSignal }} */ { signal }) => /** @type {Promise<TypeImportJobRead[]>} */ (requestImport('', { signal })),
  })
  const activeJob = history.data?.find(isActive)
  const activeId = activeJob?.id
  const progress = useQuery({
    queryKey: [...historyKey, activeId],
    enabled: Boolean(activeId),
    queryFn: (/** @type {{ signal: AbortSignal }} */ { signal }) => /** @type {Promise<TypeImportJobRead>} */ (requestImport(`/${activeId}`, { signal })),
    refetchInterval: ({ state }) => {
      if (state.error instanceof ImportRequestError && [401, 403, 404].includes(state.error.status)) return false
      return !state.data || isActive(state.data) ? 1000 : false
    },
  })
  const latestJob = progress.data ?? activeJob

  useEffect(() => {
    if (!activeId || !latestJob || isActive(latestJob)) return
    setSelectedId(current => current ?? latestJob.id)
    queryClient.setQueryData(historyKey, (/** @type {TypeImportJobRead[] | undefined} */ jobs) =>
      jobs?.map(job => job.id === latestJob.id ? latestJob : job))
    queryClient.invalidateQueries({ queryKey: historyKey, exact: true })
  }, [activeId, latestJob, historyKey, queryClient])

  const preview = useMutation({
    mutationFn: /** @param {ImportUpload} upload @returns {Promise<TypeImportPreview>} */ upload => requestImport('/preview', { method: 'POST', body: uploadBody(upload) }),
  })
  const start = useMutation({
    mutationFn: /** @param {ImportUpload} upload @returns {Promise<TypeImportJobRead>} */ upload => requestImport('', { method: 'POST', body: uploadBody(upload) }),
    onSuccess: async job => {
      await queryClient.cancelQueries({ queryKey: historyKey, exact: true })
      queryClient.setQueryData([...historyKey, job.id], job)
      queryClient.setQueryData(historyKey, (/** @type {TypeImportJobRead[] | undefined} */ jobs) =>
        [job, ...(jobs ?? []).filter(item => item.id !== job.id)])
      showJob(job.id)
      setFile(null)
      preview.reset()
    },
    onError: error => {
      if (error instanceof ImportRequestError && error.status === 409) history.refetch()
    },
  })

  const busy = preview.isPending || start.isPending
  const displayedId = selectedId ?? activeId
  const displayedJob = displayedId === latestJob?.id ? latestJob : history.data?.find(job => job.id === displayedId)

  /** @param {string} id */
  function showJob (id) {
    setSelectedId(id)
    window.requestAnimationFrame(() => document.getElementById('import-progress')?.focus())
  }

  function invalidatePreview () {
    preview.reset()
    start.reset()
  }

  /** @param {FileList | null} files */
  function chooseFile (files) {
    if (busy || !files?.length) return
    invalidatePreview()
    const candidate = files.length === 1 ? files[0] : undefined
    if (!candidate || !/\.(json|xml|html?)$/i.test(candidate.name) || !candidate.size) {
      setFile(null)
      setFileError('Choose one non-empty .json, .xml, .html, or .htm bookmark export.')
      return
    }
    setFile(candidate)
    setFileError('')
  }

  /** @param {SubmitEvent & { currentTarget: HTMLFormElement }} event */
  function submitPreview (event) {
    event.preventDefault()
    if (!busy && file) {
      start.reset()
      preview.mutate({ file, options: readOptions(event.currentTarget) })
    }
  }

  function startImport () {
    if (!busy && !activeJob && preview.data?.valid_count && preview.variables) start.mutate(preview.variables)
  }

  return html`
    <div class="bc-bookmark-import">
      <form onSubmit=${submitPreview}>
        <fieldset disabled=${busy}>
          <legend>1. Choose a bookmark export</legend>
          <div class=${cn('bc-import-drop', { 'bc-import-drop-active': dragging })}
            onDragOver=${(/** @type {DragEvent} */ event) => {
              if (!event.dataTransfer?.types.includes('Files')) return
              event.preventDefault()
              event.dataTransfer.dropEffect = busy ? 'none' : 'copy'
              if (!busy) setDragging(true)
            }}
            onDragLeave=${(/** @type {DragEvent & { currentTarget: HTMLDivElement }} */ event) => {
              if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) setDragging(false)
            }}
            onDrop=${(/** @type {DragEvent} */ event) => {
              event.preventDefault()
              setDragging(false)
              chooseFile(event.dataTransfer?.files ?? null)
            }}>
            <label>Bookmark export file
              <input type="file" accept=".json,.xml,.html,.htm" aria-describedby="import-file-help"
                onChange=${(/** @type {Event & { currentTarget: HTMLInputElement }} */ event) => {
                  chooseFile(event.currentTarget.files)
                  event.currentTarget.value = ''
                }} />
            </label>
            <p id="import-file-help">Choose a file or drop it here (.json, .xml, .html, or .htm).</p>
            <p role="status">${file ? `Selected: ${file.name}` : 'No file selected.'}</p>
            ${fileError ? html`<p role="alert">${fileError}</p>` : null}
          </div>
          <label>Format
            <select name="format" onInput=${invalidatePreview}>
              ${Object.entries(formatLabels).map(([value, label]) => html`<option key=${value} value=${value}>${label}</option>`)}
            </select>
          </label>
        </fieldset>
        <fieldset class="bc-import-options" disabled=${busy} onInput=${invalidatePreview}>
          <legend>2. Set options and preview</legend>
          <label>Existing bookmarks
            <select name="duplicate_mode">
              <option value="skip">Skip duplicates</option>
              <option value="merge-tags">Merge tags into existing bookmarks</option>
              <option value="update">Update existing bookmarks</option>
            </select>
          </label>
          <label><input type="checkbox" name="normalize_urls" defaultChecked /> Normalize URLs</label>
          <label><input type="checkbox" name="private_as_sensitive" /> Mark private bookmarks as sensitive</label>
          <label><input type="checkbox" name="lowercase_tags" /> Lowercase imported tags</label>
          <label><input type="checkbox" name="folders_as_tags" defaultChecked /> Convert HTML folders to tags</label>
          <label><input type="checkbox" name="strip_synthetic_toread_tag" defaultChecked /> Remove the automatic Pinboard HTML “toread” tag</label>
          <label>Extra tags (comma-separated) <input type="text" name="extra_tags" /></label>
        </fieldset>
        <button type="submit" disabled=${!file || busy}>${preview.isPending ? 'Previewing…' : 'Preview import'}</button>
      </form>
      ${preview.error ? html`<p role="alert">Could not preview the file: ${preview.error.message}</p>` : null}
      ${preview.data
? html`
        ${tc(PreviewResults, { preview: preview.data })}
        <button type="button" onClick=${startImport} disabled=${busy || Boolean(activeJob) || preview.data.valid_count === 0}>
          ${start.isPending ? 'Starting import…' : 'Start import'}
        </button>
        ${activeJob ? html`<p>An import is already running. Wait for it to finish before starting another.</p>` : null}
        ${preview.data.valid_count === 0 ? html`<p>There are no valid bookmarks to import.</p>` : null}
      `
: null}
      ${start.error ? html`<p role="alert">Could not start the import: ${start.error.message}</p>` : null}
      <section id="import-progress" tabindex="-1" aria-labelledby=${displayedJob ? 'import-progress-heading' : undefined} hidden=${!displayedJob}>
        ${displayedJob ? tc(JobResults, { job: displayedJob }) : null}
        ${displayedId === activeId && progress.error
? html`
          <p role="alert">Could not refresh import progress: ${progress.error.message}</p>
          <button type="button" onClick=${() => progress.refetch()}>Retry progress</button>
        `
: null}
      </section>
      <section aria-labelledby="recent-imports-heading">
        <h2 id="recent-imports-heading">Recent imports</h2>
        ${history.isPending ? html`<p role="status">Loading import history…</p>` : null}
        ${history.error
? html`
          <p role="alert">Could not load import history: ${history.error.message}</p>
          <button type="button" onClick=${() => history.refetch()}>Retry history</button>
        `
: null}
        ${history.data?.length === 0 ? html`<p>No recent imports.</p>` : null}
        ${history.data?.length
? html`
          <ul class="bc-import-history">
            ${history.data.map(job => html`
              <li key=${job.id}>
                <button type="button" aria-pressed=${job.id === displayedId} onClick=${() => showJob(job.id)}>${job.filename ?? 'Bookmark import'} — ${statusLabels[job.id === latestJob?.id ? latestJob.status : job.status]}</button>
                <time datetime=${job.created_at}>${new Date(job.created_at).toLocaleString()}</time>
              </li>
            `)}
          </ul>
        `
: null}
      </section>
    </div>
  `
}

/** @type {FunctionComponent} */
export const Page = () => {
  const { user, loading } = useUser()
  const { apiUrl } = useLSP()

  if (loading) return html`<p role="status">Checking your session…</p>`
  if (!user) return html`<p>Sign in to import bookmarks. <a href="/login/?redirect=%2Fbookmarks%2Fimport%2F">Sign in</a></p>`
  if (user.disabled) return html`<p>Bookmark imports are unavailable for disabled accounts. <a href="/account/">View your account</a>.</p>`
  return tc(ImportBookmarks, { userId: user.id, apiUrl }, `${apiUrl}:${user.id}`)
}

mountPage(Page, '#bookmark-import-app')
