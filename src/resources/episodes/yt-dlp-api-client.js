import { setTimeout as delay } from 'node:timers/promises'
import { Agent, request as undiciRequest } from 'undici'
import { isYouTubeUrl } from '@bret/is-youtube-url'

/** @import { Dispatcher } from 'undici' */

const ytdlpDispatcher = new Agent({
  connect: {
    autoSelectFamily: true,
  },
})

const followedDiscoveryDeadlineMs = 25_000
const followedDiscoveryMaxBytes = 1024 * 1024

// TODO: move the shared elements of this back into breadcrum

// TODO: Derive a client from open api types in yt-dlp-api

/**
 * @typedef {Object} YTDLPMetaKeyParams
 * @property {string} url - The URL of the YTDLP source.
 * @property {string} medium - The medium of the YTDLP source.
 * @property {number} attempt - Cache busting attempt key.
 * @property {string} type - The endpoint type ('unified' or 'discover').
 */

/**
 * Generates a YTDLP meta key based on the provided parameters.
 *
 * @param {YTDLPMetaKeyParams} params - The parameters for generating the YTDLP meta key.
 * @returns {string} The generated YTDLP meta key.
 */
export function getYTDLPMetaKey ({
  url,
  medium,
  attempt = 0,
  type,
}) {
  return [
    'meta',
    type,
    url,
    medium,
    attempt,
  ].join(':')
}

export const ytdlpTtl = 1000 * 60 * 20 // 20 mins

/**
 * @typedef {Object} YTDLPAPIErrorParams
 * @property {number} statusCode
 * @property {string} description
 * @property {string|number|null} [code]
 * @property {'unified'|'discover'} endpointType
 */

/**
 * Error returned by yt-dlp-api. Carries enough detail for callers to decide
 * whether a failure is temporary service/source trouble or permanent for a URL.
 */
export class YTDLPAPIError extends Error {
  /**
   * @param {YTDLPAPIErrorParams} params
   */
  constructor ({ statusCode, description, code = null, endpointType }) {
    super(`yt-dlp-api ${endpointType} error (${statusCode}): ${description}`)
    this.name = 'YTDLPAPIError'
    this.statusCode = statusCode
    this.description = description
    this.code = code
    this.endpointType = endpointType
    this.retryable = isRetryableYTDLPStatus(statusCode)
    this.permanent = !this.retryable && statusCode >= 400 && statusCode < 500
  }
}

/**
 * @param {number} statusCode
 * @returns {boolean}
 */
export function isRetryableYTDLPStatus (statusCode) {
  return statusCode === 408 || statusCode === 429 || statusCode >= 500
}

/**
 * @typedef {Object} YTDLPMetadata
 * @property {string} url - The URL of the resource (required, format: uri).
 * @property {number} [filesize_approx] - Approximate file size (nullable).
 * @property {number} [duration] - Duration of the resource (nullable).
 * @property {string} [channel] - Channel name (nullable).
 * @property {string} [title] - Title of the resource (nullable).
 * @property {string} [ext] - File extension (nullable).
 * @property {string} [_type] - Resource type (nullable).
 * @property {string} [description] - Description of the resource (nullable).
 * @property {string} [uploader_url] - URL of the uploader (nullable, format: uri).
 * @property {string} [channel_url] - URL of the channel (nullable, format: uri).
 * @property {string} [thumbnail] - Thumbnail URL (nullable, format: uri).
 * @property {string} [live_status] - Live status of the resource (nullable).
 * @property {number} [release_timestamp] - Release timestamp in Unix seconds (nullable).
 */

/**
 * Metadata returned by the /discover endpoint — same as YTDLPMetadata but without `url`.
 * The media URL is intentionally absent: episodes.url stores the original source URL,
 * and the podcast feed redirect resolves the media URL on demand at playback time.
 * @typedef {Omit<YTDLPMetadata, 'url'>} YTDLPDiscoveryMetadata
 */

/**
 * @typedef {'video' | 'audio' } MediumTypes
 */

