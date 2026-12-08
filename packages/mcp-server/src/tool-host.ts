// What Valet's tool code needs from an MCP server: somewhere to register a tool, and the few things
// a running call is handed. The 2025-era server (SDK v1, one per session, http.ts) and the
// 2026-07-28 server (SDK v2, one per request, modern.ts) both serve the same tools through it, so
// the tools are written once.

import type { CallToolResult, ToolAnnotations } from '@modelcontextprotocol/sdk/types.js'
import type { z } from 'zod'

/** A tool's registration, as both SDKs take it. */
export interface ToolConfig {
  readonly title?: string
  readonly description?: string
  readonly inputSchema?: z.ZodType
  readonly outputSchema?: z.ZodType
  readonly annotations?: ToolAnnotations
}

/** What a tool's callback is handed, as far as Valet uses it. */
export interface HandlerExtra {
  readonly signal: AbortSignal
  readonly _meta?: { readonly progressToken?: string | number } | undefined
  readonly sendNotification: (notification: {
    method: 'notifications/progress'
    params: { progressToken: string | number; progress: number; message: string }
  }) => Promise<void>
}

export type ToolCallback = (args: unknown, extra: HandlerExtra) => CallToolResult | Promise<CallToolResult>

/** A registered tool. */
export interface HostedTool {
  remove(): void
}

export interface ToolHost {
  registerTool(name: string, config: ToolConfig, callback: ToolCallback): HostedTool
}
