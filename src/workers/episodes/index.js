/**
 * @import { FastifyInstance } from 'fastify'
 * @import { WorkHandler } from '#resources/pgboss/types.js'
 * @import { ResolveEpisodeData } from '#resources/episodes/resolve-episode-queue.js'
 */
import SQL from '@nearform/sql'
import { getYTDLPDiscoveryMetadata } from '#resources/episodes/yt-dlp-api-client.js'
import { followedUpcomingJobId, maxFollowedUpcomingReschedules, youtubeRetryOptions } from '#resources/episodes/resolve-episode-queue.js'
import { isYouTubeUrl } from '@bret/is-youtube-url'
import { finalizeEpisode, finalizeEpisodeError } from './finaize-episode.js'
import { resolveEpisodeEmbed } from './resolve-embed.js'
import { followedUpcomingStartAfter, upcomingCheck } from './handle-upcoming.js'

/**
 * pg-boss compatible episode processor
 * @param {object} params
 * @param  { FastifyInstance } params.fastify
 * @return {WorkHandler<ResolveEpisodeData>} pg-boss handler
 */
export function makeEpisodePgBossP ({ fastify }) {
  const logger = fastify.log

  /** @type {WorkHandler<ResolveEpisodeData>} */
  return async function episodePgBossP (jobs) {
    for (const job of jobs) {
      const { signal } = job
      signal.throwIfAborted()
      const {
        userId,
        bookmarkTitle,
        episodeId,
        url,
        medium,
        parentRequestId,
        fromFollowedSource,
        followedUpcomingReschedules = 0,
      } = job.data

      if (fromFollowedSource && !fastify.config.SOURCE_RESOLVER_EGRESS_RESTRICTED) {
        throw new Error('Cannot resolve a feed entry without restricted resolver egress')
      }

      const log = logger.child({
        jobId: job.id,
        parentRequestId,
      })

      const pg = fastify.pg
      const episodeResult = await pg.query(SQL`
        select id from episodes where id = ${episodeId} and owner_id = ${userId}
      `)
      if (episodeResult.rows.length === 0) {
        log.info({ episodeId }, 'skipping stale episode job')
        continue
      }

      const isYouTube = isYouTubeUrl(new URL(url))
      const retryOptions = isYouTube ? youtubeRetryOptions : undefined

      const jobStartTime = performance.now()

      log.info({ userId, url, bookmarkTitle, episodeId, medium }, 'processing episode')

      try {
        // Disable internal retries - let pg-boss handle all retries at the job level
        const media = await getYTDLPDiscoveryMetadata({
          url,
          medium,
          ytDLPEndpoint: fastify.config.YT_DLP_API_URL,
          attempt: 0,
          // Delayed Following jobs must recheck release status instead of reusing cached metadata.
          ...(fromFollowedSource ? {} : { cache: fastify.ytdlpCache }),
          maxRetries: 0, // pg-boss handles retries
          parentRequestId,
          fromFollowedSource,
          signal,
        })
        signal.throwIfAborted()

        if (!media.title) {
          throw new Error(`No media found for ${url}`)
        }

        const upcomingData = upcomingCheck({ media })

        if (upcomingData.isUpcoming) {
          fastify.otel.episodeUpcomingCounter.add(1)
          if (fromFollowedSource && followedUpcomingReschedules >= maxFollowedUpcomingReschedules) {
            const error = new Error('Following episode is still upcoming after the reschedule limit')
            log.warn({ episodeId, followedUpcomingReschedules }, error.message)
            signal.throwIfAborted()
            await finalizeEpisodeError({ pg, error, episodeId, userId })
            continue
          }

          const releaseTimestampDate = fromFollowedSource
            ? followedUpcomingStartAfter(upcomingData.releaseTimestampMs)
            : new Date(upcomingData.releaseTimestampMs)
          const nextHop = followedUpcomingReschedules + 1

          log.info(`Episode ${episodeId} for ${url} is scheduled at ${releaseTimestampDate.toLocaleString()}. Rescheduling job.`)

          // Use pg-boss native scheduling - send a new job with startAfter
          signal.throwIfAborted()
          await fastify.pgboss.queues.resolveEpisodeQ.send({
            data: fromFollowedSource ? { ...job.data, followedUpcomingReschedules: nextHop } : job.data,
            options: {
              startAfter: releaseTimestampDate,
              ...(retryOptions ?? {}),
              ...(fromFollowedSource ? { id: followedUpcomingJobId(episodeId, nextHop) } : {})
            }
          })

          // Job will be completed (not retried)
          continue
        }

        let oembed = null
        try {
          oembed = await resolveEpisodeEmbed({ fastify, url, signal })
        } catch (err) {
          signal.throwIfAborted()
          log.warn(err, 'Failed to resolve embed for episode')
        }

        signal.throwIfAborted()
        await finalizeEpisode({
          pg,
          media,
          bookmarkTitle,
          episodeId,
          userId,
          url,
          oembed,
        })

        const totalDuration = (performance.now() - jobStartTime) / 1000
        fastify.otel.episodeProcessingSeconds.record(totalDuration)
        fastify.otel.episodeJobProcessedCounter.add(1)

        log.info(`Episode ${episodeId} for ${url} is ready.`)
      } catch (err) {
        signal.throwIfAborted()
        /** @type {Error} */
        const handledError = err instanceof Error ? err : new Error('Unknown error', { cause: err })

        const totalDuration = (performance.now() - jobStartTime) / 1000
        fastify.otel.episodeProcessingSeconds.record(totalDuration)
        fastify.otel.episodeJobFailedCounter.add(1)

        log.error(`Error extracting video for episode ${episodeId}`)
        log.error(handledError)
        signal.throwIfAborted()
        await finalizeEpisodeError({
          pg,
          error: handledError,
          episodeId,
          userId
        })
        throw handledError // Let pg-boss handle retry logic
      }
    }
  }
}
