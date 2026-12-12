/** @import { Db, PgBoss } from 'pg-boss' */
import { defaultQueueOptions } from '#resources/pgboss/default-job-options.js'

/**
 * @typedef {{ importId: string, userId: string, parentRequestId?: string | undefined }} ImportBookmarksData
 * @typedef {{
 *   name: typeof importBookmarksQName,
 *   send: (data: ImportBookmarksData, options: { db: Db }) => Promise<string | null>
 * }} ImportBookmarksPgBossQ
 */

export const importBookmarksQName = 'importBookmarks'
export const importBookmarksFailedQName = 'importBookmarksFailed'

/**
 * @param {{ boss: PgBoss }} params
 * @returns {Promise<ImportBookmarksPgBossQ>}
 */
export async function createImportBookmarksQ ({ boss }) {
  await boss.createQueue(importBookmarksFailedQName, defaultQueueOptions)
  const options = {
    ...defaultQueueOptions,
    retryLimit: 1,
    expireInSeconds: 900,
    deadLetter: importBookmarksFailedQName,
  }
  await boss.createQueue(importBookmarksQName, options)
  await boss.updateQueue(importBookmarksQName, options)

  return {
    name: importBookmarksQName,
    send: (data, options) => boss.send(importBookmarksQName, data, options),
  }
}
