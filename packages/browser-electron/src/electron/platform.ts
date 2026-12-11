// BrowserPlatform over real Electron. Kept thin: every decision lives in the pure modules, and this
// file only forwards. It is covered by the e2e suite, not unit tests.

import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  app,
  BrowserWindow,
  session as electronSession,
  net,
  type Session,
  type WebContents,
  webFrameMain,
} from 'electron'
import { type Dial, startEgressProxy } from '../egress-proxy'
import type { KeyPress } from '../keys'
import type {
  BrowserPlatform,
  BrowserSurface,
  ConsoleMessage,
  CookieRecord,
  CookieSetDetails,
  DownloadEvent,
  FixtureResponse,
  FrameHandle,
  HeaderList,
  KeyEvents,
  LoadResult,
  MouseInput,
  NavigationEvent,
  NetworkResponse,
  ObservedResponse,
  OutgoingRequest,
  PartitionSession,
  PendingNavigation,
  ProxyHandle,
  RendererGone,
  SessionFetchRequest,
  SessionFetchResponse,
  StorageValue,
  UserAgentOverride,
} from '../platform'
import { chromeRequestHeaders } from '../user-agent'

/** The longest a screenshot may take before it is given up. */
const SCREENSHOT_TIMEOUT_MS = 15_000

// keyDown and keyUp need a key code, which Electron derives from the character on a US layout.
// Anything outside printable ASCII has none, so it goes as a char event alone.
const US_KEY = /^[\x20-\x7e]$/

// Isolated worlds on the main frame. 0 is the page's own world and 999 is Electron's preload world.
// The runtime's scripts and adapter code get a world each, so adapter code can't patch the fetch,
// JSON or Storage that the runtime's FETCH, EXTRACT and storage scripts use.
const RUNTIME_WORLD_ID = 1000
const ADAPTER_WORLD_ID = 1001

export interface ElectronPlatformOptions {
  /** Where the egress proxy connects an allowed CONNECT. The e2e suite maps its test hosts here. */
  readonly dial?: Dial
}

export function electronPlatform(options: ElectronPlatformOptions = {}): BrowserPlatform {
  const sessions = new Map<string, ElectronPartition>()
  return {
    chromeVersion: process.versions.chrome,
    os: process.platform,
    systemVersion: process.getSystemVersion(),
    arch: process.arch,
    startProxy: (allow, dial) => {
      const chosen = dial ?? options.dial
      return startEgressProxy({ allow, ...(chosen === undefined ? {} : { dial: chosen }) })
    },
    session(partition) {
      let wrapped = sessions.get(partition)
      if (wrapped === undefined) {
        wrapped = new ElectronPartition(electronSession.fromPartition(partition))
        sessions.set(partition, wrapped)
      }
      return wrapped
    },
    openSurface: (partition) => new ElectronSurface(partition),
    setDefaultUserAgent: (userAgent) => {
      app.userAgentFallback = userAgent
    },
  }
}

class ElectronPartition implements PartitionSession {
  private readonly headers: [string, string][] = []
  private watcher: ((response: ObservedResponse) => void) | null = null
  private listening = false
  private downloads: { readonly maxBytes: number; readonly listener: (event: DownloadEvent) => void } | null =
    null

  constructor(private readonly ses: Session) {}

  setUserAgent(userAgent: string, acceptLanguages: string): void {
    this.ses.setUserAgent(userAgent, acceptLanguages)
  }

  presentAsChrome(hints: HeaderList): void {
    this.ses.webRequest.onBeforeSendHeaders((details, callback) => {
      try {
        callback({
          requestHeaders: chromeRequestHeaders(details.resourceType, details.requestHeaders, hints),
        })
      } catch {
        callback({})
      }
    })
  }

  harden(): void {
    this.ses.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
    this.ses.setPermissionCheckHandler(() => false)
    this.ses.on('will-download', (event, item) => {
      const accept = this.downloads
      if (accept === null) event.preventDefault()
      else keepDownload(item, accept.maxBytes, accept.listener)
    })
  }

  acceptDownloads(maxBytes: number, listener: (event: DownloadEvent) => void): void {
    this.downloads = { maxBytes, listener }
  }

