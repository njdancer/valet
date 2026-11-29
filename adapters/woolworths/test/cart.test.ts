import { issueFromZod, NeedsUserError, ValetError } from '@valet/core'
import { runInToolContext } from '@valet/runtime/in-context'
import { buildToolScript } from '@valet/runtime/tool-script'
import { describe, expect, it } from 'vitest'
import { addToCart, getCart, NOTICES, removeFromCart, setCartQuantity, updateCart } from '../src/cart'
import { catalogueTile, DELI_HAM, FAKE_ORIGIN, FakeToolContext, json, loadFixture } from './fake-context'

const TROLLEY = '/apis/ui/Trolley'
const UPDATE = '/api/v3/ui/trolley/update'
/** The catalogue lookup for one product, as the request log shows it. */
const lookup = (...stockcodes: number[]) => `GET /apis/ui/products/${stockcodes.join(',')}`
/** A line of the fixtures sold by the item, as the cart answers it. */
const each = { soldBy: 'each', grams: null }

describe('get_cart', () => {
  it('ensures the login before reading the trolley', async () => {
    const ctx = new FakeToolContext().on('GET', TROLLEY, json(loadFixture('trolley-two-items.json')))
    await getCart.run(ctx, {})
    expect(ctx.events).toEqual(['ensure', 'GET /apis/ui/Trolley'])
  })

  it('always asks the site, never the runtime’s read cache: it is the tool a cart is checked with', async () => {
    const ctx = new FakeToolContext().on('GET', TROLLEY, json(loadFixture('trolley-two-items.json')))
    await getCart.run(ctx, {})
    expect(ctx.fetches.map((f) => f.reload)).toEqual([true])
  })

  it('maps items, line totals and totals', async () => {
    const ctx = new FakeToolContext().on('GET', TROLLEY, json(loadFixture('trolley-two-items.json')))
    const cart = await getCart.run(ctx, {})
    expect(cart).toEqual({
      items: [
        {
          stockcode: 88436,
          name: 'Dairy Farmers Full Cream Milk 2L',
          quantity: 2,
          ...each,
          price: 4.2,
          lineTotal: 8.4,
          available: true,
        },
        {
          stockcode: 888137,
          name: 'Woolworths Full Cream Milk 2L',
          quantity: 1,
          ...each,
          price: 3.4,
          lineTotal: 3.4,
          available: true,
        },
      ],
      unavailable: [],
      subtotal: 11.8,
      savings: 1,
      itemCount: 2,
      totalQuantity: 3,
      notices: [],
      cartUrl: `${FAKE_ORIGIN}/shop/cart`,
    })
    expect(getCart.output.parse(cart)).toEqual(cart)
  })

  it('maps the captured empty trolley, with the site notice', async () => {
    const ctx = new FakeToolContext().on('GET', TROLLEY, json(loadFixture('trolley-empty.json')))
    const cart = await getCart.run(ctx, {})
    expect(cart).toEqual({
      items: [],
      unavailable: [],
      subtotal: 0,
      savings: 0,
      itemCount: 0,
      totalQuantity: 0,
      notices: ['Pick up has a $50 minimum spend. Add $50.00 of Woolworths items to continue.'],
      cartUrl: `${FAKE_ORIGIN}/shop/cart`,
    })
  })

  it('gives no cart link when the tool page is not an https page', async () => {
    const ctx = new FakeToolContext().on('GET', TROLLEY, json(loadFixture('trolley-empty.json')))
    Object.assign(ctx.page, { currentUrl: () => 'about:blank' })
    expect((await getCart.run(ctx, {})).cartUrl).toBeNull()
  })

  it('lists unavailable items separately', async () => {
    const body = loadFixture('trolley-two-items.json')
    body.UnavailableItems = [body.AvailableItems.pop()]
    const ctx = new FakeToolContext().on('GET', TROLLEY, json(body))
    const cart = await getCart.run(ctx, {})
    expect(cart.items.map((i) => i.stockcode)).toEqual([88436])
    expect(cart.unavailable).toEqual([
      {
        stockcode: 888137,
        name: 'Woolworths Full Cream Milk 2L',
        quantity: 1,
        ...each,
        price: 3.4,
        lineTotal: 3.4,
        available: false,
        reason: 'unavailable',
      },
    ])
    expect(cart.notices).toEqual([])
  })

  it('lists an item from each set-aside bucket with its reason, instead of dropping it', async () => {
    const buckets = [
      ['ExceededAtpLimitItems', 'over-stock-limit'],
      ['ConflictedItems', 'conflicted'],
      ['RestrictedItems', 'restricted'],
      ['RestrictedByCrowdDeliveryItems', 'restricted-crowd-delivery'],
      ['RestrictedByDeliPlattersItems', 'restricted-deli-platters'],
      ['RestrictedByDeliveryMethodItems', 'restricted-delivery-method'],
      ['RestrictedByIdVerificationItems', 'needs-id-verification'],
      ['RestrictedBySellerDeliverabilityItems', 'restricted-seller-delivery'],
    ]
    for (const [bucket, reason] of buckets) {
      const body = loadFixture('trolley-two-items.json')
      body[bucket as string] = [body.AvailableItems.pop()]
      const ctx = new FakeToolContext().on('GET', TROLLEY, json(body))
      const cart = await getCart.run(ctx, {})
      expect(cart.items.map((i) => i.stockcode)).toEqual([88436])
      expect(cart.unavailable).toEqual([expect.objectContaining({ stockcode: 888137, quantity: 1, reason })])
      expect(cart.notices).toEqual([])
      expect(getCart.output.parse(cart)).toEqual(cart)
    }
  })

  it('lists the items of a supply-limit group', async () => {
    const body = loadFixture('trolley-two-items.json')
    body.ExceededSupplyLimitGroups = [{ Items: [body.AvailableItems.pop()] }]
    const ctx = new FakeToolContext().on('GET', TROLLEY, json(body))
    const cart = await getCart.run(ctx, {})
    expect(cart.unavailable).toEqual([
      expect.objectContaining({ stockcode: 888137, reason: 'over-supply-limit' }),
    ])
    expect(cart.notices).toEqual([])
  })

  it('says so when an item is in a shape it cannot read, without echoing the item', async () => {
    const body = loadFixture('trolley-two-items.json')
    body.AvailableItems.pop()
    body.ConflictedItems = [{ Stockcode: 'canary-5e1d', Name: 'canary-5e1d' }]
    const ctx = new FakeToolContext().on('GET', TROLLEY, json(body))
    const cart = await getCart.run(ctx, {})
    expect(cart.items.map((i) => i.stockcode)).toEqual([88436])
    expect(cart.unavailable).toEqual([])
    expect(cart.notices).toEqual([NOTICES.incomplete])
    expect(JSON.stringify(cart)).not.toContain('canary-5e1d')
  })

  it('says so for a supply-limit group in a shape it cannot read', async () => {
    const body = loadFixture('trolley-two-items.json')
    body.ExceededSupplyLimitGroups = [{ Products: [body.AvailableItems.pop()] }]
    const ctx = new FakeToolContext().on('GET', TROLLEY, json(body))
    expect((await getCart.run(ctx, {})).notices).toEqual([NOTICES.incomplete])
  })

  it('says so for a bundle, whose shape is unknown', async () => {
    const body = loadFixture('trolley-two-items.json')
    body.BundleItems = [{ BundleId: 1 }]
    const ctx = new FakeToolContext().on('GET', TROLLEY, json(body))
    expect((await getCart.run(ctx, {})).notices).toEqual([NOTICES.incomplete])
  })

  it("says so when the lines it read don't add up to the site's own count", async () => {
    const body = loadFixture('trolley-two-items.json')
    body.TrolleyItemCount = 3
    const ctx = new FakeToolContext().on('GET', TROLLEY, json(body))
    const cart = await getCart.run(ctx, {})
    expect(cart.itemCount).toBe(3)
    expect(cart.notices).toEqual([NOTICES.incomplete])
  })

  it('says so when one product sits in two buckets', async () => {
    const body = loadFixture('trolley-two-items.json')
    body.RestrictedItems = [body.AvailableItems[0]]
    const ctx = new FakeToolContext().on('GET', TROLLEY, json(body))
    expect((await getCart.run(ctx, {})).notices).toEqual([NOTICES.incomplete])
  })

  it('gives no line total for an item with no price', async () => {
    const body = loadFixture('trolley-two-items.json')
    body.AvailableItems[0].UnitSalePrice = null
    delete body.AvailableItems[0].SalePrice
    const ctx = new FakeToolContext().on('GET', TROLLEY, json(body))
    const cart = await getCart.run(ctx, {})
    expect(cart.items[0]).toMatchObject({ price: null, lineTotal: null })
  })

  it("takes a line's prices from UnitSalePrice and SalePrice, as the live site sends them", async () => {
    const body = loadFixture('trolley-two-items.json')
    body.AvailableItems[0].UnitSalePrice = 2
    body.AvailableItems[0].SalePrice = 3.5
    const ctx = new FakeToolContext().on('GET', TROLLEY, json(body))
    const cart = await getCart.run(ctx, {})
    // The site's own line total wins, even when it isn't price times quantity (a multi-buy, say).
    expect(cart.items[0]).toMatchObject({ price: 2, lineTotal: 3.5 })
  })

  it('rounds line totals to cents when the site sends no line total', async () => {
    const body = loadFixture('trolley-two-items.json')
    body.AvailableItems[0].UnitSalePrice = 1.1
    delete body.AvailableItems[0].SalePrice
    body.AvailableItems[0].QuantityInTrolley = 3
    const ctx = new FakeToolContext().on('GET', TROLLEY, json(body))
    const cart = await getCart.run(ctx, {})
    expect(cart.items[0]?.lineTotal).toBe(3.3)
  })

  it('treats an item with no quantity as zero', async () => {
    const body = loadFixture('trolley-two-items.json')
    delete body.AvailableItems[0].QuantityInTrolley
    delete body.AvailableItems[0].SalePrice
    const ctx = new FakeToolContext().on('GET', TROLLEY, json(body))
    const cart = await getCart.run(ctx, {})
    expect(cart.items[0]).toMatchObject({ quantity: 0, lineTotal: 0 })
  })

  it('skips blank notices and tolerates a missing Errors list', async () => {
    const withBlank = loadFixture('trolley-empty.json')
    withBlank.Errors = [
      { Type: 'X', Message: '  ' },
      { Type: 'Y', Message: null },
    ]
    const noErrors = loadFixture('trolley-empty.json')
    delete noErrors.Errors
    const first = new FakeToolContext().on('GET', TROLLEY, json(withBlank))
    const second = new FakeToolContext().on('GET', TROLLEY, json(noErrors))
    expect((await getCart.run(first, {})).notices).toEqual([])
    expect((await getCart.run(second, {})).notices).toEqual([])
  })

  it('reports a trolley in an unexpected shape as site-changed, not as bad input', async () => {
    const body = loadFixture('trolley-empty.json')
    delete body.Totals
    const ctx = new FakeToolContext().on('GET', TROLLEY, json(body))
    const error = await getCart.run(ctx, {}).catch((e: unknown) => e)
    expect(error).toEqual(new ValetError('tool-run', 'site-changed'))
  })

  it('logs in once more after a 401 partway through, and reads the trolley again', async () => {
    let calls = 0
    const ctx = new FakeToolContext().on('GET', TROLLEY, () => {
      calls += 1
      return calls === 1 ? json({}, 401) : json(loadFixture('trolley-two-items.json'))
    })
    const cart = await getCart.run(ctx, {})
    expect(cart.itemCount).toBe(2)
    expect(ctx.events).toEqual(['ensure', 'GET /apis/ui/Trolley', 'ensure', 'GET /apis/ui/Trolley'])
  })

  it('reports a second 401 as not-logged-in, without trying a third time', async () => {
    const ctx = new FakeToolContext().on('GET', TROLLEY, json({}, 401))
    const error = await getCart.run(ctx, {}).catch((e: unknown) => e)
    expect(error).toEqual(new ValetError('tool-run', 'not-logged-in'))
    expect(ctx.events).toEqual(['ensure', 'GET /apis/ui/Trolley', 'ensure', 'GET /apis/ui/Trolley'])
  })

  it('ends as needsUser when logging in again after a 401 needs the person', async () => {
    const ctx = new FakeToolContext().on('GET', TROLLEY, () => {
      ctx.ensureResult = { status: 'needsUser', reason: 'otp-required' }
      return json({}, 401)
    })
    const error = await getCart.run(ctx, {}).catch((e: unknown) => e)
    expect(error).toEqual(new NeedsUserError('otp-required'))
    expect(ctx.events).toEqual(['ensure', 'GET /apis/ui/Trolley', 'ensure'])
  })

  it('does not log in again for anything but a 401', async () => {
    const ctx = new FakeToolContext().on('GET', TROLLEY, json({}, 403))
    const error = await getCart.run(ctx, {}).catch((e: unknown) => e)
    expect(error).toEqual(new ValetError('tool-run', 'blocked-by-site'))
    expect(ctx.events).toEqual(['ensure', 'GET /apis/ui/Trolley'])
  })
})

