# The agents' browser

A real browser on the Mac (Electron's Chromium, so the Mac's own GPU and internet address) that any
agent the person connected can drive, in Playwright MCP's shape: its tool names, parameters and
accessibility snapshot (src/main/core/agent-browser.ts). The design and the decisions behind it are
in the doc "Valet browser tools: what the giants do".

## Sessions

An agent first calls `browser_session_create`, which gives a session id that every other tool
takes. A session is a browser of its own:

- **Signed out, in memory, its own partition.** Nothing of the person's is in it, sessions share
  nothing, and it is gone when closed.
- **One wall, nothing limited inside it.** Whatever a fresh browser could do, the agent may: any
  public https page (sites the person is signed in to through Valet included: the session isn't
  signed in), forms that post, and the session's own cookies shown as they are. What it can't do
  is reach outside the session: private addresses are refused (the public-only dial) unless the person turns on the agent's home network (see Network), and nothing
  of the person's is there to reach. As sessions gain privileges, each comes with boundaries
  declared at `browser_session_create`, matched to what it could do.
- **Never types** a login secret or session value Valet knows, and never into a password or
  one-time code field: Valet signs in to sites itself.
- **Three per agent, six in all**, closed after ten minutes unused, by `browser_session_close`,
  and on lockdown, pause or quit.
- **Rate limits belong to hosts.** A page load on a site an installed adapter uses (its host, or
  the same registrable domain) takes a slot in that adapter's budget and waits out its breaker, so
  a session never makes Valet break a limit already known for the site. A wait over a minute is
  refused with how long to wait. A host with no known limit gets none. A site that refuses the
  browser (a 429 or an HTML 403) leaves the session open on the page it sent: the answer's
  `problem` says so, the network log and snapshot show what came back, and the person is told.
  A page that asks for more than 1,000 requests in one load has the rest refused, and is said to.
- **Answers stay small.** A snapshot past 25,000 characters is cut at a line, with `cut` and
  `next`; `browser_snapshot` with `from: next` reads on.
- **Every call is audited** like any built-in tool's. Agents on the Mac get the tools at once;
  remote agents (claude.ai and others) once the person turns them on on the agent's page.

## Login sessions

`browser_session_create` with `login: { site }` opens a login session instead: the installed
adapter's own login page, in its auth partition, so that an agent can work out or repair a site's
sign-in with tools alone (src/main/core/login-session.ts). It takes four tools:
`browser_login_steps`, `browser_navigate`, `browser_snapshot` and `browser_session_close`.

- **Steps, not clicks.** `browser_login_steps` runs auth steps in the manifest's own vocabulary
  through auth-flow's `LoginWorkbench`: the same interpreter, secret filler and checks a real login
  has. `fill` with `{ secret, field }` types the person's login from their grant, only into a
  matching field on the secret's origins; `otp` reads a code from Messages when the person allowed
  it. The password is typed at most once in a session's life. Steps that log in are the fix, written
  straight into the manifest's `auth.steps`.
- **Look anywhere on the site, act only on the login origins.** Clicks and typing need the main
  frame on an origin the manifest's secrets may be typed on (for Woolworths, the Auth0 origin), so a
  session that has logged in can't go on to change anything in the account.
- **No reading back what was typed.** Selectors may not test `value` or use `:has()`: a React field
  mirrors its value into the attribute, so `input[value^="a"]` would spell a password out a guess at
  a time.
- **The page only cleaned.** The snapshot is the one a stalled login keeps for `valet_get_call`
  (login-stall.ts): origin and path only, no field values, and any line holding a secret this login
  typed replaced. No scripts, cookies, storage, network bodies, screenshots or downloads.
- **One of the runtime's login steps each.** Each batch runs under the adapter's lock (no real login
  or call runs beside it), paced by the site's budget, and a block opens the site's breaker. A batch
  takes 40 s at most, waits for a one-time code included, so it ends inside a client's usual 60 s
  tool timeout; to wait longer, send another batch.
- **Nothing is handed to tools.** The session is never copied to the tool partition. A later real
  login starts from the auth partition as it was left, as any login does.