  filterRequests(allow: (request: OutgoingRequest) => boolean | Promise<boolean>): void {
    this.ses.webRequest.onBeforeRequest((details, callback) => {
      let decision: boolean | Promise<boolean>
      try {
        decision = allow({
          url: details.url,
          method: details.method,
          resourceType: details.resourceType,
          id: details.id,
        })
      } catch {
        decision = false
      }
      if (typeof decision === 'boolean') {
        callback({ cancel: !decision })
        return
      }
      decision.then(
        (allowed) => callback({ cancel: !allowed }),
        () => callback({ cancel: true }),
      )
    })
  }

  watchResponses(listener: (response: ObservedResponse) => void): void {
    this.watcher = listener
    this.listenForHeaders()
  }

  async useProxy(proxy: ProxyHandle): Promise<void> {
    // "<-loopback>" removes Chromium's implicit direct route to localhost, so loopback goes through
    // the proxy too, and is refused there like any other undeclared host.
    await this.ses.setProxy({ mode: 'fixed_servers', proxyRules: proxy.url, proxyBypassRules: '<-loopback>' })
    await this.ses.closeAllConnections()
  }

  serveOnly(answer: (url: string) => FixtureResponse | null): void {
    this.ses.protocol.handle('https', (request) => {
      const found = answer(request.url)
      return new Response(found?.body ?? 'Not in this case.', {
        status: found?.status ?? 404,
        headers: {
          'content-type': found?.contentType ?? 'text/plain',
          // The fixture's own scripts never run: tool code reads the page as the site sent it.
          'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data:",
        },
      })
    })
  }

  addResponseHeader(name: string, value: string): void {
    this.headers.push([name, value])
    this.listenForHeaders()
  }

  /**
   * The session's one onHeadersReceived listener, for both jobs. Headers rather than onCompleted:
   * a request cancelled or failed after its headers arrived (a page navigating away, a stopped
   * load) never completes, and its status would go unseen.
   */
  private listenForHeaders(): void {
    if (this.listening) return
    this.listening = true
    this.ses.webRequest.onHeadersReceived((details, callback) => {
      try {
        const header = Object.entries(details.responseHeaders ?? {}).find(
          ([name]) => name.toLowerCase() === 'content-type',
        )
        this.watcher?.({
          url: details.url,
          method: details.method,
          resourceType: details.resourceType,
          status: details.statusCode,
          contentType: header?.[1]?.[0] ?? null,
        })
      } catch {
        // A watcher's failure must not hold the response.
      }
      if (this.headers.length === 0) {
        callback({})
        return
      }
      const responseHeaders = { ...details.responseHeaders }
      for (const [headerName, headerValue] of this.headers) responseHeaders[headerName] = [headerValue]
      callback({ responseHeaders })
    })
  }

  getCookies(): Promise<readonly CookieRecord[]> {
    return this.ses.cookies.get({})
  }

  setCookie(details: CookieSetDetails): Promise<void> {
    return this.ses.cookies.set({ ...details })
  }

