import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { expect, test } from '@playwright/test'

test('downloads a pretty JSON backup with sensitive bookmarks and archive bodies excluded', async ({ page, request }) => {
  const username = `e2e-${randomUUID().slice(0, 8)}`
  const email = `${username}@example.test`
  const password = randomUUID()
  const registration = await request.post('/api/register', {
    data: { username, email, password, newsletter_subscription: false },
  })
  expect(registration.status(), await registration.text()).toBe(201)

  // page.request shares the session cookie with the browser.
  const login = await page.request.post('/api/login', { data: { user: username, password } })
  expect(login.status(), await login.text()).toBe(201)
  const { user } = await login.json()

  await page.goto('/account/')
  await page.getByRole('checkbox', { name: 'Include sensitive bookmarks', exact: true }).uncheck()
  await page.getByRole('checkbox', { name: 'Include archived HTML and text', exact: true }).uncheck()
  await page.getByRole('checkbox', { name: 'Pretty-print JSON', exact: true }).check()

  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: 'Download data', exact: true }).click(),
  ])
  expect(download.suggestedFilename()).toMatch(/^breadcrum-export-\d{4}-\d{2}-\d{2}\.json$/)
  const json = await readFile(await download.path(), 'utf8')
  expect(JSON.parse(json)).toMatchObject({
    account: { id: user.id, username, email },
    options: { include_sensitive: false, include_archive_content: false },
  })
  expect(json).toMatch(/\n {4}"include_sensitive": false,?\r?\n/)
})
