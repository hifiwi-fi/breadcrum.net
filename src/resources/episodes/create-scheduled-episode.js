import { createEpisode } from './episode-query-create.js'

/** @import { FastifyInstance } from 'fastify' */
/** @import { ResolveEpisodeData, ResolveEpisodePgBossQ } from './resolve-episode-queue.js' */
/** @import { SendOptions } from 'pg-boss' */

/**
 * Commit the episode and its resolver job together on the same connection.
 * @param {object} params
 * @param {FastifyInstance['pg']} params.pg
 * @param {ResolveEpisodePgBossQ} params.queue
 * @param {string} params.bookmarkId
 * @param {Omit<ResolveEpisodeData, 'episodeId'>} params.data
 * @param {Omit<SendOptions, 'db'>} params.options
 * @param {AbortSignal} params.signal
 */
export async function createScheduledEpisode ({ pg, queue, bookmarkId, data, options, signal }) {
  signal.throwIfAborted()
  const client = await pg.connect()
  let discard = false
  try {
    signal.throwIfAborted()
    await client.query('begin')
    const episode = await createEpisode({
      client,
      bookmarkId,
      userId: data.userId,
      url: data.url,
      medium: data.medium,
      type: 'redirect',
      signal,
      inTransaction: true,
    })
    signal.throwIfAborted()
    const jobId = await queue.send({
      data: { ...data, episodeId: episode.id },
      options: {
        ...options,
        db: {
          executeSql (text, values) {
            signal.throwIfAborted()
            return client.query(text, values)
          },
        },
      },
    })
    if (!jobId) throw new Error('Episode resolver job was not queued')
    signal.throwIfAborted()
    await client.query('commit')
    return { episode, jobId }
  } catch (err) {
    try {
      await client.query('rollback')
    } catch {
      discard = true
    }
    throw err
  } finally {
    client.release(discard)
  }
}