  fetch(request: SessionFetchRequest): Promise<SessionFetchResponse> {
    return new Promise((resolve) => {
      let settled = false
      let client: Electron.ClientRequest | null = null
      // Settles first and only then aborts, so that the abort's own event can't overtake the answer.
      const finish = (response: SessionFetchResponse, abort = false) => {
        if (settled) return
        settled = true
        request.signal.removeEventListener('abort', onAbort)
        resolve(response)
        if (abort) client?.abort()
      }
      const onAbort = () => finish({ kind: 'failed', failure: 'aborted' }, true)
      if (request.signal.aborted) {
        finish({ kind: 'failed', failure: 'aborted' })
        return
      }
      request.signal.addEventListener('abort', onAbort, { once: true })
      try {
        client = net.request({
          method: 'GET',
          url: request.url,
          session: this.ses,
          // The session's cookies go out, and what the response sets is kept, as for the page.
          credentials: 'include',
          // A cached answer from before a login or logout would make the probe lie.
          cache: 'no-store',
          // The page's default. Chromium refuses an explicit Referer this policy wouldn't send.
          referrerPolicy: 'strict-origin-when-cross-origin',
          // Every redirect comes back to the caller, which decides about the next hop itself.
          redirect: 'manual',
          // The page's origin: Chromium computes Sec-Fetch-Site from it, in place of the header's
          // placeholder value.
          origin: request.initiator,
        })
        // setHeader keeps the order and the case. The network stack puts the Referer straight after
        // these, then Accept-Encoding and the cookies, as Chrome sends a page's fetch().
        for (const [name, value] of request.headers) client.setHeader(name, value)
        if (request.referrer !== null) client.setHeader('Referer', request.referrer)
      } catch {
        finish({ kind: 'failed', failure: 'network' }, true)
        return
      }
      const current = client
      current.on('redirect', (_status, _method, location) =>
        finish({ kind: 'redirect', location: String(location) }, true),
      )
      // HTTP authentication is never answered: cancel it.
      current.on('login', (_info, callback) => callback())
      current.on('error', () => finish({ kind: 'failed', failure: 'network' }))
      current.on('abort', () => finish({ kind: 'failed', failure: 'aborted' }))
      current.on('response', (response) => {
        const chunks: Buffer[] = []
        let size = 0
        response.on('data', (chunk: Buffer) => {
          if (settled) return
          size += chunk.length
          if (size > request.maxBytes) {
            finish({ kind: 'failed', failure: 'too-large' }, true)
            return
          }
          chunks.push(chunk)
        })
        response.on('end', () => {
          const header = response.headers['content-type']
          const contentType = Array.isArray(header) ? (header[0] ?? null) : (header ?? null)
          finish({ kind: 'response', status: response.statusCode, contentType, body: Buffer.concat(chunks) })
        })
        response.on('error', () => finish({ kind: 'failed', failure: 'network' }))
        response.on('aborted', () => finish({ kind: 'failed', failure: 'aborted' }))
      })
      current.end()
    })
  }

  onCookieChanged(listener: (cookie: CookieRecord) => void): void {
    // A removal (expired, overwritten, evicted, explicit) carries the value that was removed.
    this.ses.cookies.on('changed', (_event, cookie) => listener(cookie))
  }
}

/**
 * Saves one download to a fresh temporary folder (never where the person keeps files, and never
 * with a save dialog: the path is set before will-download returns), reads it into memory when it
 * is done, and deletes the folder whatever happened.
 */
function keepDownload(
  item: Electron.DownloadItem,
  maxBytes: number,
  listener: (event: DownloadEvent) => void,
): void {
  const id = randomUUID()
  const name = item.getFilename()
  let dir: string
  try {
    dir = mkdtempSync(join(tmpdir(), 'valet-download-'))
  } catch {
    item.cancel()
    return
  }
  const path = join(dir, 'file')
  item.setSavePath(path)
  const remove = () => rmSync(dir, { recursive: true, force: true })
  let big = false
  const check = () => {
    if (big || (item.getTotalBytes() <= maxBytes && item.getReceivedBytes() <= maxBytes)) return
    big = true
    item.cancel()
  }
  item.on('updated', check)
  item.once('done', (_event, state) => {
    const failed = (reason: 'too-large' | 'cancelled' | 'interrupted') => {
      remove()
      listener({ kind: 'failed', id, name, reason })
    }
    if (big) return failed('too-large')
    if (state !== 'completed') return failed(state === 'cancelled' ? 'cancelled' : 'interrupted')
    readFile(path).then(
      (data) => {
        if (data.length > maxBytes) return failed('too-large')
        remove()
        listener({ kind: 'done', id, name, mimeType: item.getMimeType(), data })
      },
      () => failed('interrupted'),
    )
  })
  listener({ kind: 'started', id, name })
  check()
}

class ElectronSurface implements BrowserSurface {
  private readonly window: BrowserWindow
  private readonly contents: WebContents
  private guard: (navigation: PendingNavigation) => boolean = () => true
  private closeHandler: (() => boolean) | null = null
  private readonly navigationListeners: ((event: NavigationEvent) => void)[] = []
  private readonly destroyedHandlers: (() => void)[] = []
  private handedToPerson = false
  private readonly goneHandlers: ((gone: RendererGone) => void)[] = []

