/**
 * @import { YTDLPDiscoveryMetadata } from '#resources/episodes/yt-dlp-api-client.js'
 */

const followedUpcomingMinDelayMs = 60_000

/** @param {number} releaseTimestampMs */
export function followedUpcomingStartAfter (releaseTimestampMs) {
  const earliest = Date.now() + followedUpcomingMinDelayMs
  const release = new Date(releaseTimestampMs).getTime()
  return new Date(Number.isFinite(release) ? Math.max(release, earliest) : earliest)
}

/**
 * @param {object} params
 * @param {YTDLPDiscoveryMetadata} params.media
 */
export function upcomingCheck ({
  media
}) {
  if (media.live_status === 'is_upcoming' && media.release_timestamp) {
    // release_timestamp is Unix seconds from yt-dlp API, convert to milliseconds
    const releaseTimestampMs = media.release_timestamp * 1000
    const threeMinutesMs = 3 * 60 * 1000 // 3 minutes in milliseconds

    const jobDelayMs = releaseTimestampMs + threeMinutesMs

    return /** @type {const} */({
      isUpcoming: true,
      jobDelayMs,
      releaseTimestampMs
    })
  } else {
    return /** @type {const} */({
      isUpcoming: false,
      jobDelayMs: null,
      releaseTimestampMs: null
    })
  }
}
