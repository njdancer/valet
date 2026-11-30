// Cart tools. Each one runs under withLogin (login.ts): session.ensure() first, because an anonymous
// trolley is a different trolley and writing to it would look like success and do nothing for the
// person; then, if the session expires partway, one more ensure() and a retry from the start.
//
// The update endpoint sets absolute quantities (community code; unverified live), so add_to_cart
// reads the current quantity first. That read is the only extra call any cart tool makes. Nothing
// here serialises that read-modify-write: the runtime must run a site's write tools one at a time
// (README, core change requests). What the adapter can do is report the quantity the site stored,
// not the one it asked for, and say when they differ.

import { httpsOriginOf, type InputPathSegment, type ToolContext, tool, urlOn, ValetError } from '@valet/core'
import { z } from 'zod'
import { withLogin } from './login'
import { productName, stockcodeSchema } from './products'
import { CART_PAGE, getHeldJson, getJson, PATHS, postJson } from './site'
import { cents, text } from './text'
import {
  gramsOf,
  kilogramsOf,
  MAX_LINE_GRAMS,
  type SoldBy,
  soldByOf,
  soldBySchema,
  type WeightRule,
  weightRuleOf,
} from './units'
import {
  type ProductTileWire,
  productsWire,
  productTileWire,
  supplyLimitGroupWire,
  type TrolleyLineWire,
  type TrolleyWire,
  trolleyLineWire,
  trolleyUpdateWire,
  trolleyWire,
  updateStatusWire,
} from './wire'

/** Per-line ceiling. The site has its own supply limits (often 36) and clamps to them. */
export const MAX_LINE_QUANTITY = 20

/** Why a line is set aside from the buyable items, one per trolley bucket. */
export const UNAVAILABLE_REASONS = [
  'unavailable',
  'over-supply-limit',
  'over-stock-limit',
  'conflicted',
  'restricted',
  'restricted-crowd-delivery',
  'restricted-deli-platters',
  'restricted-delivery-method',
  'needs-id-verification',
  'restricted-seller-delivery',
] as const
type UnavailableReason = (typeof UNAVAILABLE_REASONS)[number]

/** Buckets of plain product tiles, and the reason each one stands for. */
export const TILE_BUCKETS = [
  ['ExceededAtpLimitItems', 'over-stock-limit'],
  ['ConflictedItems', 'conflicted'],
  ['RestrictedItems', 'restricted'],
  ['RestrictedByCrowdDeliveryItems', 'restricted-crowd-delivery'],
  ['RestrictedByDeliPlattersItems', 'restricted-deli-platters'],
  ['RestrictedByDeliveryMethodItems', 'restricted-delivery-method'],
  ['RestrictedByIdVerificationItems', 'needs-id-verification'],
  ['RestrictedBySellerDeliverabilityItems', 'restricted-seller-delivery'],
] as const satisfies readonly (readonly [keyof TrolleyWire, UnavailableReason])[]

/** The adapter's own notes. Fixed text, so no page text reaches the client through them. */
export const NOTICES = {
  incomplete:
    'Some items in this cart are in a form this adapter cannot read yet, so they are not listed. Check the cart on the Woolworths site.',
  unconfirmed:
    'The site did not send back the cart, so the change is unconfirmed. Call get_cart to check it.',
  lineUnreadable:
    "The site's reply does not show this product in a form this adapter can read. Check the cart on the Woolworths site.",
  differs: (stored: number, requested: number) =>
    `The site stored ${stored}, not the ${requested} asked for. It may limit how many of this product an order can have, or the cart changed at the same time.`,
  differsGrams: (stored: number, requested: number) =>
    `The site stored ${stored} g, not the ${requested} g asked for. It may limit how much of this product an order can have, or the cart changed at the same time.`,
  /** `reason` is one of UNAVAILABLE_REASONS, never the site's text. */
  setAside: (reason: UnavailableReason) =>
    `The site put this product in the cart but set it aside (reason: ${reason}), so it is not in the subtotal and will not be in the order. It may be out of stock at this store: choose another product, or remove this one.`,
  notInCart: 'This product was not in the cart, so there was nothing to remove.',
} as const

const cartItemSchema = z.object({
  stockcode: z.number().int(),
  name: z.string(),
  quantity: z
    .number()
    .describe('How many, or for a product sold by weight the kilograms (grams gives the same in grams).'),
  soldBy: soldBySchema,
  grams: z
    .number()
    .int()
    .nullable()
    .describe('For a product sold by weight, the grams in the cart. Null otherwise.'),
  price: z
    .number()
    .nullable()
    .describe(
      'Dollars for one item, or for one kilogram when soldBy is "weight". Null when the site gives none.',
    ),
  lineTotal: z.number().nullable().describe('price times quantity, in dollars.'),
  available: z.boolean(),
})

