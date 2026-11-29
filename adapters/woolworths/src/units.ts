// How a product is sold: by the item, or by weight. Seen live 2026-11-29: a deli product "per 100g"
// (stockcode 129693) has Unit "KG", MinimumQuantity 0.1, IncrementalMinimumQuantity 100 in "g" and
// SupplyLimit 10, and its trolley quantity is in kilograms: an agent that set 2, meaning two lots of
// 100 g, got 2 kg. So the cart tools take weight as `grams`, and only for a product sold by weight;
// a count is only for a product sold by the item. Grams are whole numbers, so no fraction of a
// kilogram is ever typed by an agent.

import { z } from 'zod'
import type { ProductTileWire } from './wire'

/** The most grams one line may hold, whatever the site's own limit: a guard against a slip. */
export const MAX_LINE_GRAMS = 5000

export type SoldBy = 'each' | 'weight'

export const soldBySchema = z
  .enum(['each', 'weight'])
  .nullable()
  .describe(
    '"each": sold by the item, so cart tools take a quantity. "weight": sold by weight (deli counters, "per 100g"), so cart tools take grams. Null when the site names a unit this adapter does not know.',
  )

export const weightSchema = z
  .object({
    minGrams: z.number().int().describe('The least the line may hold, in grams.'),
    stepGrams: z.number().int().describe('grams must be a multiple of this.'),
    maxGrams: z.number().int().describe('The most one line may hold, in grams.'),
  })
  .nullable()
  .describe('For a product sold by weight, the grams a cart line may hold. Null otherwise.')

export interface WeightRule {
  readonly minGrams: number
  readonly stepGrams: number
  readonly maxGrams: number
}

/** "each", "weight", or null for a unit this adapter doesn't know. A missing unit is "each". */
export function soldByOf(tile: Pick<ProductTileWire, 'Unit'>): SoldBy | null {
  const unit = tile.Unit?.trim().toLowerCase()
  if (unit === undefined || unit === '' || unit === 'each') return 'each'
  if (unit === 'kg') return 'weight'
  return null
}

/** The grams a weighed product's line may hold. Null for a product not sold by weight. */
export function weightRuleOf(tile: ProductTileWire): WeightRule | null {
  if (soldByOf(tile) !== 'weight') return null
  const increment =
    tile.IncrementalMinimumQuantityUnit?.trim().toLowerCase() === 'g'
      ? (tile.IncrementalMinimumQuantity ?? 0)
      : 0
  const minimum = gramsOf(tile.MinimumQuantity ?? 0)
  // The deli ham's minimum and increment are both 100 g. Without either, 100 g is assumed.
  const stepGrams = Number.isInteger(increment) && increment > 0 ? increment : minimum > 0 ? minimum : 100
  const minGrams = minimum > 0 ? Math.max(minimum, stepGrams) : stepGrams
  const limit = tile.SupplyLimit != null && tile.SupplyLimit > 0 ? gramsOf(tile.SupplyLimit) : MAX_LINE_GRAMS
  // The largest whole step within both limits.
  const maxGrams = Math.floor(Math.min(limit, MAX_LINE_GRAMS) / stepGrams) * stepGrams
  return { minGrams, stepGrams, maxGrams: Math.max(maxGrams, minGrams) }
}

/** Kilograms, as the site keeps them, to whole grams. */
export function gramsOf(kilograms: number): number {
  return Math.round(kilograms * 1000)
}

/** Whole grams to the kilograms the site's update takes, without float noise (200 g is 0.2). */
export function kilogramsOf(grams: number): number {
  return Math.round(grams) / 1000
}
