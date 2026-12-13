import { create } from 'xmlbuilder2'

/**
 * @import { DataDeps, AsyncTemplateFunction } from '@domstack/static/types.js'
 * @import { SitemapData } from './globals/global.data.js'
 * @import { GlobalVars } from './globals/global.vars.js'
 */

/**
 * @typedef {GlobalVars & {
 *   noindex?: boolean
 * }} SitemapTemplateVars
 */

/** @satisfies {DataDeps<SitemapData>} */
export const dataDeps = ['sitemapPaths']

/** @type {AsyncTemplateFunction<SitemapTemplateVars, SitemapData>} */
export default async ({
  vars: {
    baseUrl,
  },
  data: { sitemapPaths },
}) => {
  const urlset = create({ encoding: 'utf-8' })
    .ele('urlset', { xmlns: 'http://www.sitemaps.org/schemas/sitemap/0.9' })
  for (const path of sitemapPaths) {
    const loc = `${baseUrl}/${path}${path && !path.endsWith('.html') ? '/' : ''}`
    // xmlbuilder2 preserves entity-looking ampersands; URL text must round-trip literally.
    urlset.ele('url').ele('loc').txt(loc.replaceAll('&', '&amp;'))
  }
  return urlset.end({ prettyPrint: true })
}