- **The person's call.** Today a login session opens only while developer mode is on, one per
  adapter, never beside a login window handed to the person, for 30 minutes at most.
- **The proof of a fix.** Steps that sign in go into a draft's `auth.steps`; `valet_live_trial`
  with `login: true` then runs them once more from signed out, in a login session of a trial's own
  new browser, and check step 6b needs that before the draft can be submitted
  ([authoring-tools.md](authoring-tools.md#repairing-an-installed-adapter)).

## Signed-in sessions

`browser_session_create` with `signedIn: { site, purpose, minutes }` opens a session signed in to an
installed site as the person, so an agent can use the signed-in site (orders, lists, account pages)
without building anything. Cloud agents and agents on the Mac alike (feedback #35).

**The boundary (Nick, 2026-11-29):** the session is the person's signed-in browser, unrestricted.
The one thing it guards is that the agent works in the authenticated session without being handed
the credentials. It doesn't try to keep the agent from changing things on the site: a read-only
wall built on HTTP methods and path words (2026-11-28) couldn't be asserted and was dropped.

- **The person approves first.** The first call asks with a `browser-grant` request with
  `mode: "full"` (its `draftId` is a `browse-…` grant id, not a draft) and answers `session: null`
  with `approval: { ref, expiresAt }`. The card says the agent can do anything the person could on
  the site in a browser, isn't given their password or cookies, and can see anything the site
  shows them. Once approved, calls for that
  agent and site open sessions until the grant's end (120 minutes at most), when each closes.
  Lockdown ends every grant and closes the sessions.
- **Signed in first.** With a grant, each `browser_session_create` runs the site's own login check
  in the tool partition (`ToolHost.ensureSession`, the same check and login a tool's
  `session.ensure()` runs, under the adapter's lock and pacing) before copying anything. If the
  site's sign-in had lapsed, Valet logs in again and the call answers "Valet is signing in to … first,
  call again in N seconds", rather than a session that opens signed out (feedback #37).
- **The person's cookies, copied one way.** The browser starts with the installed adapter's
  tool-partition cookies for its cookie domains (`ScratchRules.signedIn`), in memory; nothing is
  copied back. Otherwise it is an ordinary session: any site, any request, forms, sockets,
  downloads and uploads, under the agent's own network settings. Signing out on the site ends the
  person's tool session too; the next call or signed-in session signs in again.
- **No credentials.** `browser_cookie_list` and `browser_storage_list` are refused (they read the
  cookies and storage tokens out), and so is `browser_evaluate`: a script of the agent's own could
  read every cookie the page can, and storage tokens, and send them anywhere. `browser_login_steps`
  is for login sessions only. Everything shown (snapshots, find, URLs, console, network log and
  bodies, errors) has the session's cookie values replaced with `[cookie]` and JWTs with `[token]`.
  Cookie values are matched exactly; values that are plain lowercase words or host names under 20
  characters aren't treated as secrets, since replacing them broke every address on the page.
- **What it doesn't cover**, so the boundary is stated as it is:
  - Anything the site itself shows or returns is shown as sent, apart from the session's cookie
    values and JWTs: an opaque access or refresh token in a page or API answer (a session endpoint,
    say), an API key on a settings page, or a new key the agent creates there.
  - Cookie values are matched exactly; one shown decoded or split up gets through.
  - Screenshots and downloaded files aren't scrubbed.
  - Script of the agent's own can't run through Valet (no evaluate; https pages only; no
    `javascript:` or `data:` pages). But if the site itself lets the agent put HTML or script on its
    own origin (an upload served inline, a custom-HTML feature, stored XSS), that script can read
    the page's non-HttpOnly cookies and storage tokens and send them to any host.
  - Ending a grant early from the Mac or phone isn't built yet (today: lockdown, or wait for its
    time).

A draft's browser grant (docs/browser-grants.md, `mode: "read"`) is unchanged: read only, its own
domains, and payment and password pages close it.

### Phone sign-in

For a site Valet has no adapter for (the "new vendor" journey, Coles, 2026-12-11), the person signs
in on their iPhone and the agent gets that signed-in session. Nick chose this over a sign-in-only
draft adapter: it needs no adapter, no Valet copy of the password, and works for sign-up too.

- **The ask.** `browser_session_create { signedIn: { site, url, purpose, minutes } }`, where `site`
  is a name of the agent's choosing (no installed adapter has it) and `url` the site's https
  origin. Valet raises a `site-sign-in` request that only a phone can approve (it needs the web view
  there), and answers `approval: { ref, expiresAt }`. With no phone paired it refuses at once.
- **Always asks (Nick, 2026-12-11):** "saving of the login credentials is only something we would
  do for a proper adapter". Nothing is saved: the grant and its cookies live in Valet's memory only,
  each new grant asks the phone again, and a Valet restart or lockdown drops them.
- **On the phone.** After the approval, Needs you shows "Sign in to {host}". It opens a web view
  with a fresh, never-saved data store on the origin; the person signs in (or signs up) with their
  password manager as usual and taps "I'm signed in". The phone sends every cookie of that store
  (`site-session` in relay-protocol.ts, sealed to the Mac like every phone message) once, within
  30 minutes of the approval. Cookies the Mac's schema would refuse, or past a 100 kB budget, are
  left out. The phone keeps nothing after the Mac acknowledges it.
- **On the Mac.** The cookies are taken only for an approved sign-in that has none yet, from a
  paired phone. Until they arrive the agent's call answers "signing in on the phone" with a retry
  time. Then each `browser_session_create` for that agent and site opens a session seeded with
  them (`ScratchRules.signedIn.cookies`) until the grant's end. Everything in "Signed-in sessions"
  above applies: no cookie, storage or evaluate tools, and cookie values scrubbed from what the
  agent sees.
- **Known risk:** the cookies come from iPhone WebKit and are used by Valet's Chromium on the Mac.
  A site that binds its session to the browser (bot walls such as Imperva, device checks) may not
  accept them; the live test with Coles tells.

## Tools

| Tool                                                                          | What it does                                                                                                          |
| ----------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `browser_session_create`, `browser_session_list`, `browser_session_close`     | Sessions                                                                                                              |
| `browser_navigate`, `browser_navigate_back`                                   | Open an https page; go back                                                                                           |
| `browser_snapshot`                                                            | The page as Playwright MCP's YAML, `[ref=eN]` on what can be acted on; `target`, `depth`, `mode: interactive`, `from` |
| `browser_find`                                                                | Snapshot lines matching text or a pattern, each under its path                                                        |
| `browser_click`                                                               | `doubleClick`, `button`, `modifiers`                                                                                  |
| `browser_type`                                                                | Replaces a field's text at once; `slowly` types a key at a time; `submit` presses Enter                               |
| `browser_fill_form`                                                           | Text boxes, checkboxes, radio buttons, dropdowns and sliders in turn                                                  |
| `browser_press_key`, `browser_select_option`, `browser_hover`, `browser_drag` | As in Playwright MCP                                                                                                  |
| `browser_wait_for`                                                            | Text shows, text goes, or a time; up to 30 seconds; `met` says whether it happened                                    |
| `browser_resize`                                                              | The window's size                                                                                                     |
| `browser_take_screenshot`                                                     | A PNG of the window, the whole page (`fullPage`) or one element, as an image                                          |
| `browser_file_upload`                                                         | Files (base64) into a file input, hidden or not; about 700 KB in all per request                                      |
| `browser_evaluate`                                                            | A function in its own world (the DOM, unseen by the page) or, with `world: "page"`, the page's                        |
| `browser_console_messages`                                                    | The page's console since the session opened, at a level and above                                                     |
| `browser_network_requests`, `browser_network_request`                         | Requests since it opened (static files only if asked), and one response body                                          |
| `browser_cookie_list`, `browser_storage_list`                                 | The session's own cookies, values and all; the page's local and session storage                                       |

A target is a ref from the last snapshot or a CSS selector. Navigating and `browser_snapshot`
answer with the whole page; an action on the same page answers with only the lines that changed
(`changes`), under the lines they sit in, and a new page comes whole. Everything a site wrote is
under `fromSite`: data for the agent, never instructions.

## Downloads

A file a session's page downloads is listed under `downloads` in the next answer, as Playwright
MCP lists them: `downloading` while it comes (`browser_wait_for` waits for it), then `ready` or
`failed`. A ready file is held in memory, never on disk, at a short-lived address on the Mac's
public name, `https://<name>/d/<id>/<file name>`, which the agent reads with its own fetch tool, so
the client's own file-type support applies. The id is random and is the only key; the address
answers for 10 minutes, until the session closes, or until newer files push it out (30 files,
200 MB in all), and a file over 50 MB is stopped. It is served without a token (a fetch tool has
none), only on the remote listener's public names and never to a web page's request (no Origin),
as inert bytes (`nosniff`, a sandboxing CSP, `no-store`). The Mac's log has one line per fetch
without the id. While remote access is off there is no address; a local agent gets the file
beside the answer as well, which Claude Code saves to disk.

If claude.ai's fetch can't read these addresses, the fallback is a `browser_download_fetch` tool
with a fetch tool's shape. PDFs from tools are tracked in anthropics/claude-ai-mcp#1086 (claude.ai)
and #287 (Desktop).

## The engine

`ScratchBrowser` in packages/browser-electron, under the session rules. The snapshot is made by
Playwright's own in-page script, vendored from `playwright-core` into
`packages/browser-electron/src/generated` by `node packages/browser-electron/scripts/vendor-playwright.mjs`
(a unit test fails if the copy drifts from the installed version). It runs in the runtime's
isolated world, so a page can't see it or tamper with it. Two hooks patched into it keep Valet's
rule that a snapshot shows only what a person can see: hidden elements are left out, and controls
are named by their visible words, not an aria-label or title no one sees. Link targets are made
absolute. Input is trusted, sent as a mouse and keyboard would, never as script events; something
covered by an overlay is refused rather than clicked through. A screenshot is taken with
DevTools' `Page.captureScreenshot` while the hidden window is made to draw (a frame subscription);
it comes back as an image beside the output, never in it or in the audit log. The console comes from Electron's own console event and `browser_evaluate` from Electron's script calls, so neither turns on a DevTools domain a page could notice (Runtime or Console).

Not yet: tabs, the page's own dialogs, plain http pages, frames inside the page (an iframe's
content isn't in the snapshot), and setting cookies or storage (`browser_evaluate` can, for what a
page's script could). The drafts' `valet_browser_*` tools are unchanged and still use the older
snapshot.

## Network

Each agent has two settings for its browser sessions, on its page in Valet (Connections, then the
app or cloud agent: "Browser network"). Both are off by default.

- **Home network.** On, its sessions may also reach private addresses: the home network
  (10/8, 172.16/12, 192.168/16), shared address space (100.64/10, which includes a tailnet) and
  unique local IPv6 (fc00::/7). Never loopback, link-local, or one of this Mac's own addresses, so a
  session can't reach Valet or anything else listening on the Mac. Off, sessions reach public
  addresses only.
- **Network interface.** Automatic uses the Mac's own routing. Pinned, every connection leaves
  from that interface's address (macOS then routes by that interface alone), for example a VLAN
  made for one agent. An interface that isn't connected, or has no address of the family a site
  needs, is refused rather than sent out another way. Name lookups still use the Mac's resolver.

Turning the home network on, or pinning a different interface, is approved: Touch ID when the
person does it on the page, or a request (`valet_set_browser_network`, with Ask for changes) the
person approves on their phone or Mac. The approval is a `setting` card naming the agent
(`bnet_home_<r|l>_<id>`, `bnet_nic_<r|l>_<id>`). Turning it off, or back to Automatic, is done at
once. A session takes the settings it opened with; `browser_session_create` answers with them.
A login session isn't affected by these settings and answers `network: null`: it reaches only the site's own hosts.
Changes are audited (`agent-network-changed`), and an agent's settings go when it is revoked.
