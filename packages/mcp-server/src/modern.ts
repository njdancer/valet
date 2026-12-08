// The 2026-07-28 leg of the MCP endpoint (MCP SDK v2). That revision has no sessions: every
// request carries the client's protocol version, name and capabilities, and is answered by a fresh
// server built for the client its credential names. http.ts routes each request here or to the
// 2025-era sessions by whether it carries that envelope (isLegacyRequest), after the same
// authenticate hook, so both legs serve exactly the same tools to exactly the same clients.

import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import type { ReadableStream as WebReadableStream } from 'node:stream/web'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import {
  createMcpHandler,
  isLegacyRequest,
  type McpRequestContext,
  McpServer,
  ProtocolError,
  ProtocolErrorCode,
} from '@modelcontextprotocol/server'
import { z } from 'zod'
import { type ClientIdentity, identityLabel } from './auth'
import {
  clientLabel,
  type InstalledTools,
  installTools,
  recordRefusal,
  SERVER_INSTRUCTIONS,
  type ServerInfo,
  type ServerOptions,
} from './server'
import { SKILLS_EXTENSION, SKILLS_TTL_MS, type Skill, servedSkills, skillEntry, TEST_SKILL } from './skills'
import {
  TASK_AFTER_MS,
  TASKS_EXTENSION,
  type TaskState,
  TaskStore,
  type WaitingRequests,
  wantsTasks,
} from './tasks'
import type { ClientTransport, ToolCaller } from './tool-caller'
import type { HandlerExtra, ToolHost } from './tool-host'
import { planTools, type ToolPlan } from './tool-names'

/** How long a client that made a 2026-07-28 request counts as connected, with no sessions to show. */
export const RECENT_CLIENT_MS = 10 * 60_000

/** A client seen on the 2026-07-28 leg lately, as the app shows connected clients. */
export interface RecentClient {
  readonly identity: ClientIdentity
  readonly transport: ClientTransport
  readonly client: string
  readonly at: number
}

export interface ModernEndpointOptions {
  readonly caller: ToolCaller
  readonly info: ServerInfo
  /** The server options for one client's requests: the same as its 2025-era session would get. */
  readonly optionsFor: (identity: ClientIdentity, via: ClientTransport) => ServerOptions
  readonly skills?: readonly Skill[]
  readonly maxBodyBytes: number
  readonly now?: () => number
  /** How long a call runs before a client that takes tasks gets one. TASK_AFTER_MS by default. */
  readonly taskAfterMs?: number
  /** Called when a client is first seen, or seen again after RECENT_CLIENT_MS. Must not throw. */
  readonly onClientsChanged?: () => void
}

export interface ModernEndpoint {
  /**
   * Answers one authenticated request whose body has been read, when it is a 2026-07-28 request.
   * Returns false, having written nothing, for a 2025-era one.
   */
  serve(
    req: IncomingMessage,
    res: ServerResponse,
    body: unknown,
    identity: ClientIdentity,
    via: ClientTransport,
    /**
     * Whether the credential the request was authenticated with still holds, asked again before
     * the request is answered and before any call runs: access can end while a body is arriving.
     */
    stillAllowed: () => Promise<boolean>,
  ): Promise<boolean>
  /** Re-reads every client's tools on its next request, and tells listening clients they changed. */
  refresh(): void
  /** Answers every running call of a matching client as aborted, and forgets the client. */
  endCalls(match: (identity: ClientIdentity) => boolean): Promise<void>
  recent(): readonly RecentClient[]
  close(): Promise<void>
}

interface Caller {
  readonly identity: ClientIdentity
  readonly via: ClientTransport
  readonly stillAllowed: () => Promise<boolean>
}

/** How many subscriptions/listen streams one client may hold open at once. */
export const MAX_LISTENERS_PER_CLIENT = 4

interface Running {
  readonly identity: ClientIdentity
  readonly tools: InstalledTools
  readonly inFlight: Set<Promise<unknown>>
}

/** The SDK's request handlers, as its Protocol keeps them (a private Map, by method). */
type RequestHandler = (request: unknown, ctx: object) => Promise<unknown>

function sdkHandlers(server: McpServer): Map<string, RequestHandler> | null {
  const handlers = (server.server as unknown as { readonly _requestHandlers?: unknown })._requestHandlers
  return handlers instanceof Map ? (handlers as Map<string, RequestHandler>) : null
}

