/// <reference lib="dom" />

/**
 * @import { TypeBookmarkReadClient } from '#routes/api/bookmarks/schemas/schema-bookmark-read.js';
 * @import { UseQueryOptions, UseQueryResult } from '@tanstack/preact-query'
 */

import { useCallback, useEffect, useMemo } from 'preact/hooks'
import { keepPreviousData, useQuery as useTanstackQuery } from '@tanstack/preact-query'
import { useUser } from './useUser.js'
import { useSearchParamsAll, useSearchParams } from './useSearchParams.js'
import { useLSP } from './useLSP.js'

/**
 * @typedef {object} BookmarksQueryData
 * @property {TypeBookmarkReadClient[] | null} bookmarks
 * @property {Date | null} before
 * @property {Date | null} after
 * @property {string | null} beforeId
 * @property {string | null} afterId
 * @property {boolean} top
 */

export function useBookmarks () {
  const { user } = useUser({ required: false })
  const state = useLSP()
  const { searchParamsAll } = useSearchParamsAll()
  const { setParams } = useSearchParams(['before', 'after', 'before_id', 'after_id'])

  const queryString = useMemo(() => (searchParamsAll ? searchParamsAll.toString() : ''), [searchParamsAll])
  const queryKey = useMemo(() => ([
    'bookmarks',
    user?.id ?? null,
    state.apiUrl,
    state.sensitive,
    state.toread,
    state.starred,
    queryString,
  ]), [queryString, state.apiUrl, state.sensitive, state.starred, state.toread, user?.id])

  /** @type {UseQueryResult<BookmarksQueryData, Error>} */
  const bookmarksQuery = useTanstackQuery(/** @type {UseQueryOptions<BookmarksQueryData, Error>} */ ({
    queryKey,
    enabled: Boolean(user),
    placeholderData: keepPreviousData,
    /**
     * @param {{ signal: AbortSignal }} context
     * @returns {Promise<BookmarksQueryData>}
     */
    queryFn: async ({ signal }) => {
      const pageParams = new URLSearchParams(queryString)

      // Transform date string to date object
      const pagePramsBefore = pageParams.get('before')
      const pageParamsAfter = pageParams.get('after')
      if (pagePramsBefore) pageParams.set('before', (new Date(+pagePramsBefore)).toISOString())
      if (pageParamsAfter) pageParams.set('after', (new Date(+pageParamsAfter)).toISOString())

      pageParams.set('sensitive', state.sensitive.toString())
      pageParams.set('toread', state.toread.toString())
      pageParams.set('starred', state.starred.toString())

      const response = await fetch(`${state.apiUrl}/bookmarks?${pageParams.toString()}`, {
        method: 'get',
        headers: {
          accept: 'application/json',
        },
        signal,
      })

      if (response.ok && response.headers.get('content-type')?.includes('application/json')) {
        const body = await response.json()
        const top = Boolean(body?.pagination?.top)

        return {
          bookmarks: body?.data ?? null,
          before: body?.pagination?.before ? new Date(body?.pagination?.before) : null,
          after: body?.pagination?.after ? new Date(body?.pagination?.after) : null,
          beforeId: body?.pagination?.before_id ?? null,
          afterId: body?.pagination?.after_id ?? null,
          top,
        }
      }

      throw new Error(`${response.status} ${response.statusText}: ${await response.text()}`)
    }
  }))

  const { data, error, isPending, isPlaceholderData, refetch } = bookmarksQuery

  // Keep an anchored reverse page when it has results: after a date jump it
  // may be shorter than a fresh first page, which would repeat older rows.
  const anchoredAfter = searchParamsAll?.has('after_id')
  useEffect(() => {
    if (!isPlaceholderData && data?.top && !(anchoredAfter && data.bookmarks?.length)) {
      setParams({ before: null, after: null, before_id: null, after_id: null })
    }
  }, [anchoredAfter, data, isPlaceholderData, setParams])

  const reloadBookmarks = useCallback(async () => {
    await refetch()
  }, [refetch])

  const bookmarks = data?.bookmarks ?? null
  const before = data?.before ?? null
  const after = data?.after ?? null
  const bookmarksError = error || null
  const bookmarksLoading = isPending

  let beforeParams
  if (before) {
    beforeParams = new URLSearchParams(searchParamsAll ?? '')
    beforeParams.set('before', String(before.valueOf()))
    beforeParams.delete('before_id')
    beforeParams.delete('after')
    beforeParams.delete('after_id')
    if (data?.beforeId) beforeParams.set('before_id', data.beforeId)
  }

  let afterParams
  if (after) {
    afterParams = new URLSearchParams(searchParamsAll ?? '')
    afterParams.set('after', String(after.valueOf()))
    afterParams.delete('after_id')
    afterParams.delete('before')
    afterParams.delete('before_id')
    if (data?.afterId) afterParams.set('after_id', data.afterId)
  }

  return {
    bookmarksLoading,
    bookmarksError,
    bookmarks,
    reloadBookmarks,
    before,
    after,
    beforeParams,
    afterParams
  }
}
