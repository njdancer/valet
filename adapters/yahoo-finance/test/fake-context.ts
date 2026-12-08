// A ToolContext over captured pages. goto() loads a fixture page by its quote URL; extract() finds
// an embedded-response script by the data-url fragment in its selector, the one form of selector
// the adapter uses; fetch() checks each request against the manifest's request surface first, as
// the runtime does, then serves a canned response.

import { readFileSync } from 'node:fs'
import {
  type AdapterManifest,
  decideRequest,
  type EnsureResult,
  type FetchInit,
  type FetchResult,
  type ToolContext,
  type ToolPage,
  ValetError,
} from '@valet/core'
import { AGREE_BUTTON, REJECT_BUTTON } from '../src/consent'
import { createManifest } from '../src/manifest'

export const FAKE_ORIGIN = 'https://finance.yahoo.test'
export const FAKE_GUCE = 'https://guce.yahoo.test'
export const FAKE_CONSENT = 'https://consent.yahoo.test'

/**
 * What the fake does with the next load of a site page: nothing; send it through guce and back,
 * as Yahoo does outside Europe; or stop on a consent form, which `reject` (and `agree`) answer, or
 * which answers nothing (`stuck`).
 */
export type ConsentMode = 'none' | 'redirect' | 'form' | 'agree-only' | 'stuck'

export function fixture(name: string): string {
  return readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8')
}

export function json(body: unknown, status = 200): FetchResult {
  return { status, contentType: 'application/json;charset=utf-8', body }
}

/** Decodes the five entities an HTML attribute value can carry here. */
function decodeEntities(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
}

export class FakeYahoo implements ToolContext {
  readonly visits: string[] = []
  readonly fetches: string[] = []
  readonly blocked: string[] = []
  /** Redirect hops the browser went through, in order. */
  readonly hops: string[] = []
  readonly clicks: string[] = []
  /** Set it to have the next load of a site page meet the consent flow. */
  consent: ConsentMode = 'none'
  readonly controller = new AbortController()
  readonly signal = this.controller.signal
  /** Quote pages by path, e.g. "/quote/AAPL/" → fixture HTML. Anything else is a 404 sent home. */
  readonly pages = new Map<string, string>()
  readonly routes = new Map<string, FetchResult>()
  private url = 'about:blank'

  constructor(readonly manifest: AdapterManifest = createManifest({ origin: FAKE_ORIGIN })) {}

  readonly session = {
    ensure: async (): Promise<EnsureResult> => {
      throw new Error('no tool of this adapter logs in')
    },
  }

  async confirm(): Promise<boolean> {
    throw new Error('confirm is not used by this adapter')
  }

  private hop(url: string): void {
    const host = new URL(url).hostname
    if (!this.manifest.egress.includes(host)) throw new ValetError('egress', 'host-not-allowed')
    this.hops.push(url)
  }

  private html(): string | null {
    return this.pages.get(new URL(this.url).pathname) ?? null
  }

  readonly page: ToolPage = {
    goto: async (url: string) => {
      const target = new URL(url)
      if (!this.manifest.egress.includes(target.hostname)) throw new ValetError('egress', 'host-not-allowed')
      this.visits.push(url)
      if (target.origin === FAKE_ORIGIN && this.consent !== 'none') {
        // The browser follows the redirect to guce; a host off egress would fail the load.
        const guce = `${FAKE_GUCE}/consent?brandType=nonEu&done=${encodeURIComponent(url)}`
        this.hop(guce)
        if (this.consent === 'redirect') {
          this.consent = 'none'
          this.hop(`${FAKE_GUCE}/copyConsent?sessionId=1`)
          target.searchParams.set('guccounter', '1')
        } else {
          this.url = `${FAKE_CONSENT}/v2/collectConsent?sessionId=1`
          this.hop(this.url)
          return
        }
      }
      // An unknown symbol's 404 page sends the browser home with ?err=404.
      this.url = this.pages.has(target.pathname) ? target.href : `${target.origin}/?err=404`
    },
    currentUrl: () => this.url,
    click: async (selector: string) => {
      this.clicks.push(selector)
      if (!this.url.startsWith(FAKE_CONSENT)) throw new ValetError('tool-run', 'element-missing')
      const answers =
        (selector === REJECT_BUTTON && this.consent === 'form') ||
        (selector === AGREE_BUTTON && this.consent === 'agree-only')
      if (!answers) return
      this.consent = 'none'
      // The answer goes back through guce and lands home, not on the page first asked for.
      this.hop(`${FAKE_GUCE}/copyConsent?sessionId=1`)
      this.url = `${FAKE_ORIGIN}/?guccounter=1`
    },
    fill: async () => {
      throw new Error('not used')
    },
    evaluate: async () => {
      throw new Error('not used')
    },
    extract: async (selector: string) => {
      if (selector === 'title') return 'Yahoo'
      if (this.url.startsWith(FAKE_CONSENT)) {
        if (selector === REJECT_BUTTON) return this.consent === 'agree-only' ? null : 'Reject all'
        if (selector === AGREE_BUTTON) return 'Accept all'
        return null
      }
      const html = this.html()
      if (html === null) return null
      const fragment = /\[data-url\*="([^"]+)"\]/.exec(selector)?.[1]
      if (fragment === undefined) throw new Error(`unexpected selector ${selector}`)
      for (const m of html.matchAll(
        /<script type="application\/json" data-sveltekit-fetched data-url="([^"]*)"[^>]*>([\s\S]*?)<\/script>/g,
      )) {
        if (decodeEntities(m[1] ?? '').includes(fragment)) return (m[2] ?? '').trim()
      }
      return null
    },
    fetch: async (pathOrUrl: string, init?: FetchInit): Promise<FetchResult> => {
      const method = (init?.method ?? 'GET').toUpperCase()
      const url = new URL(pathOrUrl, this.url)
      const decision = decideRequest(method, url.href, this.manifest.egress, this.manifest.requests)
      if (!decision.allowed) {
        this.blocked.push(`${method} ${url.href}`)
        throw new ValetError('request-surface', 'undeclared-request')
      }
      this.fetches.push(url.href)
      const response = this.routes.get(url.pathname)
      if (response === undefined) return json({ error: 'no route' }, 404)
      return response
    },
  }
}

/** A context on the fake's home page, with the four captured quote pages. */
export function yahoo(): FakeYahoo {
  const ctx = new FakeYahoo()
  ctx.pages.set('/quote/AAPL/', fixture('quote-aapl.html'))
  ctx.pages.set('/quote/BHP.AX/', fixture('quote-bhpax.html'))
  ctx.pages.set('/quote/%5EGSPC/', fixture('quote-gspc.html'))
  ctx.pages.set('/quote/AUDUSD%3DX/', fixture('quote-audusd.html'))
  ctx.pages.set('/', '<!doctype html><title>home</title>')
  void ctx.page.goto(`${FAKE_ORIGIN}/`)
  return ctx
}