/**
 * [getYTDLPMetadata description]
 * @param  {object} params
 * @param  {string} params.url           the url of the video
 * @param  {MediumTypes} params.medium        the desired filetype
 * @param  {string} params.ytDLPEndpoint The configured yt-dlp-api endpoint
 * @param  {Number} [params.attempt]      Cache busting attempt number
 * @param  {{
      get(key: object): Promise<unknown>;
      set(key: object, value: unknown, ttl?: number): Promise<void>;
    }} [params.cache]         The cache instance
 * @param  {Number} [params.maxRetries] Maximum number of retries (default: 3 for YouTube, 0 for others)
 * @param  {Number} [params.retryDelayMs] Delay between retries in milliseconds (default: 5000)
 * @param  {string | undefined} [params.parentRequestId] Breadcrum request ID to propagate for correlation.
 * @param  {Dispatcher} [params.dispatcher] Optional undici dispatcher, primarily for tests.
 * @return {Promise<YTDLPMetadata>}                       metadata object
 */
export async function getYTDLPMetadata ({
  url,
  medium,
  ytDLPEndpoint,
  attempt = 0,
  cache,
  maxRetries,
  retryDelayMs = 5000,
  parentRequestId,
  dispatcher,
}) {
  const parsedUrl = new URL(url)
  const isYouTube = isYouTubeUrl(parsedUrl)

  // Default retry behavior: YouTube gets 3 retries, others get 0
  const effectiveMaxRetries = maxRetries !== undefined ? maxRetries : (isYouTube ? 3 : 0)

  let lastError

  for (let retryAttempt = 0; retryAttempt <= effectiveMaxRetries; retryAttempt++) {
    try {
      return await getYTDLPMetadataAttempt({
        url,
        medium,
        ytDLPEndpoint,
        attempt: attempt + retryAttempt,
        cache,
        parentRequestId,
        dispatcher,
      })
    } catch (err) {
      lastError = err
      const isLastAttempt = retryAttempt === effectiveMaxRetries

      if (!isLastAttempt) {
        // Wait before next retry
        await new Promise(resolve => setTimeout(resolve, retryDelayMs))
      }
    }
  }

  // All retries exhausted, throw the last error
  throw lastError
}

/**
 * Internal function to attempt a single getYTDLPMetadata request
 * @param  {object} params
 * @param  {string} params.url           the url of the video
 * @param  {MediumTypes} params.medium        the desired filetype
 * @param  {string} params.ytDLPEndpoint The configured yt-dlp-api endpoint
 * @param  {Number} [params.attempt]      Cache busting attempt number
 * @param  {{
    get(key: object): Promise<unknown>;
    set(key: object, value: unknown, ttl?: number): Promise<void>;
  }|undefined} [params.cache]         The cache instance
 * @param  {string|undefined} [params.parentRequestId] Breadcrum request ID to propagate for correlation.
 * @param  {Dispatcher|undefined} [params.dispatcher] Optional undici dispatcher.
 * @return {Promise<YTDLPMetadata>}                       metadata object
 */
async function getYTDLPMetadataAttempt ({
  url,
  medium,
  ytDLPEndpoint,
  attempt = 0,
  cache,
  parentRequestId,
  dispatcher,
}) {
  const cacheKey = {
    type: 'unified',
    url,
    medium,
    attempt,
  }
  const cachedMeta = await cache?.get(cacheKey)

  if (cachedMeta) {
    return /** @type {YTDLPMetadata} */ (cachedMeta)
  }

  const formatOpts = getFormatArg(medium)
  const requestURL = new URL(ytDLPEndpoint)

  requestURL.searchParams.set('url', url)
  requestURL.searchParams.set('format', formatOpts)
  requestURL.pathname = 'unified'

  const response = await undiciRequest(requestURL, {
    headers: {
      Accept: 'application/json',
      Authorization: 'Basic ' + btoa(requestURL.username + ':' + requestURL.password),
      ...(parentRequestId ? { 'X-Breadcrum-Request-Id': parentRequestId } : {}),
    },
    dispatcher: dispatcher ?? ytdlpDispatcher,
  })

  if (response.statusCode !== 200) {
    const body = parseYTDLPErrorResponseBody(await response.body.text())
    throw new YTDLPAPIError({
      statusCode: response.statusCode,
      description: body.description,
      code: body.code,
      endpointType: 'unified',
    })
  }

  const metadata = /** @type {YTDLPMetadata} */ (await response.body.json())

  if (metadata.url) {
    await cache?.set?.(cacheKey, metadata)
  }

  return metadata
}

