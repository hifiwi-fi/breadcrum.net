/// <reference lib="dom" />

/**
 * @import { UseQueryOptions, UseQueryResult } from '@tanstack/preact-query'
 * @import { TypeBillingSubscriptionReadClient } from '#routes/api/billing/schemas/schema-billing-subscription-read.js'
 */

import { useMemo } from 'preact/hooks'
import { useQuery as useTanstackQuery } from '@tanstack/preact-query'
import { useLSP } from './useLSP.js'

/**
 * @param {{ enabled: boolean }} params
 */
export function useBilling ({ enabled }) {
  const state = useLSP()

  const queryKey = useMemo(() => ([
    'billing',
    state.apiUrl,
  ]), [state.apiUrl])

  /** @type {UseQueryResult<TypeBillingSubscriptionReadClient, Error>} */
  const query = useTanstackQuery(/** @type {UseQueryOptions<TypeBillingSubscriptionReadClient, Error>} */ ({
    queryKey,
    enabled,
    /**
     * @param {{ signal: AbortSignal }} context
     * @returns {Promise<TypeBillingSubscriptionReadClient>}
     */
    queryFn: async ({ signal }) => {
      const response = await fetch(`${state.apiUrl}/billing/`, {
        method: 'get',
        headers: { accept: 'application/json' },
        signal,
      })

      if (response.ok && response.headers.get('content-type')?.includes('application/json')) {
        return /** @type {TypeBillingSubscriptionReadClient} */ (await response.json())
      }
      throw new Error(`${response.status} ${response.statusText}: ${await response.text()}`)
    },
  }))

  return query
}