const unavailableItemSchema = cartItemSchema.extend({
  reason: z.enum(UNAVAILABLE_REASONS).describe('Why the site set the line aside.'),
})

export const cartSchema = z.object({
  items: z.array(cartItemSchema).describe('The lines that will be in the order.'),
  /** Items set aside from the buyable ones, with the site's reason; they may not be in the subtotal. */
  unavailable: z
    .array(unavailableItemSchema)
    .describe(
      'Lines the site set aside (out of stock, over a limit, restricted), with its reason. They stay in the cart but are not in the subtotal and will not be in the order.',
    ),
  subtotal: z.number().describe('Dollars, for the lines in items only.'),
  savings: z.number().describe('Dollars saved on specials, for the lines in items only.'),
  /** Distinct products in the cart, as the site counts them. */
  itemCount: z.number().int().describe('Distinct products in the cart, set-aside lines included.'),
  /** Units across all products, as the site counts them. */
  totalQuantity: z
    .number()
    .describe(
      'Units across all products, set-aside lines included, as the site counts them. Live, a line sold by weight counted as 1, whatever its grams.',
    ),
  /** The site's own notes about the cart, e.g. a minimum spend, then the adapter's. */
  notices: z
    .array(z.string())
    .describe("The site's own notes about the cart, such as a minimum spend, then this adapter's."),
})
export type Cart = z.infer<typeof cartSchema>

function toCartItem(tile: TrolleyLineWire, available: boolean): Cart['items'][number] {
  const quantity = tile.QuantityInTrolley ?? 0
  const price = tile.UnitSalePrice ?? null
  const lineTotal = tile.SalePrice ?? (price === null ? null : cents(price * quantity))
  const soldBy = soldByOf(tile)
  return {
    stockcode: tile.Stockcode,
    name: productName(tile),
    quantity,
    soldBy,
    grams: soldBy === 'weight' ? gramsOf(quantity) : null,
    price,
    lineTotal,
    available,
  }
}

interface TrolleyRead {
  readonly cart: Cart
  /** Quantity per stockcode, for every line read exactly once. */
  readonly quantities: ReadonlyMap<number, number>
  /** The line per stockcode, for every line read exactly once: how its product is sold. */
  readonly tiles: ReadonlyMap<number, TrolleyLineWire>
  /**
   * False when some line couldn't be read, a stockcode sat in two buckets, or the lines read don't
   * add up to the site's own count. A stockcode missing from `quantities` may then still be there.
   */
  readonly complete: boolean
}

function readTrolley(trolley: TrolleyWire): TrolleyRead {
  const unavailable: { tile: TrolleyLineWire; reason: UnavailableReason }[] = []
  let unreadable = 0
  for (const tile of trolley.UnavailableItems) unavailable.push({ tile, reason: 'unavailable' })
  for (const element of trolley.ExceededSupplyLimitGroups ?? []) {
    const group = supplyLimitGroupWire.safeParse(element)
    if (!group.success) unreadable++
    else for (const tile of group.data.Items) unavailable.push({ tile, reason: 'over-supply-limit' })
  }
  for (const [bucket, reason] of TILE_BUCKETS) {
    for (const element of trolley[bucket] ?? []) {
      const tile = trolleyLineWire.safeParse(element)
      if (tile.success) unavailable.push({ tile: tile.data, reason })
      else unreadable++
    }
  }
  // What a bundle line looks like, and whether it is one line or several, is unknown.
  unreadable += trolley.BundleItems?.length ?? 0

  const counts = new Map<number, number>()
  const quantities = new Map<number, number>()
  const tiles = new Map<number, TrolleyLineWire>()
  for (const tile of [...trolley.AvailableItems, ...unavailable.map((line) => line.tile)]) {
    counts.set(tile.Stockcode, (counts.get(tile.Stockcode) ?? 0) + 1)
    quantities.set(tile.Stockcode, tile.QuantityInTrolley ?? 0)
    tiles.set(tile.Stockcode, tile)
  }
  for (const [stockcode, count] of counts) {
    if (count > 1) {
      quantities.delete(stockcode)
      tiles.delete(stockcode)
    }
  }
  const complete =
    unreadable === 0 && quantities.size === counts.size && counts.size === trolley.TrolleyItemCount

  const notices: string[] = []
  for (const error of trolley.Errors ?? []) {
    const message = text(error.Message)
    if (message !== null) notices.push(message)
  }
  if (!complete) notices.push(NOTICES.incomplete)
  const cart: Cart = {
    items: trolley.AvailableItems.map((tile) => toCartItem(tile, true)),
    unavailable: unavailable.map(({ tile, reason }) => ({ ...toCartItem(tile, false), reason })),
    subtotal: trolley.Totals.SubTotal,
    savings: trolley.Totals.TotalSavings,
    itemCount: trolley.TrolleyItemCount,
    totalQuantity: trolley.TotalTrolleyItemQuantity,
    notices,
  }
  return { cart, quantities, tiles, complete }
}