describe('add_to_cart', () => {
  it('adds to the quantity already in the cart, because the update sets absolute quantities', async () => {
    const reply = loadFixture('trolley-two-items.json')
    reply.AvailableItems[0].QuantityInTrolley = 5
    const ctx = new FakeToolContext()
      .on('GET', TROLLEY, json(loadFixture('trolley-two-items.json')))
      .on('POST', UPDATE, json(reply))
    const result = await addToCart.run(ctx, addToCart.input.parse({ stockcode: 88436, quantity: 3 }))
    expect(ctx.fetches.at(-1)?.json).toEqual({ items: [{ stockcode: 88436, quantity: 5 }] })
    expect(result).toMatchObject({
      stockcode: 88436,
      previousQuantity: 2,
      requestedQuantity: 5,
      quantity: 5,
      confirmed: true,
      notices: [],
    })
    expect(addToCart.output.parse(result)).toEqual(result)
  })

  it('starts from zero for a product not in the cart, and reports an unconfirmed write as such', async () => {
    const ctx = new FakeToolContext()
      .on('GET', TROLLEY, json(loadFixture('trolley-empty.json')))
      .on('POST', UPDATE, json({}))
    const result = await addToCart.run(ctx, addToCart.input.parse({ stockcode: 64746 }))
    expect(ctx.fetches.at(-1)?.json).toEqual({ items: [{ stockcode: 64746, quantity: 1 }] })
    expect(result).toEqual({
      stockcode: 64746,
      soldBy: 'each',
      previousQuantity: 0,
      requestedQuantity: 1,
      requestedGrams: null,
      quantity: null,
      grams: null,
      confirmed: false,
      cart: null,
      notices: [NOTICES.unconfirmed],
    })
  })

  it('counts a quantity held in the unavailable list', async () => {
    const body = loadFixture('trolley-two-items.json')
    body.UnavailableItems = [body.AvailableItems.pop()]
    const ctx = new FakeToolContext().on('GET', TROLLEY, json(body)).on('POST', UPDATE, json({}))
    const result = await addToCart.run(ctx, addToCart.input.parse({ stockcode: 888137, quantity: 2 }))
    expect(result).toMatchObject({ previousQuantity: 1, requestedQuantity: 3 })
  })

  it('counts a quantity held in a supply-limit group, so the write does not shrink the line', async () => {
    const body = loadFixture('trolley-two-items.json')
    const tile = body.AvailableItems.pop()
    tile.QuantityInTrolley = 4
    body.ExceededSupplyLimitGroups = [{ Items: [tile] }]
    const ctx = new FakeToolContext().on('GET', TROLLEY, json(body)).on('POST', UPDATE, json({}))
    await addToCart.run(ctx, addToCart.input.parse({ stockcode: 888137, quantity: 1 }))
    expect(ctx.fetches.at(-1)?.json).toEqual({ items: [{ stockcode: 888137, quantity: 5 }] })
  })

  it('makes no write when the trolley has a line it cannot read, which the write could shrink', async () => {
    const unreadable = loadFixture('trolley-two-items.json')
    unreadable.AvailableItems.pop()
    unreadable.ExceededAtpLimitItems = [{ Stockcode: 888137, QuantityInTrolley: 'four' }]
    const bundle = loadFixture('trolley-two-items.json')
    bundle.BundleItems = [{ Stockcode: 888137 }]
    const miscounted = loadFixture('trolley-two-items.json')
    miscounted.TrolleyItemCount = 3
    const duplicated = loadFixture('trolley-two-items.json')
    duplicated.ConflictedItems = [duplicated.AvailableItems[1]]

    for (const trolley of [unreadable, bundle, miscounted, duplicated]) {
      const ctx = new FakeToolContext().on('GET', TROLLEY, json(trolley)).on('POST', UPDATE, json({}))
      const error = await addToCart
        .run(ctx, addToCart.input.parse({ stockcode: 888137, quantity: 1 }))
        .catch((e: unknown) => e)
      expect(error).toEqual(new ValetError('tool-run', 'site-changed'))
      expect(ctx.events).toEqual(['ensure', 'GET /apis/ui/Trolley'])
    }
  })

  it('reports the quantity the site stored when it clamps the line, with a notice', async () => {
    const before = loadFixture('trolley-two-items.json')
    before.AvailableItems[0].QuantityInTrolley = 10
    const reply = loadFixture('trolley-two-items.json')
    reply.AvailableItems[0].QuantityInTrolley = 12
    const ctx = new FakeToolContext().on('GET', TROLLEY, json(before)).on('POST', UPDATE, json(reply))
    const result = await addToCart.run(ctx, addToCart.input.parse({ stockcode: 88436, quantity: 10 }))
    expect(ctx.fetches.at(-1)?.json).toEqual({ items: [{ stockcode: 88436, quantity: 20 }] })
    expect(result).toMatchObject({
      previousQuantity: 10,
      requestedQuantity: 20,
      quantity: 12,
      confirmed: true,
      notices: [NOTICES.differs(12, 20)],
    })
    expect(result.notices[0]).toBe(
      'The site stored 12, not the 20 asked for. It may limit how many of this product an order can have, or the cart changed at the same time.',
    )
  })

  it('flags a reply showing more than it asked for, as a parallel add would leave it', async () => {
    const reply = loadFixture('trolley-two-items.json')
    reply.AvailableItems[0].QuantityInTrolley = 4
    const ctx = new FakeToolContext()
      .on('GET', TROLLEY, json(loadFixture('trolley-two-items.json')))
      .on('POST', UPDATE, json(reply))
    const result = await addToCart.run(ctx, addToCart.input.parse({ stockcode: 88436, quantity: 1 }))
    expect(result).toMatchObject({ requestedQuantity: 3, quantity: 4, notices: [NOTICES.differs(4, 3)] })
  })

  it('reports a 200 whose body says the site refused the change as invalid, not success', async () => {
    const ctx = new FakeToolContext()
      .on('GET', TROLLEY, json(loadFixture('trolley-empty.json')))
      .on('POST', UPDATE, json({ Success: false, Errors: [{ Message: 'Item not available canary-0b2e' }] }))
    const error = await addToCart
      .run(ctx, addToCart.input.parse({ stockcode: 88436, quantity: 3 }))
      .catch((e: unknown) => e)
    expect(error).toEqual(new ValetError('tool-run', 'invalid'))
    expect(String(error)).not.toContain('canary-0b2e')
  })

  it('starts from the trolley the runtime has cached, when it is one this adapter can fully read', async () => {
    const cached = { ...json(loadFixture('trolley-two-items.json')), fromCache: true as const }
    const ctx = new FakeToolContext().on('GET', TROLLEY, cached).on('POST', UPDATE, json({}))
    const result = await addToCart.run(ctx, addToCart.input.parse({ stockcode: 888137, quantity: 1 }))
    expect(result.previousQuantity).toBe(1)
    expect(ctx.fetches.map((f) => [f.method, f.reload])).toEqual([
      ['GET', undefined],
      ['POST', undefined],
    ])
  })

  it('asks the site instead when the cached trolley is not a trolley, or has a line it cannot read', async () => {
    const miscounted = loadFixture('trolley-two-items.json')
    miscounted.TrolleyItemCount = 3
    // What the cache holds after a write whose reply wasn't the trolley after all.
    for (const stale of [{ Success: true }, miscounted]) {
      const ctx = new FakeToolContext()
        .on('GET', TROLLEY, (request) =>
          request.reload === true
            ? json(loadFixture('trolley-two-items.json'))
            : { ...json(stale), fromCache: true as const },
        )
        .on('POST', UPDATE, json({}))
      const result = await addToCart.run(ctx, addToCart.input.parse({ stockcode: 888137, quantity: 1 }))
      expect(result.requestedQuantity).toBe(2)
      expect(ctx.fetches.map((f) => [f.method, f.reload])).toEqual([
        ['GET', undefined],
        ['GET', true],
        ['POST', undefined],
      ])
    }
  })

  it('does not ask twice when the site’s own fresh answer is the unreadable one', async () => {
    const ctx = new FakeToolContext().on('GET', TROLLEY, json({ Success: true })).on('POST', UPDATE, json({}))
    const error = await addToCart
      .run(ctx, addToCart.input.parse({ stockcode: 888137, quantity: 1 }))
      .catch((e: unknown) => e)
    expect(error).toEqual(new ValetError('tool-run', 'site-changed'))
    expect(ctx.events).toEqual(['ensure', 'GET /apis/ui/Trolley'])
  })

  it('makes exactly ensure, the trolley read, the catalogue read for a new product, and one write, in that order', async () => {
    const ctx = new FakeToolContext()
      .on('GET', TROLLEY, json(loadFixture('trolley-empty.json')))
      .on('POST', UPDATE, json({}))
    await addToCart.run(ctx, addToCart.input.parse({ stockcode: 64746 }))
    expect(ctx.events).toEqual([
      'ensure',
      'GET /apis/ui/Trolley',
      lookup(64746),
      'POST /api/v3/ui/trolley/update',
    ])
  })

  it('needs no catalogue read for a product already in the cart: the trolley says how it is sold', async () => {
    const ctx = new FakeToolContext()
      .on('GET', TROLLEY, json(loadFixture('trolley-two-items.json')))
      .on('POST', UPDATE, json({}))
    await addToCart.run(ctx, addToCart.input.parse({ stockcode: 88436 }))
    expect(ctx.events).toEqual(['ensure', 'GET /apis/ui/Trolley', 'POST /api/v3/ui/trolley/update'])
  })

  it('after a 401 on the write, logs in again and re-reads before writing, so it never adds twice', async () => {
    let writes = 0
    const after = loadFixture('trolley-two-items.json')
    after.AvailableItems[0].QuantityInTrolley = 3
    const ctx = new FakeToolContext()
      .on('GET', TROLLEY, json(loadFixture('trolley-two-items.json')))
      .on('POST', UPDATE, () => {
        writes += 1
        return writes === 1 ? json({}, 401) : json(after)
      })
    const result = await addToCart.run(ctx, addToCart.input.parse({ stockcode: 88436, quantity: 1 }))
    expect(ctx.events).toEqual([
      'ensure',
      'GET /apis/ui/Trolley',
      'POST /api/v3/ui/trolley/update',
      'ensure',
      'GET /apis/ui/Trolley',
      'POST /api/v3/ui/trolley/update',
    ])
    expect(ctx.fetches.filter((f) => f.method === 'POST').map((f) => f.json)).toEqual([
      { items: [{ stockcode: 88436, quantity: 3 }] },
      { items: [{ stockcode: 88436, quantity: 3 }] },
    ])
    expect(result).toMatchObject({ previousQuantity: 2, requestedQuantity: 3, quantity: 3, confirmed: true })
  })

  it('returns the updated cart when the site sends it back', async () => {
    const ctx = new FakeToolContext()
      .on('GET', TROLLEY, json(loadFixture('trolley-empty.json')))
      .on('POST', UPDATE, json(loadFixture('trolley-two-items.json')))
    const result = await addToCart.run(ctx, addToCart.input.parse({ stockcode: 88436, quantity: 2 }))
    expect(result.cart?.items.map((i) => [i.stockcode, i.quantity])).toEqual([
      [88436, 2],
      [888137, 1],
    ])
    expect(result).toMatchObject({ quantity: 2, confirmed: true, notices: [] })
    expect(addToCart.output.parse(result)).toEqual(result)
  })

  it('refuses to push a line over 20 and makes no write (D54)', async () => {
    const body = loadFixture('trolley-two-items.json')
    body.AvailableItems[0].QuantityInTrolley = 15
    const ctx = new FakeToolContext().on('GET', TROLLEY, json(body)).on('POST', UPDATE, json({}))
    const error = await addToCart
      .run(ctx, addToCart.input.parse({ stockcode: 88436, quantity: 6 }))
      .catch((e: unknown) => e)
    // Says why, so the agent can add fewer: the line would pass the cap with what is already there.
    expect(error).toBeInstanceOf(ValetError)
    expect(error).toMatchObject({
      stage: 'tool-input',
      errorClass: 'invalid',
      issue: { path: ['quantity'], reason: 'over-total', limit: 20 },
    })
    expect(ctx.events).toEqual(['ensure', 'GET /apis/ui/Trolley'])
  })

  it('tells a stockcode the site refuses from a site that is down', async () => {
    const ctx = new FakeToolContext()
      .on('GET', TROLLEY, json(loadFixture('trolley-empty.json')))
      .on('POST', UPDATE, json({ Message: 'The request is invalid.' }, 400))
    const error = await addToCart
      .run(ctx, addToCart.input.parse({ stockcode: 123456789 }))
      .catch((e: unknown) => e)
    expect(error).toMatchObject({
      stage: 'tool-input',
      errorClass: 'invalid',
      issue: { path: ['stockcode'], reason: 'not-accepted' },
    })
    // Not the site's text, and the write was tried once.
    expect(JSON.stringify(error)).not.toContain('The request is invalid')
    expect(ctx.events.filter((e) => e.startsWith('POST'))).toHaveLength(1)
    // Any other refusal is still the site being unavailable.
    const down = new FakeToolContext()
      .on('GET', TROLLEY, json(loadFixture('trolley-empty.json')))
      .on('POST', UPDATE, json({ Message: 'Busy' }, 503))
    await expect(addToCart.run(down, addToCart.input.parse({ stockcode: 64746 }))).rejects.toEqual(
      new ValetError('tool-run', 'unavailable'),
    )
  })

  it('says so when the product lands in the cart set aside, as out of stock', async () => {
    const reply = loadFixture('trolley-two-items.json')
    const [line] = reply.AvailableItems.splice(1, 1)
    line.IsAvailable = false
    line.QuantityInTrolley = 1
    reply.UnavailableItems = [line]
    const ctx = new FakeToolContext()
      .on('GET', TROLLEY, json(loadFixture('trolley-empty.json')))
      .on('POST', UPDATE, json(reply))
    const result = await addToCart.run(ctx, addToCart.input.parse({ stockcode: line.Stockcode }))
    expect(result).toMatchObject({ quantity: 1, confirmed: true, notices: [NOTICES.setAside('unavailable')] })
    expect(NOTICES.setAside('unavailable')).toContain('not in the subtotal')
  })

  it('makes no write when cancelled after reading the cart', async () => {
    const ctx = new FakeToolContext()
    ctx
      .on('GET', TROLLEY, () => {
        ctx.controller.abort()
        return json(loadFixture('trolley-empty.json'))
      })
      .on('POST', UPDATE, json({}))
    const error = await addToCart
      .run(ctx, addToCart.input.parse({ stockcode: 64746 }))
      .catch((e: unknown) => e)
    expect(error).toEqual(new ValetError('tool-run', 'aborted'))
    expect(ctx.events).toEqual(['ensure', 'GET /apis/ui/Trolley'])
  })

  it('makes no write when the read is blocked by the site', async () => {
    const ctx = new FakeToolContext()
      .on('GET', TROLLEY, { status: 403, contentType: 'text/html', body: 'Access Denied' })
      .on('POST', UPDATE, json({}))
    const error = await addToCart
      .run(ctx, addToCart.input.parse({ stockcode: 64746 }))
      .catch((e: unknown) => e)
    expect(error).toEqual(new ValetError('tool-run', 'blocked-by-site'))
    expect(ctx.fetches.map((f) => f.method)).toEqual(['GET'])
  })

  it('makes no write when the read comes back as an HTML page with a 200', async () => {
    const ctx = new FakeToolContext()
      .on('GET', TROLLEY, {
        status: 200,
        contentType: 'text/html; charset=utf-8',
        body: '<html>Sign in</html>',
      })
      .on('POST', UPDATE, json({}))
    const error = await addToCart
      .run(ctx, addToCart.input.parse({ stockcode: 64746 }))
      .catch((e: unknown) => e)
    expect(error).toEqual(new ValetError('tool-run', 'blocked-by-site'))
    expect(ctx.fetches.map((f) => f.method)).toEqual(['GET'])
  })

  it('bounds the quantity to 1..20 whole units', () => {
    const parse = (input: unknown) => addToCart.input.safeParse(input)
    expect(parse({ stockcode: 1, quantity: 20 }).success).toBe(true)
    expect(parse({ stockcode: 1, quantity: 21 }).success).toBe(false)
    expect(parse({ stockcode: 1, quantity: 0 }).success).toBe(false)
    expect(parse({ stockcode: 1, quantity: -3 }).success).toBe(false)
    expect(parse({ stockcode: 1, quantity: 1.5 }).success).toBe(false)
    expect(parse({ stockcode: '1' }).success).toBe(false)
  })
})

