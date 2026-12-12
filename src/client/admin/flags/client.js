/// <reference lib="dom" />

/** @import { FunctionComponent } from 'preact' */

import { html } from 'htm/preact'
import { useCallback, useMemo, useRef, useState } from 'preact/hooks'
import { useQuery, useMutation, useQueryClient } from '@tanstack/preact-query'
import { defaultFrontendFlags } from '#plugins/api/flags/frontend-flags.js'
import { defaultBackendFlags } from '#plugins/api/flags/backend-flags.js'
import { useUser } from '#hooks/useUser.js'
import { useLSP } from '#hooks/useLSP.js'
import { mountPage } from '#client/lib/mount-page.js'

/**
 * @typedef {'boolean' | 'string' | 'number' | 'integer'} FlagType
 * @typedef {{ type: 'boolean', default: boolean, description: string }} BooleanFlagMeta
 * @typedef {{ type: 'string', default: string, description: string }} StringFlagMeta
 * @typedef {{ type: 'number' | 'integer', default: number, description: string, minimum?: number }} NumberFlagMeta
 * @typedef {BooleanFlagMeta | StringFlagMeta | NumberFlagMeta} FlagMeta
 * @typedef {Record<string, FlagMeta>} FlagDefinitions
 * @typedef {Record<string, boolean | string | number>} FlagValues
 */

/** @type {FlagDefinitions} */
const defaultFlags = /** @type {FlagDefinitions} */ (/** @type {unknown} */ ({
  ...defaultFrontendFlags,
  ...defaultBackendFlags,
}))

const noticeMessageFlagConfig = /** @type {const} */ ({
  service_notice_message: {
    colorFlag: 'service_notice_message_color',
    colorLabel: 'Banner color',
  },
  service_notice_dismissible_message: {
    colorFlag: 'service_notice_dismissible_message_color',
    colorLabel: 'Dismissible banner color',
  },
})

const noticeColorPresets = /** @type {const} */ ([
  { label: 'Default', value: '' },
  { label: 'Email warning', value: 'var(--mark-background)' },
  { label: 'Disabled', value: 'red' },
  { label: 'Muted', value: 'var(--accent-midground)' },
  { label: 'Badge neutral', value: 'var(--accent-background)' },
  { label: 'Badge success', value: 'color-mix(in oklab, var(--bc-episodes-color) 28%, var(--background))' },
  { label: 'Badge warning', value: 'color-mix(in oklab, var(--bc-warning-color) 28%, var(--background))' },
  { label: 'Badge danger', value: 'color-mix(in oklab, var(--bc-danger-color) 28%, var(--background))' },
  { label: 'Sun', value: 'color-mix(in oklab, #f59e0b 35%, var(--background))' },
  { label: 'Amber', value: 'color-mix(in oklab, #f97316 35%, var(--background))' },
  { label: 'Rose', value: 'color-mix(in oklab, #f43f5e 32%, var(--background))' },
  { label: 'Mint', value: 'color-mix(in oklab, #10b981 28%, var(--background))' },
  { label: 'Sky', value: 'color-mix(in oklab, #3b82f6 28%, var(--background))' },
  { label: 'Lavender', value: 'color-mix(in oklab, #8b5cf6 28%, var(--background))' },
  { label: 'Slate', value: 'color-mix(in oklab, #64748b 24%, var(--background))' },
])

const colorInputFallback = '#ffffff'

/**
 * @typedef {keyof typeof noticeMessageFlagConfig} NoticeMessageFlagKey
 * @typedef {typeof noticeMessageFlagConfig[NoticeMessageFlagKey]} NoticeMessageFlagConfig
 */

