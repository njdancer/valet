// Product search and product detail, in the captured response envelopes. Search is a plain
// case-insensitive substring match on every word of the term, with a plural matching its singular
// ("breads" finds bread); the real ranking is unknowable and tests only need something predictable.
// A few known misspellings get a SuggestedTerm, so a client's suggestion path has something to read.

import { catalogue, findProduct, placementOf } from './catalogue'
import {
  type DetailBody,
  type JsonObject,
  type Product,
  productDetailTemplate,
  type SearchBody,
  searchResponseTemplate,
} from './fixtures'
import type { Trolley } from './trolley'

export const MAX_PAGE_SIZE = 36

export type SortType = 'TraderRelevance' | 'PriceAsc' | 'PriceDesc' | 'CUPAsc' | 'CUPDesc' | 'Name'

export interface SearchQuery {
  readonly term: string
  readonly pageSize: number
  readonly pageNumber: number
  readonly sort: SortType
  readonly specialsOnly: boolean
}

const SORTS: readonly SortType[] = ['TraderRelevance', 'PriceAsc', 'PriceDesc', 'CUPAsc', 'CUPDesc', 'Name']

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = typeof value === 'string' ? Number(value) : value
  if (typeof parsed !== 'number' || !Number.isInteger(parsed)) return fallback
  return Math.min(Math.max(parsed, min), max)
}

function sortOf(value: unknown): SortType {
  return SORTS.find((sort) => sort === value) ?? 'TraderRelevance'
}

/** Reads the JSON body of `POST /apis/ui/Search/products`. Null when it isn't a search body. */
export function searchQueryFromJson(body: unknown): SearchQuery | null {
  if (typeof body !== 'object' || body === null) return null
  const fields = body as {
    SearchTerm?: unknown
    PageSize?: unknown
    PageNumber?: unknown
    SortType?: unknown
    IsSpecial?: unknown
  }
  if (typeof fields.SearchTerm !== 'string') return null
  return {
    term: fields.SearchTerm,
    pageSize: clampInt(fields.PageSize, MAX_PAGE_SIZE, 1, MAX_PAGE_SIZE),
    pageNumber: clampInt(fields.PageNumber, 1, 1, 10_000),
    sort: sortOf(fields.SortType),
    specialsOnly: fields.IsSpecial === true,
  }
}

/** Reads the query of `GET /apis/ui/Search/products?searchTerm=…`. Keys are case-insensitive. */
export function searchQueryFromParams(params: URLSearchParams): SearchQuery | null {
  const lower = new Map<string, string>()
  for (const [key, value] of params) lower.set(key.toLowerCase(), value)
  const term = lower.get('searchterm')
  if (term === undefined) return null
  return {
    term,
    pageSize: clampInt(lower.get('pagesize'), MAX_PAGE_SIZE, 1, MAX_PAGE_SIZE),
    pageNumber: clampInt(lower.get('pagenumber'), 1, 1, 10_000),
    sort: sortOf(lower.get('sorttype')),
    specialsOnly: lower.get('isspecial')?.toLowerCase() === 'true',
  }
}

/**
 * Misspellings the fake suggests a spelling for, word by word. The live site's suggestions were
 * never captured; only the field is (SuggestedTerm, null in every capture).
 */
export const SPELLING_SUGGESTIONS: Readonly<Record<string, string>> = {
  bannana: 'banana',
  bannanas: 'bananas',
  chese: 'cheese',
  chesse: 'cheese',
  coffe: 'coffee',
  brede: 'bread',
}

/** The word and the singulars it may be the plural of: "boxes" gives box and boxe, too. */
function forms(word: string): string[] {
  const found = [word]
  if (word.length > 3 && word.endsWith('s')) found.push(word.slice(0, -1))
  if (word.length > 4 && word.endsWith('es')) found.push(word.slice(0, -2))
  return found
}

function matches(product: Product, words: readonly string[]): boolean {
  const placement = placementOf(product.Stockcode)
  const haystack = [
    product.DisplayName,
    product.Name,
    product.Brand ?? '',
    product.Variety ?? '',
    placement?.department ?? '',
    placement?.aisle ?? '',
  ]
    .join(' ')
    .toLowerCase()
  return words.every((word) => forms(word).some((form) => haystack.includes(form)))
}

