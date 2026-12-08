// The 2026-07-28 leg of the MCP endpoint: a client that negotiates the new revision, as Claude Code
// does (server/discover first), gets the same tools and answers as a 2025-era session, behind the
// same authenticate hook, while 2025-era clients keep their sessions.

import { request as httpRequest } from 'node:http'
import {
  Client as ModernClient,
  StreamableHTTPClientTransport as ModernTransport,
} from '@modelcontextprotocol/client'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { type RunningHttpServer, startHttpServer } from '../src/http'
import { ClientTokens, localAuthenticator } from '../src/local-auth'
import { MAX_LISTENERS_PER_CLIENT } from '../src/modern'
import type { ListedTool } from '../src/tool-caller'
import { FakeCaller } from './fake-caller'
import { TEST_CLIENT, tokenAuth } from './token-auth'

const TOKEN = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ'
const MODERN = '2026-07-28'

const searchProducts: ListedTool = {
  adapterId: 'woolworths',
  adapterName: 'Woolworths',
  declaration: {
    name: 'search_products',
    title: 'Search products',
    description: 'Searches the Woolworths catalogue.',
    sideEffect: 'read',
  },
  input: z.object({ query: z.string() }),
  output: z.object({ count: z.number() }),
}

const cleanup: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step()
})

async function start(caller: FakeCaller): Promise<RunningHttpServer> {
  const running = await startHttpServer({ caller, authenticate: tokenAuth(TOKEN) })
  cleanup.push(() => running.close())
  return running
}

async function modernClient(url: string, token = TOKEN): Promise<ModernClient> {
  const transport = new ModernTransport(new URL(url), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  })
  const client = new ModernClient(
    { name: 'modern-client', version: '1.0.0' },
    { versionNegotiation: { mode: 'auto' } },
  )
  await client.connect(transport)
  cleanup.push(() => client.close())
  return client
}

async function legacyClient(url: string): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { authorization: `Bearer ${TOKEN}` } },
  })
  const client = new Client({ name: 'legacy-client', version: '1.0.0' })
  await client.connect(transport)
  cleanup.push(() => client.close())
  return client
}

/** A raw 2026-07-28 request, as a client that speaks the revision sends it. */
async function rawModern(url: string, method: string, params: Record<string, unknown>, token = TOKEN) {
  return fetch(url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': MODERN,
      'mcp-method': method,
      ...(typeof params['name'] === 'string' ? { 'mcp-name': params['name'] } : {}),
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': MODERN,
          'io.modelcontextprotocol/clientInfo': { name: 'raw-modern', version: '1' },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    }),
  })
}