/** A 2xx whose body says the site refused the change. */
function reportsRejection(body: unknown, isTrolley: boolean): boolean {
  const reply = updateStatusWire.safeParse(body)
  if (!reply.success) return false
  if (reply.data.Success === false) return true
  // A trolley's Errors are cart notices such as a minimum spend; anything else's are a refusal.
  return !isTrolley && (reply.data.Errors?.length ?? 0) > 0
}

/** One line to write: its stockcode, the quantity in the site's own unit, and its grams if weighed. */
interface WriteLine {
  readonly stockcode: number
  /** Items, or kilograms for a product sold by weight: what the update request carries. */
  readonly quantity: number
  /** For a product sold by weight, the grams asked for; null otherwise. */
  readonly grams: number | null
}

interface LineOutcome {
  /** What the site stored, in its own unit. */
  readonly quantity: number | null
  /** What the site stored, in grams, for a line written by weight. */
  readonly grams: number | null
  readonly confirmed: boolean
  readonly notices: string[]
}

/** The site stored `stored` for `line`: confirmed, with a notice when it isn't what was asked for. */
function storedOutcome(line: WriteLine, stored: number): LineOutcome {
  if (line.grams === null) {
    const notices = stored === line.quantity ? [] : [NOTICES.differs(stored, line.quantity)]
    return { quantity: stored, grams: null, confirmed: true, notices }
  }
  const grams = gramsOf(stored)
  const notices = grams === line.grams ? [] : [NOTICES.differsGrams(grams, line.grams)]
  return { quantity: stored, grams, confirmed: true, notices }
}

const UNREADABLE: LineOutcome = {
  quantity: null,
  grams: null,
  confirmed: false,
  notices: [NOTICES.lineUnreadable],
}

/**
 * What the live site's update reply says about each line asked for: the lines it changed, in
 * UpdatedItems, and none for a line set to 0. A line asked for more than 0 that the reply leaves out,
 * or shows twice, is unconfirmed.
 */
function readUpdatedItems(items: readonly TrolleyLineWire[], lines: readonly WriteLine[]): LineOutcome[] {
  const counts = new Map<number, number>()
  for (const tile of items) counts.set(tile.Stockcode, (counts.get(tile.Stockcode) ?? 0) + 1)
  return lines.map((line): LineOutcome => {
    const count = counts.get(line.stockcode) ?? 0
    if (count === 0) {
      return line.quantity === 0
        ? { quantity: 0, grams: line.grams === null ? null : 0, confirmed: true, notices: [] }
        : { ...UNREADABLE, notices: [...UNREADABLE.notices] }
    }
    const tile = items.find((item) => item.Stockcode === line.stockcode)
    const stored = tile?.QuantityInTrolley
    if (count > 1 || stored === null || stored === undefined)
      return { ...UNREADABLE, notices: [...UNREADABLE.notices] }
    const outcome = storedOutcome(line, stored)
    if (stored > 0 && tile?.IsAvailable === false) outcome.notices.push(NOTICES.setAside('unavailable'))
    return outcome
  })
}

/**
 * Sets each line's absolute quantity in one update request, and reports what the site stored for
 * each. The live site answers with the lines it changed (trolleyUpdateWire), so the whole cart comes
 * back null; a reply that is the whole trolley (the fake's older answer) is read as one. Any other
 * reply leaves every line unconfirmed rather than spending another request to fetch the cart.
 */