/** The term with every known misspelling corrected, or null when it has none. */
export function suggestedTerm(term: string): string | null {
  const words = term.toLowerCase().split(/\s+/).filter(Boolean)
  if (!words.some((word) => Object.hasOwn(SPELLING_SUGGESTIONS, word))) return null
  return words
    .map((word) => (Object.hasOwn(SPELLING_SUGGESTIONS, word) ? SPELLING_SUGGESTIONS[word] : word))
    .join(' ')
}

const comparators: Record<SortType, ((a: Product, b: Product) => number) | null> = {
  TraderRelevance: null,
  PriceAsc: (a, b) => a.Price - b.Price,
  PriceDesc: (a, b) => b.Price - a.Price,
  CUPAsc: (a, b) => a.CupPrice - b.CupPrice,
  CUPDesc: (a, b) => b.CupPrice - a.CupPrice,
  Name: (a, b) => a.DisplayName.localeCompare(b.DisplayName),
}

/** Every product matching the query, sorted but not paged. An empty term matches nothing. */
export function searchCatalogue(query: SearchQuery): Product[] {
  const words = query.term.toLowerCase().split(/\s+/).filter(Boolean)
  if (words.length === 0) return []
  const found = catalogue.filter(
    (product) => matches(product, words) && (!query.specialsOnly || product.IsOnSpecial),
  )
  const compare = comparators[query.sort]
  return compare === null ? found : [...found].sort(compare)
}

/** Marks a product with the visitor's trolley quantity, as the site does in search results. */
function withTrolley(product: Product, trolley: Trolley): JsonObject {
  const quantity = trolley.get(product.Stockcode) ?? 0
  return { ...structuredClone(product), QuantityInTrolley: quantity, IsInTrolley: quantity > 0 }
}

export function searchResponse(query: SearchQuery, trolley: Trolley): SearchBody {
  const found = searchCatalogue(query)
  const start = (query.pageNumber - 1) * query.pageSize
  const page = found.slice(start, start + query.pageSize)
  const response = searchResponseTemplate()
  response.Products = page.map((product) => ({
    Products: [withTrolley(product, trolley)],
    Name: product.Name,
    DisplayName: product.DisplayName,
  }))
  response.SearchResultsCount = found.length
  response.Corrections = null
  response.SuggestedTerm = suggestedTerm(query.term)
  return response
}

/** The `GET /apis/ui/product/detail/<stockcode>` body, or null for an unknown stockcode. */
export function productDetailResponse(stockcode: number, trolley: Trolley): DetailBody | null {
  const product = findProduct(stockcode)
  const placement = placementOf(stockcode)
  if (product === null || placement === null) return null
  const response = productDetailTemplate()
  const captured = response.Product?.Stockcode === stockcode
  response.Product = withTrolley(product, trolley)
  response.PrimaryCategory = {
    ...response.PrimaryCategory,
    Department: placement.department,
    Aisle: placement.aisle,
  }
  const { AdditionalAttributes, DetailsImagePaths } = product as { [field: string]: unknown }
  Object.assign(response, { AdditionalAttributes, DetailsImagePaths })
  // Nutrition panels were only captured for one product; the rest report none.
  if (!captured) response.NutritionalInformation = []
  return response
}

/**
 * The `GET /apis/ui/products/<stockcode>,<stockcode>,...` body: the products sold among those asked
 * for, as tiles, in the order asked (live, anonymous, 2026-11-29). Null for a list that isn't
 * stockcodes. Unknown stockcodes are left out; what the live site does with one is unseen.
 */
export function productsResponse(list: string, trolley: Trolley): JsonObject[] | null {
  const codes = list.split(',')
  if (codes.length === 0 || codes.length > 50 || !codes.every((code) => /^\d{1,9}$/.test(code))) return null
  const products: JsonObject[] = []
  for (const code of codes) {
    const product = findProduct(Number(code))
    if (product !== null) products.push(withTrolley(product, trolley))
  }
  return products
}

/** The 404 body for an unknown stockcode: the detail envelope with every field empty. Assumed. */
export function productNotFoundResponse(): DetailBody {
  const response = productDetailTemplate()
  for (const key of Object.keys(response)) response[key] = null
  return response
}
