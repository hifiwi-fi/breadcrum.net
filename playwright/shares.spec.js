import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'

test('shares a bookmark read-only and removes access on revoke', async ({ browser }) => {
  const suffix = randomUUID().slice(0, 8)
  const aliceName = `alice-${suffix}`
  const bobName = `bob-${suffix}`
  const aliceContext = await browser.newContext()
  const bobContext = await browser.newContext()

  try {
    const alicePage = await aliceContext.newPage()
    const bobPage = await bobContext.newPage()

    const aliceRegistration = await alicePage.request.post('/api/register', {
      data: { username: aliceName, email: `${aliceName}@example.test`, password: randomUUID(), newsletter_subscription: false },
    })
    expect(aliceRegistration.status(), await aliceRegistration.text()).toBe(201)

    const bobRegistration = await bobPage.request.post('/api/register', {
      data: { username: bobName, email: `${bobName}@example.test`, password: randomUUID(), newsletter_subscription: false },
    })
    expect(bobRegistration.status(), await bobRegistration.text()).toBe(201)

    const createResponse = await alicePage.request.put('/api/bookmarks?meta=false&episode=false&archive=false', {
      data: {
        url: `https://example.test/shared-${suffix}`,
        title: `Shared bookmark ${suffix}`,
        note: 'Private owner note',
      },
    })
    expect(createResponse.status(), await createResponse.text()).toBe(201)
    const { data: { id: bookmarkId } } = await createResponse.json()

    await alicePage.goto(`/bookmarks/view/?id=${bookmarkId}`)
    await alicePage.getByRole('button', { name: 'Share', exact: true }).click()
    await alicePage.getByLabel('Recipient username').fill(bobName)
    await alicePage.getByRole('button', { name: 'Grant read access', exact: true }).click()
    await expect(alicePage.getByRole('region', { name: 'Sharing' }).getByText(bobName)).toBeVisible()

    await bobPage.goto('/account/')
    await bobPage.getByRole('link', { name: 'Shared with me', exact: true }).click()
    await expect(bobPage).toHaveURL(/\/shared\/$/)
    const sharedLink = bobPage.getByRole('link', { name: `Shared bookmark ${suffix}`, exact: true })
    await expect(sharedLink).toBeVisible()
    await sharedLink.click()

    await expect(bobPage).toHaveURL(new RegExp(`/bookmarks/view/\\?id=${bookmarkId}$`))
    await expect(bobPage.getByRole('link', { name: `Shared bookmark ${suffix}` })).toBeVisible()
    await expect(bobPage.getByText('Private owner note')).toHaveCount(0)
    await expect(bobPage.getByRole('button', { name: 'Edit', exact: true })).toHaveCount(0)
    await expect(bobPage.getByRole('button', { name: 'Share', exact: true })).toHaveCount(0)

    await alicePage.getByRole('button', { name: 'Revoke', exact: true }).click()
    await expect(alicePage.getByText('This item has no sharing grants.', { exact: true })).toBeVisible()

    await bobPage.goto('/shared/')
    await expect(bobPage.getByText('No shared bookmarks.', { exact: true })).toBeVisible()
    expect((await bobPage.request.get(`/api/bookmarks/${bookmarkId}`)).status()).toBe(404)
  } finally {
    await aliceContext.close()
    await bobContext.close()
  }
})
