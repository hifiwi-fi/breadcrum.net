/// <reference lib="dom" />

/**
 * @import { FunctionComponent } from 'preact'
 * @import { ResourceKind } from '#routes/api/shares/shared-resources.js'
 */

import { html } from 'htm/preact'
import { useState } from 'preact/hooks'
import { useMutation, useQuery, useQueryClient } from '@tanstack/preact-query'
import { useLSP } from '#hooks/useLSP.js'

/** @type {FunctionComponent<{kind: ResourceKind, resourceId: string}>} */
export const ShareManager = ({ kind, resourceId }) => {
  const [open, setOpen] = useState(false)
  const { apiUrl, user } = useLSP()
  const path = `${apiUrl}/shares/${kind}/${resourceId}`
  const queryKey = ['share-grants', user?.id, path]
  const queryClient = useQueryClient()
  const grants = useQuery({
    queryKey,
    enabled: open,
    queryFn: async ({ signal }) => {
      const response = await fetch(path, { signal })
      if (!response.ok) throw new Error('Could not load sharing grants')
      /** @type {{ data: Array<{id: string, recipient: string | null, recipient_id: string, expires_at: string | null, include_archives: boolean}> }} */
      const result = await response.json()
      return result.data
    },
  })

  const save = useMutation({
    mutationFn: async (/** @type {{recipient: string, expiry: string | null, includeArchives: boolean}} */ payload) => {
      const response = await fetch(path, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          recipient: payload.recipient,
          expires_at: payload.expiry,
          include_archives: payload.includeArchives,
        }),
      })
      if (!response.ok) {
        const result = await response.json().catch(() => ({}))
        throw new Error(result.message ?? 'Could not share this item')
      }
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey }),
  })

  const revoke = useMutation({
    mutationFn: async (/** @type {string} */ grantId) => {
      const response = await fetch(`${path}/${grantId}`, { method: 'DELETE' })
      if (!response.ok) throw new Error('Could not revoke access')
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey }),
  })

  /** @param {SubmitEvent} event */
  function onSubmit (event) {
    event.preventDefault()
    const form = /** @type {HTMLFormElement | null} */ (event.currentTarget)
    if (!form) return
    const data = new FormData(form)
    const recipient = data.get('recipient')
    const date = data.get('expiry')
    if (typeof recipient !== 'string') return
    save.mutate({
      recipient: recipient.trim(),
      expiry: typeof date === 'string' && date ? new Date(date).toISOString() : null,
      includeArchives: data.has('include_archives'),
    }, { onSuccess: () => form.reset() })
  }

  if (!open) return html`<button type="button" onClick=${() => setOpen(true)}>Share</button>`

  return html`
    <section aria-label="Sharing">
      <form onSubmit=${onSubmit}>
        <label>Recipient username <input name="recipient" required maxlength="50" /></label>
        <label>Expires (optional) <input name="expiry" type="datetime-local" /></label>
        ${kind === 'bookmarks' ? html`<label><input name="include_archives" type="checkbox" /> Include saved archives</label>` : null}
        <button type="submit" disabled=${save.isPending}>Grant read access</button>
        <button type="button" onClick=${() => setOpen(false)}>Close sharing</button>
      </form>
      ${grants.isPending ? html`<p role="status">Loading sharing grants…</p>` : null}
      ${grants.data?.length === 0 ? html`<p>This item has no sharing grants.</p>` : null}
      ${grants.data?.length
        ? html`<ul>${grants.data.map(grant => html`
          <li key=${grant.id}>
            ${grant.recipient ?? grant.recipient_id}
            ${grant.expires_at ? html` · Expires ${new Date(grant.expires_at).toLocaleString()}` : null}
            ${grant.include_archives ? ' · Includes saved archives' : null}
            <button type="button" disabled=${revoke.isPending} onClick=${() => revoke.mutate(grant.id)}>Revoke</button>
          </li>`)}</ul>`
        : null}
      ${[grants.error, save.error, revoke.error].filter(Boolean).map(error => html`<p role="alert">${error?.message}</p>`)}
    </section>
  `
}
