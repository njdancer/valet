// Yahoo's consent flow (src/consent.ts). Seen on 2026-12-08 from Australia: the tool window's
// loads were sent to guce.yahoo.com, which wasn't in egress, so every get_quote failed with
// egress/host-not-allowed. Outside Europe the flow is redirects only and ends back on the page.

import { describe, expect, it } from 'vitest'
import { AGREE_BUTTON, REJECT_BUTTON } from '../src/consent'
import { getPriceHistory } from '../src/history'
import { createManifest } from '../src/manifest'
import { getQuote } from '../src/quote'
import { searchSymbols } from '../src/search'
import { CHART, SEARCH } from './api-data'
import { FAKE_CONSENT, FAKE_GUCE, FAKE_ORIGIN, json, yahoo } from './fake-context'

const quote = (ctx: ReturnType<typeof yahoo>, symbol: string) =>
  getQuote.run(ctx, getQuote.input.parse({ symbol }))

describe('the consent flow', () => {
  it('lets the real site’s loads go through guce.yahoo.com and consent.yahoo.com', () => {
    expect(createManifest().egress).toEqual(
      expect.arrayContaining(['finance.yahoo.com', 'guce.yahoo.com', 'consent.yahoo.com']),
    )
  })

  it('follows the redirects through guce back to the quote page, with nothing to answer', async () => {
    const ctx = yahoo()
    ctx.consent = 'redirect'
    const result = await quote(ctx, 'BHP.AX')
    expect(result).toMatchObject({ symbol: 'BHP.AX', currency: 'AUD', price: expect.any(Number) })
    expect(result.url).toBe(`${FAKE_ORIGIN}/quote/BHP.AX/`)
    expect(ctx.hops[0]).toMatch(new RegExp(`^${FAKE_GUCE}/consent\\?`))
    expect(ctx.clicks).toEqual([])
    expect(ctx.visits).toEqual([`${FAKE_ORIGIN}/`, `${FAKE_ORIGIN}/quote/BHP.AX/`])
    // Consent is refreshed; the next quote loads directly.
    await quote(ctx, 'AAPL')
    expect(ctx.hops).toHaveLength(2)
  })

  it('declines a consent form, then asks for the quote page again', async () => {
    const ctx = yahoo()
    ctx.consent = 'form'
    const result = await quote(ctx, '^GSPC')
    expect(result).toMatchObject({ symbol: '^GSPC', type: 'INDEX' })
    expect(ctx.clicks).toEqual([REJECT_BUTTON])
    expect(ctx.visits.slice(-2)).toEqual([`${FAKE_ORIGIN}/quote/%5EGSPC/`, `${FAKE_ORIGIN}/quote/%5EGSPC/`])
    expect(ctx.page.currentUrl()).toBe(`${FAKE_ORIGIN}/quote/%5EGSPC/`)
  })

  it('accepts a form that offers no way to decline', async () => {
    const ctx = yahoo()
    ctx.consent = 'agree-only'
    await expect(quote(ctx, 'AAPL')).resolves.toMatchObject({ symbol: 'AAPL' })
    expect(ctx.clicks).toEqual([AGREE_BUTTON])
  })

  it('says the site changed when the form’s answer doesn’t lead back to the site', async () => {
    const ctx = yahoo()
    ctx.consent = 'stuck'
    await expect(quote(ctx, 'AAPL')).rejects.toMatchObject({ stage: 'tool-run', errorClass: 'site-changed' })
  })

  it('answers a form the home page was sent to before an API call, and calls the site’s API', async () => {
    const ctx = yahoo()
    ctx.consent = 'form'
    // The tool page's first load, home, met the form.
    await ctx.page.goto(`${FAKE_ORIGIN}/`)
    expect(ctx.page.currentUrl().startsWith(FAKE_CONSENT)).toBe(true)
    ctx.routes.set('/v1/finance/search', json(SEARCH))
    ctx.routes.set('/v8/finance/chart/BHP.AX', json(CHART))
    await expect(
      searchSymbols.run(ctx, searchSymbols.input.parse({ query: 'commonwealth bank' })),
    ).resolves.toMatchObject({ matches: expect.any(Array) })
    expect(ctx.clicks).toEqual([REJECT_BUTTON])
    expect(ctx.fetches[0]?.startsWith('https://query1.finance.yahoo.test/v1/finance/search?')).toBe(true)
    await expect(
      getPriceHistory.run(
        ctx,
        getPriceHistory.input.parse({ symbol: 'BHP.AX', range: '1mo', interval: '1d' }),
      ),
    ).resolves.toMatchObject({ symbol: 'BHP.AX' })
    expect(ctx.blocked).toEqual([])
  })
})
