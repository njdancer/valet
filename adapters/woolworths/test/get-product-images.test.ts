import { ValetError } from '@valet/core'
import { describe, expect, it } from 'vitest'
import { getProductImages, IMAGE_PIXELS, imageName, MAX_IMAGES, toImage } from '../src/images'
import { createManifest } from '../src/manifest'
import { FakeToolContext } from './fake-context'

/** A JPEG's outline: SOI, some bytes, EOI. Enough for the adapter's check, which reads only the ends. */
function jpegDataUrl(length = 600): string {
  const bytes = Buffer.alloc(length, 0x11)
  bytes.set([0xff, 0xd8, 0xff, 0xe0], 0)
  bytes.set([0xff, 0xd9], length - 2)
  return `data:image/jpeg;base64,${bytes.toString('base64')}`
}

function run(ctx: FakeToolContext, input: unknown) {
  return getProductImages.run(ctx, getProductImages.input.parse(input))
}

function drawn(width = 120, height = 120, dataUrl = jpegDataUrl()) {
  return { dataUrl, width, height }
}

function refusal(promise: Promise<unknown>): Promise<ValetError> {
  return promise.then(
    () => {
      throw new Error('expected a refusal')
    },
    (error: unknown) => {
      expect(error).toBeInstanceOf(ValetError)
      return error as ValetError
    },
  )
}

describe('get_product_images', () => {
  it('loads the pictures in the page, by six-digit image name, and sends no API call', async () => {
    const ctx = new FakeToolContext()
    ctx.evaluator = (_source, args) => (args as { names: string[] }).names.map(() => drawn())
    const result = await run(ctx, { stockcodes: [88436, 248608] })
    expect(ctx.fetches).toEqual([])
    expect(ctx.events).toEqual(['evaluate'])
    expect(ctx.evaluated[0]?.args).toMatchObject({
      names: ['088436.jpg', '248608.jpg'],
      size: 'small',
      max: 120,
      realHost: 'www.woolworths.com.au',
      realImageOrigin: 'https://cdn0.woolworths.media',
    })
    expect(result.size).toBe('small')
    expect(result.images.map((i) => [i.stockcode, i.width, i.height, i.problem])).toEqual([
      [88436, 120, 120, null],
      [248608, 120, 120, null],
    ])
    expect(result.images[0]?.dataUrl).toMatch(/^data:image\/jpeg;base64,/)
    expect(result.images[0]?.bytes).toBe(600)
    expect(getProductImages.output.parse(result)).toEqual(result)
  })

  it('says not-loaded for a picture the page could not load, and keeps the others', async () => {
    const ctx = new FakeToolContext()
    ctx.evaluator = () => [drawn(), { problem: 'not-loaded' }]
    const result = await run(ctx, { stockcodes: [1, 2] })
    expect(result.images[1]).toEqual({
      stockcode: 2,
      dataUrl: null,
      width: null,
      height: null,
      bytes: null,
      problem: 'not-loaded',
    })
    expect(result.images[0]?.problem).toBeNull()
  })

  it('asks for the size given, and caps the longest side at that size', async () => {
    const ctx = new FakeToolContext()
    ctx.evaluator = () => [drawn(1200, 900)]
    const result = await run(ctx, { stockcodes: [5], size: 'large' })
    expect(ctx.evaluated[0]?.args).toMatchObject({ size: 'large', max: 1200 })
    expect(result.images[0]).toMatchObject({ width: 1200, height: 900, problem: null })
  })

  it('refuses the same stockcode twice, and more large pictures than its limit, before loading any', async () => {
    const ctx = new FakeToolContext()
    ctx.evaluator = () => {
      throw new Error('must not load')
    }
    const twice = await refusal(run(ctx, { stockcodes: [7, 8, 7] }))
    expect(twice.issue).toEqual({ path: ['stockcodes', 2], reason: 'duplicate' })
    const many = await refusal(run(ctx, { stockcodes: [1, 2, 3, 4], size: 'large' }))
    expect(many.issue).toEqual({ path: ['stockcodes'], reason: 'too-many', limit: MAX_IMAGES.large })
    expect(() =>
      getProductImages.input.parse({ stockcodes: Array.from({ length: 31 }, (_, i) => i + 1) }),
    ).toThrow()
    expect(() => getProductImages.input.parse({ stockcodes: [] })).toThrow()
    expect(ctx.evaluated).toEqual([])
  })

  it('treats a page answer of the wrong shape or length as unexpected, not as pictures', async () => {
    for (const answer of [null, 'x', [drawn()], [{ dataUrl: 1 }, drawn()]]) {
      const ctx = new FakeToolContext()
      ctx.evaluator = () => answer
      const error = await refusal(run(ctx, { stockcodes: [1, 2] }))
      expect([error.stage, error.errorClass]).toEqual(['tool-run', 'unexpected-shape'])
    }
  })

  it('keeps the runtime’s own failure, and turns anything else the page throws into unavailable', async () => {
    const guarded = new FakeToolContext()
    guarded.evaluator = () => {
      throw new ValetError('egress', 'page-policy')
    }
    expect((await refusal(run(guarded, { stockcodes: [1] }))).errorClass).toBe('page-policy')
    const broken = new FakeToolContext()
    broken.evaluator = () => {
      throw new Error('Execution context was destroyed')
    }
    const error = await refusal(run(broken, { stockcodes: [1] }))
    expect([error.stage, error.errorClass]).toEqual(['tool-run', 'unavailable'])
  })

  it('sends nothing once the call is cancelled', async () => {
    const ctx = new FakeToolContext()
    ctx.evaluator = () => [drawn()]
    ctx.controller.abort()
    expect((await refusal(run(ctx, { stockcodes: [1] }))).errorClass).toBe('aborted')
    expect(ctx.evaluated).toEqual([])
  })
})