describe('set_cart_quantity', () => {
  async function set(ctx: FakeToolContext, stockcode: number, quantity: number) {
    return setCartQuantity.run(ctx, setCartQuantity.input.parse({ stockcode, quantity }))
  }

  it('sets the absolute quantity with one write and no read, confirmed by the reply', async () => {
    const ctx = new FakeToolContext().on('POST', UPDATE, json(loadFixture('trolley-two-items.json')))
    const result = await set(ctx, 88436, 2)
    expect(ctx.events).toEqual(['ensure', lookup(88436), 'POST /api/v3/ui/trolley/update'])
    expect(ctx.fetches.at(-1)?.json).toEqual({ items: [{ stockcode: 88436, quantity: 2 }] })
    expect(result).toMatchObject({ requestedQuantity: 2, quantity: 2, confirmed: true, notices: [] })
    expect(result.cart?.subtotal).toBe(11.8)
    expect(setCartQuantity.output.parse(result)).toEqual(result)
  })

  describe("the live site's reply: the changed lines, not the trolley", () => {
    // As captured signed in on 2026-11-27, keys only; the values here are made up.
    function line(stockcode: number, quantityInTrolley: number, isAvailable = true) {
      return {
        DisplayName: 'Salt 500g',
        IsAvailable: isAvailable,
        ListPrice: 2 * quantityInTrolley,
        MatchedPromotions: [],
        MissedPromotions: [],
        PriceLevel: null,
        ProfileId: null,
        Quantity: quantityInTrolley,
        QuantityInTrolley: quantityInTrolley,
        SalePrice: 2 * quantityInTrolley,
        Stockcode: stockcode,
        UnitSalePrice: 2,
        WasPrice: null,
      }
    }
    function reply(updatedItems: unknown[]) {
      return {
        Message: null,
        UpdatedItems: updatedItems,
        DeliveryFee: { Total: 0 },
        PotentialOrderPromotions: [],
        Totals: { SubTotal: 4, Total: 4, TotalSavings: 0 },
        TotalTrolleyItemQuantity: 2,
        TrolleyItemCount: 1,
      }
    }

    it('confirms the quantity the reply shows for the line', async () => {
      const ctx = new FakeToolContext().on('POST', UPDATE, json(reply([line(37687, 2)])))
      const result = await set(ctx, 37687, 2)
      expect(result).toEqual({
        stockcode: 37687,
        soldBy: 'each',
        requestedQuantity: 2,
        requestedGrams: null,
        quantity: 2,
        grams: null,
        confirmed: true,
        cart: null,
        notices: [],
      })
      expect(setCartQuantity.output.parse(result)).toEqual(result)
    })

    it('confirms a removal: a line set to 0 is left out of the reply', async () => {
      const ctx = new FakeToolContext().on('POST', UPDATE, json(reply([])))
      expect(await set(ctx, 37687, 0)).toMatchObject({ quantity: 0, confirmed: true, notices: [] })
    })

    it('leaves a line asked for more than 0 that the reply leaves out unconfirmed', async () => {
      const ctx = new FakeToolContext().on('POST', UPDATE, json(reply([line(99999, 1)])))
      expect(await set(ctx, 37687, 2)).toMatchObject({
        quantity: null,
        confirmed: false,
        notices: [NOTICES.lineUnreadable],
      })
    })

    it('leaves a line the reply shows twice unconfirmed', async () => {
      const ctx = new FakeToolContext().on('POST', UPDATE, json(reply([line(37687, 2), line(37687, 3)])))
      expect(await set(ctx, 37687, 2)).toMatchObject({ quantity: null, confirmed: false })
    })

    it('says when the site stored less than asked, and when it set the product aside', async () => {
      const ctx = new FakeToolContext().on('POST', UPDATE, json(reply([line(37687, 1, false)])))
      expect(await set(ctx, 37687, 2)).toMatchObject({
        quantity: 1,
        confirmed: true,
        notices: [NOTICES.differs(1, 2), NOTICES.setAside('unavailable')],
      })
    })

    it('confirms every line of a batch', async () => {
      const ctx = new FakeToolContext().on('POST', UPDATE, json(reply([line(37687, 2)])))
      const result = await updateCart.run(
        ctx,
        updateCart.input.parse({
          items: [
            { stockcode: 37687, quantity: 2, mode: 'set' },
            { stockcode: 88436, quantity: 0, mode: 'set' },
          ],
        }),
      )
      expect(result.items.map(({ quantity, confirmed }) => ({ quantity, confirmed }))).toEqual([
        { quantity: 2, confirmed: true },
        { quantity: 0, confirmed: true },
      ])
      expect(result.cart).toBeNull()
    })
  })

  it('reports a reply that is not a trolley as unconfirmed, not as the quantity asked for', async () => {
    const ctx = new FakeToolContext().on('POST', UPDATE, json({ Success: true }))
    expect(await set(ctx, 88436, 2)).toEqual({
      stockcode: 88436,
      soldBy: 'each',
      requestedQuantity: 2,
      requestedGrams: null,
      quantity: null,
      grams: null,
      confirmed: false,
      cart: null,
      notices: [NOTICES.unconfirmed],
    })
  })

  it('reports replies of unknown shape as unconfirmed', async () => {
    for (const body of [null, [], 'ok', 3, { Trolley: {} }]) {
      const ctx = new FakeToolContext().on('POST', UPDATE, json(body))
      expect(await set(ctx, 88436, 2)).toMatchObject({ quantity: null, confirmed: false, cart: null })
    }
  })

  it('reports an error-bodied 200 as invalid, never as success', async () => {
    const trolleyRefused = loadFixture('trolley-two-items.json')
    trolleyRefused.Success = false
    const refusals = [
      { Success: false, Errors: [{ Message: 'Item not available' }] },
      { Success: false },
      { Errors: [{ Message: 'Item not available' }] },
      trolleyRefused,
    ]
    for (const body of refusals) {
      const ctx = new FakeToolContext().on('POST', UPDATE, json(body))
      const error = await set(ctx, 88436, 3).catch((e: unknown) => e)
      expect(error).toEqual(new ValetError('tool-run', 'invalid'))
    }
  })

  it('does not treat a reply with an empty Errors list as a refusal', async () => {
    const ctx = new FakeToolContext().on('POST', UPDATE, json({ Success: true, Errors: [] }))
    expect(await set(ctx, 88436, 2)).toMatchObject({ confirmed: false })
  })

  it('reports the clamped quantity the site stored, not the one asked for', async () => {
    const reply = loadFixture('trolley-two-items.json')
    reply.AvailableItems[0].QuantityInTrolley = 12
    const ctx = new FakeToolContext().on('POST', UPDATE, json(reply))
    expect(await set(ctx, 88436, 20)).toMatchObject({
      requestedQuantity: 20,
      quantity: 12,
      confirmed: true,
      notices: [NOTICES.differs(12, 20)],
    })
  })

  it('reports zero when a complete reply no longer has the line', async () => {
    const reply = loadFixture('trolley-two-items.json')
    reply.AvailableItems.shift()
    reply.TrolleyItemCount = 1
    const ctx = new FakeToolContext().on('POST', UPDATE, json(reply))
    expect(await set(ctx, 88436, 3)).toMatchObject({
      quantity: 0,
      confirmed: true,
      notices: [NOTICES.differs(0, 3)],
    })
  })

  it('reports unconfirmed when the line may be hidden in a part of the reply it cannot read', async () => {
    const reply = loadFixture('trolley-two-items.json')
    reply.AvailableItems.shift()
    reply.ExceededAtpLimitItems = [{ Stockcode: 'unknown' }]
    const ctx = new FakeToolContext().on('POST', UPDATE, json(reply))
    const result = await set(ctx, 88436, 3)
    expect(result).toMatchObject({ quantity: null, confirmed: false, notices: [NOTICES.lineUnreadable] })
    expect(result.cart?.notices).toEqual([NOTICES.incomplete])
  })

  it('reports a blocked write as blocked-by-site', async () => {
    const ctx = new FakeToolContext().on('POST', UPDATE, json({}, 403))
    const error = await set(ctx, 88436, 2).catch((e: unknown) => e)
    expect(error).toEqual(new ValetError('tool-run', 'blocked-by-site'))
  })

  it('bounds the quantity to 0..20 whole units', () => {
    const parse = (input: unknown) => setCartQuantity.input.safeParse(input)
    expect(parse({ stockcode: 1, quantity: 0 }).success).toBe(true)
    expect(parse({ stockcode: 1, quantity: 20 }).success).toBe(true)
    expect(parse({ stockcode: 1, quantity: 21 }).success).toBe(false)
    expect(parse({ stockcode: 1, quantity: -1 }).success).toBe(false)
    expect(parse({ stockcode: 1, quantity: 2.5 }).success).toBe(false)
    expect(parse({ stockcode: 1 }).success).toBe(false)
  })
})

