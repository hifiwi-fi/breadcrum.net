import { test, suite } from 'node:test'
import assert from 'node:assert'
import { Page } from './client.js'
import { html } from 'htm/preact'
import { render } from 'preact-render-to-string'
import { QueryClient, QueryClientProvider } from '@tanstack/preact-query'

suite('Main client page tests', () => {
  test('Main page component renders without errors', async () => {
    const queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
      },
    })
    let rendered
    assert.doesNotThrow(() => {
      rendered = render(html`<${QueryClientProvider} client=${queryClient}><${Page}/><//>`)
    }, 'page renders without throwing exceptions')
    assert.strictEqual(typeof rendered, 'string', 'page renders to a string value')
  })
})