async function setQuantities(
  ctx: ToolContext,
  lines: readonly WriteLine[],
  stockcodePath: (index: number) => readonly InputPathSegment[],
): Promise<{ readonly lines: LineOutcome[]; readonly cart: Cart | null; readonly notices: string[] }> {
  // The site answers an update it won't take with a 400 and "The request is invalid." The request is
  // the adapter's own, fixed but for the stockcodes and the quantities (checked already), so it is
  // most likely a stockcode the site doesn't know (the fake does exactly this; the live site's answer
  // is unverified). Told so, the agent looks the product up again rather than waiting on a site it
  // thinks is down. With several lines the site doesn't say which.
  const badRequest = new ValetError('tool-input', 'invalid', {
    path: lines.length === 1 ? stockcodePath(0) : ['items'],
    reason: 'not-accepted',
  })
  const body = await postJson(
    ctx,
    PATHS.trolleyUpdate,
    { items: lines.map(({ stockcode, quantity }) => ({ stockcode, quantity })) },
    z.unknown(),
    { badRequest },
  )
  const trolley = trolleyWire.safeParse(body)
  if (reportsRejection(body, trolley.success)) throw new ValetError('tool-run', 'invalid')
  if (!trolley.success) {
    const updated = trolleyUpdateWire.safeParse(body)
    if (updated.success)
      return { lines: readUpdatedItems(updated.data.UpdatedItems, lines), cart: null, notices: [] }
    const unconfirmed = { quantity: null, grams: null, confirmed: false, notices: [NOTICES.unconfirmed] }
    return { lines: lines.map(() => unconfirmed), cart: null, notices: [NOTICES.unconfirmed] }
  }
  const read = readTrolley(trolley.data)
  const outcomes = lines.map((line): LineOutcome => {
    // A line the reply doesn't show was removed, unless the reply has lines the adapter can't read.
    const stored = read.quantities.get(line.stockcode) ?? (read.complete ? 0 : null)
    if (stored === null) return { ...UNREADABLE, notices: [...UNREADABLE.notices] }
    const outcome = storedOutcome(line, stored)
    // Stored, but set aside: out of stock, say. The write worked; the order won't have it.
    const aside =
      stored > 0 ? read.cart.unavailable.find((item) => item.stockcode === line.stockcode) : undefined
    if (aside !== undefined) outcome.notices.push(NOTICES.setAside(aside.reason))
    return outcome
  })
  return { lines: outcomes, cart: read.cart, notices: [] }
}

/**
 * The trolley an add starts from. The runtime may answer it from its session cache, which after a
 * cart write holds that write's own reply (D28), so a run of adds reads the trolley from the site
 * once. A cached answer this adapter can't fully read is not trusted: the site is asked instead.
 */
async function trolleyBeforeWrite(ctx: ToolContext): Promise<TrolleyRead> {
  const held = await getHeldJson(ctx, PATHS.trolley, trolleyWire)
  if (held !== null) {
    const read = readTrolley(held.data)
    if (read.complete || !held.fromCache) return read
  }
  return readTrolley(await getJson(ctx, PATHS.trolley, trolleyWire, { fresh: true }))
}

/**
 * The products named, from the site's own catalogue, so the cart tools know which are sold by
 * weight before they write: one request for all of them, which the runtime may answer from its
 * catalogue cache. A product the answer leaves out is missing from the map.
 */
async function productsByStockcode(
  ctx: ToolContext,
  stockcodes: readonly number[],
): Promise<ReadonlyMap<number, ProductTileWire>> {
  const products = new Map<number, ProductTileWire>()
  if (stockcodes.length === 0) return products
  // Sorted, so the same products are the same request, and the runtime's cache can answer it.
  const sorted = [...new Set(stockcodes)].sort((a, b) => a - b)
  const body = await getJson(ctx, PATHS.products(sorted), productsWire)
  for (const element of body) {
    const tile = productTileWire.safeParse(element)
    if (tile.success && sorted.includes(tile.data.Stockcode)) products.set(tile.data.Stockcode, tile.data)
  }
  return products
}

/** A line as a tool's input gives it, before the adapter knows how its product is sold. */
interface LineRequest {
  readonly stockcode: number
  readonly mode: 'add' | 'set'
  readonly quantity?: number | undefined
  readonly grams?: number | undefined
  /** Where the line sits in the tool's input, for refusals: [] for a one-product tool. */
  readonly at: readonly InputPathSegment[]
}

/** A line ready to write, and what the tool's answer says about it. */
interface PlannedLine extends WriteLine {
  readonly mode: 'add' | 'set'
  readonly soldBy: SoldBy | null
  /** The line's quantity before the call, in the site's unit. Null for a set, which reads nothing. */
  readonly previousQuantity: number | null
  readonly at: readonly InputPathSegment[]
}

