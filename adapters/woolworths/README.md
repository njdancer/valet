# Woolworths adapter

Searches woolworths.com.au and manages the online cart. It never checks out: no declared request
touches a checkout or payment path, and no tool is `irreversible`.

> **Woolworths' terms prohibit automated access.** Clause 1.4(b)(viii) of the site's terms of use
> bars "any robot, spider, site search and retrieval application or other mechanism to retrieve or
> index any portion of the Site", with no exception for personal use
> ([what we read](../../docs/findings/2026-11-07-woolworths-terms.md)). Whether to use this adapter
> with your own account is your call and your responsibility. It is not affiliated with or endorsed
> by Woolworths.

```ts
import adapter, { createAdapter } from '@valet/adapter-woolworths'

adapter // the real site: www.woolworths.com.au, signing in on auth.woolworths.com.au
createAdapter({ origin: site.origin, authOrigin: site.authOrigin }) // the fake site, for tests and e2e
createAdapter({ totp: true }) // also fill Auth0's authenticator-app challenge from 1Password
```

`createManifest(options)` does the same for the manifest alone. Without `authOrigin`, a fake
origin's auth origin is the same host with `www.` swapped for `auth.` (port kept). With a fake
origin, egress is that www host only, so an e2e run can't reach the live site even by mistake.

## Tools

All site calls are in-page `fetch`es with paths relative to the page, so cookies stay in the
browser and the same code serves both origins. Output is reshaped into plain fields; raw
Woolworths JSON never reaches the client.

| Tool                 | Side effect | Login  | Site calls                                                       |
| -------------------- | ----------- | ------ | ---------------------------------------------------------------- |
| `search_products`    | read        | no     | `POST /apis/ui/Search/products`                                  |
| `get_product`        | read        | no     | `GET /apis/ui/product/detail/:stockcode`                         |
| `get_product_images` | read        | no     | none: pictures load in the page as `<img>` from the image host   |
| `get_cart`           | read        | ensure | `GET /apis/ui/Trolley`                                           |
| `add_to_cart`        | write       | ensure | `GET /apis/ui/Trolley`, `GET …/products`, `POST …/update`        |
| `set_cart_quantity`  | write       | ensure | `GET /apis/ui/products/:stockcodes`, `POST …/update`             |
| `remove_from_cart`   | write       | ensure | `GET /apis/ui/Trolley`, then `POST …/update`                     |
| `update_cart`        | write       | ensure | `GET /apis/ui/Trolley` (adds), `GET …/products`, `POST …/update` |
| `list_pickup_times`  | read        | no     | `GET …/fulfilment/stores`, `GET …/fulfilment/windows`            |
| `choose_pickup_time` | write       | ensure | both, `POST /apis/ui/Fulfilment`, `GET …/DeliveryInfo`           |
| `find_stores`        | read        | no     | `GET /api/v3/ui/fulfilment/stores`                               |
| `apply_store`        | write       | no     | `GET …/DeliveryInfo`, then `POST /apis/ui/Fulfilment`            |