function isErrorResult(result: unknown): boolean {
  return typeof result === 'object' && result !== null && (result as { isError?: unknown }).isError === true
}

/** What an SDK v2 tool callback is handed, as far as Valet uses it. */
interface ModernContext {
  readonly mcpReq: {
    readonly signal: AbortSignal
    readonly _meta?: { readonly progressToken?: string | number } | undefined
    readonly notify: (notification: { method: string; params?: Record<string, unknown> }) => Promise<void>
  }
}

/** A 2026-07-28 server's tools, on SDK v2's McpServer. */
function modernHost(server: McpServer, ran: WeakSet<object>): ToolHost {
  return {
    registerTool(name, config, callback) {
      const tool = (
        server.registerTool as unknown as (
          name: string,
          config: object,
          cb: (args: unknown, ctx: ModernContext) => Promise<CallToolResult>,
        ) => { remove(): void }
      )(name, config, async (args, ctx) => {
        ran.add(ctx)
        const extra: HandlerExtra = {
          signal: ctx.mcpReq.signal,
          _meta: ctx.mcpReq._meta,
          sendNotification: (notification) => ctx.mcpReq.notify(notification),
        }
        return callback(args, extra)
      })
      return { remove: () => tool.remove() }
    },
  }
}

/** Skills (SEP-2640) on a 2026-07-28 server: the same files and answers as registerSkills. */
function registerModernSkills(server: McpServer, skills: readonly Skill[]): void {
  const all = servedSkills(skills)
  const byUri = new Map(all.map((s) => [s.uri, s]))
  for (const skill of all) {
    for (const file of skill.files) {
      server.registerResource(
        file.name,
        file.uri,
        {
          mimeType: file.mimeType,
          ...(file.uri === skill.uri ? { description: skill.frontmatter.description } : {}),
        },
        () => ({ contents: [{ uri: file.uri, mimeType: file.mimeType, text: file.text }] }),
      )
    }
  }
  const low = server.server as unknown as {
    setRequestHandler(
      method: string,
      schemas: { params: z.ZodType },
      handler: (params: Record<string, unknown> | undefined) => unknown,
    ): void
  }
  low.setRequestHandler('skills/list', { params: z.object({}).passthrough().optional() }, () => ({
    skills: all.map(skillEntry),
    ttlMs: SKILLS_TTL_MS,
    cacheScope: 'public',
  }))
  low.setRequestHandler('skills/get', { params: z.record(z.string(), z.unknown()).optional() }, (params) => {
    const uri = params?.['uri']
    const skill = typeof uri === 'string' ? byUri.get(uri) : undefined
    if (skill === undefined) throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Unknown skill')
    return { skill: skillEntry(skill), ttlMs: SKILLS_TTL_MS, cacheScope: 'public' }
  })
}

/** The Node request's headers as a fetch Headers, repeated ones joined as HTTP allows. */
function webHeaders(req: IncomingMessage): Headers {
  const headers = new Headers()
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue
    headers.set(name, Array.isArray(value) ? value.join(', ') : value)
  }
  return headers
}

/**
 * The server options with an admin writer that records the ref of each request for the person it
 * newly makes, into `created`. Proxies, so a reader or writer that is a class keeps its methods.
 */
function recordingRequests(serverOptions: ServerOptions, created: string[]): ServerOptions {
  const admin = serverOptions.admin
  const writer = admin?.writer
  if (admin === undefined || writer === undefined) return serverOptions
  const recording = new Proxy(writer, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver) as unknown
      if (typeof value !== 'function') return value
      return async (...args: unknown[]) => {
        const outcome = (await (value as (...a: unknown[]) => Promise<unknown>).apply(target, args)) as {
          kind?: unknown
          reused?: unknown
          request?: { ref?: unknown; state?: unknown }
        } | null
        if (
          outcome?.kind === 'asked' &&
          outcome.reused === false &&
          outcome.request?.state === 'waiting' &&
          typeof outcome.request.ref === 'string'
        )
          created.push(outcome.request.ref)
        return outcome
      }
    },
  })
  const reader = new Proxy(admin, {
    get(target, prop, receiver) {
      if (prop === 'writer') return recording
      const value = Reflect.get(target, prop, receiver) as unknown
      return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value
    },
  })
  return { ...serverOptions, admin: reader }
}

/** The tools/call handler's context, as far as tasks use it. */
interface TaskableContext {
  readonly mcpReq: {
    readonly envelope?: unknown
    readonly signal: AbortSignal
    readonly notify: (notification: unknown) => Promise<void>
  }
}

