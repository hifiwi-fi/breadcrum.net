/**
 * @import { JSONSchema, FromSchema } from 'json-schema-to-ts'
 * @typedef {typeof schemaNetscapeHtmlItem} SchemaNetscapeHtmlItem
 * @typedef {FromSchema<SchemaNetscapeHtmlItem>} TypeNetscapeHtmlItem
 * @typedef {typeof schemaNetscapeHtmlExport} SchemaNetscapeHtmlExport
 * @typedef {FromSchema<SchemaNetscapeHtmlExport>} TypeNetscapeHtmlExport
 */

export const schemaNetscapeHtmlItem = /** @type {const} @satisfies {JSONSchema} */ ({
  type: 'object',
  $id: 'schema:breadcrum:import:netscape-html:item',
  additionalProperties: false,
  required: [
    'href',
    'title',
    'note',
    'add_date',
    'last_modified',
    'private',
    'toread',
    'tags',
    'folders',
  ],
  properties: {
    href: {
      type: 'string',
      minLength: 1,
      description: 'HREF attribute on <A>',
    },
    title: {
      type: 'string',
      description: 'Decoded inner text of <A>',
    },
    note: {
      type: 'string',
      nullable: true,
      description: 'Decoded text of immediately following <DD>, if present',
    },
    add_date: {
      type: 'string',
      nullable: true,
      pattern: '^[0-9]+$',
      description: 'ADD_DATE attribute (Unix epoch seconds; some browsers emit microseconds)',
    },
    last_modified: {
      type: 'string',
      nullable: true,
      pattern: '^[0-9]+$',
      description: 'Optional LAST_MODIFIED attribute from browser exports',
    },
    private: {
      type: 'string',
      nullable: true,
      enum: ['0', '1', '', null],
      description: 'PRIVATE attribute (Pinboard/Delicious extension)',
    },
    toread: {
      type: 'string',
      nullable: true,
      enum: ['0', '1', '', null],
      description: 'TOREAD attribute (Pinboard extension: "1" or "")',
    },
    tags: {
      type: 'string',
      nullable: true,
      description: 'TAGS attribute (comma-separated in Pinboard/Delicious HTML)',
    },
    folders: {
      type: 'array',
      items: { type: 'string', minLength: 1 },
      description: 'Enclosing <H3> folder path (empty for flat Pinboard exports)',
    },
  },
})

export const schemaNetscapeHtmlExport = /** @type {const} @satisfies {JSONSchema} */ ({
  type: 'object',
  $id: 'schema:breadcrum:import:netscape-html',
  additionalProperties: false,
  required: ['title', 'items'],
  properties: {
    title: {
      type: 'string',
      nullable: true,
      description: 'Document <TITLE> (e.g. "Pinboard Bookmarks")',
    },
    items: {
      type: 'array',
      items: schemaNetscapeHtmlItem,
    },
  },
})
