import { jsonfeedToRSSObject } from 'jsonfeed-to-rss/jsonfeed-to-rss-object.js'
import { create } from 'xmlbuilder2'

/**
 * @import { JSONFeedWithExtensions } from 'jsonfeed-to-rss/types.js'
 * @import { UndefinedOnPartialDeep } from 'type-fest'
 */

/** @typedef {UndefinedOnPartialDeep<JSONFeedWithExtensions>} PodcastFeed */

/** @param {PodcastFeed} feed */
export function getRss (feed) {
  // Private feeds aren't Apple directory submissions: categories, verified artwork,
  // and enclosure sizes aren't guaranteed. Keep the tags used by direct subscribers.
  // The RSS converter omits undefined optional fields.
  const { rss } = jsonfeedToRSSObject(/** @type {JSONFeedWithExtensions} */ (feed), { itunes: false })
  rss['@xmlns:itunes'] = 'http://www.itunes.com/dtds/podcast-1.0.dtd'
  const author = feed.authors?.[0]?.name
  Object.assign(rss.channel, {
    'itunes:block': feed._itunes?.block ? 'Yes' : undefined,
    'itunes:explicit': feed._itunes?.explicit == null ? undefined : String(feed._itunes.explicit),
    'itunes:author': author,
    'itunes:image': feed.icon ? { '@href': feed.icon } : undefined,
  })

  for (const [index, item] of feed.items.entries()) {
    const attachment = item.attachments?.[0]
    if (!attachment) continue
    Object.assign(rss.channel.item[index], {
      'itunes:image': item.image ? { '@href': item.image } : undefined,
      'itunes:duration': attachment.duration_in_seconds,
    })
  }

  // Match the upstream serializer's escaping: xmlbuilder2 decodes references on object input.
  const source = JSON.stringify({ rss }, (_key, value) =>
    typeof value === 'string' ? value.replaceAll('&', '&amp;amp;') : value)
  return create({ version: '1.0', encoding: 'utf-8', invalidCharReplacement: '' }, source).end({ prettyPrint: true })
}