describe('remove_from_cart', () => {
  /** A context whose trolley read finds `before`. */
  function withTrolley(before = loadFixture('trolley-two-items.json')) {
    return new FakeToolContext().on('GET', TROLLEY, json(before))
  }

  it('reads the cart, sets the quantity to zero with one write, and confirms it from the reply', async () => {
    const ctx = withTrolley().on('POST', UPDATE, json(loadFixture('trolley-empty.json')))
    const result = await removeFromCart.run(ctx, removeFromCart.input.parse({ stockcode: 88436 }))
    expect(ctx.events).toEqual(['ensure', 'GET /apis/ui/Trolley', 'POST /api/v3/ui/trolley/update'])
    expect(ctx.fetches.at(-1)?.json).toEqual({ items: [{ stockcode: 88436, quantity: 0 }] })
    expect(result).toMatchObject({
      stockcode: 88436,
      wasInCart: true,
      removed: true,
      quantity: 0,
      confirmed: true,
      cart: { items: [] },
      notices: [],
    })
    expect(removeFromCart.output.parse(result)).toEqual(result)
  })

  it('says a product that was never in the cart was not removed', async () => {
    const ctx = withTrolley(loadFixture('trolley-empty.json')).on(
      'POST',
      UPDATE,
      json(loadFixture('trolley-empty.json')),
    )
    const result = await removeFromCart.run(ctx, removeFromCart.input.parse({ stockcode: 999999 }))
    expect(result).toMatchObject({
      wasInCart: false,
      removed: false,
      quantity: 0,
      confirmed: true,
      notices: [NOTICES.notInCart],
    })
  })

  it('reports wasInCart: null when the cart has a line it cannot read', async () => {
    const before = loadFixture('trolley-two-items.json')
    before.BundleItems = [{ Stockcode: 1 }]
    const ctx = withTrolley(before).on('POST', UPDATE, json(loadFixture('trolley-empty.json')))
    const result = await removeFromCart.run(ctx, removeFromCart.input.parse({ stockcode: 999999 }))
    expect(result).toMatchObject({ wasInCart: null, removed: null, quantity: 0, confirmed: true })
  })

  it('reports removed: false when the reply still has the line', async () => {
    const ctx = withTrolley().on('POST', UPDATE, json(loadFixture('trolley-two-items.json')))
    const result = await removeFromCart.run(ctx, removeFromCart.input.parse({ stockcode: 88436 }))
    expect(result).toMatchObject({ removed: false, quantity: 2, notices: [NOTICES.differs(2, 0)] })
  })

  it('reports removed: null when the reply does not say', async () => {
    const ctx = withTrolley().on('POST', UPDATE, json({ Success: true }))
    const result = await removeFromCart.run(ctx, removeFromCart.input.parse({ stockcode: 88436 }))
    expect(result).toMatchObject({ removed: null, confirmed: false, cart: null })
  })
})