  constructor(partition: string) {
    // Hidden but headed: headless gets fingerprinted, a hidden window doesn't (the earlier app).
    this.window = new BrowserWindow({
      show: false,
      width: 1280,
      height: 900,
      webPreferences: {
        partition,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        nodeIntegrationInSubFrames: false,
        webviewTag: false,
        // The spellchecker can send typed words to a service; usernames and codes are typed here.
        spellcheck: false,
        devTools: false,
        backgroundThrottling: false,
        // alert(), confirm() and prompt() return at once (confirm() answers Cancel). On macOS a dialog
        // is a sheet on its window, and showing one shows the hidden window with it; and while it is
        // open the page is stuck in it, so every later load waits forever. Yahoo's quote page
        // confirm()s "There was a problem loading the page" when the scripts we block don't load.
        disableDialogs: true,
        navigateOnDragDrop: false,
      },
    })
    const contents = this.window.webContents
    this.contents = contents
    // Only show() (a login handed to the person) may put this window on screen. Anything else that
    // shows it, such as a native dialog the page opened, is undone at once.
    this.window.on('show', () => {
      if (!this.handedToPerson) this.window.hide()
    })
    // With a proxy set (the tool partition's), WebRTC may then only use TCP through it, where the
    // egress list applies; UDP, which no proxy here carries, is off.
    contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp')
    contents.setWindowOpenHandler(() => ({ action: 'deny' }))
    contents.on('will-frame-navigate', (event) => {
      if (!this.guard({ url: event.url, isMainFrame: event.isMainFrame })) event.preventDefault()
    })
    contents.on('will-navigate', (event) => {
      if (!this.guard({ url: event.url, isMainFrame: true })) event.preventDefault()
    })
    contents.on('will-redirect', (event) => {
      if (!this.guard({ url: event.url, isMainFrame: event.isMainFrame })) event.preventDefault()
    })
    contents.on('did-frame-navigate', (_event, url, _code, _status, isMainFrame, processId, routingId) => {
      const frame = isMainFrame ? contents.mainFrame : webFrameMain.fromId(processId, routingId)
      const frameNodeId = frame === undefined || frame === null ? null : String(frame.frameTreeNodeId)
      this.emit({ kind: 'commit', url, isMainFrame, frameNodeId })
    })
    contents.on('did-redirect-navigation', (event) => {
      const frameNodeId = event.frame === null ? null : String(event.frame.frameTreeNodeId)
      this.emit({ kind: 'redirect', url: event.url, isMainFrame: event.isMainFrame, frameNodeId })
    })
    this.window.on('close', (event) => {
      if (this.closeHandler?.() === true) event.preventDefault()
    })
    this.window.on('closed', () => {
      for (const handler of [...this.destroyedHandlers]) handler()
    })
    contents.on('render-process-gone', (_event, details) => {
      // A window that closes ends its renderer cleanly; only a page that died while open is gone.
      if (details.reason === 'clean-exit') return
      const gone = { reason: details.reason, exitCode: details.exitCode }
      for (const handler of [...this.goneHandlers]) {
        try {
          handler(gone)
        } catch {
          // One handler's failure must not keep the others from hearing of it.
        }
      }
    })
  }

  async load(url: string): Promise<LoadResult> {
    const once = () =>
      this.contents.loadURL(url).then(
        (): LoadResult & { failedUrl?: string } => ({ ok: true }),
        (error: unknown): LoadResult & { failedUrl?: string } => {
          const { code, url: failedUrl } = error as { code?: unknown; url?: unknown }
          return {
            ok: false,
            code: typeof code === 'string' ? code : 'ERR_FAILED',
            ...(typeof failedUrl === 'string' ? { failedUrl } : {}),
          }
        },
      )
    // Electron settles loadURL on the main frame's next failure, whichever navigation it was: one
    // the page started just before (a cancelled location= or form POST) can fail in our place and
    // hand us its ERR_BLOCKED_BY_CLIENT. Such a failure names neither our URL nor a redirect of
    // ours: wait for that navigation to settle and load ours again, once.
    const ours = [url]
    const redirected = (event: { url: string; isMainFrame: boolean }) => {
      if (event.isMainFrame) ours.push(event.url)
    }
    this.contents.on('did-redirect-navigation', redirected)
    const first = await once().finally(() =>
      this.contents.removeListener('did-redirect-navigation', redirected),
    )
    // Only a refusal: an ERR_ABORTED is already waited out by PageCore.load, and loading again then
    // would reload a page the step may already be using.
    const failedUrl = first.ok || first.code !== 'ERR_BLOCKED_BY_CLIENT' ? undefined : first.failedUrl
    if (failedUrl === undefined || ours.some((u) => sameUrl(u, failedUrl))) return strip(first)
    if (this.isLoading()) await this.nextStopLoading()
    return strip(await once())
  }

