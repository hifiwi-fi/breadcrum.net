/** @import { LayoutFunction } from '@domstack/static/types.js' */
/** @import { GlobalVars } from '../../globals/global.vars.js' */
/** @import { VNode } from 'preact' */

import { html } from 'htm/preact'
import { render } from 'preact-render-to-string'
import { Header } from '#components/header/index.js'
import { Footer } from '#components/footer/index.js'
import { tc } from '#client/lib/typed-component.js'
import { QueryProvider } from '#client/lib/query-provider.js'

/*

THIS LAYOUT IS STATIC.
If you need to render components inside, you need attach them in the global client.

*/

/**
 * Root layout variables type - extends GlobalVars with layout-specific properties
 * @typedef {GlobalVars & {
 *  title?: string,
 *  noindex?: boolean,
 *  description?: string,
 *  image?: string,
 *  imageAlt?: string,
 *  head?: string,
 * }} RootLayoutVars
 */

/**
  * @typedef {string | VNode} PageReturn
  */

/** @type {LayoutFunction<RootLayoutVars, PageReturn>} */
export default function defaultRootLayout ({
  vars: {
    title,
    siteName,
    baseUrl,
    mastodonUrl,
    discordUrl,
    version,
    noindex,
    siteDescription,
    description,
    image,
    imageAlt,
    siteTwitter,
    siteTwitterUrl,
    bskyUrl,
    head,
    themeColorLight,
    themeColorDark,
  },
  scripts,
  styles,
  children,
  page,
}) {
  const resolvedURL = `${baseUrl}/${page.path}${page.path && !page.path.endsWith('.html') ? '/' : ''}`

  // Build head content as string to handle void elements properly
  const headContent = `
    <meta charset="utf-8">
    <title>${title ? `${title}` : ''}${title && siteName ? ' | ' : ''}${siteName}</title>
    <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, maximum-scale=1">
    <meta name="color-scheme" content="light dark">
    <meta name="referrer" content="no-referrer">
    <meta name="description" content="${description ?? `${siteName} internet newspaper clippings and bookmarks. Podcast anything.`}">
    <meta itemprop="publisher" content="${siteName}">
    ${noindex ? '<meta name="robots" content="noindex,nofollow">' : `<link rel="canonical" href="${resolvedURL}">`}

    <link rel="alternate" title="${siteName} Blog (JSON Feed)" type="application/json" href="/feed.json">
    <link rel="alternate" title="${siteName} Blog (JSON Feed)" type="application/feed+json" href="/feed.json">
    <link rel="alternate" title="${siteName} Blog (Atom Feed)" type="application/atom+xml" href="/feed.xml">

    <link rel="search" type="application/opensearchdescription+xml" href="/opensearch.xml" title="${siteName}">

    <link rel="manifest" href="/manifest.webmanifest">
    <meta name="theme-color" content="${themeColorLight}" media="(prefers-color-scheme: light)">
    <meta name="theme-color" content="${themeColorDark}" media="(prefers-color-scheme: dark)">

    <link rel="shortcut icon" href="/static/bread-transformed.png">

    <link rel="icon" type="image/png" sizes="16x16" href="/static/favicons/favicon-16x16.png">
    <link rel="icon" type="image/png" sizes="32x32" href="/static/favicons/favicon-32x32.png">
    <link rel="icon" type="image/png" sizes="32x32" href="/static/favicons/favicon-96x96.png">

    <link rel="apple-touch-icon" sizes="57x57" href="/static/apple-icons/apple-icon-57x57.png">
    <link rel="apple-touch-icon" sizes="60x60" href="/static/apple-icons/apple-icon-60x60.png">
    <link rel="apple-touch-icon" sizes="72x72" href="/static/apple-icons/apple-icon-72x72.png">
    <link rel="apple-touch-icon" sizes="76x76" href="/static/apple-icons/apple-icon-76x76.png">
    <link rel="apple-touch-icon" sizes="114x114" href="/static/apple-icons/apple-icon-114x114.png">
    <link rel="apple-touch-icon" sizes="120x120" href="/static/apple-icons/apple-icon-120x120.png">
    <link rel="apple-touch-icon" sizes="144x144" href="/static/apple-icons/apple-icon-144x144.png">
    <link rel="apple-touch-icon" sizes="152x152" href="/static/apple-icons/apple-icon-152x152.png">
    <link rel="apple-touch-icon" sizes="180x180" href="/static/apple-icons/apple-icon-180x180.png">
    <link rel="apple-touch-icon" href="/static/apple-icons/apple-touch-icon-180x180.png">
    <meta name="apple-mobile-web-app-title" content="${siteName}">

    ${image ? `<meta name="twitter:image" content="${image.startsWith('/') ? `${baseUrl}${image}` : `${resolvedURL}${image}`}">` : ''}
    <meta name="twitter:site" content="${siteTwitter}">
    <meta name="twitter:card" content="${image ? 'summary_large_image' : 'summary'}">
    <meta name="twitter:title" content="${title ?? siteName}">
    <meta name="twitter:description" content="${description ?? siteDescription}">
    ${image ? `<meta property="og:image" content="${image.startsWith('/') ? `${baseUrl}${image}` : `${resolvedURL}${image}`}">` : ''}
    ${imageAlt ? `<meta property="og:image:alt" content="${imageAlt}">` : ''}
    <meta property="og:site_name" content="${siteName}">
    <meta property="og:type" content="object">
    <meta property="og:title" content="${title ?? siteName}">
    <meta property="og:url" content="${resolvedURL}">
    <meta property="og:description" content="${description ?? siteDescription}">

    ${scripts ? scripts.map(script => `<script type="module" src="${script.startsWith('/') ? script : script}"></script>`).join('\n    ') : ''}
    ${styles ? styles.map(style => `<link rel="stylesheet" href="${style.startsWith('/') ? style : style}">`).join('\n    ') : ''}
    ${head || ''}
  `

  return /* html */`
   <!DOCTYPE html>
   <html lang="en">
   <head>${headContent}</head>
   ${render(html`
     <${QueryProvider}>
     <body class="bc-body">
       <div class="bc-page-container">
         <header class="bc-header">
           <${Header} />
         </header>
         ${typeof children === 'string'
          ? html`<main class="bc-main" dangerouslySetInnerHTML="${{ __html: children }}"/>`
          : html`<main class="bc-main">${children}</main>`
        }
        ${tc(Footer, {
          version,
          mastodonUrl,
          discordUrl,
          siteTwitterUrl,
          bskyUrl,
        })}
       </div>
     </body>
     <//>
   `)}
   </html>
  `
}