describe('cart tools without a login', () => {
  const cases = [
    { name: 'get_cart', run: (ctx: FakeToolContext) => getCart.run(ctx, {}) },
    {
      name: 'add_to_cart',
      run: (ctx: FakeToolContext) => addToCart.run(ctx, { stockcode: 88436, quantity: 1 }),
    },
    {
      name: 'set_cart_quantity',
      run: (ctx: FakeToolContext) => setCartQuantity.run(ctx, { stockcode: 88436, quantity: 1 }),
    },
    {
      name: 'remove_from_cart',
      run: (ctx: FakeToolContext) => removeFromCart.run(ctx, { stockcode: 88436 }),
    },
  ]

  for (const { name, run } of cases) {
    it(`${name} makes no request to the anonymous trolley when the person must log in`, async () => {
      const ctx = new FakeToolContext()
        .on('GET', TROLLEY, json(loadFixture('trolley-empty.json')))
        .on('POST', UPDATE, json({}))
      ctx.ensureResult = { status: 'needsUser', reason: 'captcha' }
      const error = await run(ctx).catch((e: unknown) => e)
      expect(error).toEqual(new NeedsUserError('captcha'))
      expect(error).toBeInstanceOf(NeedsUserError)
      expect(ctx.fetches).toEqual([])
    })

    it(`${name} makes no request when the login failed`, async () => {
      const ctx = new FakeToolContext()
        .on('GET', TROLLEY, json(loadFixture('trolley-empty.json')))
        .on('POST', UPDATE, json({}))
      ctx.ensureResult = { status: 'failed', stage: 'credential', errorClass: 'locked' }
      const error = await run(ctx).catch((e: unknown) => e)
      expect(error).toEqual(new ValetError('credential', 'locked'))
      expect(ctx.fetches).toEqual([])
    })
  }
})

