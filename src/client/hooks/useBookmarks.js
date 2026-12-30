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
 * @property {string | null} beforeCursor
 * @property {string | null} afterCursor
 * @property {boolean} top
 */

export const bookmarkPaginationKeys = ['before', 'after', 'before_cursor', 'after_cursor']

/** @param {URLSearchParams} params */
export function clearBookmarkPagination (params) {
  for (const key of bookmarkPaginationKeys) params.delete(key)
  return params
}

export function useBookmarks () {
  const { user } = useUser({ required: false })
  const state = useLSP()
  const { searchParamsAll } = useSearchParamsAll()
  const { setParams } = useSearchParams(bookmarkPaginationKeys)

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
          beforeCursor: body?.pagination?.before_cursor ?? null,
          afterCursor: body?.pagination?.after_cursor ?? null,
          top,
        }
      }

      throw new Error(`${response.status} ${response.statusText}: ${await response.text()}`)
    }
  }))

  const { data, error, isPending, isPlaceholderData, refetch } = bookmarksQuery

  // Keep an anchored reverse page when it has results: after a date jump it
  // may be shorter than a fresh first page, which would repeat older rows.
  const anchoredAfter = searchParamsAll?.has('after_cursor')
  useEffect(() => {
    if (!isPlaceholderData && data?.top && !(anchoredAfter && data.bookmarks?.length)) {
      setParams(Object.fromEntries(bookmarkPaginationKeys.map(key => [key, null])))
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

  /** @param {'before' | 'after'} direction @param {Date | null} date @param {string | null | undefined} cursor */
  function pageParams (direction, date, cursor) {
    if (!cursor && !date) return undefined
    const params = clearBookmarkPagination(new URLSearchParams(searchParamsAll ?? ''))
    if (cursor) params.set(`${direction}_cursor`, cursor)
    else if (date) params.set(direction, String(date.valueOf()))
    return params
  }

  const beforeParams = pageParams('before', before, data?.beforeCursor)
  const afterParams = pageParams('after', after, data?.afterCursor)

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
