// Product pictures as data: URLs, for places that can't load the site's own image addresses: an
// artifact page allows only data: and blob: images, and an agent's own sandbox may not reach the
// image host at all (valet-feedback#42).
//
// The pictures are loaded the way the site's own pages load them: as <img> elements in the tool
// page, from the image host on the egress list (cdn0.woolworths.media, live), whose answers allow
// cross-origin use (live, 2026-11-30: a fetch from www read the bytes). The browser driver counts
// them as page assets, not API calls, so they are neither paced nor counted against the site's
// request budget, as with any picture a product page shows. Each one is drawn onto a canvas and
// encoded again as JPEG, so what leaves is always a picture the browser itself decoded and drew,
// at the size it says, and never the site's bytes as they came.
//
// Seen live 2026-11-30 (stockcode 248608): small is 120 x 120 (1.7 KB), medium 260 x 260 (4.6 KB),
// large 1200 x 1200 (65 KB). Image names are the stockcode, zero-padded to six digits (088436.jpg).

import { type ToolContext, tool, ValetError } from '@valet/core'
import { z } from 'zod'
import { stockcodeSchema } from './products'

export const IMAGE_SIZES = ['small', 'medium', 'large'] as const
export type ImageSize = (typeof IMAGE_SIZES)[number]

/** The live site's image host. On any other origin (the fake site) the page's own origin serves them. */
export const REAL_IMAGE_ORIGIN = 'https://cdn0.woolworths.media'
const REAL_SITE_HOST = 'www.woolworths.com.au'

/** The longest side of each size, in pixels: the site's own (live, 2026-11-30). */
export const IMAGE_PIXELS: Readonly<Record<ImageSize, number>> = { small: 120, medium: 260, large: 1200 }

/** Pictures one call may ask for, by size, so a whole shopping list fits but the answer stays small. */
export const MAX_IMAGES: Readonly<Record<ImageSize, number>> = { small: 30, medium: 30, large: 3 }

/** JPEG quality for the re-encoded picture. */
const JPEG_QUALITY = 0.82
/** Longest data: URL accepted from the page for one picture, in characters. */
const MAX_DATA_URL_CHARS: Readonly<Record<ImageSize, number>> = {
  small: 100_000,
  medium: 300_000,
  large: 1_500_000,
}

const DATA_URL = /^data:image\/jpeg;base64,([A-Za-z0-9+/]+={0,2})$/

/** The image file's name on the image host: the stockcode, padded to six digits. */
export function imageName(stockcode: number): string {
  return `${String(stockcode).padStart(6, '0')}.jpg`
}

const imageSchema = z.object({
  stockcode: z.number().int(),
  dataUrl: z
    .string()
    .nullable()
    .describe(
      'The picture as a data:image/jpeg;base64 URL, usable as an <img src> where remote images are not allowed. Null when it could not be loaded (see problem).',
    ),
  width: z.number().int().nullable().describe('In pixels.'),
  height: z.number().int().nullable().describe('In pixels.'),
  bytes: z.number().int().nullable().describe('Size of the JPEG itself, before base64.'),
  problem: z
    .literal('not-loaded')
    .nullable()
    .describe(
      '"not-loaded": the site has no picture under this stockcode, or it would not load. Null when dataUrl is set.',
    ),
})
export type ProductImage = z.infer<typeof imageSchema>

/**
 * Runs in the tool page's isolated world: loads each picture as an <img> and draws it on a canvas,
 * no larger than `max` pixels on its longest side. Answers one entry per name, in order.
 */
const LOAD_IMAGES = `(async () => {
  const { names, size, max, quality, realHost, realImageOrigin } = args
  const base = location.hostname === realHost ? realImageOrigin : location.origin
  const one = async (name) => {
    const img = new Image()
    img.crossOrigin = 'anonymous'
    img.decoding = 'async'
    img.src = base + '/content/wowproductimages/' + size + '/' + name
    try {
      await img.decode()
    } catch {
      return { problem: 'not-loaded' }
    }
    const w = img.naturalWidth
    const h = img.naturalHeight
    if (!w || !h) return { problem: 'not-loaded' }
    const scale = Math.min(1, max / Math.max(w, h))
    const width = Math.max(1, Math.round(w * scale))
    const height = Math.max(1, Math.round(h * scale))
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const g = canvas.getContext('2d')
    if (!g) return { problem: 'not-loaded' }
    g.fillStyle = '#ffffff'
    g.fillRect(0, 0, width, height)
    g.drawImage(img, 0, 0, width, height)
    try {
      return { dataUrl: canvas.toDataURL('image/jpeg', quality), width, height }
    } catch {
      return { problem: 'not-loaded' }
    }
  }
  return Promise.all(names.map(one))
})()`

const pageAnswer = z.array(
  z.union([
    z.object({
      dataUrl: z.string(),
      width: z.number().int().min(1),
      height: z.number().int().min(1),
    }),
    z.object({ problem: z.literal('not-loaded') }),
  ]),
)