function refuse(
  at: readonly InputPathSegment[],
  field: string,
  reason: 'missing' | 'not-allowed' | 'too-small' | 'too-large' | 'over-total' | 'not-accepted',
  limit?: number,
): ValetError {
  return new ValetError('tool-input', 'invalid', {
    path: [...at, field],
    reason,
    ...(limit === undefined ? {} : { limit }),
  })
}

/** A line the call empties: a set to 0, by quantity or grams. It needs no unit, and no read. */
function empties(line: LineRequest): boolean {
  return line.mode === 'set' && (line.quantity === 0 || line.grams === 0)
}

/**
 * Turns the input's lines into writes. An add reads the trolley first (its quantity is on top of
 * what is there); every line that puts something in the cart needs to know how its product is sold,
 * from the trolley when the line is there already, otherwise from one catalogue request for all of
 * them. Weight is taken only as grams and counts only as quantity, so a count never becomes
 * kilograms (valet-feedback#38: quantity 2 of a "per 100g" product stored 2 kg).
 */
async function planLines(ctx: ToolContext, requests: readonly LineRequest[]): Promise<PlannedLine[]> {
  let read: TrolleyRead | null = null
  if (requests.some((line) => line.mode === 'add')) {
    read = await trolleyBeforeWrite(ctx)
    // The write replaces the line's quantity, so a line hidden in a bucket the adapter can't read
    // would be overwritten with just the added amount. Refuse rather than shrink it. A line the
    // adapter can't read means the trolley's item shape isn't the one it expects.
    if (!read.complete) throw new ValetError('tool-run', 'site-changed')
  }
  // A trolley line without a Unit says nothing about how its product is sold (the set-aside buckets'
  // shapes are unseen live), so its product is looked up like a new one.
  const known = new Map<number, ProductTileWire>(
    [...(read?.tiles ?? [])].filter(([, tile]) => (tile.Unit?.trim() ?? '') !== ''),
  )
  const unknown = requests
    .filter((line) => !empties(line) && !known.has(line.stockcode))
    .map((line) => line.stockcode)
  for (const [stockcode, tile] of await productsByStockcode(ctx, unknown)) known.set(stockcode, tile)

  return requests.map((line): PlannedLine => {
    const previousQuantity = line.mode === 'add' ? (read?.quantities.get(line.stockcode) ?? 0) : null
    const tile = known.get(line.stockcode)
    if (empties(line)) {
      const soldBy = tile === undefined ? null : soldByOf(tile)
      const grams = soldBy === 'weight' ? 0 : null
      return {
        stockcode: line.stockcode,
        mode: line.mode,
        soldBy,
        previousQuantity,
        quantity: 0,
        grams,
        at: line.at,
      }
    }
    // Not in the site's catalogue: the site wouldn't take it either.
    if (tile === undefined) throw refuse(line.at, 'stockcode', 'not-accepted')
    // A unit this adapter doesn't know, or none at all: neither a count nor grams can be trusted to
    // mean it. Reading a cart may take a missing unit as "each"; writing one may not.
    const soldBy = (tile.Unit?.trim() ?? '') === '' ? null : soldByOf(tile)
    if (soldBy === null) throw new ValetError('tool-run', 'site-changed')
    const rule = weightRuleOf(tile)
    if (soldBy === 'weight' && rule !== null) {
      return planWeight(line, rule, previousQuantity)
    }
    if (line.grams !== undefined) throw refuse(line.at, 'quantity', 'missing')
    // An add's quantity defaults to 1; a set needs one.
    const quantity = line.quantity ?? (line.mode === 'add' ? 1 : undefined)
    if (quantity === undefined) throw refuse(line.at, 'quantity', 'missing')
    const requested = line.mode === 'add' ? (previousQuantity ?? 0) + quantity : quantity
    if (requested > MAX_LINE_QUANTITY) throw overTotal([...line.at, 'quantity'])
    return {
      stockcode: line.stockcode,
      mode: line.mode,
      soldBy,
      previousQuantity,
      quantity: requested,
      grams: null,
      at: line.at,
    }
  })
}