  isLoading(): boolean {
    return !this.contents.isDestroyed() && this.contents.isLoading()
  }

  nextStopLoading(): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        this.contents.removeListener('did-stop-loading', done)
        removeDestroyed()
        resolve()
      }
      const removeDestroyed = this.onDestroyed(done)
      this.contents.once('did-stop-loading', done)
    })
  }

  stop(): void {
    if (!this.contents.isDestroyed()) this.contents.stop()
  }

  url(): string {
    return this.contents.isDestroyed() ? '' : this.contents.getURL()
  }

  frames(): readonly FrameHandle[] {
    if (this.contents.isDestroyed()) return []
    let main: Electron.WebFrameMain
    let subtree: Electron.WebFrameMain[]
    try {
      // After the renderer dies, Electron throws on any access to the main frame ("Render frame was
      // disposed before WebFrameMain could be accessed"): a dead page has no frames.
      main = this.contents.mainFrame
      subtree = [
        main,
        ...main.framesInSubtree.filter((frame) => frame.frameTreeNodeId !== main.frameTreeNodeId),
      ]
    } catch {
      return []
    }
    return subtree.map((frame, index): FrameHandle => {
      const parentId = frame.parent?.frameTreeNodeId
      return {
        id: frame.frameToken,
        nodeId: String(frame.frameTreeNodeId),
        origin: frame.origin,
        url: frame.url,
        parentIndex:
          index === 0 ? null : subtree.findIndex((candidate) => candidate.frameTreeNodeId === parentId),
        receivesInput: index === 0 || frame.processId === main.processId,
        run: (code) => {
          // Touching a destroyed frame can take the main process down with it.
          if (this.contents.isDestroyed() || frame.isDestroyed() || frame.detached) {
            return Promise.reject(new Error('frame is gone'))
          }
          return index === 0
            ? this.contents.executeJavaScriptInIsolatedWorld(RUNTIME_WORLD_ID, [{ code }])
            : frame.executeJavaScript(code)
        },
        runAdapter: (code) => {
          if (index !== 0) return Promise.reject(new Error('adapter code runs in the main frame only'))
          if (this.contents.isDestroyed() || frame.isDestroyed() || frame.detached) {
            return Promise.reject(new Error('frame is gone'))
          }
          return this.contents.executeJavaScriptInIsolatedWorld(ADAPTER_WORLD_ID, [{ code }])
        },
        runPage: (code) => {
          if (index !== 0) return Promise.reject(new Error('page scripts run in the main frame only'))
          if (this.contents.isDestroyed() || frame.isDestroyed() || frame.detached) {
            return Promise.reject(new Error('frame is gone'))
          }
          return frame.executeJavaScript(code)
        },
      }
    })
  }

  focusedFrameId(): string | null {
    if (this.contents.isDestroyed()) return null
    try {
      return this.contents.focusedFrame?.frameToken ?? null
    } catch {
      return null
    }
  }

  click(x: number, y: number): void {
    this.contents.sendInputEvent({ type: 'mouseMove', x, y })
    this.contents.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 })
    this.contents.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 })
  }

  sendChar(char: string, events: KeyEvents): void {
    const full = events === 'full' && US_KEY.test(char)
    if (full) this.contents.sendInputEvent({ type: 'keyDown', keyCode: char })
    this.contents.sendInputEvent({ type: 'char', keyCode: char })
    if (full) this.contents.sendInputEvent({ type: 'keyUp', keyCode: char })
  }

  mouse(event: MouseInput): void {
    const { x, y } = event
    const modifiers = [...(event.modifiers ?? [])]
    if (event.type === 'move') {
      this.contents.sendInputEvent({ type: 'mouseMove', x, y, modifiers })
      return
    }
    this.contents.sendInputEvent({
      type: event.type === 'down' ? 'mouseDown' : 'mouseUp',
      x,
      y,
      button: event.button ?? 'left',
      clickCount: event.clickCount ?? 1,
      modifiers,
    })
  }

  pressKey(key: KeyPress): void {
    const modifiers = [...key.modifiers]
    this.contents.sendInputEvent({ type: 'keyDown', keyCode: key.keyCode, modifiers })
    if (key.char !== null) this.contents.sendInputEvent({ type: 'char', keyCode: key.char, modifiers })
    this.contents.sendInputEvent({ type: 'keyUp', keyCode: key.keyCode, modifiers })
  }

  async screenshot(options: {
    readonly fullPage: boolean
    readonly clip: {
      readonly x: number
      readonly y: number
      readonly width: number
      readonly height: number
    } | null
  }): Promise<Buffer | null> {
    const contents = this.contents
    if (contents.isDestroyed() || !contents.debugger.isAttached()) return null
    // A hidden window draws no frames, so a capture would wait for one forever. Subscribing to its
    // frames makes it draw (still hidden) while the picture is taken; and it is given up after a
    // while rather than hang the call.
    let timer: NodeJS.Timeout | undefined
    try {
      contents.beginFrameSubscription(false, () => undefined)
      const capture = contents.debugger.sendCommand('Page.captureScreenshot', {
        format: 'png',
        captureBeyondViewport: options.fullPage || options.clip !== null,
        ...(options.clip === null ? {} : { clip: { ...options.clip, scale: 1 } }),
      }) as Promise<{ data?: unknown }>
      const late = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), SCREENSHOT_TIMEOUT_MS)
      })
      const answer = await Promise.race([capture, late])
      return answer !== null && typeof answer.data === 'string' ? Buffer.from(answer.data, 'base64') : null
    } catch {
      return null
    } finally {
      clearTimeout(timer)
      if (!contents.isDestroyed()) contents.endFrameSubscription()
    }
  }

  canGoBack(): boolean {
    return !this.contents.isDestroyed() && this.contents.navigationHistory.canGoBack()
  }

  goBack(): void {
    if (this.canGoBack()) this.contents.navigationHistory.goBack()
  }

  setSize(width: number, height: number): void {
    if (!this.window.isDestroyed()) this.window.setContentSize(width, height)
  }

  async insertText(text: string): Promise<void> {
    await this.contents.insertText(text)
  }

  async overrideUserAgent(override: UserAgentOverride): Promise<void> {
    // The override lasts while the debugger stays attached, which is the window's lifetime, and
    // applies to every navigation after it. It reaches only the page's own target, though: a
    // worker or an out-of-process (cross-site) iframe is a target of its own, and would otherwise
    // show Electron's UA and the Mac's languages. So every such target is attached as it starts,
    // paused, given the same override, and only then let run. Shared workers aren't the page's
    // children, so they are found by discovery instead, in this partition only, and attached
    // once they are already running.
    const devtools = await this.devtools()
    const own = targetContext(await devtools.sendCommand('Target.getTargetInfo'))
    devtools.on('message', (_event, method: string, params: unknown) => {
      if (method === 'Target.attachedToTarget') {
        const child = attachedTarget(params)
        if (child !== null) void this.overrideChild(devtools, child, override)
      }
      if (method === 'Target.targetCreated') {
        const shared = sharedWorkerIn(params, own)
        if (shared !== null) {
          devtools.sendCommand('Target.attachToTarget', { targetId: shared, flatten: true }).catch(() => {})
        }
      }
    })
    await devtools.sendCommand('Emulation.setUserAgentOverride', override)
    await devtools.sendCommand('Target.setAutoAttach', AUTO_ATTACH)
    if (own !== null) {
      await devtools.sendCommand('Target.setDiscoverTargets', {
        discover: true,
        filter: [{ type: 'shared_worker' }],
      })
    }
  }

  async watchStorage(listener: (value: StorageValue) => void): Promise<void> {
    const devtools = await this.devtools()
    devtools.on('message', (_event, method: string, params: unknown, sessionId?: string) => {
      // Only the page's own target: DOMStorage isn't enabled on any other.
      if (sessionId !== undefined && sessionId !== '') return
      for (const value of storageValues(method, params)) listener(value)
    })
    await devtools.sendCommand('DOMStorage.enable')
  }

  async storageSettled(): Promise<void> {
    // The protocol answers in order on one session, so once this command is answered, every
    // storage event the page sent before it has been delivered.
    if (this.contents.isDestroyed() || !this.contents.debugger.isAttached()) return
    await this.contents.debugger.sendCommand('DOMStorage.enable')
  }

  onConsole(listener: (message: ConsoleMessage) => void): void {
    this.contents.on('console-message', (details) => {
      try {
        listener({
          level: details.level,
          text: details.message,
          source: details.sourceId,
          line: details.lineNumber,
        })
      } catch {
        // A listener's failure is not the page's.
      }
    })
  }

  async watchNetwork(listener: (response: NetworkResponse) => void): Promise<void> {
    const devtools = await this.devtools()
    const methods = new Map<string, string>()
    devtools.on('message', (_event, method: string, params: unknown, sessionId?: string) => {
      if (sessionId !== undefined && sessionId !== '') return
      const p = (params ?? {}) as {
        requestId?: unknown
        type?: unknown
        request?: { method?: unknown }
        response?: { url?: unknown; status?: unknown; mimeType?: unknown }
      }
      const id = typeof p.requestId === 'string' ? p.requestId : null
      if (id === null) return
      if (method === 'Network.requestWillBeSent') {
        if (typeof p.request?.method === 'string') methods.set(id, p.request.method)
        if (methods.size > 5000) methods.delete(methods.keys().next().value as string)
        return
      }
      if (method !== 'Network.responseReceived') return
      const response = p.response
      if (typeof response?.url !== 'string' || typeof response.status !== 'number') return
      listener({
        id,
        url: response.url,
        method: methods.get(id) ?? 'GET',
        resourceType: typeof p.type === 'string' ? p.type : 'Other',
        status: response.status,
        mimeType: typeof response.mimeType === 'string' ? response.mimeType : null,
      })
    })
    await devtools.sendCommand('Network.enable', {
      maxTotalBufferSize: 20_000_000,
      maxResourceBufferSize: 2_000_000,
    })
  }

  async responseBody(id: string): Promise<{ readonly body: string; readonly base64: boolean } | null> {
    if (this.contents.isDestroyed() || !this.contents.debugger.isAttached()) return null
    try {
      const answer = (await this.contents.debugger.sendCommand('Network.getResponseBody', {
        requestId: id,
      })) as { body?: unknown; base64Encoded?: unknown }
      return typeof answer.body === 'string'
        ? { body: answer.body, base64: answer.base64Encoded === true }
        : null
    } catch {
      return null
    }
  }

  focus(): void {
    this.contents.focus()
  }

  show(title: string): void {
    this.window.setTitle(title)
    this.handedToPerson = true
    this.window.show()
  }

  hide(): void {
    this.handedToPerson = false
    this.window.hide()
  }

  onCloseRequested(handler: () => boolean): () => void {
    this.closeHandler = handler
    return () => {
      if (this.closeHandler === handler) this.closeHandler = null
    }
  }

  onRendererGone(handler: (gone: RendererGone) => void): () => void {
    this.goneHandlers.push(handler)
    return () => {
      const index = this.goneHandlers.indexOf(handler)
      if (index >= 0) this.goneHandlers.splice(index, 1)
    }
  }

  onDestroyed(handler: () => void): () => void {
    this.destroyedHandlers.push(handler)
    return () => {
      const index = this.destroyedHandlers.indexOf(handler)
      if (index >= 0) this.destroyedHandlers.splice(index, 1)
    }
  }

  guardNavigation(allow: (navigation: PendingNavigation) => boolean): void {
    this.guard = allow
  }

  onNavigation(listener: (event: NavigationEvent) => void): void {
    this.navigationListeners.push(listener)
  }

  destroy(): void {
    if (!this.window.isDestroyed()) this.window.destroy()
  }

  isDestroyed(): boolean {
    return this.window.isDestroyed()
  }

  /**
   * Gives a newly attached frame or worker target the page's override, has it attach its own
   * children the same way, and resumes it. It is resumed whatever happens, or the page would hang.
   * A frame takes Emulation's override; a worker only Network's, which sets its navigator too.
   */
  private async overrideChild(
    devtools: Electron.Debugger,
    child: { readonly sessionId: string; readonly type: string },
    override: UserAgentOverride,
  ): Promise<void> {
    // Nothing here may wait forever: a command a target never answers would leave it paused.
    const send = (method: string, params: object = {}) =>
      Promise.race([
        devtools.sendCommand(method, params, child.sessionId).catch(() => {}),
        new Promise<void>((resolve) => setTimeout(resolve, CHILD_COMMAND_TIMEOUT_MS)),
      ])
    if (child.type === 'service_worker') {
      // A paused service worker answers no command, and is stopped once its start times out, so
      // it is resumed first and overridden as soon as it runs. Its UA is the process default,
      // which the session's UA has already set (see setDefaultUserAgent).
      await send('Runtime.runIfWaitingForDebugger')
      await send('Network.setUserAgentOverride', override)
      return
    }
    try {
      const frame = child.type === 'iframe' || child.type === 'page'
      await send(frame ? 'Emulation.setUserAgentOverride' : 'Network.setUserAgentOverride', override)
      await send('Target.setAutoAttach', AUTO_ATTACH)
    } finally {
      await send('Runtime.runIfWaitingForDebugger')
    }
  }

  /** The page's DevTools session, attached once for the window's lifetime. */
  private async devtools(): Promise<Electron.Debugger> {
    // A web contents that has never loaded has no renderer for a command to reach, and it waits
    // forever; about:blank never touches the network.
    if (this.contents.getURL() === '') await this.contents.loadURL('about:blank')
    const devtools = this.contents.debugger
    if (!devtools.isAttached()) devtools.attach('1.3')
    return devtools
  }

  private emit(event: NavigationEvent): void {
    for (const listener of this.navigationListeners) listener(event)
  }
}