/** @type {FunctionComponent} */
export const Page = () => {
  const state = useLSP()
  const { user } = useUser()
  const queryClient = useQueryClient()

  const formRef = useRef(/** @type {HTMLFormElement | null} */(null))
  const [validationError, setValidationError] = useState(/** @type {Error | null} */(null))
  const noticeColorFlags = useMemo(
    () => /** @type {Set<string>} */ (
      new Set(Object.values(noticeMessageFlagConfig).map(entry => entry.colorFlag))
    ),
    []
  )

  const { data: serverFlags, isPending: serverFlagsLoading, error: serverFlagsError } = useQuery({
    queryKey: ['admin-flags', state.apiUrl, user?.id ?? null],
    queryFn: async ({ signal }) => {
      const response = await fetch(`${state.apiUrl}/admin/flags`, {
        method: 'get',
        headers: { accept: 'application/json' },
        signal,
      })

      if (response.ok && response.headers.get('content-type')?.includes('application/json')) {
        return /** @type {FlagValues} */ (await response.json())
      }

      throw new Error(`${response.status} ${response.statusText}: ${await response.text()}`)
    },
    enabled: Boolean(user),
  })

  const saveMutation = useMutation({
    mutationFn: async (/** @type {FlagValues} */ payload) => {
      const response = await fetch(`${state.apiUrl}/admin/flags`, {
        method: 'put',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      })

      if (!response.ok) {
        throw new Error(`Server error: ${await response.text()}`)
      }

      return response.json()
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['admin-flags', state.apiUrl] })
      queryClient.invalidateQueries({ queryKey: ['flags', state.apiUrl] })
    },
  })

  // Wrapper is necessary: reads typed values from DOM form elements before calling mutate
  const handleFlagSave = useCallback((/** @type {Event} */ev) => {
    ev.preventDefault()
    setValidationError(null)

    const form = formRef.current
    if (!form) return

    /** @type {FlagValues} */
    const payload = {}
    for (const [flag, flagMeta] of Object.entries(defaultFlags)) {
      const formElement = form.elements.namedItem(flag)
      if (!(formElement instanceof HTMLInputElement)) continue

      if (flagMeta.type === 'boolean') {
        payload[flag] = formElement.checked
      } else if (flagMeta.type === 'number' || flagMeta.type === 'integer') {
        const rawValue = formElement.value.trim()
        const parsed = Number(rawValue)
        if (rawValue === '' || !Number.isFinite(parsed)) {
          setValidationError(new Error(`Invalid numeric value for flag "${flag}"`))
          return
        }
        if (flagMeta.type === 'integer' && !Number.isInteger(parsed)) {
          setValidationError(new Error(`Flag "${flag}" must be an integer`))
          return
        }
        if (flagMeta.minimum !== undefined && parsed < flagMeta.minimum) {
          setValidationError(new Error(`Flag "${flag}" must be at least ${flagMeta.minimum}`))
          return
        }
        payload[flag] = parsed
      } else {
        payload[flag] = formElement.value
      }
    }

    saveMutation.mutate(payload)
  }, [saveMutation, formRef])

  const isLoading = serverFlagsLoading || saveMutation.isPending
  const displayError = validationError || serverFlagsError || saveMutation.error

  return html`
    <div class="bc-admin-flags">
      <form ref=${formRef} disabled=${isLoading} onsubmit=${handleFlagSave}>
        <fieldset disabled=${isLoading}>
          <legend class="bc-admin-flags-legend">Admin flags</legend>
          ${isLoading ? html`<p class="bc-admin-flags-status">loading...</p>` : null}
          <dl class="bc-admin-flags-list">
            ${Object.entries(defaultFlags)
              .filter(([flag]) => !noticeColorFlags.has(flag))
              .map(([flag, flagMeta]) => {
                const noticeConfig = getNoticeConfig(flag)
                if (noticeConfig) {
                  const rawColorMeta = defaultFlags[noticeConfig.colorFlag]
                  const colorFlagMeta = rawColorMeta?.type === 'string' ? rawColorMeta : undefined
                  const rawColorValue = serverFlags?.[noticeConfig.colorFlag]
                  const colorServerValue = typeof rawColorValue === 'string' ? rawColorValue : undefined
                  return html`<${NoticeMessageEntry}
                    key=${flag}
                    flag=${flag}
                    flagMeta=${flagMeta}
                    serverValue=${serverFlags?.[flag]}
                    disabled=${isLoading}
                    colorFlag=${noticeConfig.colorFlag}
                    colorLabel=${noticeConfig.colorLabel}
                    colorFlagMeta=${colorFlagMeta}
                    colorServerValue=${colorServerValue}
                  />`
                }
                return html`<${FlagEntry}
                  key=${flag}
                  flag=${flag}
                  flagMeta=${flagMeta}
                  serverValue=${serverFlags?.[flag]}
                  disabled=${isLoading}
                />`
              })
            }
          </dl>
          <div class="bc-admin-flags-actions">
            <div class="button-cluster">
              <input name="submit-button" type="submit" />
            </div>
          </div>
          ${displayError ? html`<p class="bc-admin-flags-error">${/** @type {Error} */(displayError).message}</p>` : null}
      </fieldset>
    </form>
    </div>
  `
}

/**
 * @typedef {{
 *   flag: string,
 *   flagMeta: FlagMeta,
 *   serverValue?: boolean | string | number,
 *   disabled: boolean
 * }} FlagEntryProps
 */

/**
 * @type {FunctionComponent<FlagEntryProps>}
 */
const FlagEntry = ({ flag, flagMeta, serverValue, disabled }) => {
  return html`
    <dt class="bc-admin-flags-term">
      <label class="bc-admin-flags-label" for=${flag}>${flag}</label>
    </dt>
    <dd class="bc-admin-flags-detail">
      <div class="bc-admin-flags-input-row">
        <${TypeMap}
          type=${flagMeta.type}
          disabled=${disabled}
          serverValue=${serverValue}
          defaultValue=${flagMeta.default}
          minimum=${'minimum' in flagMeta ? flagMeta.minimum : undefined}
          flag=${flag}
        />
      </div>
      <p class="bc-admin-flags-description">${flagMeta.description}</p>
    </dd>
  `
}

/**
 * @typedef {{
 *   flag: string,
 *   flagMeta: FlagMeta,
 *   serverValue?: boolean | string | number,
 *   disabled: boolean,
 *   colorFlag: string,
 *   colorLabel: string,
 *   colorFlagMeta: StringFlagMeta | undefined,
 *   colorServerValue?: string,
 * }} NoticeMessageEntryProps
 */

