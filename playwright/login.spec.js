/// <reference lib="dom" />

import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'

test('signs in, manages the offline PWA preference, and logs out', async ({ page, request }) => {
  const username = `e2e-${randomUUID().slice(0, 8)}`
  const password = randomUUID()
  // The separate request context creates a real account without signing the browser in.
  const registration = await request.post('/api/register', {
    data: { username, email: `${username}@example.test`, password, newsletter_subscription: false },
  })
  expect(registration.status(), await registration.text()).toBe(201)
  expect((await page.request.get('/api/user')).status()).toBe(401)

  await page.goto('/login/')
  await page.getByLabel(/Email or Username/).fill(username)
  const passwordInput = page.getByLabel(/^Password:/)
  await passwordInput.fill('wrong-password')
  const rejected = page.waitForResponse(response => new URL(response.url()).pathname === '/api/login')
  await passwordInput.press('Enter')
  expect((await rejected).status()).toBe(401)
  await expect(page.getByText(/^401\b/)).toBeVisible()
  await expect(passwordInput).toBeEnabled()

  await passwordInput.fill(password)
  await passwordInput.press('Enter')
  await expect(page).toHaveURL(/\/bookmarks\/$/)
  await expect(page.getByRole('link', { name: username, exact: true })).toBeVisible()
  const user = await page.request.get('/api/user')
  expect(user.status()).toBe(200)
  expect(await user.json()).toMatchObject({ username })

  await page.goto('/account/')
  const offlinePwa = page.getByLabel('Offline PWA', { exact: true })
  await expect(offlinePwa).toHaveValue('default')
  expect(await page.evaluate(() => navigator.serviceWorker.getRegistration().then(Boolean))).toBe(false)

  await offlinePwa.selectOption('enabled')
  await expect.poll(() => page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true)
  await expect.poll(() => page.evaluate(async () => (await window.caches.keys()).filter(name => name.startsWith('breadcrum-static-pwa-precache-')))).toHaveLength(1)

  // While a different tab holds the lock, closing the settings tab must not save an unfinished opt-out.
  const settingsTab = await page.context().newPage()
  await settingsTab.goto('/account/')
  const registrationLock = 'breadcrum-static-pwa:registration'
  await page.evaluate(lock => new Promise(resolve => {
    navigator.locks.request(lock, () => {
      const release = Promise.withResolvers()
      window.addEventListener('release-pwa-registration-lock', () => release.resolve(undefined), { once: true })
      resolve(undefined)
      return release.promise
    })
  }), registrationLock)
  const pendingPreference = settingsTab.getByLabel('Offline PWA', { exact: true })
  await pendingPreference.selectOption('disabled')
  await expect(settingsTab.getByText('Applying offline PWA setting…')).toBeVisible()
  await expect(pendingPreference).toHaveValue('enabled')
  await settingsTab.close()
  const savedPreference = await page.evaluate(async lock => {
    window.dispatchEvent(new Event('release-pwa-registration-lock'))
    return navigator.locks.request(lock, () => window.localStorage.getItem('breadcrum:offline-pwa'))
  }, registrationLock)
  expect(savedPreference).toBe('enabled')

  await offlinePwa.selectOption('disabled')
  await expect.poll(() => page.evaluate(() => navigator.serviceWorker.getRegistration().then(Boolean))).toBe(false)
  await expect.poll(() => page.evaluate(() => window.caches.keys())).toEqual([])
  await offlinePwa.selectOption('enabled')
  await expect.poll(() => page.evaluate(async () => (await window.caches.keys()).filter(name => name.startsWith('breadcrum-static-pwa-precache-')))).toHaveLength(1)
  await offlinePwa.selectOption('disabled')
  await expect.poll(() => page.evaluate(() => window.caches.keys())).toEqual([])
  await page.evaluate(() => {
    const state = JSON.parse(window.localStorage.getItem('breadcrum') ?? '{}')
    window.localStorage.setItem('breadcrum', JSON.stringify({ ...state, offlinePwa: 'enabled', starred: true }))
  })
  await page.reload()
  await expect(offlinePwa).toHaveValue('disabled')
  expect(await page.evaluate(() => navigator.serviceWorker.getRegistration().then(Boolean))).toBe(false)

  await offlinePwa.selectOption('enabled')
  await expect.poll(() => page.evaluate(async () => (await window.caches.keys()).filter(name => name.startsWith('breadcrum-static-pwa-precache-')))).toHaveLength(1)
  await offlinePwa.selectOption('default')
  await expect.poll(() => page.evaluate(() => navigator.serviceWorker.getRegistration().then(Boolean))).toBe(false)
  await expect.poll(() => page.evaluate(() => window.caches.keys())).toEqual([])
  await page.reload()
  await expect(offlinePwa).toHaveValue('default')

  await page.evaluate(() => {
    const setItem = window.Storage.prototype.setItem
    window.Storage.prototype.setItem = function (key, value) {
      if (key === 'breadcrum:offline-pwa') throw new DOMException('Storage unavailable', 'QuotaExceededError')
      return setItem.call(this, key, value)
    }
  })
  await offlinePwa.selectOption('disabled')
  await expect(page.getByRole('alert')).toContainText('Could not save the offline PWA setting.')
  await expect(offlinePwa).toHaveValue('default')

  await page.getByRole('link', { name: 'logout', exact: true }).click()
  await expect(page).toHaveURL('/')
  expect((await page.request.get('/api/user')).status()).toBe(401)
})