export const getProductImages = tool({
  input: z.object({
    stockcodes: z
      .array(stockcodeSchema)
      .min(1)
      .max(MAX_IMAGES.small)
      .describe(
        `Products to get pictures of, each once: up to ${MAX_IMAGES.small} small or medium, or ${MAX_IMAGES.large} large.`,
      ),
    size: z
      .enum(IMAGE_SIZES)
      .default('small')
      .describe(
        `small is ${IMAGE_PIXELS.small} px square (about 4,000 characters of base64 each), medium ${IMAGE_PIXELS.medium} px (about 12,000), large ${IMAGE_PIXELS.large} px (about 150,000).`,
      ),
  }),
  output: z.object({
    size: z.enum(IMAGE_SIZES),
    images: z.array(imageSchema).describe('One per stockcode, in the order asked.'),
  }),
  async run(ctx, input) {
    const seen = new Set<number>()
    input.stockcodes.forEach((code, index) => {
      if (seen.has(code))
        throw new ValetError('tool-input', 'invalid', { path: ['stockcodes', index], reason: 'duplicate' })
      seen.add(code)
    })
    const limit = MAX_IMAGES[input.size]
    if (input.stockcodes.length > limit) {
      throw new ValetError('tool-input', 'invalid', { path: ['stockcodes'], reason: 'too-many', limit })
    }
    const answers = await loadImages(ctx, input.stockcodes, input.size)
    return {
      size: input.size,
      images: input.stockcodes.map((stockcode, index) => toImage(stockcode, answers[index], input.size)),
    }
  },
})

async function loadImages(
  ctx: ToolContext,
  stockcodes: readonly number[],
  size: ImageSize,
): Promise<z.infer<typeof pageAnswer>> {
  if (ctx.signal.aborted) throw new ValetError('tool-run', 'aborted')
  let raw: unknown
  try {
    raw = await ctx.page.evaluate(LOAD_IMAGES, {
      names: stockcodes.map(imageName),
      size,
      max: IMAGE_PIXELS[size],
      quality: JPEG_QUALITY,
      realHost: REAL_SITE_HOST,
      realImageOrigin: REAL_IMAGE_ORIGIN,
    })
  } catch (error) {
    if (error instanceof ValetError) throw error
    throw new ValetError('tool-run', 'unavailable')
  }
  const parsed = pageAnswer.safeParse(raw)
  if (!parsed.success || parsed.data.length !== stockcodes.length) {
    throw new ValetError('tool-run', 'unexpected-shape')
  }
  return parsed.data
}

/** Checks the page's answer for one picture: a JPEG data: URL within its size, or not-loaded. */
export function toImage(
  stockcode: number,
  answer: z.infer<typeof pageAnswer>[number] | undefined,
  size: ImageSize,
): ProductImage {
  const missing: ProductImage = {
    stockcode,
    dataUrl: null,
    width: null,
    height: null,
    bytes: null,
    problem: 'not-loaded',
  }
  if (answer === undefined || !('dataUrl' in answer)) return missing
  const max = IMAGE_PIXELS[size]
  if (answer.width > max || answer.height > max) return missing
  if (answer.dataUrl.length > MAX_DATA_URL_CHARS[size]) return missing
  const match = DATA_URL.exec(answer.dataUrl)
  if (match === null) return missing
  const base64 = match[1] as string
  // No Buffer or atob where tool code runs (the vm worker and the QuickJS sandbox), and only the
  // ends are needed: a JPEG starts FF D8 FF and ends FF D9, as every canvas encoder writes it.
  const head = decodeQuad(base64.slice(0, 4))
  const last = decodeQuad(base64.slice(-4))
  const before = decodeQuad(base64.slice(-8, -4))
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0
  const bytes = (base64.length / 4) * 3 - padding
  const end = last === null || before === null ? [] : [...before, ...last].slice(0, 6 - padding)
  const isJpeg =
    base64.length % 4 === 0 &&
    base64.length >= 8 &&
    bytes > 4 &&
    head !== null &&
    head[0] === 0xff &&
    head[1] === 0xd8 &&
    head[2] === 0xff &&
    end.length >= 2 &&
    end[end.length - 2] === 0xff &&
    end[end.length - 1] === 0xd9
  if (!isJpeg) return missing
  return {
    stockcode,
    dataUrl: answer.dataUrl,
    width: answer.width,
    height: answer.height,
    bytes,
    problem: null,
  }
}

const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

/** Four base64 characters as their three bytes ("=" as 0), or null for anything else. */
function decodeQuad(quad: string): number[] | null {
  if (quad.length !== 4) return null
  let value = 0
  for (const char of quad) {
    const digit = char === '=' ? 0 : BASE64.indexOf(char)
    if (digit < 0) return null
    value = value * 64 + digit
  }
  return [(value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff]
}