describe('update_cart', () => {
  it('adds and sets many lines with one trolley read and one update, reporting each line', async () => {
    const reply = loadFixture('trolley-two-items.json')
    reply.AvailableItems[0].QuantityInTrolley = 5
    reply.AvailableItems.pop()
    reply.TrolleyItemCount = 1
    const ctx = new FakeToolContext()
      .on('GET', TROLLEY, json(loadFixture('trolley-two-items.json')))
      .on('POST', UPDATE, json(reply))
    const input = updateCart.input.parse({
      items: [
        { stockcode: 88436, quantity: 3 },
        { stockcode: 888137, quantity: 0, mode: 'set' },
      ],
    })
    const result = await updateCart.run(ctx, input)
    expect(ctx.events).toEqual(['ensure', 'GET /apis/ui/Trolley', 'POST /api/v3/ui/trolley/update'])
    expect(ctx.fetches.at(-1)?.json).toEqual({
      items: [
        { stockcode: 88436, quantity: 5 },
        { stockcode: 888137, quantity: 0 },
      ],
    })
    expect(result.items).toEqual([
      {
        stockcode: 88436,
        mode: 'add',
        soldBy: 'each',
        previousQuantity: 2,
        requestedQuantity: 5,
        requestedGrams: null,
        quantity: 5,
        grams: null,
        confirmed: true,
        notices: [],
      },
      {
        stockcode: 888137,
        mode: 'set',
        soldBy: 'each',
        previousQuantity: null,
        requestedQuantity: 0,
        requestedGrams: null,
        quantity: 0,
        grams: null,
        confirmed: true,
        notices: [],
      },
    ])
    expect(result.cart?.items.map((i) => i.stockcode)).toEqual([88436])
    expect(updateCart.output.parse(result)).toEqual(result)
  })

  it('reads only the catalogue when every line sets, and says which line the site stored differently', async () => {
    const reply = loadFixture('trolley-two-items.json')
    reply.AvailableItems[0].QuantityInTrolley = 12
    const ctx = new FakeToolContext().on('POST', UPDATE, json(reply))
    const result = await updateCart.run(
      ctx,
      updateCart.input.parse({ items: [{ stockcode: 88436, quantity: 20, mode: 'set' }] }),
    )
    expect(ctx.events).toEqual(['ensure', lookup(88436), 'POST /api/v3/ui/trolley/update'])
    expect(result.items[0]).toMatchObject({
      quantity: 12,
      confirmed: true,
      notices: [NOTICES.differs(12, 20)],
    })
  })

  it('reports every line unconfirmed when the reply is not the trolley', async () => {
    const ctx = new FakeToolContext()
      .on('GET', TROLLEY, json(loadFixture('trolley-empty.json')))
      .on('POST', UPDATE, json({}))
    const result = await updateCart.run(
      ctx,
      updateCart.input.parse({ items: [{ stockcode: 64746 }, { stockcode: 88436, quantity: 2 }] }),
    )
    expect(result.items.map((i) => [i.requestedQuantity, i.confirmed])).toEqual([
      [1, false],
      [2, false],
    ])
    expect(result).toMatchObject({ cart: null, notices: [NOTICES.unconfirmed] })
  })

  /** The first issue the tool's own schema finds, as the runtime maps it. */
  function refusal(input: unknown) {
    const parsed = updateCart.input.safeParse(input)
    if (parsed.success) throw new Error('accepted')
    return issueFromZod(parsed.error.issues[0], input)
  }

  it('says which line repeats a product, and which set has no quantity', () => {
    expect(
      refusal({ items: [{ stockcode: 1 }, { stockcode: 2 }, { stockcode: 1, mode: 'set', quantity: 3 }] }),
    ).toEqual({
      path: ['items', 2, 'stockcode'],
      reason: 'duplicate',
    })
    // A set with no quantity used to set 1.
    expect(refusal({ items: [{ stockcode: 88436, mode: 'set' }] })).toEqual({
      path: ['items', 0, 'quantity'],
      reason: 'missing',
    })
    expect(refusal({ items: [{ stockcode: 88436, quantity: 0 }] })).toEqual({
      path: ['items', 0, 'quantity'],
      reason: 'too-small',
      limit: 1,
    })
    // An add with no quantity is still one.
    expect(updateCart.input.parse({ items: [{ stockcode: 88436 }] }).items[0]).toEqual({
      stockcode: 88436,
      mode: 'add',
    })
  })

  it('refuses a product twice, an empty or over-long list, and an add of nothing', () => {
    const line = (stockcode: number) => ({ stockcode })
    expect(() => updateCart.input.parse({ items: [line(1), line(1)] })).toThrow()
    expect(() => updateCart.input.parse({ items: [] })).toThrow()
    expect(() =>
      updateCart.input.parse({ items: Array.from({ length: 31 }, (_, i) => line(i + 1)) }),
    ).toThrow()
    expect(() => updateCart.input.parse({ items: [{ stockcode: 1, quantity: 0 }] })).toThrow()
    expect(updateCart.input.parse({ items: [{ stockcode: 1, quantity: 0, mode: 'set' }] })).toBeTruthy()
  })

  it('writes nothing past the per-line cap, or over a trolley line it cannot read', async () => {
    const full = loadFixture('trolley-two-items.json')
    full.AvailableItems[0].QuantityInTrolley = 19
    const ctx = new FakeToolContext().on('GET', TROLLEY, json(full))
    await expect(
      updateCart.run(ctx, updateCart.input.parse({ items: [{ stockcode: 88436, quantity: 2 }] })),
    ).rejects.toMatchObject({
      stage: 'tool-input',
      errorClass: 'invalid',
      issue: { path: ['items', 0, 'quantity'], reason: 'over-total', limit: 20 },
    })
    const unreadable = loadFixture('trolley-two-items.json')
    unreadable.BundleItems = [{ Stockcode: 1 }]
    const other = new FakeToolContext().on('GET', TROLLEY, json(unreadable))
    await expect(
      updateCart.run(other, updateCart.input.parse({ items: [{ stockcode: 88436 }] })),
    ).rejects.toMatchObject({ errorClass: 'site-changed' })
    expect(ctx.events.concat(other.events).filter((e) => e.startsWith('POST'))).toEqual([])
  })

  it('names the line when the site refuses the only stockcode, and the list when there are several', async () => {
    const refused = json({ Message: 'The request is invalid.' }, 400)
    const one = new FakeToolContext().on('POST', UPDATE, refused)
    await expect(
      updateCart.run(one, updateCart.input.parse({ items: [{ stockcode: 4, quantity: 1, mode: 'set' }] })),
    ).rejects.toMatchObject({ issue: { path: ['items', 0, 'stockcode'], reason: 'not-accepted' } })
    const two = new FakeToolContext().on('POST', UPDATE, refused)
    const both = { items: [4, 5].map((stockcode) => ({ stockcode, quantity: 1, mode: 'set' })) }
    await expect(updateCart.run(two, updateCart.input.parse(both))).rejects.toMatchObject({
      issue: { path: ['items'], reason: 'not-accepted' },
    })
  })
})