describe('the 2026-07-28 leg', () => {
  it('negotiates the new revision and serves the same tools', async () => {
    const caller = new FakeCaller([searchProducts])
    caller.answer = async () => ({ status: 'ok', output: { count: 3 } })
    const running = await start(caller)
    const client = await modernClient(running.url)
    expect(client.getNegotiatedProtocolVersion()).toBe(MODERN)

    const listed = await client.listTools()
    expect(listed.tools.map((t) => t.name)).toEqual(['woolworths_search_products'])

    const result = await client.callTool({ name: 'woolworths_search_products', arguments: { query: 'milk' } })
    expect(result.structuredContent).toEqual({ count: 3 })
    expect(caller.calls).toHaveLength(1)
    expect(caller.calls[0]).toMatchObject({
      adapterId: 'woolworths',
      tool: 'search_products',
      input: { query: 'milk' },
      client: 'modern-client',
      identity: { origin: 'local', clientId: TEST_CLIENT },
    })
  })

  it('refuses a request without the credential before any server sees it', async () => {
    const running = await start(new FakeCaller([searchProducts]))
    const response = await rawModern(
      running.url,
      'tools/list',
      {},
      'wrong-token-wrong-token-wrong-token-xxxxxx',
    )
    expect(response.status).toBe(401)
  })

  it('records a call the protocol refuses, as the 2025-era session does', async () => {
    const caller = new FakeCaller([searchProducts])
    const running = await start(caller)
    const client = await modernClient(running.url)
    const unknown = await client.callTool({ name: 'nope', arguments: {} }).catch((error: unknown) => error)
    expect(unknown).toBeDefined()
    expect(caller.calls).toHaveLength(0)
    const invalid = await client.callTool({ name: 'woolworths_search_products', arguments: { query: 4 } })
    expect(invalid.isError).toBe(true)
    expect(caller.calls).toHaveLength(0)
    expect(caller.refusals).toEqual([
      expect.objectContaining({ reason: 'unknown-tool', name: 'nope', client: 'modern-client' }),
      expect.objectContaining({
        reason: 'invalid-input',
        name: 'woolworths_search_products',
        tool: { adapterId: 'woolworths', tool: 'search_products' },
      }),
    ])
  })

  it('keeps 2025-era sessions working beside it', async () => {
    const caller = new FakeCaller([searchProducts])
    caller.answer = async () => ({ status: 'ok', output: { count: 1 } })
    const running = await start(caller)
    const legacy = await legacyClient(running.url)
    const modern = await modernClient(running.url)
    const [a, b] = await Promise.all([
      legacy.callTool({ name: 'woolworths_search_products', arguments: { query: 'a' } }),
      modern.callTool({ name: 'woolworths_search_products', arguments: { query: 'b' } }),
    ])
    expect(a.structuredContent).toEqual({ count: 1 })
    expect(b.structuredContent).toEqual({ count: 1 })
    expect(caller.calls.map((c) => c.client).sort()).toEqual(['legacy-client', 'modern-client'])
  })

  it('shows a client that made a request lately among the live sessions', async () => {
    const running = await start(new FakeCaller([searchProducts]))
    const client = await modernClient(running.url)
    await client.listTools()
    const live = running.sessions()
    expect(live.sessions).toContainEqual({
      identity: { origin: 'local', clientId: TEST_CLIENT },
      transport: 'http',
      client: 'modern-client',
    })
  })

  it('answers a running call as aborted when the client’s access ends', async () => {
    const caller = new FakeCaller([searchProducts])
    let started: () => void = () => {}
    const running_ = new Promise<void>((resolve) => {
      started = resolve
    })
    caller.answer = (call) =>
      new Promise((_, reject) => {
        started()
        call.signal?.addEventListener('abort', () => reject(new Error('aborted')))
      })
    const running = await start(caller)
    const client = await modernClient(running.url)
    const result = client.callTool({ name: 'woolworths_search_products', arguments: { query: 'x' } })
    await running_
    await running.endSessions(() => true)
    const answered = await result
    expect(answered.isError).toBe(true)
    expect(JSON.stringify(answered.content)).toContain('aborted')
  })

  it('serves skills to a 2026-07-28 client', async () => {
    const running = await start(new FakeCaller([searchProducts]))
    const response = await rawModern(running.url, 'skills/list', {})
    expect(response.status).toBe(200)
    const body = (await response.json()) as { result?: { skills?: unknown[] } }
    expect(body.result?.skills?.length).toBeGreaterThan(0)
  })

  it('runs no call whose client lost access while its body was arriving', async () => {
    const caller = new FakeCaller([searchProducts])
    const tokens = new ClientTokens()
    tokens.set(TEST_CLIENT, TOKEN)
    const running = await startHttpServer({ caller, authenticate: localAuthenticator(tokens) })
    cleanup.push(() => running.close())
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'woolworths_search_products',
        arguments: { query: 'x' },
        _meta: {
          'io.modelcontextprotocol/protocolVersion': MODERN,
          'io.modelcontextprotocol/clientInfo': { name: 'slow', version: '1' },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    })
    const status = new Promise<number>((resolve, reject) => {
      const req = httpRequest(
        running.url,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${TOKEN}`,
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            'mcp-protocol-version': MODERN,
            'mcp-method': 'tools/call',
            'mcp-name': 'woolworths_search_products',
            'content-length': Buffer.byteLength(body),
          },
        },
        (res) => {
          res.resume()
          resolve(res.statusCode ?? 0)
        },
      )
      req.on('error', reject)
      req.write(body.slice(0, 10))
      setTimeout(async () => {
        tokens.delete(TEST_CLIENT)
        await running.endSessions(() => true)
        req.end(body.slice(10))
      }, 50)
    })
    expect(await status).toBe(401)
    expect(caller.calls).toHaveLength(0)
  })

  it('caps a client’s listen streams and closes them when its access ends', async () => {
    const running = await start(new FakeCaller([searchProducts]))
    const listen = () =>
      new Promise<{ status: number; closed: Promise<void> }>((resolve, reject) => {
        const body = JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'subscriptions/listen',
          params: {
            notifications: { toolsListChanged: true },
            _meta: {
              'io.modelcontextprotocol/protocolVersion': MODERN,
              'io.modelcontextprotocol/clientInfo': { name: 'listener', version: '1' },
              'io.modelcontextprotocol/clientCapabilities': {},
            },
          },
        })
        const req = httpRequest(
          running.url,
          {
            method: 'POST',
            headers: {
              authorization: `Bearer ${TOKEN}`,
              'content-type': 'application/json',
              accept: 'application/json, text/event-stream',
              'mcp-protocol-version': MODERN,
              'mcp-method': 'subscriptions/listen',
            },
          },
          (res) => {
            const closed = new Promise<void>((done) => {
              res.on('close', () => done())
              res.on('error', () => done())
            })
            res.resume()
            resolve({ status: res.statusCode ?? 0, closed })
          },
        )
        req.on('error', reject)
        req.end(body)
      })
    const open = []
    for (let i = 0; i < MAX_LISTENERS_PER_CLIENT; i++) open.push(await listen())
    expect(open.map((l) => l.status)).toEqual(Array(MAX_LISTENERS_PER_CLIENT).fill(200))
    const over = await listen()
    expect(over.status).toBe(429)
    await running.endSessions(() => true)
    await Promise.all(open.map((l) => l.closed))
  })
})
