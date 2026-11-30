// A ToolContext whose page.fetch serves canned responses. Like the runtime, it checks every request
// against the manifest's request surface first, so a test fails if the adapter ever makes a call
// the real guard would cancel.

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
import { createManifest } from '../src/manifest'

export const FAKE_ORIGIN = 'https://www.woolworths.test'

/** A fresh copy of a fixture each call, so a test can change one thing without affecting others. */
export function loadFixture(name: string): any {
  return JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'))
}

/** The deli ham sold by weight, as the live site sent it (2026-11-29), trimmed to what matters. */
export const DELI_HAM = 129693

/** A product tile as GET /apis/ui/products/:stockcodes sends it, sold by the item unless weighed. */
export function catalogueTile(stockcode: number, quantityInTrolley = 0): Record<string, unknown> {
  if (stockcode === DELI_HAM) {
    return {
      Stockcode: DELI_HAM,
      Name: "D'Orsogna Champagne Leg Ham Shaved From The Deli",
      DisplayName: "D'Orsogna Champagne Leg Ham Shaved From The Deli per 100g",
      PackageSize: 'per 100g',
      Price: 24,
      CupString: '$24.00 / 1KG',
      IsAvailable: true,
      QuantityInTrolley: quantityInTrolley,
      Unit: 'KG',
      MinimumQuantity: 0.1,
      IncrementalMinimumQuantity: 100,
      IncrementalMinimumQuantityUnit: 'g',
      IncrementalPrice: 2.4,
      SupplyLimit: 10,
    }
  }
  return {
    Stockcode: stockcode,
    Name: `Product ${stockcode}`,
    DisplayName: `Product ${stockcode}`,
    Price: 1,
    IsAvailable: true,
    QuantityInTrolley: quantityInTrolley,
    Unit: 'Each',
    MinimumQuantity: 1,
    IncrementalMinimumQuantity: null,
    IncrementalMinimumQuantityUnit: 'g',
    SupplyLimit: 36,
  }
}

/** The catalogue lookup's path prefix; a route on PRODUCTS_ROUTE answers every lookup. */
export const PRODUCTS_PREFIX = '/apis/ui/products/'
export const PRODUCTS_ROUTE = `${PRODUCTS_PREFIX}*`

/** The stockcodes a catalogue lookup asked for, in order. */
export function lookedUp(request: { readonly path: string }): number[] {
  return request.path.slice(PRODUCTS_PREFIX.length).split(',').map(Number)
}

export interface RecordedFetch {
  readonly method: string
  readonly url: string
  readonly path: string
  readonly json: unknown
  /** Set when the tool asked the runtime to skip its read cache. */
  readonly reload?: true
}

export type Responder = (request: RecordedFetch) => FetchResult

export function json(body: unknown, status = 200): FetchResult {
  return { status, contentType: 'application/json; charset=utf-8', body }
}

export class FakeToolContext implements ToolContext {
  /** Requests that passed the surface check, in order. */
  readonly fetches: RecordedFetch[] = []
  /** Requests the surface check refused. */
  readonly blocked: { method: string; url: string; reason: string }[] = []
  /** "ensure" and "METHOD /path" entries in call order. */
  readonly events: string[] = []
  readonly controller = new AbortController()
  readonly signal = this.controller.signal
  ensureResult: EnsureResult = { status: 'ok' }
  /** What page.evaluate answers; unset, evaluate fails the test. Calls are kept in `evaluated`. */
  evaluator: ((source: string, args: unknown) => unknown) | undefined
  readonly evaluated: { readonly source: string; readonly args: unknown }[] = []
  private readonly routes = new Map<string, Responder>()

  constructor(readonly manifest: AdapterManifest = createManifest({ origin: FAKE_ORIGIN })) {
    // Every product is in the catalogue, sold by the item but for DELI_HAM, unless a test says otherwise.
    this.on('GET', PRODUCTS_ROUTE, (request) => json(lookedUp(request).map((code) => catalogueTile(code))))
  }

  /** Serves `METHOD /path` (path without query) with a fixed response or a responder. */
  on(method: string, path: string, response: FetchResult | Responder): this {
    this.routes.set(`${method} ${path}`, typeof response === 'function' ? response : () => response)
    return this
  }

  readonly session = {
    ensure: async (): Promise<EnsureResult> => {
      this.events.push('ensure')
      return this.ensureResult
    },
  }

  async confirm(): Promise<boolean> {
    throw new Error('confirm is not used by this adapter')
  }

  readonly page: ToolPage = {
    fetch: async (pathOrUrl: string, init?: FetchInit): Promise<FetchResult> => {
      const method = (init?.method ?? 'GET').toUpperCase()
      const url = new URL(pathOrUrl, this.manifest.home).toString()
      const decision = decideRequest(method, url, this.manifest.egress, this.manifest.requests)
      if (!decision.allowed) {
        this.blocked.push({ method, url, reason: decision.reason })
        throw new ValetError('request-surface', 'undeclared-request')
      }
      const path = new URL(url).pathname
      const request: RecordedFetch = {
        method,
        url,
        path,
        json: init?.json,
        ...(init?.cache === 'reload' ? { reload: true } : {}),
      }
      this.fetches.push(request)
      this.events.push(`${method} ${path}`)
      const responder =
        this.routes.get(`${method} ${path}`) ??
        (path.startsWith(PRODUCTS_PREFIX) ? this.routes.get(`${method} ${PRODUCTS_ROUTE}`) : undefined)
      if (responder === undefined) throw new Error(`fake has no route for ${method} ${path}`)
      return responder(request)
    },
    goto: async () => unused('goto'),
    // The tool page sits on the site's home page.
    currentUrl: () => this.manifest.home,
    click: async () => unused('click'),
    fill: async () => unused('fill'),
    extract: async () => unused('extract'),
    evaluate: async (source: string, args?: unknown) => {
      if (this.evaluator === undefined) return unused('evaluate')
      this.evaluated.push({ source, args })
      this.events.push('evaluate')
      return this.evaluator(source, args)
    },
  }
}

function unused(name: string): never {
  throw new Error(`page.${name} is not used by this adapter`)
}