// As the app runs it: bundled, in the tool process's context, which has no URL. cartUrl was built
// with `new URL` inside a try, so in the app it was always null and nobody noticed.
describe('get_cart in the tool process', () => {
  it('still links the trolley page', async () => {
    const script = await buildToolScript(new URL('../src/tools.ts', import.meta.url).pathname)
    const ctx = new FakeToolContext().on('GET', TROLLEY, json(loadFixture('trolley-two-items.json')))
    expect(await runInToolContext(script, 'get_cart', {}, ctx)).toMatchObject({
      cartUrl: `${FAKE_ORIGIN}/shop/cart`,
      itemCount: 2,
    })
  })
})

// valet-feedback#38: update_cart with quantity 2 on a deli product sold "per 100g" (129693) stored
// 2 kg, because the site keeps a weighed line in kilograms. Weight is now grams, and only grams.
describe('products sold by weight', () => {
  /** The update reply for the deli ham holding `kilograms`, as the live site answers a write. */
  function hamReply(kilograms: number) {
    return {
      UpdatedItems: [
        {
          Stockcode: DELI_HAM,
          DisplayName: "D'Orsogna Champagne Leg Ham Shaved From The Deli per 100g",
          IsAvailable: true,
          QuantityInTrolley: kilograms,
          Unit: 'KG',
          UnitSalePrice: 24,
          SalePrice: Math.round(24 * kilograms * 100) / 100,
        },
      ],
      Totals: { SubTotal: 24 * kilograms, TotalSavings: 0 },
      TotalTrolleyItemQuantity: kilograms,
      TrolleyItemCount: 1,
    }
  }

  /** A trolley holding the deli ham at `kilograms`, as GET /apis/ui/Trolley sends it. */
  function trolleyWithHam(kilograms: number) {
    const body = loadFixture('trolley-empty.json')
    body.AvailableItems = [
      {
        ...hamReply(kilograms).UpdatedItems[0],
        MinimumQuantity: 0.1,
        IncrementalMinimumQuantity: 100,
        IncrementalMinimumQuantityUnit: 'g',
        SupplyLimit: 10,
      },
    ]
    body.TrolleyItemCount = 1
    body.TotalTrolleyItemQuantity = kilograms
    body.Totals = { ...body.Totals, SubTotal: 24 * kilograms }
    return body
  }

  it('sets 200 g as 0.2 kg, and answers in grams', async () => {
    const ctx = new FakeToolContext().on('POST', UPDATE, json(hamReply(0.2)))
    const result = await updateCart.run(
      ctx,
      updateCart.input.parse({ items: [{ stockcode: DELI_HAM, grams: 200, mode: 'set' }] }),
    )
    expect(ctx.events).toEqual(['ensure', lookup(DELI_HAM), 'POST /api/v3/ui/trolley/update'])
    expect(ctx.fetches.at(-1)?.json).toEqual({ items: [{ stockcode: DELI_HAM, quantity: 0.2 }] })
    expect(result.items[0]).toEqual({
      stockcode: DELI_HAM,
      mode: 'set',
      soldBy: 'weight',
      previousQuantity: null,
      requestedQuantity: 0.2,
      requestedGrams: 200,
      quantity: 0.2,
      grams: 200,
      confirmed: true,
      notices: [],
    })
    expect(updateCart.output.parse(result)).toEqual(result)
  })

  it('refuses a count for a product sold by weight, and writes nothing: quantity 2 was 2 kg', async () => {
    for (const line of [
      { stockcode: DELI_HAM, quantity: 2, mode: 'set' },
      { stockcode: DELI_HAM, quantity: 2 },
      { stockcode: DELI_HAM },
    ]) {
      const ctx = new FakeToolContext()
        .on('GET', TROLLEY, json(loadFixture('trolley-empty.json')))
        .on('POST', UPDATE, json(hamReply(2)))
      await expect(updateCart.run(ctx, updateCart.input.parse({ items: [line] }))).rejects.toMatchObject({
        stage: 'tool-input',
        errorClass: 'invalid',
        issue: { path: ['items', 0, 'grams'], reason: 'missing' },
      })
      expect(ctx.events.filter((e) => e.startsWith('POST'))).toEqual([])
    }
  })

  it('refuses grams for a product sold by the item, and writes nothing', async () => {
    const ctx = new FakeToolContext().on('POST', UPDATE, json({}))
    await expect(
      updateCart.run(ctx, updateCart.input.parse({ items: [{ stockcode: 88436, grams: 200, mode: 'set' }] })),
    ).rejects.toMatchObject({ issue: { path: ['items', 0, 'quantity'], reason: 'missing' } })
    expect(ctx.events.filter((e) => e.startsWith('POST'))).toEqual([])
  })

  it('holds grams to the product’s steps, its minimum and its maximum', async () => {
    const cases: [number, unknown][] = [
      [250, { path: ['items', 0, 'grams'], reason: 'not-allowed', limit: 100 }],
    ]
    for (const [grams, issue] of cases) {
      const ctx = new FakeToolContext().on('POST', UPDATE, json({}))
      await expect(
        updateCart.run(ctx, updateCart.input.parse({ items: [{ stockcode: DELI_HAM, grams, mode: 'set' }] })),
      ).rejects.toMatchObject({ issue })
      expect(ctx.events.filter((e) => e.startsWith('POST'))).toEqual([])
    }
    expect(() =>
      updateCart.input.parse({ items: [{ stockcode: DELI_HAM, grams: 5100, mode: 'set' }] }),
    ).toThrow()
    // The site's own limit, 10 kg, is past the adapter's 5 kg guard; a lower one wins.
    const ctx = new FakeToolContext()
      .on('GET', '/apis/ui/products/*', json([{ ...catalogueHam(), SupplyLimit: 1 }]))
      .on('POST', UPDATE, json({}))
    await expect(
      updateCart.run(
        ctx,
        updateCart.input.parse({ items: [{ stockcode: DELI_HAM, grams: 1100, mode: 'set' }] }),
      ),
    ).rejects.toMatchObject({ issue: { path: ['items', 0, 'grams'], reason: 'too-large', limit: 1000 } })
  })

  it('adds grams on top of the grams in the cart, read from the trolley without a catalogue read', async () => {
    const ctx = new FakeToolContext()
      .on('GET', TROLLEY, json(trolleyWithHam(0.3)))
      .on('POST', UPDATE, json(hamReply(0.5)))
    const result = await addToCart.run(ctx, addToCart.input.parse({ stockcode: DELI_HAM, grams: 200 }))
    expect(ctx.events).toEqual(['ensure', 'GET /apis/ui/Trolley', 'POST /api/v3/ui/trolley/update'])
    expect(ctx.fetches.at(-1)?.json).toEqual({ items: [{ stockcode: DELI_HAM, quantity: 0.5 }] })
    expect(result).toMatchObject({
      soldBy: 'weight',
      previousQuantity: 0.3,
      requestedQuantity: 0.5,
      requestedGrams: 500,
      quantity: 0.5,
      grams: 500,
      confirmed: true,
      notices: [],
    })
    expect(addToCart.output.parse(result)).toEqual(result)
  })

  it('says in grams when the site stored a different weight', async () => {
    const ctx = new FakeToolContext().on('POST', UPDATE, json(hamReply(2)))
    const result = await setCartQuantity.run(
      ctx,
      setCartQuantity.input.parse({ stockcode: DELI_HAM, grams: 200 }),
    )
    expect(result).toMatchObject({ grams: 2000, notices: [NOTICES.differsGrams(2000, 200)] })
  })

  it('removes a weighed line with quantity 0 or grams 0, without reading the catalogue', async () => {
    for (const amount of [{ quantity: 0 }, { grams: 0 }]) {
      const reply = { UpdatedItems: [], Totals: { SubTotal: 0, TotalSavings: 0 } }
      const ctx = new FakeToolContext().on('POST', UPDATE, json(reply))
      const result = await setCartQuantity.run(
        ctx,
        setCartQuantity.input.parse({ stockcode: DELI_HAM, ...amount }),
      )
      expect(ctx.events).toEqual(['ensure', 'POST /api/v3/ui/trolley/update'])
      expect(result).toMatchObject({ quantity: 0, confirmed: true })
    }
  })

  it('shows a weighed cart line in grams, with its kilograms and its price per kilogram', async () => {
    const ctx = new FakeToolContext().on('GET', TROLLEY, json(trolleyWithHam(0.2)))
    const cart = await getCart.run(ctx, {})
    expect(cart.items).toEqual([
      expect.objectContaining({
        stockcode: DELI_HAM,
        quantity: 0.2,
        soldBy: 'weight',
        grams: 200,
        price: 24,
      }),
    ])
    expect(cart.totalQuantity).toBe(0.2)
    expect(getCart.output.parse(cart)).toEqual(cart)
  })

  it('refuses a product the catalogue does not have before writing, and a unit it does not know', async () => {
    const missing = new FakeToolContext()
      .on('GET', '/apis/ui/products/*', json([]))
      .on('POST', UPDATE, json({}))
    await expect(
      updateCart.run(
        missing,
        updateCart.input.parse({ items: [{ stockcode: 4, quantity: 1, mode: 'set' }] }),
      ),
    ).rejects.toMatchObject({ issue: { path: ['items', 0, 'stockcode'], reason: 'not-accepted' } })
    const odd = new FakeToolContext()
      .on('GET', '/apis/ui/products/*', json([{ Stockcode: 4, Unit: 'Bunch' }]))
      .on('POST', UPDATE, json({}))
    await expect(
      updateCart.run(odd, updateCart.input.parse({ items: [{ stockcode: 4, quantity: 1, mode: 'set' }] })),
    ).rejects.toEqual(new ValetError('tool-run', 'site-changed'))
    expect([...missing.events, ...odd.events].filter((e) => e.startsWith('POST'))).toEqual([])
  })

  it('looks up a product whose trolley line has no unit, and refuses one the catalogue gives none', async () => {
    const before = trolleyWithHam(0.2)
    delete before.AvailableItems[0].Unit
    const ctx = new FakeToolContext().on('GET', TROLLEY, json(before)).on('POST', UPDATE, json({}))
    // The catalogue says it is sold by weight, so a count is refused, not added as kilograms.
    await expect(
      addToCart.run(ctx, addToCart.input.parse({ stockcode: DELI_HAM, quantity: 2 })),
    ).rejects.toMatchObject({
      issue: { path: ['grams'], reason: 'missing' },
    })
    expect(ctx.events).toEqual(['ensure', 'GET /apis/ui/Trolley', lookup(DELI_HAM)])
    const bare = new FakeToolContext()
      .on('GET', '/apis/ui/products/*', json([{ Stockcode: 4 }]))
      .on('POST', UPDATE, json({}))
    await expect(
      updateCart.run(bare, updateCart.input.parse({ items: [{ stockcode: 4, quantity: 1, mode: 'set' }] })),
    ).rejects.toEqual(new ValetError('tool-run', 'site-changed'))
    expect(bare.events.filter((e) => e.startsWith('POST'))).toEqual([])
  })

  it('looks every new product up in one sorted catalogue read', async () => {
    const ctx = new FakeToolContext().on('POST', UPDATE, json({}))
    await updateCart.run(
      ctx,
      updateCart.input.parse({
        items: [
          { stockcode: DELI_HAM, grams: 300, mode: 'set' },
          { stockcode: 888137, quantity: 2, mode: 'set' },
          { stockcode: 4, quantity: 0, mode: 'set' },
        ],
      }),
    )
    expect(ctx.events).toEqual(['ensure', lookup(DELI_HAM, 888137), 'POST /api/v3/ui/trolley/update'])
    expect(ctx.fetches.at(-1)?.json).toEqual({
      items: [
        { stockcode: DELI_HAM, quantity: 0.3 },
        { stockcode: 888137, quantity: 2 },
        { stockcode: 4, quantity: 0 },
      ],
    })
  })

  it('takes quantity or grams, not both', () => {
    for (const parse of [
      () => updateCart.input.parse({ items: [{ stockcode: DELI_HAM, quantity: 1, grams: 100 }] }),
      () => setCartQuantity.input.parse({ stockcode: DELI_HAM, quantity: 1, grams: 100 }),
      () => addToCart.input.parse({ stockcode: DELI_HAM, quantity: 1, grams: 100 }),
      () => addToCart.input.parse({ stockcode: DELI_HAM, grams: 0 }),
      () => setCartQuantity.input.parse({ stockcode: DELI_HAM, grams: 2.5 }),
    ])
      expect(parse).toThrow()
  })
})

function catalogueHam() {
  return catalogueTile(DELI_HAM)
}
