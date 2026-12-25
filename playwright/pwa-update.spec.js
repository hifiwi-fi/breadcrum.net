/// <reference lib="dom" />

import { execFile } from 'node:child_process'
import { cp, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { expect, test } from '@playwright/test'
import Fastify from 'fastify'

const exec = promisify(execFile)
const root = fileURLToPath(new URL('../', import.meta.url))
const cli = fileURLToPath(new URL('./bin.js', import.meta.resolve('@domstack/static')))

const precachePrefix = 'breadcrum-static-pwa-precache-'

test('a new worker waits for approval and a rescue worker restores network-only loading', async ({ page }) => {
  test.setTimeout(60_000)
  const dir = await mkdtemp(join(tmpdir(), 'breadcrum-pwa-update-'))
  const server = Fastify({ forceCloseConnections: true })
  try {
    await Promise.all([
      ...['src', 'package.json'].map(name => cp(join(root, name), join(dir, name), { recursive: true })),
      symlink(join(root, 'node_modules'), join(dir, 'node_modules'), 'dir'),
    ])
    const v1 = join(dir, 'v1')
    const v2 = join(dir, 'v2')
    let deployment = v1
    let brokenDeployment = false
    let workerUnavailable = true
    let rescueDeployment = false
    let restoreOldAssets = false
    await server.register(import('@fastify/static'), { serve: false, root: v1 })
    server.get('/*', (request, reply) => {
      const name = new URL(request.url, 'http://localhost').pathname.slice(1)
      if (workerUnavailable && name === 'service-worker.js') return reply.code(503).send()
      if (brokenDeployment && name === 'manifest.webmanifest') return reply.code(503).send()
      if (rescueDeployment && name === 'service-worker.js') {
        return reply.sendFile('pwa-rescue-worker.js', join(dir, 'src/scripts'), { cacheControl: false })
      }
      const assets = restoreOldAssets && name !== 'service-worker.js' ? v1 : deployment
      return reply.sendFile(!name || name.endsWith('/') ? `${name}index.html` : name, assets, { cacheControl: false })
    })
    const origin = await server.listen({ host: '127.0.0.1', port: 0 })

    /** @param {string} dest */
    const build = async dest => {
      await exec(process.execPath, [cli, 'build', '--src', 'src/client', '--dest', dest], {
        cwd: dir,
        env: { PATH: process.env['PATH'], HOME: dir, TMPDIR: dir, HOST: new URL(origin).host, TRANSPORT: 'http', NODE_ENV: 'test' },
        timeout: 20_000,
      })
    }
    await build(v1)
    await writeFile(join(dir, 'src/client/page.js'), 'export default () => "<h1>Breadcrum updated</h1>"\n')
    await build(v2)

    await page.addInitScript(() => {
      if (!window.localStorage.getItem('breadcrum:offline-pwa')) {
        window.localStorage.setItem('breadcrum:offline-pwa', 'enabled')
      }
    })
    const firstRegistrationFailed = page.waitForEvent('console', message =>
      message.text().includes('Failed to apply the offline PWA setting:'))
    await page.goto(origin)
    await firstRegistrationFailed
    workerUnavailable = false
    await page.evaluate(() => window.dispatchEvent(new Event('online')))
    await expect.poll(() => page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true)
    const oldCache = await page.evaluate(async prefix => (await window.caches.keys()).find(name => name.startsWith(prefix)), precachePrefix)
    expect(oldCache).toBeTruthy()

    deployment = v2
    brokenDeployment = true
    const rejectedState = await page.evaluate(async () => {
      const registration = await navigator.serviceWorker.ready
      const updateState = new Promise(resolve => {
        registration.addEventListener('updatefound', () => {
          const worker = registration.installing
          worker?.addEventListener('statechange', () => {
            if (worker.state === 'redundant' || worker.state === 'installed') resolve(worker.state)
          })
        }, { once: true })
      })
      await registration.update()
      return updateState
    })
    expect(rejectedState).toBe('redundant')
    expect(await page.evaluate(async prefix => (await window.caches.keys()).filter(name => name.startsWith(prefix)), precachePrefix)).toEqual([oldCache])
    await page.reload()
    await expect(page.getByRole('heading', { level: 1, name: 'Breadcrum', exact: true })).toBeVisible()

    brokenDeployment = false
    await page.evaluate(async () => {
      const registration = await navigator.serviceWorker.ready
      await registration.update()
    })
    const notice = page.getByText('App update available.')
    await expect(notice).toBeVisible()
    await expect(page.getByRole('heading', { level: 1, name: 'Breadcrum', exact: true })).toBeVisible()
    expect(await page.evaluate(() => window.caches.keys())).toContain(oldCache)

    await page.getByRole('button', { name: 'Later' }).click()
    await expect(notice).toBeHidden()
    await page.reload()
    await expect(notice).toBeVisible()
    /** @param {'enabled' | 'disabled'} value */
    const choose = value => page.evaluate(value => {
      const key = 'breadcrum:offline-pwa'
      window.localStorage.setItem(key, value)
      window.dispatchEvent(new window.StorageEvent('storage', { key }))
    }, value)
    // A waiting worker survives unregistering while this tab is controlled, but its cache does not.
    await choose('disabled')
    await expect.poll(() => page.evaluate(() => window.caches.keys())).toEqual([])
    restoreOldAssets = true
    await choose('enabled')
    await expect(notice).toBeVisible()
    expect(oldCache).toBeDefined()
    await expect.poll(() => page.evaluate(cacheName => window.caches.match('/offline/', { cacheName: cacheName ?? '' }).then(Boolean), oldCache)).toBe(true)
    restoreOldAssets = false

    brokenDeployment = true
    await page.getByRole('button', { name: 'Apply now' }).click()
    await expect(page.getByText('Could not prepare the offline update.')).toBeVisible()
    await expect(page.getByRole('heading', { level: 1, name: 'Breadcrum', exact: true })).toBeVisible()
    expect(await page.evaluate(() => window.caches.keys())).toContain(oldCache)
    brokenDeployment = false
    await page.getByRole('button', { name: 'Apply now' }).click()
    await expect(page.getByRole('heading', { level: 1, name: 'Breadcrum updated' })).toBeVisible()
    const caches = await page.evaluate(async prefix => (await window.caches.keys()).filter(name => name.startsWith(prefix)), precachePrefix)
    expect(caches).toHaveLength(1)
    expect(caches).not.toContain(oldCache)

    rescueDeployment = true
    await page.evaluate(async () => {
      await window.caches.open('unrelated-cache')
      const registration = await navigator.serviceWorker.ready
      await registration.update()
    })
    await expect.poll(() => page.evaluate(async prefix => (await window.caches.keys()).filter(name => name === 'unrelated-cache' || name.startsWith(prefix)), precachePrefix)).toEqual(['unrelated-cache'])
    const recovered = await page.reload()
    expect(recovered?.fromServiceWorker()).toBe(false)
    await expect(page.getByRole('heading', { level: 1, name: 'Breadcrum updated' })).toBeVisible()
  } finally {
    await server.close()
    await rm(dir, { recursive: true, force: true })
  }
})