function planWeight(line: LineRequest, rule: WeightRule, previousQuantity: number | null): PlannedLine {
  // A count for a product sold by weight is refused, never turned into kilograms.
  if (line.grams === undefined) throw refuse(line.at, 'grams', 'missing')
  if (line.grams % rule.stepGrams !== 0) throw refuse(line.at, 'grams', 'not-allowed', rule.stepGrams)
  const previousGrams = previousQuantity === null ? 0 : gramsOf(previousQuantity)
  const grams = line.mode === 'add' ? previousGrams + line.grams : line.grams
  if (grams < rule.minGrams) throw refuse(line.at, 'grams', 'too-small', rule.minGrams)
  if (grams > rule.maxGrams) {
    throw line.mode === 'add'
      ? refuse(line.at, 'grams', 'over-total', rule.maxGrams)
      : refuse(line.at, 'grams', 'too-large', rule.maxGrams)
  }
  return {
    stockcode: line.stockcode,
    mode: line.mode,
    soldBy: 'weight',
    previousQuantity,
    quantity: kilogramsOf(grams),
    grams,
    at: line.at,
  }
}

/** Plans and writes the lines in one update request. */
async function writeLines(
  ctx: ToolContext,
  requests: readonly LineRequest[],
): Promise<{
  readonly planned: PlannedLine[]
  readonly lines: LineOutcome[]
  readonly cart: Cart | null
  readonly notices: string[]
}> {
  const planned = await planLines(ctx, requests)
  const outcome = await setQuantities(ctx, planned, (index) => [...(planned[index]?.at ?? []), 'stockcode'])
  return { planned, ...outcome }
}

const writeOutput = {
  stockcode: z.number().int(),
  /** The line's quantity in the cart the site sent back. Null when the reply didn't show it. */
  quantity: z
    .number()
    .nullable()
    .describe(
      "The line's quantity in the cart the site sent back: items, or kilograms for a product sold by weight. Null when the reply didn't show it.",
    ),
  /** The same in grams, for a product sold by weight. */
  grams: z
    .number()
    .int()
    .nullable()
    .describe(
      "For a product sold by weight, the line's grams in the cart the site sent back. Null otherwise.",
    ),
  /** True when `quantity` is the site's own. False means the change may or may not have happened. */
  confirmed: z
    .boolean()
    .describe(
      "True when quantity is what the site's reply shows. False: the change may or may not have happened, so call get_cart before trying again.",
    ),
  /** The cart the site sent back, or null. */
  cart: cartSchema.nullable().describe('The whole cart as the site sent it back, or null.'),
  /** The adapter's notes on the write, e.g. that the site stored less than was asked for. */
  notices: z
    .array(z.string())
    .describe('Notes on the write, e.g. that the site stored less than asked, or set the product aside.'),
}

const lineAnswer = {
  soldBy: soldBySchema,
  /** What the write asked the site to store, in its own unit. */
  requestedQuantity: z
    .number()
    .describe('What the write asked the site to store: items, or kilograms for a product sold by weight.'),
  requestedGrams: z
    .number()
    .int()
    .nullable()
    .describe('For a product sold by weight, the grams the write asked the site to store. Null otherwise.'),
}

/** The quantity field of the one-product cart tools and update_cart's lines. */
function quantityField(description: string) {
  return z.number().int().min(0).max(MAX_LINE_QUANTITY).optional().describe(description)
}

const gramsField = z
  .number()
  .int()
  .min(0)
  .max(MAX_LINE_GRAMS)
  .optional()
  .describe(
    'Only for a product sold by weight (soldBy "weight", e.g. deli "per 100g"): the weight in grams, a whole number and a multiple of its weight.stepGrams, at least weight.minGrams. 200 is 200 g. Give grams or quantity, not both.',
  )

/** Refuses a line that gives both a count and a weight. */
function oneAmount(
  line: { quantity?: number | undefined; grams?: number | undefined },
  check: z.RefinementCtx,
) {
  if (line.quantity !== undefined && line.grams !== undefined)
    check.addIssue({
      code: 'custom',
      path: ['grams'],
      message: 'quantity or grams',
      params: { reason: 'not-allowed' },
    })
}

/**
 * The trolley page on the site the tool page is on, or null when that isn't an https page. Built
 * from the page, not the manifest, because tool code never sees the manifest's options.
 */
function cartUrlOf(ctx: ToolContext): string | null {
  // Not `new URL`: the tool process has none (packages/core/src/tool-urls.ts).
  const origin = httpsOriginOf(ctx.page.currentUrl())
  return origin === null ? null : urlOn(origin, CART_PAGE)
}

