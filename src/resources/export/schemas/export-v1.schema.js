/** @import { FromSchema, JSONSchema } from 'json-schema-to-ts' */

export const schemaPath = '/api/export/schemas/v1.json'
export const sections = /** @type {const} */ (['account', 'tags', 'podcast_feeds', 'bookmarks', 'archives', 'episodes'])

/**
 * @template {Record<string, JSONSchema>} P
 * @param {P} properties
 */
function object (properties) {
  return /** @type {const} */ ({
    type: 'object',
    additionalProperties: false,
    required: /** @type {(keyof P & string)[]} */ (Object.keys(properties)),
    properties,
  })
}

/**
 * Use an explicit null branch so validators outside Fastify understand the public schema.
 * @template {JSONSchema} T
 * @param {T} schema
 */
function nullable (schema) {
  return /** @type {const} */ ({ anyOf: [schema, { type: 'null' }] })
}

/** @template {JSONSchema} T @param {T} items */
function array (items) {
  return /** @type {const} */ ({ type: 'array', items })
}

const string = /** @type {const} */ ({ type: 'string' })
const text = nullable(string)
const boolean = /** @type {const} */ ({ type: 'boolean' })
const uuid = /** @type {const} */ ({ type: 'string', format: 'uuid' })
const date = /** @type {const} */ ({ type: 'string', format: 'date-time' })
const count = /** @type {const} */ ({ type: 'integer', minimum: 0 })
const bigint = nullable(/** @type {const} */ ({
  anyOf: [
    { type: 'integer', minimum: Number.MIN_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER },
    { type: 'string', pattern: '^-?[0-9]+$', description: 'Exact decimal representation outside the safe JSON integer range.' },
  ],
}))
const identity = { id: uuid, created_at: date, updated_at: date }
const status = {
  done: boolean,
  error: nullable(/** @type {const} */ ({
    type: 'string',
    enum: ['', 'Processing failed'],
    description: 'Processing status without internal diagnostic details.',
  })),
}

const account = object({
  ...identity,
  username: string,
  email: { type: 'string', format: 'email' },
  email_confirmed: boolean,
  newsletter_subscription: boolean,
  default_podcast_feed_id: nullable(uuid),
})

const tag = object({ ...identity, name: string })
const feed = object({
  ...identity,
  title: text,
  description: text,
  image_url: text,
  explicit: boolean,
  default_feed: boolean,
})

const bookmark = object({
  ...identity,
  url: string,
  original_url: text,
  title: text,
  note: text,
  summary: text,
  starred: boolean,
  toread: boolean,
  sensitive: boolean,
  archive_urls: array(string),
  tags: array(string),
  ...status,
})

const archiveMetadata = object({
  ...identity,
  bookmark_id: uuid,
  url: string,
  title: text,
  site_name: text,
  excerpt: text,
  byline: text,
  direction: text,
  language: text,
  published_time: nullable(date),
  length: bigint,
  extraction_method: { type: 'string', enum: ['server', 'client'] },
  ...status,
  ready: boolean,
})

const archive = /** @type {const} */ ({
  ...archiveMetadata,
  properties: { ...archiveMetadata.properties, html_content: text, text_content: text },
})
const fullArchive = object(archive.properties)

const episode = object({
  ...identity,
  bookmark_id: uuid,
  podcast_feed_id: uuid,
  url: text,
  title: text,
  type: { type: 'string', enum: ['redirect', 'b2_file'] },
  medium: { type: 'string', enum: ['video', 'audio'] },
  size_in_bytes: bigint,
  duration_in_seconds: bigint,
  mime_type: text,
  explicit: boolean,
  author_name: text,
  author_url: text,
  filename: text,
  ext: text,
  src_type: text,
  thumbnail: text,
  oembed: nullable({ type: 'object' }), // Raw provider data, not hydrated API output.
  published_time: nullable(date),
  text_content: text,
  ...status,
  ready: boolean,
})

const counts = object({ tags: count, podcast_feeds: count, bookmarks: count, archives: count, episodes: count })

export const exportV1Schema = /** @type {const} @satisfies {JSONSchema} */ ({
  ...object({
    $schema: { type: 'string', format: 'uri' },
    schema_version: { const: '1.0' },
    format: { const: 'breadcrum-json-v1' },
    exported_at: date,
    source: object({ service: { const: 'breadcrum.net' }, origin: { type: 'string', format: 'uri' }, version: string }),
    options: object({
      sections: { const: sections },
      include_sensitive: boolean,
      include_archive_content: boolean,
      filters: object({ tag: { type: 'null' }, starred: { type: 'null' }, toread: { type: 'null' }, before: { type: 'null' }, after: { type: 'null' } }),
    }),
    counts,
    account,
    tags: array(tag),
    podcast_feeds: array(feed),
    bookmarks: array(bookmark),
    archives: array(archive),
    episodes: array(episode),
  }),
  if: { properties: { options: { properties: { include_archive_content: { const: true } } } } },
  then: { properties: { archives: array(fullArchive) } },
  else: { properties: { archives: array(archiveMetadata) } },
  $schema: 'http://json-schema.org/draft-07/schema#',
  $id: 'schema:breadcrum:export:v1',
  title: 'Breadcrum data export v1',
})

/** @typedef {FromSchema<typeof exportV1Schema>} ExportV1 */
/** @typedef {keyof ExportV1['counts']} ExportCollection */
/** @typedef {Omit<ExportV1, ExportCollection>} ExportHeader */
/** @typedef {ExportHeader & { [K in ExportCollection]: AsyncIterable<ExportV1[K][number]> }} ExportDataSource */