/**
 * @type {FunctionComponent<NoticeMessageEntryProps>}
 */
const NoticeMessageEntry = ({
  flag,
  flagMeta,
  serverValue,
  disabled,
  colorFlag,
  colorLabel,
  colorFlagMeta,
  colorServerValue,
}) => {
  const colorInputRef = useRef(/** @type {HTMLInputElement | null} */(null))
  const colorValueRef = useRef(/** @type {HTMLInputElement | null} */(null))

  const normalizedColor = useMemo(() => {
    const fallbackColor = colorFlagMeta?.default ?? ''
    return normalizeColorValue(colorServerValue ?? fallbackColor)
  }, [colorServerValue, colorFlagMeta?.default])

  const pickerValue = normalizedColor || colorInputFallback

  const handleColorPick = useCallback((/** @type {Event} */ event) => {
    const target = event.currentTarget
    if (!(target instanceof HTMLInputElement)) return
    if (!colorValueRef.current) return
    colorValueRef.current.value = target.value
  }, [])

  const handlePresetClick = useCallback((/** @type {string} */ value) => {
    return () => {
      if (colorValueRef.current) {
        colorValueRef.current.value = value
      }
      if (colorInputRef.current) {
        const normalizedPreset = normalizeColorValue(value)
        colorInputRef.current.value = normalizedPreset || colorInputFallback
      }
    }
  }, [])

  return html`
    <dt class="bc-admin-flags-term">
      <label class="bc-admin-flags-label" for=${flag}>${flag}</label>
    </dt>
    <dd class="bc-admin-flags-detail">
      <div class="bc-admin-flags-input-row">
        <${TypeMap}
          type=${flagMeta.type}
          disabled=${disabled}
          serverValue=${serverValue}
          defaultValue=${flagMeta.default}
          flag=${flag}
        />
      </div>
      <div class="bc-admin-flags-color-row">
        <label class="bc-admin-flags-color-title" for=${colorFlag}>${colorLabel}</label>
        <div class="bc-admin-flags-color-controls">
          <input
            class="bc-admin-flags-input bc-admin-flags-color-input"
            id=${colorFlag}
            name=${colorFlag}
            disabled=${disabled}
            ref=${colorValueRef}
            placeholder="Default"
            defaultValue=${colorServerValue ?? colorFlagMeta?.default ?? ''}
          />
          <input
            class="bc-admin-flags-color-picker"
            type="color"
            disabled=${disabled}
            ref=${colorInputRef}
            defaultValue=${pickerValue}
            onInput=${handleColorPick}
            aria-label=${`${flag} color picker`}
          />
        </div>
        <div class="bc-admin-flags-color-presets" role="group" aria-label="${flag} color presets">
          ${noticeColorPresets.map(({ label, value }) => {
            const chipStyle = value ? `background-color: ${value};` : ''
            return html`
              <button
                type="button"
                class="bc-admin-flags-color-chip"
                style=${chipStyle}
                disabled=${disabled}
                onClick=${handlePresetClick(value)}
              >
                ${label}
              </button>
            `
          })}
        </div>
        <p class="bc-admin-flags-color-help">Leave blank to use the default banner color.</p>
      </div>
      <p class="bc-admin-flags-description">${flagMeta.description}</p>
    </dd>
  `
}

/**
 * @typedef {{
 *   type: FlagType,
 *   disabled: boolean,
 *   flag: string,
 *   serverValue?: boolean | string | number,
 *   defaultValue: boolean | string | number,
 *   minimum?: number | undefined
 * }} TypeMapProps
 */

/**
 * @type {FunctionComponent<TypeMapProps>}
 */
const TypeMap = ({ type, disabled, flag, serverValue, defaultValue, minimum }) => {
  switch (type) {
    case 'boolean': {
      return html`<input class="bc-admin-flags-checkbox" id=${flag} disabled=${disabled} type='checkbox' name=${flag} checked=${serverValue ?? defaultValue} />`
    }
    case 'number':
    case 'integer': {
      return html`<input
        class="bc-admin-flags-input"
        id=${flag}
        disabled=${disabled}
        type="number"
        name=${flag}
        step=${type === 'integer' ? '1' : 'any'}
        min=${minimum}
        defaultValue=${serverValue ?? defaultValue}
      />`
    }
    default: {
      return html`<input class="bc-admin-flags-input" id=${flag} disabled=${disabled} name=${flag} defaultValue=${serverValue ?? defaultValue} />`
    }
  }
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function normalizeColorValue (value) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  if (!trimmed) return ''
  if (/^#[0-9a-fA-F]{6}$/.test(trimmed)) {
    return trimmed
  }
  if (/^#[0-9a-fA-F]{3}$/.test(trimmed)) {
    return `#${trimmed.slice(1).split('').map(char => `${char}${char}`).join('')}`
  }
  return ''
}

/**
 * @param {string} flag
 * @returns {NoticeMessageFlagConfig | null}
 */
function getNoticeConfig (flag) {
  if (flag in noticeMessageFlagConfig) {
    return noticeMessageFlagConfig[/** @type {NoticeMessageFlagKey} */(flag)]
  }
  return null
}

mountPage(Page)
