/// <reference lib="dom" />

/**
 * @import { FunctionComponent } from 'preact'
 * @import { TypeSourceCandidate, TypeSourceDiscoveryResponse } from '#routes/api/sources/schemas/schema-source-discovery.js'
 * @import { TypeSourceList, TypeSourceRead } from '#routes/api/sources/schemas/schema-source-read.js'
 */
import { html } from 'htm/preact'
import { useEffect, useRef, useState } from 'preact/hooks'
import { useQuery, useQueryClient } from '@tanstack/preact-query'
import { useFlags } from '#hooks/useFlags.js'
import { useLSP } from '#hooks/useLSP.js'
import { useUser } from '#hooks/useUser.js'
import { mountPage } from '#client/lib/mount-page.js'
import { SourceRequestError, sourceRequest } from './source-api.js'

/** @type {FunctionComponent} */
export const Page = () => {
  const { apiUrl } = useLSP()
  const { user, loading: userLoading } = useUser()
  const { flags, loading: flagsLoading, error: flagsError } = useFlags()

  return html`
    <section class="bc-following-page" aria-labelledby="following-title">
      <h1 id="following-title">Following</h1>
      ${userLoading || flagsLoading
        ? html`<p role="status">Loading Following…</p>`
        : !user
          ? html`<p><a href="/login/?redirect=%2Ffollowing%2F">Sign in</a> to manage your followed sources.</p>`
          : flagsError || flags['following'] !== true
            ? html`<p>Following is currently unavailable.</p>`
            : html`<${Following} key=${JSON.stringify([apiUrl, user.id, user.disabled])}
                apiUrl=${apiUrl} userId=${user.id} readOnly=${user.disabled} />`}
    </section>
  `
}

/** @type {FunctionComponent<{ apiUrl: string, userId: string, readOnly: boolean }>} */
const Following = ({ apiUrl, userId, readOnly }) => {
  const url = `${apiUrl}/sources`
  const queryKey = ['following-sources', apiUrl, userId]
  const queryClient = useQueryClient()
  const { data, isPending, error, refetch } = useQuery({
    queryKey,
    queryFn: async ({ signal }) => {
      const response = await sourceRequest(url, signal)
      return /** @type {TypeSourceList} */ (await response.json())
    },
    retry: false,
    refetchInterval: query => isUnavailable(query.state.error) ? false : 30_000,
  })
  const refresh = () => queryClient.invalidateQueries({ queryKey })

  // Cached flags can briefly outlive the API rollout setting.
  if (isUnavailable(error)) return html`<p>Following is currently unavailable.</p>`

  return html`
    <p>Follow public feeds to automatically bookmark new posts. Existing posts won’t be imported.</p>
    ${readOnly ? html`<p role="status">Your account is disabled. You can view your followed sources but can’t make changes.</p>` : null}
    ${isPending ? html`<p role="status">Loading followed sources…</p>` : null}
    ${error
? html`
      <p role="alert">Couldn’t load followed sources: ${error.message}</p>
      <button type="button" onClick=${() => refetch()}>Retry</button>
    `
: null}
    ${data
? html`
      <p role="status">Following ${data.count} of ${data.limit} sources</p>
      ${!readOnly ? html`<${AddSource} url=${url} refresh=${refresh} atLimit=${data.count >= data.limit} />` : null}
      <h2>Followed sources</h2>
      ${data.sources.length === 0
? html`
        <p>You aren’t following any sources yet. Try a website like <code>https://blog.example.com/</code>
          or a YouTube channel like <code>https://www.youtube.com/@YouTube</code>.</p>
      `
: html`
        <ul class="bc-following-sources" role="list">
          ${data.sources.map(source => html`<${SourceRow} key=${source.id} source=${source}
            url=${`${url}/${encodeURIComponent(source.id)}`} refresh=${refresh} readOnly=${readOnly} />`)}
        </ul>
      `}
    `
: null}
  `
}

/** @param {Error | null} error */
function isUnavailable (error) {
  return error instanceof SourceRequestError && error.status === 404
}