const CHILD_COMMAND_TIMEOUT_MS = 2000

/** Attach every child target (worker, out-of-process frame) as it starts, paused until set up. */
const AUTO_ATTACH = { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }

/** The browser context (partition) a Target.getTargetInfo answer names, or null. */
function targetContext(answer: unknown): string | null {
  const context = (answer as { targetInfo?: { browserContextId?: unknown } } | null)?.targetInfo
    ?.browserContextId
  return typeof context === 'string' && context !== '' ? context : null
}

/** The target id of a shared worker created in browser context `own`, or null. */
function sharedWorkerIn(params: unknown, own: string | null): string | null {
  const info = (params as { targetInfo?: Record<string, unknown> } | null)?.targetInfo
  if (own === null || info === undefined) return null
  const { type, browserContextId, targetId } = info
  if (type !== 'shared_worker' || browserContextId !== own || typeof targetId !== 'string') return null
  return targetId
}

function attachedTarget(params: unknown): { sessionId: string; type: string } | null {
  if (typeof params !== 'object' || params === null) return null
  const { sessionId, targetInfo } = params as { sessionId?: unknown; targetInfo?: { type?: unknown } }
  if (typeof sessionId !== 'string' || typeof targetInfo?.type !== 'string') return null
  return { sessionId, type: targetInfo.type }
}

