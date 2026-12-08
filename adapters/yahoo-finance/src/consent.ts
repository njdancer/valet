// Yahoo's consent flow. Now and then Yahoo sends a page load through guce.yahoo.com to refresh the
// visitor's consent record (seen from Australia on 2026-12-08: every quote page load went to
// guce.yahoo.com/consent?…). Outside Europe that is a chain of redirects that ends back on the
// page asked for, with ?guccounter=1 added, and nothing to choose. A visitor who must choose (in
// Europe, say) lands on a consent.yahoo.com form instead; this declines everything optional there,
// the choice that shares least, and goes back to the site.

import { type ToolContext, ValetError } from '@valet/core'
import { consentHostOf } from './origins'

/** The consent form's decline button, then its accept button for a form that offers no decline. */
export const REJECT_BUTTON = 'form.consent-form button[name="reject"], button.reject-all'
export const AGREE_BUTTON = 'form.consent-form button[name="agree"], button.accept-all'

/**
 * How many times to look at where the page is while the form's answer goes through its
 * redirects. Each look is one round trip to the page; tool code has no timers to wait with.
 */
const LOOKS = 200

/** Whether the tool page is on one of Yahoo's consent pages. */
export function onConsentPage(ctx: ToolContext): boolean {
  return consentHostOf(ctx.page.currentUrl()) !== null
}

/**
 * If the tool page is on a consent page, answers it and waits to be sent back to the site. Throws
 * tool-run/site-changed if there is no form it knows or the page stays on the consent host. Call
 * it before reading a page, and before an API call: the API answers the site's own pages, and
 * its host is worked out from the page's.
 */
export async function passConsent(ctx: ToolContext): Promise<void> {
  if (!onConsentPage(ctx)) return
  if (ctx.signal.aborted) throw new ValetError('tool-run', 'aborted')
  const button = (await present(ctx, REJECT_BUTTON))
    ? REJECT_BUTTON
    : (await present(ctx, AGREE_BUTTON))
      ? AGREE_BUTTON
      : null
  if (button === null) throw new ValetError('tool-run', 'site-changed')
  await ctx.page.click(button)
  for (let look = 0; look < LOOKS && onConsentPage(ctx); look++) {
    if (ctx.signal.aborted) throw new ValetError('tool-run', 'aborted')
    // Any small read will do: it is only a way to let time pass while the page moves on.
    await ctx.page.extract('title').catch(() => null)
  }
  if (onConsentPage(ctx)) throw new ValetError('tool-run', 'site-changed')
}

async function present(ctx: ToolContext, selector: string): Promise<boolean> {
  const found = await ctx.page.extract(selector).catch(() => null)
  return found !== null && found !== undefined
}