/**
 * Fast metadata-only fetch via the /discover endpoint. Does not return a media URL.
 * Use this during episode creation. Use getYTDLPMetadata only at playback time.
 *
 * @param  {object} params
 * @param  {string} params.url           the url of the video
 * @param  {MediumTypes} params.medium        the desired filetype
 * @param  {string} params.ytDLPEndpoint The configured yt-dlp-api endpoint
 * @param  {Number} [params.attempt]      Cache busting attempt number
 * @param  {{
      get(key: object): Promise<unknown>;
      set(key: object, value: unknown, ttl?: number): Promise<void>;
    }} [params.cache]         The cache instance
 * @param  {Number} [params.maxRetries] Maximum number of retries (default: 0)
 * @param  {Number} [params.retryDelayMs] Delay between retries in milliseconds (default: 5000)
 * @param  {string | undefined} [params.parentRequestId] Breadcrum request ID to propagate for correlation.
 * @param  {Dispatcher} [params.dispatcher] Optional undici dispatcher, primarily for tests.
 * @param  {boolean | undefined} [params.fromFollowedSource] Apply the limits for automatic discovery.
 * @param  {AbortSignal | undefined} [params.signal]
 * @return {Promise<YTDLPDiscoveryMetadata>}
 */
export async function getYTDLPDiscoveryMetadata ({
  url,
  medium,
  ytDLPEndpoint,
  attempt = 0,
  cache,
  maxRetries,
  retryDelayMs = 5000,
  parentRequestId,
  dispatcher,
  fromFollowedSource,
  signal,
}) {
  // The same deadline covers headers, body reads, and waits across all attempts.
  if (fromFollowedSource) {
    const deadline = AbortSignal.timeout(followedDiscoveryDeadlineMs)
    signal = signal ? AbortSignal.any([signal, deadline]) : deadline
  }

  // Discovery is fast and reliable for all sources — no YouTube-specific retry needed.
  // pg-boss handles job-level retries for workers; callers can pass maxRetries to override.
  const effectiveMaxRetries = maxRetries ?? 0

  let lastError

  for (let retryAttempt = 0; retryAttempt <= effectiveMaxRetries; retryAttempt++) {
    try {
      return await getYTDLPDiscoveryMetadataAttempt({
        url,
        medium,
        ytDLPEndpoint,
        attempt: attempt + retryAttempt,
        cache,
        parentRequestId,
        dispatcher,
        signal,
        fromFollowedSource,
      })
    } catch (err) {
      signal?.throwIfAborted()
      lastError = err
      const isLastAttempt = retryAttempt === effectiveMaxRetries

      if (!isLastAttempt) {
        try {
          await delay(retryDelayMs, undefined, signal ? { signal } : undefined)
        } catch (err) {
          signal?.throwIfAborted()
          throw err
        }
      }
    }
  }

  throw lastError
}

/**
 * Internal single-attempt for getYTDLPDiscoveryMetadata
 * @param  {object} params
 * @param  {string} params.url
 * @param  {MediumTypes} params.medium
 * @param  {string} params.ytDLPEndpoint
 * @param  {Number} [params.attempt]
 * @param  {{
    get(key: object): Promise<unknown>;
    set(key: object, value: unknown, ttl?: number): Promise<void>;
  }|undefined} [params.cache]
 * @param  {string|undefined} [params.parentRequestId] Breadcrum request ID to propagate for correlation.
 * @param  {Dispatcher|undefined} [params.dispatcher] Optional undici dispatcher.
 * @param  {AbortSignal | undefined} [params.signal]
 * @param  {boolean | undefined} [params.fromFollowedSource]
 * @return {Promise<YTDLPDiscoveryMetadata>}
 */
