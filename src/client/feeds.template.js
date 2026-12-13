/**
 * @import { DataDeps, TemplateAsyncIterator } from '@domstack/static/types.js'
 * @import { AtomJSONFeed } from 'jsonfeed-to-rss/types.js'
 * @import { UndefinedOnPartialDeep } from 'type-fest'
 * @import { FeedData } from './globals/global.data.js'
 * @import { GlobalVars } from './globals/global.vars.js'
 */

import { jsonfeedToAtom } from 'jsonfeed-to-rss'

/**
 * @typedef {GlobalVars & {
 *   layout?: string,
 *   title?: string,
 *   publishDate?: string
 * }} FeedTemplateVars
 */

/** @satisfies {DataDeps<FeedData>} */
export const dataDeps = ['feedPosts']

/** @type {TemplateAsyncIterator<FeedTemplateVars, FeedData>} */
export default async function * feedsTemplate (args) {
  const {
    vars: {
      siteName,
      siteDescription,
      host,
      transport,
      authorName,
      authorUrl,
      authorImgUrl,
    },
    data: { feedPosts },
  } = args

  const baseUrl = `${transport}://${host}`

  /** @type {UndefinedOnPartialDeep<AtomJSONFeed>} */
  const jsonFeed = {
    version: 'https://jsonfeed.org/version/1.1',
    title: siteName,
    home_page_url: baseUrl,
    feed_url: `${baseUrl}/feed.json`,
    description: siteDescription,
    authors: [{
      name: authorName,
      url: authorUrl,
      avatar: authorImgUrl,
    }],
    items: feedPosts.map(page => ({
      date_published: page.publishDate,
      title: page.title,
      url: `${baseUrl}/${page.path}/`,
      id: `${baseUrl}/${page.path}/#${page.publishDate}`,
      content_html: page.content,
    })),
  }

  yield {
    content: JSON.stringify(jsonFeed, null, '  '),
    outputName: 'feed.json',
  }

  // The Atom converter treats undefined optional fields as absent.
  yield {
    content: jsonfeedToAtom(/** @type {AtomJSONFeed} */ (jsonFeed)),
    outputName: 'feed.xml',
  }
}
