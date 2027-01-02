/// <reference lib="dom" />

/**
 * @import { FunctionComponent } from 'preact'
 * @import { TypeAuthTokenCreateResponseClient } from '#routes/api/user/auth-tokens/schemas/schema-auth-token-create-response.js'
 * @import { TypeAuthTokenUpdate } from '#routes/api/user/auth-tokens/schemas/schema-auth-token-update.js'
 */

import { html } from 'htm/preact'
import { useRef, useState, useCallback, useEffect, useMemo } from 'preact/hooks'
import { useMutation, useQueryClient } from '@tanstack/preact-query'
import { useLSP } from '#hooks/useLSP.js'
import { tc } from '#client/lib/typed-component.js'
import { AuthTokenEdit } from './auth-token-edit.js'

/**
 * @typedef {object} AuthTokenManageCreateFieldProps
 * @property {() => void} handleCancelEditMode
 */

/**
 * @type {FunctionComponent<AuthTokenManageCreateFieldProps>}
 */
export const ManageAuthTokenCreateField = ({ handleCancelEditMode }) => {
  const state = useLSP()
  const queryClient = useQueryClient()
  const authTokensQueryKeyPrefix = useMemo(() => (
    ['auth-tokens', state.user?.id, state.apiUrl]
  ), [state.apiUrl, state.user?.id])
  const [newToken, setNewToken] = useState(/** @type {string | null} */(null))
  const copyButton = useRef(/** @type {HTMLButtonElement | null} */ (null))
  const pending = useRef(/** @type {AbortController | null} */ (null))

  const createMutation = useMutation({
    // Keep the one-time API key out of TanStack's MutationCache by returning undefined.
    gcTime: 0,
    mutationFn: async (/** @type {TypeAuthTokenUpdate} */ { note, protect }) => {
      const controller = new AbortController()
      pending.current = controller
      try {
        const response = await fetch(`${state.apiUrl}/user/auth-tokens`, {
          method: 'post',
          headers: {
            'content-type': 'application/json',
          },
          body: JSON.stringify({ note, protect }),
          signal: controller.signal,
        })
        if (!response.ok || !response.headers.get('content-type')?.includes('application/json')) {
          throw new Error(`Unable to create token (HTTP ${response.status})`)
        }
        /** @type {TypeAuthTokenCreateResponseClient} */
        const data = await response.json()
        if (!controller.signal.aborted) setNewToken(data.token)
      } finally {
        if (pending.current === controller) pending.current = null
      }
    },
    onSettled: async () => {
      await queryClient.invalidateQueries({ queryKey: authTokensQueryKeyPrefix })
    },
  })

  const { mutateAsync, reset } = createMutation
  useEffect(() => () => {
    pending.current?.abort()
    reset()
  }, [reset])

  const handleHideNewToken = useCallback(() => {
    setNewToken(null)
    reset()
    handleCancelEditMode()
  }, [handleCancelEditMode, reset])

  const handleCreateSave = useCallback(async (/** @type {TypeAuthTokenUpdate} */ update) => {
    await mutateAsync(update)
  }, [mutateAsync])

  const handleNewTokenSelect = useCallback(async (/** @type{MouseEvent & {currentTarget: HTMLInputElement}} */ev) => {
    ev.currentTarget?.select()
  }, [])

  const handleNewTokenCopy = useCallback(async (/** @type{MouseEvent & {currentTarget: HTMLInputElement}} */_ev) => {
    const token = newToken
    const button = /** @type {HTMLButtonElement | null} */ (/** @type {unknown} */ (copyButton.current))
    try {
      if (token) {
        await navigator.clipboard.writeText(token)
        if (button) button.innerText = 'Copied'
      } else {
        throw new Error('New token not found')
      }
    } catch (e) {
      console.error(e)
      if (button) button.innerText = 'Error'
    }
  }, [newToken])

  return html`
  ${newToken
      ? html`
        <div class="bc-token-create-copy-line">
          <input
            class="bc-token-create-copy-line-select"
            type="text"
            readonly
            onClick=${handleNewTokenSelect}
            defaultValue="${newToken}"
          />
          <button type="button" ref=${copyButton} onClick=${handleNewTokenCopy}>Copy</button>
          <button type="button" onClick=${handleHideNewToken}>Hide</button>
        </div>
        <div class="bc-help-text bc-token-create-copy-help-text">
          ℹ️ New auth token created. Save it in a safe place as it will never be shown again.
        </div>
      `
    : null
  }

  ${!newToken
    ? tc(AuthTokenEdit, {
              onSave: handleCreateSave,
              onCancelEdit: handleCancelEditMode,
              legend: 'Create Auth Token'
          })
    : null
  }`
}
