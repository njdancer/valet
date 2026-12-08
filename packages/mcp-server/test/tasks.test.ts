// MCP tasks on the 2026-07-28 leg: a slow call, or a request left waiting for the person, comes
// back as a task to a client that declares the extension, and only that client can see or cancel it.

import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import type { AdminReader } from '../src/admin-tools'
import type { AdminWriter, RequestView, WriteOutcome } from '../src/admin-write'
import { type RunningHttpServer, startHttpServer } from '../src/http'
import { ClientTokens, localAuthenticator } from '../src/local-auth'
import { TASKS_EXTENSION } from '../src/tasks'
import type { ListedTool, ToolCall } from '../src/tool-caller'
import { FakeCaller } from './fake-caller'

const MODERN = '2026-07-28'
const TOKEN_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
const TOKEN_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'

const viewCart: ListedTool = {
  adapterId: 'woolworths',
  adapterName: 'Woolworths',
  declaration: { name: 'view_cart', title: 'View cart', description: 'Reads the cart.', sideEffect: 'read' },
  input: z.object({}),
  output: z.object({ items: z.number() }),
}

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step()
})

const WAITING: RequestView = {
  ref: '7B3F',
  title: 'Change a setting: Notifications',
  askedAt: new Date().toISOString(),
  state: 'waiting',
  expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  where: 'mac',
}

/** A writer whose one request is answered when the test says so. */
function writer(reused = false): {
  writer: AdminWriter
  answer: (view: RequestView) => void
  withdrawn: string[]
} {
  let current: RequestView = { ...WAITING, askedAt: new Date().toISOString() }
  const withdrawn: string[] = []
  const asked = async (): Promise<WriteOutcome> => {
    current = { ...WAITING, askedAt: new Date().toISOString() }
    return { kind: 'asked', request: current, reused }
  }
  const unused = async (): Promise<never> => {
    throw new Error('not used')
  }
  return {
    withdrawn,
    answer: (view) => {
      current = view
    },
    writer: {
      setSetting: unused,
      requestSetting: asked,
      requestAccess: asked,
      turnOffTool: unused,
      setBrowserNetwork: unused,
      requestRemoval: unused,
      requestCredential: unused,
      disconnect: unused,
      approvals: async (_viewer, ref) => (ref === null || ref === current.ref ? [current] : []),
      withdraw: async (_viewer, ref) => {
        withdrawn.push(ref)
        return 'withdrawn'
      },
      answers: async () => [],
      changes: async () => [],
    },
  }
}

function reader(w: AdminWriter): AdminReader {
  const empty = async (): Promise<never> => {
    throw new Error('not used')
  }
  return {
    access: () => ({ seeValet: true, allActivity: false, askForChanges: true, name: 'Agent' }),
    lockedDown: () => false,
    sensitive: () => false,
    status: empty,
    adapters: empty,
    adapter: empty,
    health: empty,
    needsYou: empty,
    calls: empty,
    call: empty,
    audit: empty,
    writer: w,
  }
}

async function start(caller: FakeCaller, admin?: AdminReader): Promise<RunningHttpServer> {
  const tokens = new ClientTokens()
  tokens.set('a', TOKEN_A)
  tokens.set('b', TOKEN_B)
  const running = await startHttpServer({
    caller,
    authenticate: localAuthenticator(tokens),
    taskAfterMs: 50,
    ...(admin === undefined ? {} : { admin }),
  })
  cleanup.push(() => running.close())
  return running
}

interface Rpc {
  readonly result?: Record<string, unknown>
  readonly error?: { readonly code: number; readonly message: string }
}

async function rpc(
  url: string,
  method: string,
  params: Record<string, unknown>,
  { token = TOKEN_A, tasks = true } = {},
): Promise<Rpc> {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': MODERN,
      'mcp-method': method,
      ...(typeof params['name'] === 'string' ? { 'mcp-name': params['name'] } : {}),
      ...(typeof params['taskId'] === 'string' ? { 'mcp-name': params['taskId'] } : {}),
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': MODERN,
          'io.modelcontextprotocol/clientInfo': { name: 'tasks-client', version: '1' },
          'io.modelcontextprotocol/clientCapabilities': tasks
            ? { extensions: { [TASKS_EXTENSION]: {} } }
            : {},
        },
      },
    }),
  })
  const text = await response.text()
  // An SSE answer carries the JSON-RPC message on its data line.
  const json = text.startsWith('{')
    ? text
    : (text.split('\n').find((line) => line.startsWith('data: ')) ?? '').slice(6)
  return JSON.parse(json) as Rpc
}

function slowCaller(): { caller: FakeCaller; finish: (items: number) => void; calls: ToolCall[] } {
  const caller = new FakeCaller([viewCart])
  let finish: (items: number) => void = () => {}
  caller.answer = (call) =>
    new Promise((resolve, reject) => {
      finish = (items) => resolve({ status: 'ok', output: { items } })
      call.signal?.addEventListener('abort', () => reject(new Error('aborted')))
    })
  return { caller, finish: (items) => finish(items), calls: caller.calls }
}