const TaskParams = z.object({ taskId: z.string().max(64) }).passthrough()

/** tasks/get, tasks/update and tasks/cancel, for the tasks of the client this server serves. */
function registerTaskMethods(server: McpServer, identity: ClientIdentity, store: TaskStore): void {
  const low = server.server as unknown as {
    setRequestHandler(
      method: string,
      schemas: { params: z.ZodType },
      handler: (params: { taskId: string }, ctx: TaskableContext) => unknown,
    ): void
  }
  const declared = (ctx: TaskableContext): void => {
    if (!wantsTasks(ctx.mcpReq.envelope))
      throw new ProtocolError(MISSING_CAPABILITY, 'The tasks extension was not declared on this request')
  }
  const unknown = (): never => {
    throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Unknown or expired task')
  }
  low.setRequestHandler('tasks/get', { params: TaskParams }, async (params, ctx) => {
    declared(ctx)
    const state: TaskState | null = await store.get(identity, params.taskId)
    return state ?? unknown()
  })
  low.setRequestHandler('tasks/update', { params: TaskParams }, async (params, ctx) => {
    declared(ctx)
    // Valet's tasks never ask the client for input, so there is nothing to take.
    if ((await store.get(identity, params.taskId)) === null) unknown()
    return {}
  })
  low.setRequestHandler('tasks/cancel', { params: TaskParams }, async (params, ctx) => {
    declared(ctx)
    if (!(await store.cancel(identity, params.taskId))) unknown()
    return {}
  })
}

/** MCP's Missing Required Client Capability error. */
const MISSING_CAPABILITY = -32021