async function getYTDLPDiscoveryMetadataAttempt ({
  url,
  medium,
  ytDLPEndpoint,
  attempt = 0,
  cache,
  parentRequestId,
  dispatcher,
  signal,
  fromFollowedSource,
}) {
  signal?.throwIfAborted()
  const cacheKey = {
    type: 'discover',
    url,
    medium,
    attempt,
  }
  const cachedMeta = await cache?.get(cacheKey)

  signal?.throwIfAborted()
  if (cachedMeta) {
    return /** @type {YTDLPDiscoveryMetadata} */ (cachedMeta)
  }

  const formatOpts = getFormatArg(medium)
  const requestURL = new URL(ytDLPEndpoint)

  requestURL.searchParams.set('url', url)
  requestURL.searchParams.set('format', formatOpts)
  requestURL.pathname = 'discover'

  const response = await undiciRequest(requestURL, {
    headers: {
      Accept: 'application/json',
      Authorization: 'Basic ' + btoa(requestURL.username + ':' + requestURL.password),
      ...(parentRequestId ? { 'X-Breadcrum-Request-Id': parentRequestId } : {}),
    },
    dispatcher: dispatcher ?? ytdlpDispatcher,
    signal: signal ?? null,
  })

  const text = fromFollowedSource
    ? await readBoundedDiscoveryBody(response.body)
    : await response.body.text()
  signal?.throwIfAborted()

  if (response.statusCode !== 200) {
    const body = parseYTDLPErrorResponseBody(text)
    throw new YTDLPAPIError({
      statusCode: response.statusCode,
      description: body.description,
      code: body.code,
      endpointType: 'discover',
    })
  }

  const metadata = /** @type {YTDLPDiscoveryMetadata} */ (JSON.parse(text))
  await cache?.set?.(cacheKey, metadata)
  signal?.throwIfAborted()

  return metadata
}

/** @param {Dispatcher.ResponseData['body']} body */
async function readBoundedDiscoveryBody (body) {
  /** @type {Buffer[]} */
  const chunks = []
  let bytes = 0
  // Exiting the iterator on overflow destroys the response stream.
  for await (const chunk of /** @type {AsyncIterable<Buffer>} */ (body)) {
    bytes += chunk.length
    if (bytes > followedDiscoveryMaxBytes) throw new Error('yt-dlp-api discovery response exceeds byte limit')
    chunks.push(chunk)
  }
  return new TextDecoder().decode(Buffer.concat(chunks, bytes))
}

/**
 * [getFormatArg description]
 * @param  {MediumTypes} medium
 * @return {MediumTypes}
 */
function getFormatArg (medium) {
  if (!['video', 'audio'].includes(medium)) throw new Error('format must be video or audio')

  return medium
}

/**
 * @param {string} text
 * @returns {{ description: string, code: string|number|null }}
 */
function parseYTDLPErrorResponseBody (text) {
  if (!text) {
    return parseYTDLPErrorBody(null)
  }

  try {
    return parseYTDLPErrorBody(JSON.parse(text))
  } catch {
    return {
      description: text,
      code: null,
    }
  }
}

/**
 * @param {unknown} body
 * @returns {{ description: string, code: string|number|null }}
 */
function parseYTDLPErrorBody (body) {
  if (body && typeof body === 'object') {
    const maybeBody = /** @type {{ description?: unknown, code?: unknown, name?: unknown }} */ (body)
    const fallbackDescription = typeof maybeBody.name === 'string'
      ? maybeBody.name
      : 'Unknown yt-dlp-api error'

    return {
      description: typeof maybeBody.description === 'string'
        ? maybeBody.description
        : fallbackDescription,
      code: typeof maybeBody.code === 'string' || typeof maybeBody.code === 'number'
        ? maybeBody.code
        : null,
    }
  }

  return {
    description: 'Unknown yt-dlp-api error',
    code: null,
  }
}
