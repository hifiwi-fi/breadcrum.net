import { test, suite } from 'node:test'
import assert from 'node:assert'
import { Page, removeTagFilter } from './client.js'
import { html } from 'htm/preact'
import { render } from 'preact-render-to-string'
import { QueryProvider } from '#client/lib/query-provider.js'

suite('Bookmarks Page Tests', () => {
  test('Bookmarks listing page renders without errors', async () => {
    let rendered
    assert.doesNotThrow(() => {
      rendered = render(html`<${QueryProvider}><${Page} /><//>`)
    }, 'page renders without error')
    assert.strictEqual(typeof rendered, 'string', 'page renders to string')
  })

  test('removing a tag resets date jumps and both pagination cursors', () => {
    for (const key of ['before', 'after', 'before_cursor', 'after_cursor']) {
      const params = new URLSearchParams({ tag: 'reading', [key]: 'boundary', per_page: '10' })
      assert.strictEqual(removeTagFilter(params).toString(), 'per_page=10')
      assert.strictEqual(params.get(key), 'boundary', 'the original navigation state is unchanged')
    }
  })
})
