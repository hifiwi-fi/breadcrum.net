/// <reference lib="dom" />

import { expect, test } from '@playwright/test'

test('homepage serves referral links with a clean canonical URL', async ({ page, baseURL }) => {
  const referral = '/?ref=blog.thenotification.app'
  const response = await page.goto(referral)

  expect(response?.status()).toBe(200)
  await expect(page).toHaveURL(referral)
  await expect(page.getByRole('heading', { level: 1, name: 'Breadcrum' })).toBeVisible()
  await expect(page.locator('head link[rel="canonical"]')).toHaveAttribute('href', `${baseURL}/`)
})

test('the static PWA loads offline without caching API or admin responses', async ({ page, baseURL, context }) => {
  await page.addInitScript(() => {
    if (!window.localStorage.getItem('breadcrum:offline-pwa')) {
      window.localStorage.setItem('breadcrum:offline-pwa', 'enabled')
    }
  })
  const response = await page.goto('/')
  expect(response?.status()).toBe(200)

  await expect.poll(() => page.evaluate(async () => {
    const registration = await navigator.serviceWorker.getRegistration('/')
    return {
      script: registration?.active?.scriptURL,
      scope: registration?.scope,
    }
  })).toEqual({ script: `${baseURL}/service-worker.js`, scope: `${baseURL}/` })
  await expect.poll(() => page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true)

  const worker = await context.request.get('/service-worker.js')
  expect(worker.headers()['cache-control']).toContain('no-store')
  const cacheUrls = await page.evaluate(async () => {
    const names = (await window.caches.keys()).filter(name => name.startsWith('breadcrum-static-pwa-precache-'))
    return (await Promise.all(names.map(async name => (await (await window.caches.open(name)).keys())
      .map(request => new URL(request.url).pathname)))).flat()
  })
  expect(cacheUrls).toContain('/')
  expect(cacheUrls).toContain('/offline/')
  expect(cacheUrls.filter(path => /^\/(api|admin|blog)(\/|$)/.test(path))).toEqual([])

  await context.setOffline(true)
  await page.goto('/index.html?utm_source=pwa-test')
  await expect(page.getByRole('heading', { level: 1, name: 'Breadcrum' })).toBeVisible()
  const shareTarget = await page.goto('/bookmarks/add?jump=close')
  expect(shareTarget?.fromServiceWorker()).toBe(true)
  expect(await shareTarget?.text()).toContain('Add/Edit Bookmark')
  await page.goto('/not-in-the-cache/')
  await expect(page.getByText('This page is not available offline.')).toBeVisible()
  for (const path of ['/api/', '/admin/']) {
    const result = await page.evaluate(path => fetch(path).then(() => 'response', () => 'network error'), path)
    expect(result).toBe('network error')
  }

  await context.setOffline(false)
  await page.evaluate(async () => {
    await window.caches.open('breadcrum-app-shell-obsolete')
    await window.caches.open('unrelated-cache')
  })
  await page.goto('/?reset-sw=1')
  await expect(page).toHaveURL('/')
  await expect.poll(() => page.evaluate(() => window.caches.keys())).not.toContain('breadcrum-app-shell-obsolete')
  expect(await page.evaluate(() => window.caches.keys())).toContain('unrelated-cache')
})
