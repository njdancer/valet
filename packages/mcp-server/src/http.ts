// The MCP endpoint's HTTP handler: Streamable HTTP, one MCP server per client session. Every
// request must pass the listener's authenticate hook before the SDK sees it, and a session answers
// only the client that opened it. The local listener binds 127.0.0.1 with localAuthenticator; a
// remote listener (after M3) runs this same handler with its own hook (D41).

import { randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import type { Duplex } from 'node:stream'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { toReportable, ValetError } from '@valet/core'
import type { AdminReader } from './admin-tools'
import { type Authenticate, type AuthResult, type ClientIdentity, identityLabel, sameIdentity } from './auth'
import type { Authoring } from './authoring-tools'
import { createModernEndpoint } from './modern'
import {
  clientLabel,
  createMcpServer,
  type ServerInfo,
  type ServerOptions,
  type ValetMcpServer,
} from './server'
import type { ClientTransport, ToolCaller } from './tool-caller'
import { planTools, type SkippedTool, type ToolPlan } from './tool-names'
import { TRANSPORT_HEADER, transportFrom } from './transport-label'

export const MCP_PATH = '/mcp'
const MAX_BODY_BYTES = 1024 * 1024
const DEFAULT_MAX_SESSIONS = 32

export interface HttpServerOptions {
  readonly caller: ToolCaller
  /** Names the client behind each request, or refuses it. localAuthenticator() for this Mac. */
  readonly authenticate: Authenticate
  /** The IPv4 address to bind. Default 127.0.0.1; the local listener must never bind anything else. */
  readonly host?: string
  /**
   * 0, the default, picks a free port. Any other port must be free: if it isn't, startHttpServer
   * fails rather than move, because clients configured for it would not follow. startEndpoint
   * handles the fallback.
   */
  readonly port?: number
  readonly info?: ServerInfo
  /**
   * Valet's own read-only tools, for local clients' sessions (docs/admin-tools.md). The remote
   * listener never passes one.
   */
  readonly admin?: AdminReader
  /** The authoring tools, for local clients' sessions with `admin` (docs/authoring-tools.md). */
  readonly authoring?: Authoring
  /**
   * Whether a cloud agent's new session gets `admin` and `authoring` (the remote listener's, from
   * the agent's signed capabilities). Read when each session opens. Without it, none does.
   */
  readonly adminFor?: (identity: ClientIdentity) => boolean
  readonly newCallId?: () => string
  readonly newSessionId?: () => string
  /** How often a running call reports progress to a client that asked. See ServerOptions. */
  readonly progressIntervalMs?: number
  /**
   * Sessions kept at once. Beyond it, a session of the client holding the most is closed, its least
   * recently used first.
   */
  readonly maxSessions?: number
  /** How long a 2026-07-28 call runs before a client that takes tasks gets one (modern.ts). */
  readonly taskAfterMs?: number
  /**
   * Called with the live sessions whenever one opens, finishes initializing, or closes. Must not
   * throw; if it does, the error is ignored.
   */
  readonly onSessionsChanged?: (sessions: LiveSessions) => void
  /**
   * Runs before the authenticate hook on every request and answers it when it returns true: the
   * remote listener's OAuth endpoints (oauth-server.ts), which are reached before a client has a
   * token. It must apply the listener's own Host and Origin guards itself. Not used locally.
   */
  readonly before?: (req: IncomingMessage, res: ServerResponse) => boolean | Promise<boolean>
}

/** One open session, as the app shows it. Never its id, which a request could use with the token. */
export interface LiveSession {
  /** The client the session's credential names. */
  readonly identity: ClientIdentity
  readonly transport: ClientTransport
  /** The client's self-reported name from initialize, flattened and capped; 'unknown' until known. */
  readonly client: string
}

export interface LiveSessions {
  readonly total: number
  readonly bridge: number
  readonly http: number
  /** Least recently used first. */
  readonly sessions: readonly LiveSession[]
}

export interface RunningHttpServer {
  readonly url: string
  readonly port: number
  /**
   * Re-reads the caller's tools once for each client with a session, gives each of its sessions that
   * list and tells each client it changed. Returns the tools that were withheld and why. If the caller can't list its tools,
   * throws ValetError and every session keeps the tools it had.
   */
  refresh(): readonly SkippedTool[]
  /**
   * Closes every session whose client matches, so nothing opened with a credential that has been
   * withdrawn outlives it. Call it after the authenticate hook stops accepting that credential.
   * A call still running in one is answered first, as aborted, and its run aborted.
   */
  endSessions(match: (identity: ClientIdentity) => boolean): Promise<void>
  /** The sessions open now, and how each one arrived. */
  sessions(): LiveSessions
  /**
   * Serves one connection that didn't arrive on the port: a TLS socket the blind relay's tunnel
   * ended on this Mac (tunnel-client.ts). Headers that only something on this Mac may set are
   * replaced with what the tunnel says, since the caller wrote everything else in the request.
   */
  accept(socket: Duplex, meta: AcceptedConnection): void
  close(): Promise<void>
}

export interface AcceptedConnection {
  /** The caller's address as the relay saw it, or '' when unknown. */
  readonly source: string
}

/**
 * Headers a tunnel daemon on this Mac sets for the listener, which a caller through the tunnel
 * must not be able to set itself.
 */
const LOOPBACK_ONLY_HEADERS = ['cf-connecting-ip', TRANSPORT_HEADER] as const

interface Session {
  readonly endpoint: ValetMcpServer
  readonly transport: StreamableHTTPServerTransport
  readonly via: ClientTransport
  readonly identity: ClientIdentity
}

export async function startHttpServer(options: HttpServerOptions): Promise<RunningHttpServer> {
  const info = options.info ?? { name: 'valet', version: '0.0.0' }
  const newSessionId = options.newSessionId ?? randomUUID
  const maxSessions = options.maxSessions ?? DEFAULT_MAX_SESSIONS
  // Map order is use order: a session is moved to the end each time it is used.
  const sessions = new Map<string, Session>()
  // Counts endSessions calls, so a request authenticated before one is checked again.
  let revocations = 0
  let port = 0

  const ownToolsFor = (identity: ClientIdentity): boolean => {
    try {
      return options.adminFor?.(identity) === true
    } catch {
      return false
    }
  }

  /** A client's server options, the same on both protocol legs. */
  const sessionOptions = (identity: ClientIdentity, via: ClientTransport): ServerOptions => {
    const ownTools = identity.origin === 'local' || ownToolsFor(identity)
    return {
      ...(options.newCallId === undefined ? {} : { newCallId: options.newCallId }),
      ...(options.progressIntervalMs === undefined ? {} : { progressIntervalMs: options.progressIntervalMs }),
      // A local client's session, or a cloud agent's the person gave Valet's own tools with a
      // signature (adminFor). Any other remote credential's grant covers site tools alone.
      ...(options.admin === undefined || !ownTools ? {} : { admin: options.admin }),
      ...(options.admin === undefined || options.authoring === undefined || !ownTools
        ? {}
        : { authoring: options.authoring }),
      ...(identity.origin === 'remote' && ownTools ? { remoteAdmin: true } : {}),
      transport: via,
      identity,
    }
  }

  const modern = createModernEndpoint({
    caller: options.caller,
    info,
    optionsFor: sessionOptions,
    maxBodyBytes: MAX_BODY_BYTES,
    ...(options.taskAfterMs === undefined ? {} : { taskAfterMs: options.taskAfterMs }),
    onClientsChanged: () => changed(),
  })

  const live = (): LiveSessions => {
    const list = [...sessions.values()].map(
      (session): LiveSession => ({
        identity: session.identity,
        transport: session.via,
        client: clientLabel(session.endpoint.server.server.getClientVersion()?.name),
      }),
    )
    // A 2026-07-28 client has no session: it counts while it has made a request lately.
    for (const recent of modern.recent())
      list.push({ identity: recent.identity, transport: recent.transport, client: recent.client })
    const bridge = list.filter((session) => session.transport === 'stdio-bridge').length
    return { total: list.length, bridge, http: list.length - bridge, sessions: list }
  }
  const changed = (): void => {
    try {
      options.onSessionsChanged?.(live())
    } catch {
      // The app's listener is not ours to fail.
    }
  }

  /**
   * The session to close when there are too many: the least recently used one of the client that
   * holds the most. A client that opens sessions without end spends its own, and can't end another
   * client's session, or the call running in it.
   */
  const evictable = (): string => {
    const held = new Map<string, number>()
    for (const { identity } of sessions.values()) {
      held.set(identityLabel(identity), (held.get(identityLabel(identity)) ?? 0) + 1)
    }
    const most = Math.max(...held.values())
    for (const [id, { identity }] of sessions) {
      if (held.get(identityLabel(identity)) === most) return id
    }
    /* v8 ignore next -- only called with a session open, and some client holds the most */
    return sessions.keys().next().value as string
  }

  /**
   * With `answerCalls`, the session's running calls are answered (aborted) before it closes:
   * closing the transport drops an unsent answer, and a client whose access was just withdrawn
   * would sit on a stream that ended with nothing in it. Without it (the app quitting, a session
   * evicted) the transport just closes, and the stdio bridge answers for the app.
   */
  const closeSession = async (id: string, answerCalls = false): Promise<void> => {
    const session = sessions.get(id)
    sessions.delete(id)
    if (session === undefined) return
    changed()
    if (answerCalls) await session.endpoint.endCalls()
    await session.endpoint.server.close()
  }

  const openSession = async (
    req: IncomingMessage,
    res: ServerResponse,
    identity: ClientIdentity,
    body: unknown,
  ): Promise<void> => {
    const via = transportFrom(req.headers[TRANSPORT_HEADER])
    const endpoint = createMcpServer(options.caller, info, sessionOptions(identity, via))
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: newSessionId,
      maxRequestBodySize: MAX_BODY_BYTES,
      onsessioninitialized: (id) => {
        sessions.set(id, { endpoint, transport, via, identity })
        while (sessions.size > maxSessions) void closeSession(evictable())
        changed()
      },
    })
    endpoint.server.server.onclose = () => {
      if (transport.sessionId !== undefined && sessions.delete(transport.sessionId)) changed()
    }
    // The client's name is known from here on.
    endpoint.server.server.oninitialized = changed
    await endpoint.server.connect(transport)
    await transport.handleRequest(req, res, body)
    // Anything but a successful initialize leaves no session behind.
    if (transport.sessionId === undefined || !sessions.has(transport.sessionId)) {
      await endpoint.server.close()
    }
  }

  const authenticated = async (req: IncomingMessage): Promise<AuthResult> => {
    try {
      return await options.authenticate(req, { port })
    } catch {
      // A hook that throws lets nothing through; route's catch answers 500.
      throw new ValetError('config', 'unavailable')
    }
  }

  const route = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (options.before !== undefined && (await options.before(req, res))) return
    const auth = await authenticated(req)
    if (!auth.ok) {
      return reject(res, auth.status, auth.status === 403 ? 'Forbidden' : 'Unauthorized', auth.headers)
    }
    if ((req.url ?? '').split('?')[0] !== MCP_PATH) return reject(res, 404, 'Not found')
    const sessionId = req.headers['mcp-session-id']
    if (sessionId === undefined) {
      if (req.method !== 'POST') return reject(res, 400, 'Bad request: no session')
      const revokedBefore = revocations
      const body = await readBody(req)
      if (body === 'too-large') return reject(res, 413, 'Request body too large')
      if (body === 'not-json') return reject(res, 400, 'Parse error: Invalid JSON', {}, -32700)
      const via = transportFrom(req.headers[TRANSPORT_HEADER])
      // A 2026-07-28 request is answered on its own; anything else opens a 2025-era session.
      // Access can end while the body arrives or a call waits: then the credential is checked again.
      const stillAllowed = async (): Promise<boolean> => {
        if (revocations === revokedBefore) return true
        const again = await authenticated(req).catch(() => null)
        return again !== null && again.ok && sameIdentity(again.identity, auth.identity)
      }
      if (await modern.serve(req, res, body.json, auth.identity, via, stillAllowed)) return
      return openSession(req, res, auth.identity, body.json)
    }
    const session = typeof sessionId === 'string' ? sessions.get(sessionId) : undefined
    // Another client's session answers like one that doesn't exist: a session id is not a credential.
    if (
      session === undefined ||
      typeof sessionId !== 'string' ||
      !sameIdentity(session.identity, auth.identity)
    )
      return reject(res, 404, 'Session not found')
    sessions.delete(sessionId)
    sessions.set(sessionId, session)
    return session.transport.handleRequest(req, res)
  }

  const accepted = new WeakMap<object, AcceptedConnection>()
  const server = createServer((req, res) => {
    const meta = accepted.get(req.socket)
    if (meta !== undefined) {
      for (const name of LOOPBACK_ONLY_HEADERS) delete req.headers[name]
      if (meta.source !== '') req.headers['cf-connecting-ip'] = meta.source
    }
    route(req, res).catch(() => {
      // Never the exception's message: it can carry request or page content.
      if (!res.headersSent) reject(res, 500, 'Internal error')
      else res.destroy()
    })
  })
  await new Promise<void>((resolve, reject) => {
    // Usually EADDRINUSE. Node's message names the address; only the class leaves.
    const failed = (): void => reject(new ValetError('config', 'unavailable'))
    server.once('error', failed)
    server.listen({ port: options.port ?? 0, host: options.host ?? '127.0.0.1' }, () => {
      server.off('error', failed)
      resolve()
    })
  })
  port = (server.address() as AddressInfo).port

  return {
    url: `http://${options.host ?? '127.0.0.1'}:${port}${MCP_PATH}`,
    port,
    refresh() {
      // Each client's own list, once per client: a remote client sees only what its grant covers.
      const plans = new Map<string, ToolPlan>()
      let skipped: readonly SkippedTool[] = []
      try {
        if (sessions.size === 0) skipped = planTools(options.caller.listTools()).skipped
        for (const { identity } of sessions.values()) {
          const key = identityLabel(identity)
          if (plans.has(key)) continue
          const plan = planTools(options.caller.listTools(identity))
          if (plans.size === 0) skipped = plan.skipped
          plans.set(key, plan)
        }
      } catch (error) {
        // All or nothing: a session left on the old list could keep offering a revoked tool.
        const { stage, errorClass } = toReportable(error, 'tool-run')
        throw new ValetError(stage, errorClass)
      }
      for (const session of sessions.values())
        session.endpoint.apply(plans.get(identityLabel(session.identity)) as ToolPlan)
      modern.refresh()
      return skipped
    },
    async endSessions(match) {
      revocations += 1
      const ids = [...sessions].filter(([, session]) => match(session.identity)).map(([id]) => id)
      await Promise.all([...ids.map((id) => closeSession(id, true)), modern.endCalls(match)])
      changed()
    },
    sessions: live,
    accept(socket, meta) {
      if (!server.listening) {
        socket.destroy()
        return
      }
      accepted.set(socket, meta)
      server.emit('connection', socket as Socket)
    },
    async close() {
      await Promise.all([...[...sessions.keys()].map((id) => closeSession(id)), modern.close()])
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      })
    },
  }
}

function reject(
  res: ServerResponse,
  status: number,
  message: string,
  headers: Readonly<Record<string, string>> = {},
  code = -32000,
): void {
  res.writeHead(status, { 'content-type': 'application/json', connection: 'close', ...headers })
  res.end(JSON.stringify({ jsonrpc: '2.0', error: { code, message }, id: null }))
}

/** A POST's JSON body, read whole up to MAX_BODY_BYTES. */
async function readBody(
  req: IncomingMessage,
): Promise<{ readonly json: unknown } | 'too-large' | 'not-json'> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buffer = chunk as Buffer
    size += buffer.byteLength
    if (size > MAX_BODY_BYTES) return 'too-large'
    chunks.push(buffer)
  }
  try {
    return { json: JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown }
  } catch {
    return 'not-json'
  }
}