/**
 * The values a DOMStorage event carries: the new value of an added item, and both the old and the
 * new of an updated one. A removal carries no value; the old one was reported when it was written.
 */
function storageValues(method: string, params: unknown): StorageValue[] {
  if (typeof params !== 'object' || params === null) return []
  const { storageId, key, oldValue, newValue } = params as Record<string, unknown>
  if (typeof key !== 'string' || typeof storageId !== 'object' || storageId === null) return []
  const origin = storageOrigin(storageId as Record<string, unknown>)
  if (origin === null) return []
  const values =
    method === 'DOMStorage.domStorageItemAdded'
      ? [newValue]
      : method === 'DOMStorage.domStorageItemUpdated'
        ? [oldValue, newValue]
        : []
  return values
    .filter((value): value is string => typeof value === 'string')
    .map((value) => ({ origin, key, value }))
}

/** The origin of a DOMStorage storage id: securityOrigin, or the storage key's (minus "^..." partitioning). */
function storageOrigin(storageId: Record<string, unknown>): string | null {
  const { securityOrigin, storageKey } = storageId
  const raw =
    typeof securityOrigin === 'string' && securityOrigin !== ''
      ? securityOrigin
      : typeof storageKey === 'string'
        ? (storageKey.split('^')[0] ?? '')
        : ''
  try {
    const origin = new URL(raw).origin
    return origin === 'null' ? null : origin
  } catch {
    return null
  }
}

function sameUrl(a: string, b: string): boolean {
  try {
    return new URL(a).href === new URL(b).href
  } catch {
    return a === b
  }
}

function strip(result: LoadResult & { failedUrl?: string }): LoadResult {
  return result.ok ? { ok: true } : { ok: false, code: result.code }
}