The last two serve the [store setting](#store) and are run only by Valet. An MCP client is never
told about them and can't call them.

- **`search_products { query, page = 1, pageSize = 12 (≤ 36), specialsOnly = false }`** returns
  `{ total, suggestedQuery, products: [{ stockcode, name, brand, size, price, soldBy, weight,
cupPrice, wasPrice, onSpecial, available, imageUrl }] }`. `wasPrice` is set only for specials whose was-price is above
  the price. `imageUrl` is null unless it is https. The query goes in the POST body, never the URL.
- **Sold by weight.** `soldBy` is `"each"` or `"weight"` (the site's `Unit` "KG", such as deli
  products "per 100g"; null for a unit the adapter doesn't know). For a weighed product `price` is
  per kilogram and `weight { minGrams, stepGrams, maxGrams }` says what a cart line may hold: for the
  live deli ham 129693, `MinimumQuantity` 0.1 kg and `IncrementalMinimumQuantity` 100 g give 100,
  100 and 5000 (the adapter's own 5 kg guard, under the site's 10 kg `SupplyLimit`). The site keeps
  a weighed line in kilograms, so `quantity: 2` stored 2 kg (valet-feedback#38). The cart tools
  take weight only as whole `grams` and counts only as `quantity`: a count for a weighed product is
  refused (`grams` `missing`), as are grams for one sold by the item (`quantity` `missing`), grams
  off its steps (`not-allowed`), under its minimum (`too-small`) or over its maximum (`too-large`,
  or `over-total` for an add). Before writing, each line that puts something in the cart is looked
  up: in the trolley an add has read, otherwise in one `GET /apis/ui/products/:stockcodes` for all
  the new products of the call (comma separated, sorted, cached like the rest of the catalogue).
  Setting 0 (by `quantity` or `grams`) needs no look-up. Unverified: what the live site does with
  grams off the 100 g steps, which is why the adapter never sends them.
- **`get_product { stockcode }`** returns the summary fields plus `description` (HTML turned into
  plain text), `ingredients`, `allergens { contains, mayBePresent, statement }`, `dietary`,
  `healthStarRating`, `countryOfOrigin`, `category { department, aisle }` and `nutrition
{ servingSize, servingsPerPack, per100: [{ nutrient, amount }] }` (null when there's no panel).
- **`get_product_images { stockcodes, size = "small" }`** returns `{ size, images: [{ stockcode,
dataUrl, width, height, bytes, problem }] }`, one per stockcode in order: each picture as a
  `data:image/jpeg;base64,…` URL, for pages that can't load remote images (an artifact allows only
  `data:` and `blob:` images) and agents whose sandbox can't reach the image host (valet-feedback#42).
  `small` is 120 px, `medium` 260 px, `large` 1200 px, the site's own sizes (live, 2026-11-30);
  up to 30 small or medium or 3 large per call, each stockcode once. The tool makes no API call:
  it evaluates a script in the tool page that loads `/content/wowproductimages/<size>/<stockcode
padded to 6 digits>.jpg` from `cdn0.woolworths.media` (already on the egress list; the page's own
  origin off the live site) as a CORS `<img>`, draws it on a canvas and encodes it again as JPEG.
  The browser driver counts such loads as page assets, so they are neither paced nor counted against
  the hourly request budget, like the pictures any product page shows. The adapter passes only a
  JPEG `data:` URL within the size asked; anything else, and a picture that won't load (a stockcode
  with no image), is `problem: "not-loaded"`.
- **`get_cart {}`** returns `{ items, unavailable, subtotal, savings, itemCount, totalQuantity,
notices }`. Each item is `{ stockcode, name, quantity, soldBy, grams, price, lineTotal, available }`
  (`quantity` in kilograms and `grams` set for a weighed line); an
  unavailable one adds a `reason` for the trolley bucket it came from (`unavailable`,
  `over-supply-limit`, `over-stock-limit`, `conflicted`, `restricted`, `needs-id-verification`, …).
  `itemCount` is distinct products and `totalQuantity` units, both as the site counts them.
  `notices` are the site's own cart messages, such as a minimum spend, then the adapter's.
- **`add_to_cart { stockcode, quantity = 1 | grams }`** reads the current quantity and sets
  current + quantity, because the update endpoint sets absolute quantities. It refuses to go over
  20 on one line (D54), makes no write if the call is cancelled after the read, and makes no write if
  the trolley it read isn't complete (below), since the write could shrink a line it can't see
  (`tool-run` / `site-changed`).
- **`set_cart_quantity { stockcode, quantity 0..20 | grams }`** makes one write, after the look-up. **`remove_from_cart
{ stockcode }`** reads the trolley first (the runtime's cached copy when it has one), so it can say
  whether the product was there, then writes quantity 0.
- **`update_cart { items: [{ stockcode, quantity | grams, mode }] }`**: `quantity` defaults to 1 for
  an add of a product sold by the item, and a set needs `quantity` or `grams`, so a set without one is refused rather than setting 1. A product may
  appear once; a refusal names the line (`items[2].stockcode`, `duplicate`).

Input refusals say where and why, from Valet's fixed vocabulary (core's `input-issue.ts`): a line
taken past 20 is `over-total` with the limit, and a stockcode the site answers 400 to on the update
is `not-accepted` on `stockcode` (or on `items` when the update had several lines), not `unavailable`.
The fake answers an unknown stockcode that way; what the live site sends is unverified.

### What the write tools report

Every write returns `{ stockcode, quantity, grams, confirmed, cart, notices }`, plus `soldBy`,
`requestedQuantity` and `requestedGrams` (and `previousQuantity` for `add_to_cart`), or `wasInCart` and `removed` for `remove_from_cart`:

- **The live site's reply** (signed in, 2026-11-27) is not the trolley but the lines the update
  changed, in `UpdatedItems`, with totals. `quantity` is the line's `QuantityInTrolley` there and
  `confirmed` is true; a line asked to be 0 that the reply leaves out is confirmed at 0 (that is how
  the site answers a removal). A line asked for more than 0 that the reply leaves out, or shows
  twice, is unconfirmed. `cart` is null: call `get_cart` for the whole cart. A notice says when the
  site stored a different quantity, or when the line came back with `IsAvailable: false`.
- When the reply is a trolley, `quantity` is the line's quantity **in that trolley**, not the one
  asked for, and `confirmed` is true. The site clamps to its own supply limits, so
  `set_cart_quantity { quantity: 20 }` can return `quantity: 12`; a notice then says the two
  differ. A line missing from a complete reply counts as 0. A line the reply shows set aside (out
  of stock, say) gets a notice naming the bucket's reason: it is in the cart but not in the
  subtotal. `removed` is true only when the product was in the cart and the reply is without it; a
  product that was never there gives `wasInCart: false`, `removed: false` and a notice.
- When the reply is neither, `quantity`, `cart` and `removed` are null, `confirmed` is false,
  and a notice says to call `get_cart`. The write may or may not have happened. The tools don't
  spend another request finding out.
- When the reply is a trolley the adapter can't fully read and the line isn't in the part it
  can, `quantity` is null and `confirmed` false.
- A 2xx reply with `Success: false`, or a non-trolley reply with a non-empty `Errors`, throws
  `tool-run` / `invalid`: the site refused the change.

A trolley is **complete** when every item in every bucket parses, no product sits in two buckets,
and the products read add up to the site's `TrolleyItemCount`. The buckets beyond `AvailableItems`
were all empty in the captured trolley, so their item shape is assumed; `BundleItems` is never
read. An incomplete trolley gets a fixed notice in `get_cart`, and `add_to_cart` refuses it.

**Parallel writes.** `add_to_cart` is a read-modify-write, and nothing in the adapter serialises
it. Two parallel `add_to_cart(88436, 1)` calls can both read 2 and both write 3, and both see 3
in the reply, so the lost addition goes unnoticed. A runtime retry after the POST reached the site
would instead add twice; that one shows up as a "stored more than asked for" notice. The runtime
must run a site's write tools one at a time and must not retry a write whose request may have been
sent (core change requests below).

### Failures

Tools throw, never a raw error or a result that describes the failure:

| Situation                                   | Thrown                                                                                                            |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `ensure()` says `needsUser`                 | `NeedsUserError(reason)`, the reason if it is in core's vocabulary, else `other`                                  |
| `ensure()` failed                           | `ValetError` with its own stage and class, if both are in the core vocabularies, else `auth-step` / `auth-failed` |
| HTTP 401 on a cart call                     | one more `ensure()` and a retry from the start of the tool; a second 401 is `tool-run` / `not-logged-in`          |
| HTTP 401 on a product call                  | `tool-run` / `not-logged-in`                                                                                      |
| HTTP 403 (Akamai)                           | `tool-run` / `blocked-by-site`                                                                                    |
| HTTP 429                                    | `tool-run` / `rate-limited`                                                                                       |
| 2xx that is HTML (block page or login page) | `tool-run` / `blocked-by-site`                                                                                    |
| 2xx that is neither JSON nor HTML           | `tool-run` / `unavailable`                                                                                        |
| HTTP 404, or detail with no `Product`       | `tool-run` / `not-found`                                                                                          |
| Other non-2xx, or `fetch` threw             | `tool-run` / `unavailable`                                                                                        |
| JSON not in the expected shape              | `tool-run` / `site-changed` (see [Drift detection](#drift-detection))                                             |
| Signal aborted before a call                | `tool-run` / `aborted`                                                                                            |
| `add_to_cart` would exceed 20               | `tool-input` / `invalid`                                                                                          |
| `add_to_cart` read an incomplete trolley    | `tool-run` / `site-changed`                                                                                       |
| Update reply says the site refused          | `tool-run` / `invalid`                                                                                            |

Cart tools throw rather than returning a "please log in" result so the runtime records a failed
call. `NeedsUserError` ends the run as `needsUser` with a reason code (`captcha`, `otp-required`,
`account-locked`, `login-required`, `terms-update`, `site-changed`), and the app shows the person
the login window. The
auth steps' notes, which say what happened in words, are shown only in the app; nothing but the
code reaches the MCP client.

Every cart tool calls `ensure()` before its first site call, because the anonymous trolley also
answers 200: without it, a logged-out `add_to_cart` would fill a trolley nobody sees. If the
session expires between the probe and the call, the site answers 401; the tool then runs
`ensure()` once more and starts again from the top. Retrying is safe because the refused request
changed nothing, and `add_to_cart` re-reads the trolley before writing, so it never adds twice.

Three numbers shape a run of cart calls, all declared in the manifest and all assumptions
Nick hasn't been asked about ([benchmark](../../docs/findings/2026-11-10-shop-benchmark.md)):

- **The probe is trusted for 60 s, by write tools only** (`session.probe.trustSeconds`). An
  `add_to_cart`, `set_cart_quantity` or `remove_from_cart` within a minute of a "logged in" probe
  skips its own. `get_cart` always probes and always reads the site's own trolley, so it is the
  check to end a shop with. The risk taken: a session that ends inside that minute sends the
  writes of that minute to an anonymous trolley, reported as successes, until the next probe logs
  in again. Set `PROBE_TRUST_SECONDS` to 0 in `manifest.ts` to take it back.
- **Gaps of 10 to 15 s and at most 4 requests a minute** (`limits.gapJitterPercent`,
  `limits.requestsPerMinute`), as D28 says. These two are Nick's accepted numbers, not assumptions.
- **At most 100 requests an hour** (`limits.requestsPerHour`). D28 said 60, which a thirty-item
  shop can't fit. A call that would start past the cap is refused with a time to try again.
- **The runtime's read cache** (D28). Search and product answers are reused for 15 minutes. The
  trolley is reused for 2 minutes and only as the starting point of an `add_to_cart`; any cart
  write drops it. The live update reply isn't the trolley (2026-11-27), so it can't stand in for
  one, and every `add_to_cart` reads the trolley before its write: two requests an add. A list goes
  in one `update_cart` instead. An add that starts from a
  cached trolley the person has since changed in their own browser overwrites that one line's
  quantity, as it would have within the 10 s between its read and its write before. A cached
  trolley the adapter can't fully read is never used: the site is asked.

An HTML 2xx can be Akamai's challenge or the login page served to an expired session; nothing in
the response tells them apart. It is reported as `blocked-by-site`, as the runtime's own block
detection does, so the runtime backs off; its next `ensure()` probe then finds an expired session.

A `ValetError` thrown by the runtime's own guards (for example the request ceiling) passes
through unchanged.

## Store

Woolworths prices, specials and stock follow the pick-up store or delivery address of the session,
and Valet's browser is a new device to the site. So the manifest declares one setting,
`store` ([D69](../../docs/plan.md#d69-which-store-the-woolworths-tools-quote)): the person picks a
pick-up store on the adapter's page in the app. Where the setting is required
(`createManifest({ storeRequired })`), every tool ends as `needsUser` with the reason
`setting-required`, before any site call, until they do. It is required against a fake origin and
**optional on the real site for now**, because the requests below are unconfirmed: optional, the
tools run on whatever store the site gives the session until one is picked.

- **`find_stores { query }`** lists the stores for a four-digit postcode as
  `{ choices: [{ value, label, detail }] }`: `value` is the store's address id, `label` its name
  and `detail` its street address, each stripped of markup and cut to length. Anything that isn't
  a postcode returns no choices without a site call. A store the adapter can't read is left out;
  at most 50 are returned.
- **`apply_store { value }`** first reads what the session is set to
  (`GET /apis/ui/Delivery/DeliveryInfo`, as the site's own header does) and writes nothing when
  the store is already the chosen one, so a reserved pick-up time survives. Otherwise, or when
  that read can't be used, it sets the store on the session as pick-up. It throws
  `tool-run` / `unavailable` when the site refuses, and `site-changed` when the reply names a
  different store.

The runtime runs `apply_store` as its own audited run before a tool call, whenever it doesn't know
the store to be in force: the first call after launch, after the person changes the store, after
any login (a fresh login starts with the account's own store or none), and at least every six
hours. If it fails, the tool call fails with it and no tool code runs. A call that itself logs in
part-way (`session.ensure()` inside `get_cart`, say) can still quote the account's own store that
once; the store is applied again before the next call.

The setting chooses a pick-up store only. Delivery to an address is not built: it isn't needed to
fill a cart, and choosing between the two belongs to checkout, which Valet never does.

**None of this has been seen live.** The cloud environment these were written in can't reach
woolworths.com.au, so both paths, the request body and the response fields are assumptions (see
the table below), exercised only against `@valet/fake-woolworths-site`. A wrong path or shape
fails closed: `find_stores` shows "the site's reply wasn't what the adapter expects" in the app,
and a failed `apply_store` stops every tool call until the store is cleared on the adapter's page.
A live session has to confirm, in this order:
whether a logged-in session already carries the account's own store (session 3 of the
[M2 runbook](../../docs/m2-runbook.md)); the request that lists stores for a postcode; and the
request that sets one. Once the two requests are confirmed, `storeRequired` becomes the default
for the real site, unless the account's own store turns out to be right, in which case the setting
stays optional.

## Pick-up times

`list_pickup_times { postcode, store }` lists a store's click and collect times for about a week,
by day. `choose_pickup_time { postcode, store, timeId }` reserves one for the cart, as the site's
own "Reserve time" button does. That places no order and takes no payment.

- The store is named by postcode and name ("4017", "Bracken Ridge"), because tool code never sees
  which store the person chose in Valet. It should be that store: reserving at another store
  switches the session to it.
- Times come from `GET /api/v3/ui/fulfilment/windows?areaId=&fulfilmentMethod=`, by the store's
  `AreaId` and its own method (`DriveUp` for a direct-to-boot store). This was **seen live signed
  out** on 2026-11-28; the fixture is a cut of that capture. "From 30 minutes" (direct to boot now)
  is left out: it isn't a time to reserve ahead.
- The reservation is `POST /apis/ui/Fulfilment { fulfilmentMethod, addressId, timeslotId,
  windowDate }`, with `windowDate` the day's `Date` exactly as the list sent it. That is read from
  the site's scripts and was **seen live signed in** on 2026-11-28, answering
  `{ IsSuccessful: true }`; the time showed on the website (not in the Woolworths phone app).
  The time is then read back from `GET /apis/ui/Delivery/DeliveryInfo` (`ReservedTime.Id`):
  `confirmed` is true only when the session shows it. When that read can't be used, the reply's
  `IsSuccessful` decides, and a bare 200 is `confirmed: false` with a notice to check the site.
- `choose_pickup_time` checks the time is listed and available before sending anything.
- The store list and the times are reused for 5 minutes, so `choose_pickup_time` straight after
  `list_pickup_times` sends only the reservation and its read-back. Without that, its five paced
  requests took over 60 s live (2026-11-28), and the MCP client gave up before the read-back.
- Not seen live: whether choosing the same store again keeps a reserved time. The fake assumes it
  doesn't, which is why `apply_store` leaves a store already in force alone. Signed-in
  `DeliveryInfo.Address` fields are also unseen; `Address.AddressId` is assumed, and without it
  `apply_store` chooses the store as before.

## Login

The live probe found the login on a separate origin
([findings](../../docs/findings/2026-11-07-woolworths-live-probe.md), runs 3–4): www's
`/auth/login?redirect_uri=…/auth/callback&path=/` redirects to Auth0 Universal Login on
`https://auth.woolworths.com.au`, which asks for the email on one page and the password on the
next, then sends the browser back to www's `/auth/callback`, which sets the www session cookies.
So:

- `navigation` is `[www, auth]`. The `login` secret (`username`, `password`) is requested for the
  auth origin only, where both are typed and both forms post.
- `egress` and `session.cookieDomains` stay on www, and the tool partition never talks to the
  auth origin. `cookieDomains` is `[woolworths.com.au, www.woolworths.com.au]`: the bare-host
  entry is what matches a cookie set with `Domain=.woolworths.com.au`, from either origin. Auth0's
  own cookies (its session, "remember this device") are assumed host-only on the auth origin, so
  the hand-off never copies them; a cookie the login pages set for the whole domain (analytics,
  say) _is_ copied, which shows the tool partition nothing a browser wouldn't already send to
  www. If Auth0's session cookie turned out to be domain-wide, it would cross too: a live check.
- The probe stays `GET /api/ui/v2/bootstrap` → `ShopperDetails.IsLoggedIn === true`, with 401 as
  the logged-out status. Anonymous visitors get `wow-auth-token` cookies, so a cookie probe would
  lie; an anonymous bootstrap answers 200 with `IsLoggedIn: false`.
- **The probe depends on a core change.** The runtime makes it in the tool page, inside the
  tool's run, and core v2's driver holds every request there to the request surface and the
  ceiling. Bootstrap is deliberately not declared, so that tool code can't read the shopper
  details it probably returns once logged in. Under core v2 as it is, every cart tool's
  `ensure()` is therefore refused at the probe (`request-surface` / `undeclared-request`), and
  only `search_products` and `get_product` work. The e2e shows both (core change requests).

The steps go to the login link, then handle each page only if it is the page expected, by its path
and its field together:

1. **Identifier** (`/u/login/identifier`, `input[name="username"]`): fill the email, click the
   primary button (`button[type="submit"][name="action"][value="default"]`, never the passkey or
   Everyday ones). Skipped when Auth0 goes straight to the password.
2. **Password** (`/u/login/password`, `input#password`): fill it and submit. Typed once per run.
3. **MFA**, if Auth0 asks. For an SMS code, Auth0 first shows `/u/mfa-phone-challenge` (SMS or a
   call, SMS chosen): click Continue, which sends the text. On `/u/mfa-sms-challenge`, the code
   from Messages (sender `Woolworths`, pattern `\b(\d{6}) is your Woolworths`, at most 5 minutes
   old; confirmed live 2026-11-27); on `/u/mfa-otp-challenge`, the
   `otp` field of the `login` 1Password item, but only with `createManifest({ totp: true })`;
   otherwise (email, or an authenticator without `totp`) `needsUser`. Then tick "Remember this
   device" if it is unticked (`input[name="rememberBrowser"]:not(:checked)`) and submit.
   Auth0 may then offer a passkey (`/u/custom-prompt/…`): click "Continue without passkeys"
   (`*:last-child > button[type="button"]:only-child`, picked by structure since a login's
   selectors may not test text). Valet never creates one.
4. If the page is off every login path but still shows Auth0's container (`main._widget`), such
   as a tenant error page, `needsUser` (`site-changed`): conditions can't see the host, so this
   is what keeps an Auth0 page from reaching the probe as "logged in?". Otherwise `assertLoggedIn`.

**Silent re-login.** When the www session has expired but Auth0's session (in the persistent auth
partition) hasn't, `/auth/login` comes straight back to www with no page in between. The same
steps then find themselves off the login pages after the `goto`, skip every page, type nothing,
and assert the login. A remembered device skips step 3 the same way.

Conditions only ever see a URL's path and query, never its host, so "off the login pages" is a
path test: not under Auth0's `/u/`, `/authorize`, `/login` or `/continue`, nor www's `/auth/` or
`/shop/securelogin`. They use `urlContains` and core-screened `urlRegex`.

Each wait for the page to change is a `settle`: nested `when`s with pauses between looks (10 s in
all), which return as soon as the page moves on and never fail. There is no `waitFor`, because
its timeout ends the flow as `condition-timeout`, and the security model sends challenges and
unexpected prompts to the person instead. Every way the flow can stop is a `needsUser` with a
reason code and a fixed in-app note (`NOTES` in `src/manifest.ts`):

| Where                                                    | Reason           |
| -------------------------------------------------------- | ---------------- |
| A CAPTCHA on any page, before typing there               | `captcha`        |
| Still on the identifier page after Continue              | `login-required` |
| Still on the password page: account blocked              | `account-locked` |
| Still on the password page: anything else                | `login-required` |
| An email code, or an authenticator without TOTP          | `otp-required`   |
| Still on the challenge page after the code               | `otp-required`   |
| Auth0's terms or consent page (`/u/terms`, `/u/consent`) | `terms-update`   |
| Another Auth0 page (phone enrolment, an error page, …)   | `site-changed`   |
| No login page appeared at all                            | `site-changed`   |

`site-changed` and `terms-update` tell an MCP client to stop retrying; the note says the rest.

### Timing

The worst case is 40 s of pauses (four settles of 10 s: after the goto, the email, the password
and the code), plus the wait for the SMS, which the auth flow polls for until its own deadline.
So the stall exits stay typed `needsUser`s only if:

- the auth flow's `flowTimeoutMs` is at least 40 s plus the time an SMS takes to arrive: 90 s
  was the setting this adapter expected. Under D28's pacing (four requests a minute) the login
  itself measures about 87 s against the fake, and more when other requests went out just before
  it, so the app now allows **180 s**, and
- the runtime's tool timeout is longer than `flowTimeoutMs` plus everything else in the run. The
  worst run is `add_to_cart`'s 401 retry: eight tool-partition requests (the tool page's first
  navigation, four probes, two reads and the write), paced 2.5 s apart (`limits.minGapMs`), so
  about 20 s, plus a second, silent login of a few seconds. The default 120 s
  (`DEFAULT_TOOL_TIMEOUT_MS`) covers a 90 s flow with little to spare; a longer flow timeout
  needs a longer tool timeout.

Otherwise a slow but legitimate login ends as `timeout` / `timed-out` instead of the `needsUser`
the security model wants. Core has no way to declare these per adapter (core change requests).

The request surface lists exactly the calls the tools make, and a test fails if a declaration goes
unused. The login probe is not on it, so tool code can't read the shopper details that endpoint
probably returns once logged in; see above for what that costs until core allows the runtime's
probe.

### The CAPTCHA's frame

Auth0's bot detection renders its challenge in a third-party iframe: Auth Challenge uses
Cloudflare Turnstile, and the alternatives are reCAPTCHA, hCaptcha and Arkose. Core v2's driver
lets an auth page's subframes load only from `navigation` plus `auth.frameOrigins`, and the
manifest leaves `frameOrigins` empty until the provider is confirmed live. Until then the
`captcha` exit hands the person a window whose challenge frame was refused, so they can't solve it
there (the e2e shows it). `createManifest({ captchaFrameOrigins })` declares the origin once it
is known; a frame origin is never a secret origin, so nothing is typed into it.

## Verified live and assumed

From the probe of 2026-11-07 ([findings](../../docs/findings/2026-11-07-woolworths-live-probe.md)):

| Item                                                                                                                                                                                         | Status                                                                                                                                                                                                                                                                                          |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Search POST body keys `SearchTerm`, `PageSize`, `PageNumber`, `SortType`, and the response shape                                                                                             | Verified                                                                                                                                                                                                                                                                                        |
| Product detail path and response shape                                                                                                                                                       | Verified                                                                                                                                                                                                                                                                                        |
| Empty trolley response shape (`AvailableItems`, `Totals`, `Errors`, …)                                                                                                                       | Verified                                                                                                                                                                                                                                                                                        |
| Egress hosts: www, `cdn0.woolworths.media`, `acs.woolworths.com.au`                                                                                                                          | Verified as needed; whether the site works with analytics hosts blocked is untested                                                                                                                                                                                                             |
| Login link `/auth/login?redirect_uri=…&path=/` redirecting to Auth0 on `auth.woolworths.com.au`                                                                                              | Verified (run 3, nothing typed)                                                                                                                                                                                                                                                                 |
| Identifier page: `input[name=username]`, `type=email`, a submit labelled Continue, separate passkey and Everyday options                                                                     | Verified                                                                                                                                                                                                                                                                                        |
| The Continue button's `name="action" value="default"`                                                                                                                                        | **Assumed** (Auth0's standard markup); the probe recorded only `type=submit`. If wrong, the click fails as `element-missing` before the password is typed                                                                                                                                       |
| Password page `/u/login/password`, `input#password[name=password]`                                                                                                                           | **Assumed** (Auth0 standard; not viewed, as that meant entering Nick's email)                                                                                                                                                                                                                   |
| Errors as `.ulp-input-error-message`, blocked account as `[data-error-code="user-blocked"]`                                                                                                  | **Assumed** (Auth0 standard)                                                                                                                                                                                                                                                                    |
| CAPTCHA as `.ulp-captcha-container`                                                                                                                                                          | **Assumed** (Auth0 bot detection)                                                                                                                                                                                                                                                               |
| The CAPTCHA provider and the origin its iframe loads from                                                                                                                                    | **To be confirmed** live (Turnstile would be `https://challenges.cloudflare.com`). Until then `auth.frameOrigins` is empty and the challenge can't show                                                                                                                                         |
| Every Universal Login page, error pages included, renders in `main._widget`                                                                                                                  | **Assumed** (Auth0 standard). If wrong, an Auth0 page off the login paths reaches `assertLoggedIn` and ends as `probe` / `not-logged-in`                                                                                                                                                        |
| New terms and consent prompts at `/u/terms` and `/u/consent`                                                                                                                                 | **Assumed** (Auth0 standard). Elsewhere they end as `site-changed`                                                                                                                                                                                                                              |
| A cart call on an expired login answers 401, not an anonymous trolley                                                                                                                        | **Assumed.** If the site serves an anonymous trolley instead, the 401 retry never fires and the next call's probe finds the expired session                                                                                                                                                     |
| MFA pages `/u/mfa-{sms,email,otp}-challenge`, `input#code`, `input[name=rememberBrowser]`                                                                                                    | **Assumed** (Auth0 standard). Whether Nick's account has MFA, and which factor, is decision D4                                                                                                                                                                                                  |
| Messages sender `Woolworths` and a six-digit code ("123456 is your Woolworths one-time verification code. …"), after an SMS-or-call page                                                     | Verified live 2026-11-27                                                                                                                                                                                                                                                                        |
| The remember-device checkbox is visible to a click                                                                                                                                           | **Assumed.** If Auth0 styles the real input invisible, the tick is skipped and MFA is asked every login                                                                                                                                                                                         |
| Silent re-login while Auth0's session lives                                                                                                                                                  | **Assumed** (standard Auth0)                                                                                                                                                                                                                                                                    |
| After the callback, www's session cookies are on www or the bare domain, not the auth host                                                                                                   | **Assumed.** The hand-off copies only `woolworths.com.au` and `www.woolworths.com.au`                                                                                                                                                                                                           |
| Login probe `GET /api/ui/v2/bootstrap` → `ShopperRequest.IsGuest === false`, 401 when logged out                                                                                             | **Seen live** 2026-11-27 for a guest (`IsGuest: true`; `ShopperDetails` is gone). The logged-in value is unconfirmed                                                                                                                                                                            |
| Search `IsSpecial` flag                                                                                                                                                                      | **Assumed.** The tool also filters to specials locally, so results are right either way, but `total` is then the site's count                                                                                                                                                                   |
| Trolley item shape: product tiles with `QuantityInTrolley`, no `Price`, one unit in `UnitSalePrice` and the line in `SalePrice`                                                              | **Live signed in** 2026-11-27 (keys only, from call traces): `price` is `UnitSalePrice`, `lineTotal` is `SalePrice` (0.5.5). Checked live with a line of two (2026-11-27): price 2, lineTotal 4. `trolley-two-items.json` is synthesised in that shape                                          |
| Update reply: `{ Message, UpdatedItems: [line], Totals, TrolleyItemCount, … }`, a line set to 0 left out                                                                                     | **Live signed in** 2026-11-27 (keys only). Read as the confirmation of each line (0.5.5)                                                                                                                                                                                                        |
| Update body `{ items: [{ stockcode, quantity }] }`, absolute quantities, quantity 0 removes                                                                                                  | **Assumed** from community code. Real clients may send more fields (`source`, `diagnostics`, …)                                                                                                                                                                                                 |
| Update response is the updated trolley                                                                                                                                                       | **Assumed.** Otherwise the write is reported unconfirmed                                                                                                                                                                                                                                        |
| Other trolley buckets hold product tiles; `ExceededSupplyLimitGroups` holds `{ Items }` groups                                                                                               | **Assumed.** Captured empty. An item that doesn't parse makes the trolley incomplete, so `add_to_cart` refuses it                                                                                                                                                                               |
| A refused update replies 2xx with `Success: false` or a non-empty `Errors`                                                                                                                   | **Assumed** from other Woolworths endpoints. A refusal in some other shape is reported unconfirmed, not as success                                                                                                                                                                              |
| Stores for a postcode: `GET /api/v3/ui/fulfilment/stores?postcode=NNNN`, an array of `{ AddressId, Description, Street1, Suburb, Postcode, FulfilmentMethod, ... }`                          | **Seen live** 2026-11-27 (anonymous). Some stores list `FulfilmentMethod: "DriveUp"`                                                                                                                                                                                                            |
| Choosing a store: `POST /apis/ui/Fulfilment` with `{ fulfilmentMethod: "Pickup", addressId }`, replying `{ IsSuccessful, IsNonServiced, Message }`; `DriveUp` once more if Pickup is refused | **Seen** 2026-11-27 in the site's own scripts; a guest gets 401, so `apply_store` applies nothing until a login (the runtime re-applies after one). **Live signed in** 2026-11-27: a bare 200 with no body or content type, taken as the store chosen (0.5.4). `/api/v3/ui/fulfilment` is a 404 |
| The chosen store lasts for the session and is reset by a login                                                                                                                               | **Assumed.** The runtime re-applies after any login and every six hours either way                                                                                                                                                                                                              |

The live site flagged four scripted calls in ten seconds (run 2 of the probe). Each tool makes at
most two calls, the manifest caps a run at six requests and asks for at least 2.5 s between
requests (`limits.minGapMs`); the rest of the pacing and the circuit breaker are the runtime's.

## Drift detection

The site will change what it sends one day. When it does, the tools fail rather than return wrong
data, and drift detection says which field changed, without ever copying a value.

- **In the tools.** Every response is parsed with the zod schemas in `src/wire.ts`. JSON that
  fails is `tool-run` / `site-changed`: retrying won't help, the adapter needs an update.
  (`unexpected-shape` stays for answers of the wrong kind, such as HTML where JSON was asked for.)
- **The checks.** `checkResponse(endpoint, body)` in `src/drift.ts` runs the tool's own schema,
  reads the trolley's unconfirmed buckets item by item as `get_cart` does, and also lists declared
  fields the body didn't carry. Most fields are nullish, so a renamed field still parses (the
  tool would show no price, say); the absent list is where that shows up. Reports hold paths,
  zod codes and JSON type names only (core's `checkShape` and `describeShape`).
- **Against fixtures** (`test/drift.test.ts`). Every recorded fixture, here and in the fake site,
  must pass with nothing absent, and a new fixture file fails the test until it's listed. So must
  every response the fake builds: searches, every catalogue product's detail, the not-found body,
  and empty and full trolleys. The fake's `setShapeDrift('renamed-field' | 'changed-type')` makes
  it drift, and the e2e suite checks every tool then fails with `site-changed` and writes nothing.
- **The smoke test** (`smoke/`, `pnpm test:smoke`). The three reads (a 3-product search, that
  product's detail, the trolley) through the real `ElectronSessionDriver` with this manifest's
  egress and request surface at purpose `read`, in a fresh temporary profile. It stops at the
  first 403, 429 or HTML answer. The dry run against the fake runs in CI, once clean and once
  with each drift. The live run skips unless `VALET_LIVE_SMOKE=1`: anonymous, 8 s for the home
  page to settle, then 10 s between reads, at most once a day, run by Nick by hand
  (`VALET_LIVE_SMOKE=1 pnpm --filter @valet/adapter-woolworths test:smoke`). Each run writes its
  report, with every response's keys and types, to `out/smoke/`.
- **Not covered yet.** The login probe's `/api/ui/v2/bootstrap` (it goes through the driver's
  probe, not a tool), the update endpoint's reply, and a logged-in trolley with items, whose shape
  is still assumed. Those wait for M2's sessions with Nick.

## Tests

`test/fake-context.ts` is a `ToolContext` whose `page.fetch` serves fixtures and, like the runtime,
refuses any request `decideRequest` would refuse for the manifest. `request-surface.test.ts` runs
every tool against both the real and the fake manifest and checks each call's purpose against the
tool's side effect. `auth-steps.test.ts` walks the auth steps against scripted Auth0 pages, every
combination included, and checks that the flow never runs off the end and types each secret at
most once.

`stores.test.ts` covers the two store tools against fixtures: markup in a store's name, a store it
can't read, a refused or mismatched reply, and that a query that isn't a postcode makes no call.

`e2e.test.ts` runs the adapter against `@valet/fake-woolworths-site` over real HTTPS, with
a test certificate from `openssl`. Without openssl the suite fails; `VALET_SKIP_E2E=1`
skips it on purpose. It runs through `test/e2e/`, a stand-in for the runtime and the Electron
driver: a cookie jar per partition that honours `Domain=`, a minimal DOM with one level of
iframes (loaded only from the origins core v2 allows), the secret-fill guards, `ensure()` as the
runtime runs it (probe in the tool page under the run's policy, login, hand-off, probe again),
every hop of a tool-partition navigation or fetch held to the run's egress, surface, side effect
and ceiling, and output redaction. It interprets only the steps this manifest uses, and resolves
only the test hostnames, to 127.0.0.1.

It proves the login through both origins (SMS and authenticator MFA, remember-device, silent
re-login), each `needsUser` exit, every cart tool on the handed-off session, and that checkout is
refused however it is spelled. Against a hostile site: a password form posting elsewhere, fields
of the wrong type (password and code), a login form in a frame from an undeclared origin and from
a declared non-secret one, Auth0 or www's callback redirecting off-site after the login, a www
redirect off the egress list from a tool's fetch and from its navigation, and a stale SMS code.

`HarnessDriver`'s `probeAllowance` models the probe: `'none'` is core v2 as it is (the e2e shows
every cart tool refused), `'uncounted'` (the default) is the allowance requested below, and
`'counted'` the same allowance counted against the ceiling, which the 401-retry test shows
overflowing it.

Fixtures in `test/fixtures` were trimmed from the captured responses in
`spikes/02-woolworths-shapes/results/shapes.json` (gitignored): `Aggregations` cut to one entry and
each product's `AdditionalAttributes` cut to a few keys. No cookies. `search-milk.json`,
`product-detail-88436.json` and `trolley-empty.json` are real responses; `trolley-two-items.json`
is synthesised as described above. Edge cases are made in each test by copying a fixture and
changing one field.

## Open questions for Nick

- **Which CAPTCHA does Auth0 show on auth.woolworths.com.au, and from which origin does its frame
  load?** Next time a challenge appears in a normal browser, the frame's `src` in the inspector is
  enough. That origin then goes in `auth.frameOrigins`.
- Does the account have MFA, and by SMS, email or an authenticator app (decision D4)?

## Core change requests

- **A runtime-probe allowance in the tool partition.** Core v2's driver holds every request in
  the run to the request surface and the ceiling, the runtime's own `session.probe` included, so a
  fetch probe on an undeclared path is refused and every login-needing tool fails before it can
  log in. Declaring the probe path would hand it to tool code. Requested: the driver admits
  exactly `GET <home origin><session.probe.path>` (no query) when the runtime makes it, through a
  handle tool code never holds, still held to egress, the breaker and the rate budget, and either
  not counted against `requestsPerRun` or counted separately. Counted, `add_to_cart`'s 401-retry
  path costs eight requests (navigation, four probes, two reads, the write) against a ceiling of
  six; counted apart, the tool's own share is four.
- **Timeouts that end as needsUser, and timing per adapter.** A `waitFor` with an `onTimeout`
  (a needsUser reason) would replace the nested-`when` settles. The flow also needs a
  `flowTimeoutMs` long enough for four 10 s settles plus an SMS (90 s here), and a tool timeout
  longer than that plus the run's paced requests (about 20 s in the worst run); today both are
  runtime-wide constants (`DEFAULT_TOOL_TIMEOUT_MS` 120 s), so a manifest can't say what it needs.
- **An origin-aware condition.** Conditions see only path and query, so "off the login pages" is
  a path test, and an Auth0 page outside the known prefixes is told apart from www by Auth0's
  `main._widget` container. `{ urlOrigin: … }` would make both exact.

- **Serialise a site's write tools.** `add_to_cart` reads then writes an absolute quantity, so
  two parallel calls lose an addition. The runtime should queue `write` and `irreversible` tool
  runs per adapter (reads can stay parallel), and should not retry a write tool after its request
  may have reached the site.
- **Page-initiated requests and the request surface.** Core v2 has the driver hold every request
  in the tool partition, the site's own scripts' included, to the request surface and the ceiling.
  The live homepage makes its own API calls on load (`/api/ui/v2/bootstrap`, `/apis/ui/settings`,
  `/auth/heartbeat`, `acs.woolworths.com.au/rest/v1/delivery`, Akamai sensor POSTs to random
  paths). Declaring them would let tool code read bootstrap's shopper details, and the sensor
  paths can't be declared at all; refusing them may break the page and look odd to Akamai.
  Page-initiated calls probably need their own allowance (egress only, or a separate list that
  tool code can't use), and a ceiling that counts them separately from the tool's.
