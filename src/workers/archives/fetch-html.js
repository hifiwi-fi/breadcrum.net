import { pipeline } from 'node:stream/promises'
import { Client } from 'undici'
import gunzip from 'gunzip-maybe'
import concat from 'concat-stream'
import { createPublicHttpLookup } from '#resources/urls/ssrf-check.js'

// Sorry newspapers, no cheating
const GOOGLE_BOT_UA = 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Googlebot/2.1; +http://www.google.com/bot.html) Chrome/W.X.Y.Z Safari/537.36'

/**
 * @type {{
 *   [url: string]: string
 * }}
 */
const uaHacks = {
  'twitter.com': GOOGLE_BOT_UA,
  'mobile.twitter.com': GOOGLE_BOT_UA,
  'x.com': GOOGLE_BOT_UA,
  'mobile.x.com': GOOGLE_BOT_UA,
}

const redirectStatuses = new Set([301, 302, 303, 307, 308])
const maxRedirects = 3

/**
 * Fetch HTML from public HTTP(S) destinations, including up to three redirects.
 * @param  {object} params
 * @param  {URL} params.url
 */
export async function fetchHTML ({ url }) {
  let requestURL = new URL(url)

  for (let redirects = 0; ; redirects++) {
    const lookup = await createPublicHttpLookup(requestURL)
    const client = new Client(requestURL.origin, { autoSelectFamily: true, connect: { lookup } })
    try {
      const ua = uaHacks[requestURL.hostname] ?? 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/93.0.4577.82 Safari/537.36'
      const response = await client.request({
        path: requestURL.pathname + requestURL.search,
        method: 'GET',
        headers: {
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'user-agent': ua,
        },
        headersTimeout: 15000,
        bodyTimeout: 15000,
      })

      const { location } = response.headers
      if (redirectStatuses.has(response.statusCode) && typeof location === 'string') {
        if (redirects === maxRedirects) throw new Error('Too many HTML fetch redirects')
        requestURL = new URL(location, requestURL)
        continue
      }

      if (response.statusCode > 299) {
        // Archive failures are visible to users; never include an upstream response body.
        throw new Error(`Fetch HTML error (${response.statusCode})`)
      }

      if (response.headers['content-encoding'] !== 'gzip') return await response.body.text()

      let html
      await pipeline(response.body, gunzip(), concat(gotData))
      return html

      /** @param {Buffer} htmlData */
      function gotData (htmlData) {
        html = htmlData.toString('utf8')
      }
    } finally {
      // Do not wait for unread redirect or error bodies to finish streaming.
      await client.destroy()
    }
  }
}
