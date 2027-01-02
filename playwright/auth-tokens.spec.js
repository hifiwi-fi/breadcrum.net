import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'

test('shows the new API key once and keeps its display prefix', async ({ page }) => {
  const username = `e2e-${randomUUID().slice(0, 8)}`
  const registration = await page.request.post('/api/register', {
    data: { username, email: `${username}@example.test`, password: randomUUID(), newsletter_subscription: false },
  })
  expect(registration.status(), await registration.text()).toBe(201)

  await page.goto('/account/')
  await page.getByRole('button', { name: 'Create auth token' }).click()
  await page.getByLabel('note:').fill('Browser test key')
  await page.getByRole('button', { name: 'Submit' }).click()

  const keyField = page.locator('.bc-token-create-copy-line input')
  await expect(keyField).toHaveValue(/^bc_ak_[A-Za-z0-9_-]{43}$/)
  const token = await keyField.inputValue()
  await page.getByRole('button', { name: 'Hide', exact: true }).click()
  await expect(keyField).toHaveCount(0)
  await expect(page.getByText(`${token.slice(0, 12)}…`, { exact: true })).toBeVisible()

  await page.reload()
  await expect(page.getByText('Browser test key', { exact: true })).toBeVisible()
  await expect(keyField).toHaveCount(0)
})