export const getCart = tool({
  input: z.object({}),
  output: cartSchema.extend({
    /** The site's trolley page, for the person to check out in their own browser (D-checkout). */
    cartUrl: z
      .string()
      .nullable()
      .describe('The trolley page, where the person checks out in their own browser.'),
  }),
  async run(ctx) {
    // Always the site's own answer: this is the tool an agent checks the cart with.
    const cart = await withLogin(
      ctx,
      async () => readTrolley(await getJson(ctx, PATHS.trolley, trolleyWire, { fresh: true })).cart,
    )
    return { ...cart, cartUrl: cartUrlOf(ctx) }
  },
})

/** One write's answer for a one-product tool. */
function singleAnswer(result: Awaited<ReturnType<typeof writeLines>>) {
  const [planned] = result.planned as [PlannedLine]
  const [line] = result.lines as [LineOutcome]
  return {
    planned,
    answer: {
      stockcode: planned.stockcode,
      soldBy: planned.soldBy,
      requestedQuantity: planned.quantity,
      requestedGrams: planned.grams,
      quantity: line.quantity,
      grams: line.grams,
      confirmed: line.confirmed,
      cart: result.cart,
      notices: line.notices,
    },
  }
}

export const addToCart = tool({
  input: z
    .object({
      stockcode: stockcodeSchema,
      quantity: quantityField(
        `Only for a product sold by the item: how many to add on top of any already in the cart (default 1). A line holds at most ${MAX_LINE_QUANTITY} of one product.`,
      ).refine((quantity) => quantity !== 0, { params: { reason: 'too-small', limit: 1 } }),
      grams: gramsField.refine((grams) => grams !== 0, { params: { reason: 'too-small', limit: 1 } }),
    })
    .superRefine(oneAmount),
  output: z.object({
    ...writeOutput,
    ...lineAnswer,
    previousQuantity: z
      .number()
      .describe(
        'The quantity in the cart before the call: items, or kilograms for a product sold by weight.',
      ),
  }),
  async run(ctx, input) {
    return withLogin(ctx, async () => {
      const result = await writeLines(ctx, [{ ...input, mode: 'add', at: [] }])
      const { planned, answer } = singleAnswer(result)
      return { ...answer, previousQuantity: planned.previousQuantity ?? 0 }
    })
  },
})

export const setCartQuantity = tool({
  input: z
    .object({
      stockcode: stockcodeSchema,
      quantity: quantityField(
        `Only for a product sold by the item: the line's new quantity, at most ${MAX_LINE_QUANTITY}. 0 removes the product, whichever way it is sold.`,
      ),
      grams: gramsField,
    })
    .superRefine((line, check) => {
      oneAmount(line, check)
      if (line.quantity === undefined && line.grams === undefined)
        check.addIssue({
          code: 'custom',
          path: ['quantity'],
          message: 'required',
          params: { reason: 'missing' },
        })
    }),
  output: z.object({ ...writeOutput, ...lineAnswer }),
  async run(ctx, input) {
    return withLogin(
      ctx,
      async () => singleAnswer(await writeLines(ctx, [{ ...input, mode: 'set', at: [] }])).answer,
    )
  },
})

export const removeFromCart = tool({
  input: z.object({ stockcode: stockcodeSchema }),
  output: z.object({
    ...writeOutput,
    /** Whether the product was in the cart before the call. Null when the cart read couldn't say. */
    wasInCart: z
      .boolean()
      .nullable()
      .describe('Whether the product was in the cart before the call. Null when that could not be read.'),
    /** Whether this call took the product out: it was there, and the site's reply is without it. */
    removed: z
      .boolean()
      .nullable()
      .describe(
        'True when the product was in the cart and the reply is without it. False when it was not in the cart, or is still there. Null when unconfirmed.',
      ),
  }),
  async run(ctx, input) {
    return withLogin(ctx, async () => {
      // Read first, so the answer can say whether there was anything to remove. The write is made
      // anyway: the read may be the runtime's cached trolley, and setting 0 is right either way.
      const read = await trolleyBeforeWrite(ctx)
      const wasInCart = read.quantities.has(input.stockcode) ? true : read.complete ? false : null
      const tile = read.tiles.get(input.stockcode)
      const weighed = tile !== undefined && soldByOf(tile) === 'weight'
      const { lines, cart } = await setQuantities(
        ctx,
        [{ stockcode: input.stockcode, quantity: 0, grams: weighed ? 0 : null }],
        () => ['stockcode'],
      )
      const [outcome] = lines as [LineOutcome]
      const removed =
        outcome.quantity === null || wasInCart === null ? null : wasInCart && outcome.quantity === 0
      const notices = wasInCart === false ? [...outcome.notices, NOTICES.notInCart] : outcome.notices
      return {
        stockcode: input.stockcode,
        quantity: outcome.quantity,
        grams: outcome.grams,
        confirmed: outcome.confirmed,
        cart,
        wasInCart,
        removed,
        notices,
      }
    })
  },
})

