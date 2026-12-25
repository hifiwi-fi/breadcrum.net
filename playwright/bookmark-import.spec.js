import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'

const createdAt = '2024-07-08T09:10:11.000Z'
const title = 'Imported reading list bookmark'
const note = 'A note from a Pinboard export.'
const exportData = JSON.stringify([
  {
    href: 'https://example.org/reading-list?utm_source=pinboard',
    description: title,
    extended: note,
    time: createdAt,
    shared: 'yes',
    toread: 'no',
    tags: 'Reading',
  },
  { href: 'not-a-url', description: 'Invalid URL', time: createdAt },
])

// The Playwright server uses a disposable database, including accounts and import jobs.
test('previews a bookmark export, imports it, and retains the result in history', async ({ page, request }) => {
  const username = `e2e-${randomUUID().slice(0, 8)}`
  const password = randomUUID()
  const registration = await request.post('/api/register', {
    data: { username, email: `${username}@example.test`, password, newsletter_subscription: false },
  })
  expect(registration.status(), await registration.text()).toBe(201)

  await page.goto('/bookmarks/import/')
  await expect(page).toHaveURL(/\/login\/?\?redirect=%2Fbookmarks%2Fimport%2F$/)
  // Use the browser context's real session cookie without depending on the external Turnstile widget.
  const login = await page.request.post('/api/login', { data: { user: username, password } })
  expect(login.status(), await login.text()).toBe(201)
  await page.goto('/bookmarks/import/')
  await expect(page).toHaveURL('/bookmarks/import/')
  await expect(page.getByRole('heading', { name: 'Import bookmarks', level: 1 })).toBeVisible()
  await expect(page.getByText('No recent imports.')).toBeVisible()

  await page.getByLabel('Bookmark export file').setInputFiles({
    name: 'bookmarks.json',
    mimeType: 'application/json',
    buffer: Buffer.from(exportData),
  })
  const previewButton = page.getByRole('button', { name: 'Preview import' })
  const startButton = page.getByRole('button', { name: 'Start import' })
  const preview = page.getByRole('region', { name: 'Preview results' })
  await previewButton.click()
  await expect(preview.getByText('Detected format: Pinboard JSON.', { exact: false })).toBeVisible()
  await expect(preview.getByRole('definition')).toHaveText(['2', '1', '0', '0', '1'])
  await expect(preview.getByRole('row', { name: new RegExp(title) })).toContainText('Original: https://example.org/reading-list?utm_source=pinboard')
  await expect(preview.getByText(/not-a-url/)).toBeVisible()
  const bookmarksBeforeImport = await page.request.get('/api/bookmarks')
  expect(bookmarksBeforeImport.ok()).toBe(true)
  expect(await bookmarksBeforeImport.json()).toMatchObject({ data: [] })

  await page.getByLabel('Lowercase imported tags').check()
  await expect(startButton).toHaveCount(0)
  await page.getByLabel(/Extra tags/).fill('browser-test')
  await previewButton.click()
  const sample = preview.getByRole('row', { name: new RegExp(title) })
  await expect(sample).toContainText(/\breading\b/)
  await expect(sample).toContainText('browser-test')

  const dropped = await page.evaluateHandle(data => {
    const transfer = new globalThis.DataTransfer()
    transfer.items.add(new File([data], 'dropped.json', { type: 'application/json' }))
    return transfer
  }, exportData)
  await page.locator('.bc-import-drop').dispatchEvent('drop', { dataTransfer: dropped })
  await dropped.dispose()
  await expect(page.getByText('Selected: dropped.json')).toBeVisible()
  await expect(startButton).toHaveCount(0)
  await previewButton.click()
  const polled = page.waitForResponse(response => response.request().method() === 'GET' &&
    /^\/api\/bookmarks\/imports\/[^/]+$/.test(new URL(response.url()).pathname))
  await startButton.click()
  expect((await polled).ok()).toBe(true)

  const results = page.getByRole('region', { name: '3. Import progress and results' })
  await expect(results.getByText('Status: Completed')).toBeVisible({ timeout: 15_000 })
  await expect(results.getByRole('progressbar')).toBeVisible()
  await expect(results.getByRole('definition').first()).toHaveText('1')
  const history = page.getByRole('region', { name: 'Recent imports' })
  const historyJob = history.getByRole('button', { name: 'dropped.json — Completed' })
  await expect(historyJob).toBeVisible()
  await page.reload()
  await historyJob.click()
  await expect(results.getByText('Status: Completed')).toBeVisible()

  await results.getByRole('link', { name: 'View your bookmarks' }).click()
  const imported = page.locator('.bc-bookmark').filter({ hasText: title })
  await expect(imported.getByText(note)).toBeVisible()
  await expect(imported.getByRole('link', { name: 'reading', exact: true })).toBeVisible()
  await expect(imported.getByRole('link', { name: 'browser-test', exact: true })).toBeVisible()
  await expect(imported.locator('time')).toHaveAttribute('datetime', createdAt)
  await expect(page.getByRole('link', { name: 'Import bookmarks', exact: true })).toBeVisible()

  await page.goto('/account/')
  await expect(page.getByRole('link', { name: 'Import bookmarks', exact: true })).toHaveAttribute('href', '/bookmarks/import/')
})
