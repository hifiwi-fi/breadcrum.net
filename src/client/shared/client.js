/// <reference lib="dom" />

/**
 * @import { FunctionComponent } from 'preact'
 * @import { ResourceKind } from '#routes/api/shares/shared-resources.js'
 */

import { html } from 'htm/preact'
import { useState } from 'preact/hooks'
import { useQuery } from '@tanstack/preact-query'
import { useLSP } from '#hooks/useLSP.js'
import { useUser } from '#hooks/useUser.js'
import { mountPage } from '#client/lib/mount-page.js'

/** @type {FunctionComponent} */
export const Page = () => {
  const { apiUrl } = useLSP()
  const { user } = useUser()
  const [kind, setKind] = useState(/** @type {ResourceKind} */ ('bookmarks'))
  const [after, setAfter] = useState(/** @type {string | null} */ (null))
  const shares = useQuery({
    queryKey: ['shared-resources', user?.id, apiUrl, kind, after],
    enabled: Boolean(user),
    queryFn: async ({ signal }) => {
      const params = after ? `?after=${encodeURIComponent(after)}` : ''
      const response = await fetch(`${apiUrl}/shares/${kind}${params}`, { signal })
      if (!response.ok) throw new Error('Could not load shared items')
      /** @type {{data: Array<{id: string, title: string | null, url: string}>, next: string | null}} */
      const result = await response.json()
      return result
    },
  })

  if (!user) return html`<p><a href="/login/">Sign in</a> to view shared items.</p>`

  return html`
    <section>
      <h1>Shared with me</h1>
      <label>Show
        <select value=${kind} onChange=${(/** @type {Event & {currentTarget: HTMLSelectElement}} */ event) => {
          setKind(event.currentTarget.value === 'archives' ? 'archives' : 'bookmarks')
          setAfter(null)
        }}>
          <option value="bookmarks">Bookmarks</option>
          <option value="archives">Archives</option>
        </select>
      </label>
      ${shares.isPending ? html`<p role="status">Loading shared items…</p>` : null}
      ${shares.error ? html`<p role="alert">${shares.error.message}</p>` : null}
      ${shares.data?.data.length === 0 ? html`<p>No shared ${kind}.</p>` : null}
      ${shares.data?.data.length
        ? html`<ul>${shares.data.data.map(row => html`
          <li key=${row.id}>
            <a href=${`/${kind}/view/?id=${row.id}`}>${row.title || row.url}</a>
          </li>`)}</ul>`
        : null}
      ${after ? html`<button type="button" onClick=${() => setAfter(null)}>First page</button>` : null}
      ${shares.data?.next ? html`<button type="button" onClick=${() => setAfter(shares.data?.next ?? null)}>Next page</button>` : null}
    </section>
  `
}

mountPage(Page)