/** A line the cart already holds some of, that the call would take past the per-line ceiling. */
function overTotal(path: readonly InputPathSegment[]): ValetError {
  return new ValetError('tool-input', 'invalid', { path, reason: 'over-total', limit: MAX_LINE_QUANTITY })
}

/** The most lines one update_cart call may change. */
export const MAX_BATCH_LINES = 30

const batchLineSchema = z
  .object({
    stockcode: stockcodeSchema,
    /** With mode "add", how many to add (at least 1); with "set", the line's new quantity (0 removes it). */
    quantity: quantityField(
      `Only for a product sold by the item. With mode "add", how many to add (default 1). With mode "set", the line's new quantity; 0 removes the product, whichever way it is sold. A line holds at most ${MAX_LINE_QUANTITY} of one product.`,
    ),
    grams: gramsField,
    mode: z
      .enum(['add', 'set'])
      .default('add')
      .describe('"add" adds to what is already in the cart; "set" replaces it.'),
  })
  .superRefine((line, check) => {
    oneAmount(line, check)
    // A set with neither would otherwise set 1, never what was meant.
    if (line.mode === 'set' && line.quantity === undefined && line.grams === undefined)
      check.addIssue({
        code: 'custom',
        path: ['quantity'],
        message: 'required',
        params: { reason: 'missing' },
      })
    if (line.mode === 'add' && line.quantity === 0)
      check.addIssue({
        code: 'custom',
        path: ['quantity'],
        message: 'at least 1',
        params: { reason: 'too-small', limit: 1 },
      })
    if (line.mode === 'add' && line.grams === 0)
      check.addIssue({
        code: 'custom',
        path: ['grams'],
        message: 'at least 1',
        params: { reason: 'too-small', limit: 1 },
      })
  })

/**
 * Many lines in one call (D-pacing): the agent sends a whole shopping list at once instead of one
 * paced call per product. The site gets one trolley read (only when a line adds), one catalogue read
 * (only for products the trolley doesn't already show) and one update carrying every line, so a
 * 30-item shop costs three requests, not thirty.
 */
export const updateCart = tool({
  input: z.object({
    items: z
      .array(batchLineSchema)
      .min(1)
      .max(MAX_BATCH_LINES)
      .superRefine((items, check) => {
        const seen = new Set<number>()
        items.forEach((line, index) => {
          if (seen.has(line.stockcode)) {
            check.addIssue({
              code: 'custom',
              path: [index, 'stockcode'],
              message: 'each product may appear once',
              params: { reason: 'duplicate' },
            })
          }
          seen.add(line.stockcode)
        })
      })
      .describe(`The lines to change, each product once, at most ${MAX_BATCH_LINES}.`),
  }),
  output: z.object({
    items: z.array(
      z.object({
        stockcode: z.number().int(),
        mode: z.enum(['add', 'set']),
        ...lineAnswer,
        /** The quantity before the call, as read from the site. Null for a set, which reads nothing. */
        previousQuantity: z
          .number()
          .nullable()
          .describe(
            'For an add, the quantity before the call, in the same unit as quantity. Null for a set.',
          ),
        quantity: writeOutput.quantity,
        grams: writeOutput.grams,
        confirmed: writeOutput.confirmed,
        notices: writeOutput.notices,
      }),
    ),
    cart: writeOutput.cart,
    notices: writeOutput.notices,
  }),
  async run(ctx, input) {
    return withLogin(ctx, async () => {
      const result = await writeLines(
        ctx,
        input.items.map((line, index) => ({ ...line, at: ['items', index] })),
      )
      return {
        items: result.planned.map((line, index) => {
          const outcome = result.lines[index] as LineOutcome
          return {
            stockcode: line.stockcode,
            mode: line.mode,
            soldBy: line.soldBy,
            requestedQuantity: line.quantity,
            requestedGrams: line.grams,
            previousQuantity: line.previousQuantity,
            quantity: outcome.quantity,
            grams: outcome.grams,
            confirmed: outcome.confirmed,
            notices: outcome.notices,
          }
        }),
        cart: result.cart,
        notices: result.notices,
      }
    })
  },
})