const until = async (check: () => Promise<boolean>): Promise<void> => {
  for (let i = 0; i < 100; i++) {
    if (await check()) return
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error('timed out')
}

describe('MCP tasks', () => {
  it('declares the extension in server/discover', async () => {
    const running = await start(new FakeCaller([viewCart]))
    const found = await rpc(running.url, 'server/discover', {})
    expect(
      (found.result?.['capabilities'] as { extensions?: object } | undefined)?.extensions,
    ).toHaveProperty(TASKS_EXTENSION)
  })

  it('answers a fast call directly', async () => {
    const caller = new FakeCaller([viewCart])
    caller.answer = async () => ({ status: 'ok', output: { items: 2 } })
    const running = await start(caller)
    const answer = await rpc(running.url, 'tools/call', { name: 'woolworths_view_cart', arguments: {} })
    expect(answer.result?.['resultType']).toBe('complete')
    expect(answer.result?.['structuredContent']).toEqual({ items: 2 })
  })

  it('turns a slow call into a task the client polls to its result', async () => {
    const { caller, finish } = slowCaller()
    const running = await start(caller)
    const answer = await rpc(running.url, 'tools/call', { name: 'woolworths_view_cart', arguments: {} })
    expect(answer.result).toMatchObject({ resultType: 'task', status: 'working' })
    const taskId = answer.result?.['taskId'] as string
    expect(taskId).toMatch(/^[A-Za-z0-9_-]{22}$/)

    const working = await rpc(running.url, 'tasks/get', { taskId })
    expect(working.result?.['status']).toBe('working')
    finish(5)
    await until(
      async () => (await rpc(running.url, 'tasks/get', { taskId })).result?.['status'] === 'completed',
    )
    const done = await rpc(running.url, 'tasks/get', { taskId })
    expect(
      (done.result?.['result'] as { structuredContent?: unknown } | undefined)?.structuredContent,
    ).toEqual({
      items: 5,
    })
  })

  it('holds the request open, as before, for a client that takes no tasks', async () => {
    const { caller, finish } = slowCaller()
    const running = await start(caller)
    const answer = rpc(
      running.url,
      'tools/call',
      { name: 'woolworths_view_cart', arguments: {} },
      { tasks: false },
    )
    await until(async () => caller.calls.length === 1)
    await new Promise((resolve) => setTimeout(resolve, 100))
    finish(1)
    expect((await answer).result?.['structuredContent']).toEqual({ items: 1 })
  })

  it('shows a task to no other client, and refuses task methods without the extension', async () => {
    const { caller } = slowCaller()
    const running = await start(caller)
    const answer = await rpc(running.url, 'tools/call', { name: 'woolworths_view_cart', arguments: {} })
    const taskId = answer.result?.['taskId'] as string
    const other = await rpc(running.url, 'tasks/get', { taskId }, { token: TOKEN_B })
    expect(other.error?.code).toBe(-32602)
    const cancel = await rpc(running.url, 'tasks/cancel', { taskId }, { token: TOKEN_B })
    expect(cancel.error?.code).toBe(-32602)
    const undeclared = await rpc(running.url, 'tasks/get', { taskId }, { tasks: false })
    expect(undeclared.error?.code).toBe(-32021)
    expect((await rpc(running.url, 'tasks/get', { taskId })).result?.['status']).toBe('working')
  })

  it('stops the call when its task is cancelled', async () => {
    const { caller } = slowCaller()
    const running = await start(caller)
    const answer = await rpc(running.url, 'tools/call', { name: 'woolworths_view_cart', arguments: {} })
    const taskId = answer.result?.['taskId'] as string
    expect((await rpc(running.url, 'tasks/cancel', { taskId })).error).toBeUndefined()
    await until(async () => caller.calls[0]?.signal?.aborted === true)
    expect((await rpc(running.url, 'tasks/get', { taskId })).result?.['status']).toBe('cancelled')
  })

  it('ends a client’s tasks when its access ends', async () => {
    const { caller } = slowCaller()
    const running = await start(caller)
    const answer = await rpc(running.url, 'tools/call', { name: 'woolworths_view_cart', arguments: {} })
    const taskId = answer.result?.['taskId'] as string
    await running.endSessions((identity) => identity.clientId === 'a')
    await until(async () => caller.calls[0]?.signal?.aborted === true)
    expect((await rpc(running.url, 'tasks/get', { taskId })).error?.code).toBe(-32602)
  })

  it('waits on a request for the person, and ends with their answer', async () => {
    const w = writer()
    const running = await start(new FakeCaller([viewCart]), reader(w.writer))
    const answer = await rpc(running.url, 'tools/call', {
      name: 'valet_request_setting',
      arguments: { adapterId: 'woolworths', setting: 'store' },
    })
    expect(answer.result).toMatchObject({ resultType: 'task', status: 'working' })
    expect(answer.result?.['statusMessage']).toContain('approval 7B3F')
    const taskId = answer.result?.['taskId'] as string
    expect((await rpc(running.url, 'tasks/get', { taskId })).result?.['status']).toBe('working')

    w.answer({ ...WAITING, state: 'approved', at: new Date().toISOString(), device: 'phone' })
    const done = await rpc(running.url, 'tasks/get', { taskId })
    expect(done.result?.['status']).toBe('completed')
    const text = JSON.stringify((done.result?.['result'] as { content: unknown } | undefined)?.content)
    expect(text).toContain('Approved by the person')
  })

  it('withdraws the request when a waiting task is cancelled', async () => {
    const w = writer()
    const running = await start(new FakeCaller([viewCart]), reader(w.writer))
    const answer = await rpc(running.url, 'tools/call', {
      name: 'valet_request_setting',
      arguments: { adapterId: 'woolworths', setting: 'store' },
    })
    const taskId = answer.result?.['taskId'] as string
    await rpc(running.url, 'tasks/cancel', { taskId })
    expect(w.withdrawn).toEqual(['7B3F'])
  })

  it('makes no task for a request that was already waiting before the call', async () => {
    const w = writer(true)
    const running = await start(new FakeCaller([viewCart]), reader(w.writer))
    const answer = await rpc(running.url, 'tools/call', {
      name: 'valet_request_setting',
      arguments: { adapterId: 'woolworths', setting: 'store' },
    })
    expect(answer.result?.['resultType']).toBe('complete')
    expect(w.withdrawn).toEqual([])
  })
})