export function createModernEndpoint(options: ModernEndpointOptions): ModernEndpoint {
  const now = options.now ?? Date.now
  const callers = new WeakMap<Request, Caller>()
  const plans = new Map<string, ToolPlan>()
  const running = new Set<Running>()
  const seen = new Map<string, RecentClient>()
  const taskStore = new TaskStore(now)
  const listeners = new Map<
    string,
    Set<{ readonly identity: ClientIdentity; readonly res: ServerResponse }>
  >()

  const planFor = (identity: ClientIdentity): ToolPlan => {
    const key = identityLabel(identity)
    const cached = plans.get(key)
    if (cached !== undefined) return cached
    const plan = planTools(options.caller.listTools(identity))
    plans.set(key, plan)
    return plan
  }

  const factory = (ctx: McpRequestContext): McpServer => {
    const caller = ctx.requestInfo === undefined ? undefined : callers.get(ctx.requestInfo)
    // Only requests serve() handed over reach the handler, each with its caller.
    if (caller === undefined) throw new Error('unauthenticated request')
    // The requests for the person this server's calls make, recorded as the writer answers: a
    // server serves one request, so they are exactly the call's own.
    const created: string[] = []
    const serverOptions = recordingRequests(options.optionsFor(caller.identity, caller.via), created)
    const server = new McpServer(
      { name: options.info.name, version: options.info.version },
      {
        capabilities: {
          tools: { listChanged: true },
          resources: {},
          extensions: { [SKILLS_EXTENSION]: {}, [TASKS_EXTENSION]: {} },
        },
        instructions: SERVER_INSTRUCTIONS,
      },
    )
    registerModernSkills(server, options.skills ?? serverOptions.skills ?? [TEST_SKILL])
    const ran = new WeakSet<object>()
    const clientName = (): string => clientLabel(server.server.getClientVersion()?.name)
    const tools = installTools(
      modernHost(server, ran),
      options.caller,
      clientName,
      serverOptions,
      planFor(caller.identity),
    )
    // In `running` only while a call is in flight: endCalls needs nothing else, and a server the
    // SDK builds but never connects (a subscriptions/listen, a rejected request) leaves nothing.
    const entry: Running = { identity: caller.identity, tools, inFlight: new Set() }

    // As createMcpServer: the SDK's answer is kept, and a refusal is recorded before it is sent.
    const handlers = sdkHandlers(server)
    const sdkCall = handlers?.get('tools/call')
    if (handlers !== null && sdkCall !== undefined) {
      /** The SDK's answer to one tools/call, with any refusal recorded before it is sent. */
      const plain = async (request: unknown, handlerCtx: object): Promise<unknown> => {
        let result: unknown
        try {
          result = await sdkCall(request, handlerCtx)
        } catch (error) {
          // SDK v2 answers an unknown tool with a protocol error rather than an error result.
          if (!ran.has(handlerCtx))
            await recordRefusal(options.caller, tools, request, clientName(), serverOptions)
          throw error
        }
        if (isErrorResult(result) && !ran.has(handlerCtx))
          await recordRefusal(options.caller, tools, request, clientName(), serverOptions)
        return result
      }

      /** The requests for the person a valet_request_* call left waiting, if any. */
      /** The requests for the person this call made and left waiting, if any. */
      const waitingFor = async (result: unknown): Promise<WaitingRequests | undefined> => {
        const writer = serverOptions.admin?.writer
        if (writer === undefined || created.length === 0 || isErrorResult(result)) return undefined
        const identity = caller.identity
        const refs: string[] = []
        for (const ref of new Set(created)) {
          const [view] = await writer.approvals(identity, ref).catch(() => [])
          if (view?.state === 'waiting') refs.push(ref)
        }
        if (refs.length === 0) return undefined
        return {
          refs,
          read: async (ref) => (await writer.approvals(identity, ref))[0] ?? null,
          withdraw: (ref) => writer.withdraw(identity, ref),
          answered: result as CallToolResult,
          wording: {
            now: serverOptions.now ?? Date.now,
            ...(serverOptions.timeZone === undefined ? {} : { timeZone: serverOptions.timeZone }),
          },
        }
      }

      handlers.set('tools/call', (request, handlerCtx) => {
        const answered = (async () => {
          // Access that ended after the request was authenticated ends the call too.
          if (!(await caller.stillAllowed())) await tools.endCalls(new Set())
          const ctx = handlerCtx as TaskableContext
          if (!wantsTasks(ctx.mcpReq.envelope) || !taskStore.hasRoom(caller.identity))
            return plain(request, handlerCtx)

          // The call runs on its own signal, so it can outlive this exchange once it is a task; until
          // then, the exchange ending (the client going away) stops it as before.
          const abort = new AbortController()
          let detached = false
          const exchange = ctx.mcpReq.signal
          const gone = (): void => {
            if (!detached) abort.abort()
          }
          exchange.addEventListener('abort', gone, { once: true })
          // A client gone before the listener was added still stops the call.
          if (exchange.aborted) abort.abort()
          const taskCtx = {
            ...ctx,
            mcpReq: {
              ...ctx.mcpReq,
              signal: abort.signal,
              // Progress has nowhere to go once the exchange has answered with the task.
              notify: (notification: unknown) =>
                detached ? Promise.resolve() : ctx.mcpReq.notify(notification),
            },
          }
          const run = plain(request, taskCtx)
          let timer: NodeJS.Timeout | undefined
          const first = await Promise.race([
            run.then(
              (result) => ({ done: true as const, result }),
              (error: unknown) => ({ done: true as const, error }),
            ),
            new Promise<{ done: false }>((resolve) => {
              timer = setTimeout(() => resolve({ done: false }), options.taskAfterMs ?? TASK_AFTER_MS)
            }),
          ])
          clearTimeout(timer)
          if (first.done) {
            exchange.removeEventListener('abort', gone)
            if ('error' in first) throw first.error
            const waiting = await waitingFor(first.result)
            // No task for a client whose access ended meanwhile: its requests stay for the person.
            if (waiting === undefined || !(await caller.stillAllowed())) return first.result
            return { resultType: 'task', ...taskStore.forWaiting(caller.identity, waiting) }
          }
          // Room is checked again, and access, now that the task would be made; without either, the
          // exchange stays open as it would for a client that takes no tasks.
          if (!(await taskStore.hasRoom(caller.identity)) || !(await caller.stillAllowed())) {
            exchange.removeEventListener('abort', gone)
            if (exchange.aborted) abort.abort()
            return run
          }
          detached = true
          exchange.removeEventListener('abort', gone)
          const { state, task } = taskStore.forCall(caller.identity, abort)
          void run.then(
            async (result) => taskStore.settle(task, result as CallToolResult, await waitingFor(result)),
            (error: unknown) =>
              taskStore.fail(
                task,
                error instanceof ProtocolError ? error.code : ProtocolErrorCode.InternalError,
              ),
          )
          return { resultType: 'task', ...state }
        })()
        entry.inFlight.add(answered)
        running.add(entry)
        const settled = (): void => {
          entry.inFlight.delete(answered)
          if (entry.inFlight.size === 0) running.delete(entry)
        }
        void answered.then(settled, settled)
        return answered
      })
    }
    registerTaskMethods(server, caller.identity, taskStore)
    return server
  }

  const handler = createMcpHandler(factory, {
    legacy: 'reject',
    maxRequestBodySize: options.maxBodyBytes,
    // Never the error's message in a log: it can carry request or page content.
    onerror: () => undefined,
  })

  const remember = (identity: ClientIdentity, via: ClientTransport, body: unknown): void => {
    const meta = (body as { params?: { _meta?: Record<string, unknown> } } | null)?.params?._meta
    const info = meta?.['io.modelcontextprotocol/clientInfo'] as { name?: unknown } | undefined
    const key = `${identityLabel(identity)} ${via}`
    const before = seen.get(key)
    const at = now()
    seen.delete(key)
    seen.set(key, {
      identity,
      transport: via,
      client: clientLabel(typeof info?.name === 'string' ? info.name : undefined),
      at,
    })
    if (before === undefined || at - before.at > RECENT_CLIENT_MS) {
      try {
        options.onClientsChanged?.()
      } catch {
        // The app's listener is not ours to fail.
      }
    }
  }

  return {
    async serve(req, res, body, identity, via, stillAllowed) {
      const url = `http://${req.headers.host ?? '127.0.0.1'}${req.url ?? '/'}`
      const text = body === undefined ? undefined : JSON.stringify(body)
      const aborted = new AbortController()
      res.once('close', () => aborted.abort())
      const request = new Request(url, {
        method: req.method ?? 'GET',
        headers: webHeaders(req),
        ...(text === undefined || req.method === 'GET' || req.method === 'HEAD' ? {} : { body: text }),
        signal: aborted.signal,
      })
      if (await isLegacyRequest(request, body, { maxRequestBodySize: options.maxBodyBytes })) return false
      if (!(await stillAllowed())) {
        res.writeHead(401, { 'content-type': 'application/json', connection: 'close' })
        res.end(
          JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'Unauthorized' }, id: null }),
        )
        return true
      }
      // A listen stream stays open: few per client, and each closed when the client's access ends.
      if ((body as { method?: unknown } | null)?.method === 'subscriptions/listen') {
        const key = identityLabel(identity)
        const open = listeners.get(key) ?? new Set()
        if (open.size >= MAX_LISTENERS_PER_CLIENT) {
          res.writeHead(429, { 'content-type': 'application/json', connection: 'close' })
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              error: { code: -32000, message: 'Too many listeners' },
              id: null,
            }),
          )
          return true
        }
        const listener = { identity, res }
        open.add(listener)
        listeners.set(key, open)
        res.once('close', () => {
          open.delete(listener)
          if (open.size === 0 && listeners.get(key) === open) listeners.delete(key)
        })
      }
      callers.set(request, { identity, via, stillAllowed })
      remember(identity, via, body)
      const response = await handler.fetch(request, { parsedBody: body })
      const headers: Record<string, string> = {}
      response.headers.forEach((value, name) => {
        headers[name] = value
      })
      res.writeHead(response.status, headers)
      if (response.body === null) {
        res.end()
        return true
      }
      const stream = Readable.fromWeb(response.body as unknown as WebReadableStream)
      await new Promise<void>((resolve) => {
        stream.on('error', () => {
          res.destroy()
          resolve()
        })
        res.on('close', () => resolve())
        stream.pipe(res)
      })
      return true
    },
    refresh() {
      plans.clear()
      handler.notify.toolsChanged()
    },
    async endCalls(match) {
      for (const [key, client] of seen) if (match(client.identity)) seen.delete(key)
      for (const key of [...plans.keys()]) plans.delete(key)
      taskStore.end(match)
      for (const open of listeners.values())
        for (const listener of open) if (match(listener.identity)) listener.res.destroy()
      const ending = [...running].filter((entry) => match(entry.identity))
      await Promise.all(ending.map((entry) => entry.tools.endCalls(entry.inFlight)))
    },
    recent() {
      const cutoff = now() - RECENT_CLIENT_MS
      for (const [key, client] of seen) if (client.at < cutoff) seen.delete(key)
      return [...seen.values()]
    },
    async close() {
      await handler.close()
      for (const open of listeners.values()) for (const listener of open) listener.res.destroy()
      listeners.clear()
      taskStore.clear()
      running.clear()
      seen.clear()
    },
  }
}