describe('the page’s picture, as the adapter checks it', () => {
  it('passes only a JPEG data: URL within the size asked', () => {
    expect(toImage(1, drawn(), 'small').problem).toBeNull()
    const refused = [
      drawn(121, 120),
      drawn(120, 121),
      drawn(120, 120, jpegDataUrl().replace('image/jpeg', 'image/png')),
      drawn(120, 120, 'data:image/jpeg;base64,not base64!'),
      drawn(120, 120, `data:image/jpeg;base64,${Buffer.from('<svg onload=alert(1)>').toString('base64')}`),
      drawn(120, 120, 'https://cdn0.woolworths.media/content/wowproductimages/small/000001.jpg'),
      drawn(120, 120, `${jpegDataUrl()}#more`),
      drawn(120, 120, jpegDataUrl(100_000)),
    ]
    for (const answer of refused) {
      expect(toImage(1, answer, 'small')).toMatchObject({ dataUrl: null, problem: 'not-loaded' })
    }
    expect(toImage(1, undefined, 'small').problem).toBe('not-loaded')
  })

  it('counts the JPEG’s own bytes, whatever its padding', () => {
    for (const length of [600, 601, 602]) {
      expect(toImage(1, drawn(120, 120, jpegDataUrl(length)), 'small').bytes).toBe(length)
    }
  })

  it('names images by the stockcode padded to six digits, as the site does', () => {
    expect(imageName(88436)).toBe('088436.jpg')
    expect(imageName(248608)).toBe('248608.jpg')
    expect(imageName(1234567)).toBe('1234567.jpg')
  })
})

describe('the picture tool’s declaration', () => {
  it('is a read that needs no new request: the image host was already on the egress list', () => {
    const manifest = createManifest()
    const declared = manifest.tools.find((t) => t.name === 'get_product_images')
    expect(declared?.sideEffect).toBe('read')
    expect(manifest.egress).toContain('cdn0.woolworths.media')
    expect(manifest.requests.some((r) => r.path.includes('wowproductimages'))).toBe(false)
    expect(IMAGE_PIXELS).toEqual({ small: 120, medium: 260, large: 1200 })
  })
})
