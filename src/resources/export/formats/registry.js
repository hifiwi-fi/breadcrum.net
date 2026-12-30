import { exportV1Schema, sections } from '../schemas/export-v1.schema.js'

/** @import { ExportDataSource } from '../schemas/export-v1.schema.js' */

/**
 * @param {ExportDataSource} source
 * @param {{ pretty: boolean }} options
 */
async function * serializeJson (source, { pretty }) {
  const { tags, podcast_feeds: podcastFeeds, bookmarks, archives, episodes, ...header } = source
  const encoded = JSON.stringify(header, null, pretty ? 2 : undefined)
  yield encoded.slice(0, pretty ? -2 : -1)

  for (const [name, rows] of Object.entries({ tags, podcast_feeds: podcastFeeds, bookmarks, archives, episodes })) {
    yield pretty ? `,\n  "${name}": [` : `,"${name}":[`
    let first = true
    for await (const row of rows) {
      const json = JSON.stringify(row, null, pretty ? 2 : undefined)
      const comma = first ? '' : ','
      yield pretty ? `${comma}\n    ${json.replaceAll('\n', '\n    ')}` : comma + json
      first = false
    }
    yield pretty && !first ? '\n  ]' : ']'
  }
  yield pretty ? '\n}\n' : '}'
}

const { $id: schemaId } = exportV1Schema

export const formats = /** @type {const} */ ({
  json: {
    metadata: {
      id: 'json',
      label: 'Breadcrum JSON v1',
      description: 'A versioned backup of your Breadcrum data.',
      contentType: 'application/json',
      acceptTypes: ['application/json'],
      fileExtension: 'json',
      schemaId,
      lossless: true,
      supportedSections: sections,
      supportsArchiveContent: true,
      supportsPretty: true,
    },
    serialize: serializeJson,
  },
})

export const formatMetadata = Object.values(formats).map(({ metadata }) => metadata)