function useSourceAction () {
  const active = useRef(/** @type {AbortController | null} */ (null))
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => () => active.current?.abort(), [])

  /** @template T @param {(signal: AbortSignal) => Promise<T>} task */
  async function run (task) {
    if (active.current) return
    const controller = new AbortController()
    active.current = controller
    setPending(true)
    setError('')
    try {
      const result = await task(controller.signal)
      if (!controller.signal.aborted) return result
    } catch (err) {
      if (!controller.signal.aborted) setError(/** @type {Error} */ (err).message)
    } finally {
      active.current = null
      if (!controller.signal.aborted) setPending(false)
    }
  }

  return { run, pending, error, clearError: () => setError('') }
}

/** @type {FunctionComponent<{ url: string, refresh: () => Promise<void>, atLimit: boolean }>} */
const AddSource = ({ url, refresh, atLimit }) => {
  const [candidates, setCandidates] = useState(/** @type {TypeSourceCandidate[] | null} */ (null))
  const [selection, setSelection] = useState(-1)
  const [inputUrl, setInputUrl] = useState('')
  const { run, pending, error, clearError } = useSourceAction()
  const [following, setFollowing] = useState(false)
  const candidate = candidates?.[selection]

  function resetDiscovery () {
    clearError()
    setCandidates(null)
    setSelection(-1)
  }

  /** @param {SubmitEvent & { currentTarget: HTMLFormElement }} event */
  async function discover (event) {
    event.preventDefault()
    if (pending || atLimit) return
    const input = /** @type {HTMLInputElement | null} */ (event.currentTarget.elements.namedItem('url'))
    if (!input) return
    const entered = input.value.trim()
    resetDiscovery()
    const result = await run(async signal => {
      const response = await sourceRequest(`${url}/discover`, signal, { method: 'POST', body: { url: entered } })
      return /** @type {TypeSourceDiscoveryResponse} */ (await response.json())
    })
    if (result) {
      setCandidates(result.candidates)
      setSelection(result.candidates.length === 1 ? 0 : -1)
    }
  }

  async function follow () {
    if (!candidate || pending || atLimit) return
    setFollowing(true)
    const followed = await run(async signal => {
      await sourceRequest(url, signal, { method: 'POST', body: { feed_url: candidate.feed_url } })
      await refresh()
      return true
    })
    setFollowing(false)
    if (followed) {
      resetDiscovery()
      setInputUrl('')
    }
  }

  return html`
    <form class="bc-following-form" onSubmit=${discover}>
      <label class="bc-following-url-field">
        Website, YouTube channel or playlist, RSS or Atom URL
        <input name="url" type="url" required value=${inputUrl} disabled=${pending || atLimit}
          onInput=${(/** @type {Event & { currentTarget: HTMLInputElement }} */ event) => {
            setInputUrl(event.currentTarget.value)
            resetDiscovery()
          }} />
      </label>
      <div class="bc-following-actions">
        <button type="submit" disabled=${pending || atLimit}>${pending && !following ? 'Discovering feeds…' : 'Discover feeds'}</button>
      </div>
      ${atLimit ? html`<p>You’ve reached your source limit. Unfollow a source to add another.</p>` : null}
      ${error ? html`<p role="alert">${error}</p>` : null}
      ${candidates?.length === 0 ? html`<p role="status">No RSS or Atom feeds found at that URL.</p>` : null}
      ${candidates?.length
? html`
        <fieldset disabled=${pending || atLimit}>
          <legend>${candidates.length > 1 ? 'Choose a feed to follow' : 'Feed found'}</legend>
          ${candidates.map((item, index) => html`
            <label class="bc-following-candidate" key=${item.feed_url}>
              <input type="radio" name="candidate" value=${index} checked=${selection === index}
                onChange=${() => { setSelection(index); clearError() }} />
              ${item.title || item.feed_url} (${item.format})
              ${item.title ? html`<small>${item.feed_url}</small>` : null}
              ${item.description ? html`<small>${item.description}</small>` : null}
            </label>
          `)}
          <button type="button" disabled=${!candidate} onClick=${follow}>${following ? 'Following source…' : 'Follow source'}</button>
        </fieldset>
      `
: null}
    </form>
  `
}

