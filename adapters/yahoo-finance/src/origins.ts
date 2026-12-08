// The real site's origins. Tool code derives the API's from the page it is on, so the same code
// serves a fake: the API is the page's host with "query1." in front, and the consent pages are on
// the site's parent domain with "guce." or "consent." in front.

import { hostOf, httpsOriginOf, originOf, type ToolContext, urlOn } from '@valet/core'

export const REAL_ORIGIN = 'https://finance.yahoo.com'
export const REAL_API_ORIGIN = 'https://query1.finance.yahoo.com'

export function apiOriginFor(origin: string): string {
  if (origin === REAL_ORIGIN) return REAL_API_ORIGIN
  const bare = originOf(origin)
  if (bare === null) throw new TypeError('not an http(s) origin')
  const at = bare.indexOf('://') + 3
  return `${bare.slice(0, at)}query1.${bare.slice(at)}`
}

/** The site's parent domain: yahoo.com for finance.yahoo.com. */
function parentDomain(host: string): string {
  return host.startsWith('finance.') ? host.slice('finance.'.length) : host
}

/**
 * The hosts of Yahoo's consent flow for the site at `origin`: guce.yahoo.com, which a page load
 * can be sent through to refresh the visitor's consent record, and consent.yahoo.com, where a
 * visitor who must choose (in Europe, say) is shown the choice.
 */
export function consentHostsFor(origin: string): readonly [string, string] {
  const host = hostOf(origin)
  if (host === null) throw new TypeError('not an http(s) origin')
  const parent = parentDomain(host)
  return [`guce.${parent}`, `consent.${parent}`]
}

/** The consent host the page is on, if it is on one; null on the site itself. */
export function consentHostOf(url: string): string | null {
  const host = hostOf(url)
  if (host === null) return null
  return host.startsWith('guce.') || host.startsWith('consent.') ? host : null
}

/**
 * The site's origin as seen from the tool page: the page's own origin, or, while the page is on a
 * consent host, the site that host belongs to. Before the page has loaded anything (about:blank),
 * the real site.
 */
export function siteOrigin(ctx: ToolContext): string {
  const url = ctx.page.currentUrl()
  const consent = consentHostOf(url)
  if (consent !== null) {
    const parent = consent.slice(consent.indexOf('.') + 1)
    return parent === 'yahoo.com' ? REAL_ORIGIN : `https://finance.${parent}`
  }
  return httpsOriginOf(url) ?? REAL_ORIGIN
}

/** `path` on the site's origin (see siteOrigin), so the same code serves the real site and a fake. */
export function siteUrl(ctx: ToolContext, path: string): string {
  return urlOn(siteOrigin(ctx), path)
}