/** @type {FunctionComponent<{ source: TypeSourceRead, url: string, refresh: () => Promise<void>, readOnly: boolean }>} */
const SourceRow = ({ source, url, refresh, readOnly }) => {
  const [confirming, setConfirming] = useState(false)
  const { run, pending, error, clearError } = useSourceAction()
  const status = source.disabled ? 'Disabled' : source.enabled ? 'Enabled' : 'Paused'
  const active = source.enabled && !source.disabled
  const quarantined = Boolean(source.quarantined_until && Date.parse(source.quarantined_until) > Date.now())

  return html`
    <li class="bc-following-source">
      <h3>${source.title || source.feed_url}</h3>
      <dl>
        <dt>Status</dt><dd>${status} (${source.format})</dd>
        <dt>Site URL</dt><dd><${SourceLink} url=${source.site_url} /></dd>
        <dt>Feed URL</dt><dd><${SourceLink} url=${source.feed_url} /></dd>
        <dt>Last successful poll</dt><dd><${PollTime} value=${source.last_success_at} fallback="Not yet" /></dd>
        <dt>Next poll</dt><dd><${PollTime} value=${active ? source.next_poll_at : null} fallback="Not scheduled" /></dd>
        ${quarantined ? html`<dt>Polling quarantined until</dt><dd><${PollTime} value=${source.quarantined_until} /></dd>` : null}
        ${source.last_error ? html`<dt>Latest error</dt><dd>${source.last_error}</dd>` : null}
        ${source.last_warning ? html`<dt>Latest warning</dt><dd>${source.last_warning}</dd>` : null}
      </dl>
      ${active && !source.baseline_completed_at
? html`
        <p>${source.last_polled_at ? 'Waiting for the first successful poll.' : 'Waiting for the first poll.'}
          The first successful poll establishes a baseline and won’t import existing posts.</p>
      `
: null}
      ${readOnly
? null
: html`
        ${confirming ? html`<p role="status">Unfollow this source? Existing bookmarks, archives, and episodes will be kept.</p>` : null}
        <div class="bc-following-actions">
          ${confirming
? html`
            <button type="button" disabled=${pending} onClick=${() => { setConfirming(false); clearError() }}>Cancel</button>
            <button type="button" disabled=${pending} onClick=${() => run(async signal => {
              await sourceRequest(url, signal, { method: 'DELETE' })
              await refresh()
            })}>${pending ? 'Unfollowing…' : 'Confirm unfollow'}</button>
          `
: html`
            <button type="button" disabled=${pending} onClick=${() => run(async signal => {
              await sourceRequest(url, signal, { method: 'PUT', body: { enabled: !source.enabled } })
              await refresh()
            })}>${pending ? 'Saving…' : source.enabled ? 'Pause' : 'Resume'}</button>
            <button type="button" disabled=${pending} onClick=${() => { setConfirming(true); clearError() }}>Unfollow</button>
          `}
        </div>
        ${error ? html`<p role="alert">${error}</p>` : null}
      `}
    </li>
  `
}

/** @type {FunctionComponent<{ url: string | null }>} */
const SourceLink = ({ url }) => {
  if (!url) return 'Not provided'
  const parsed = URL.parse(url)
  return parsed && ['http:', 'https:'].includes(parsed.protocol) && !parsed.username && !parsed.password
    ? html`<a href=${parsed.href}>${url}</a>`
    : url
}

/** @type {FunctionComponent<{ value: string | null, fallback?: string }>} */
const PollTime = ({ value, fallback = '—' }) => {
  if (!value) return fallback
  const date = new Date(value)
  return Number.isNaN(date.valueOf()) ? fallback : html`<time datetime=${date.toISOString()}>${date.toLocaleString()}</time>`
}

mountPage(Page)
