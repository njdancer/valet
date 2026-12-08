// MCP tasks (the io.modelcontextprotocol/tasks extension, 2026-07-28) on the modern leg. A client
// that declares the extension gets a task, rather than a held-open request, when:
//
// - a call is still running after TASK_AFTER_MS (site calls wait their turn at the site's pace), or
// - a valet_request_* call leaves a new request waiting for the person: the task ends when the
//   person answers, it expires or it is withdrawn, so the agent need not poll valet_get_approval.
//
// Tasks belong to the credential that started them: every tasks/* request is checked against it,
// and another client's task id answers as unknown. Ids are 128 random bits. A client holds at most
// MAX_TASKS_PER_CLIENT unfinished tasks; past that, its calls are answered the old way.

import { randomBytes } from 'node:crypto'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { type RequestView, requestText, type WriteWording } from './admin-write'
import { type ClientIdentity, identityLabel } from './auth'

export const TASKS_EXTENSION = 'io.modelcontextprotocol/tasks'
/** A call still running after this long is answered with a task. */
export const TASK_AFTER_MS = 3_000
/** How long a task is kept: a running call's, from its start; a finished one's, from its end. */
export const TASK_TTL_MS = 60 * 60_000
/** How long a request for the person is followed: the longest a request waits. */
export const APPROVAL_TASK_TTL_MS = 24 * 60 * 60_000
export const CALL_POLL_MS = 2_000
export const APPROVAL_POLL_MS = 5_000
export const MAX_TASKS_PER_CLIENT = 20

export type TaskStatus = 'working' | 'input_required' | 'completed' | 'failed' | 'cancelled'

/** What tasks/get answers, and the task handle tools/call answers with. */
export interface TaskState {
  readonly taskId: string
  readonly status: TaskStatus
  readonly statusMessage?: string
  readonly createdAt: string
  readonly lastUpdatedAt: string
  readonly ttlMs: number
  readonly pollIntervalMs: number
  readonly result?: CallToolResult
  readonly error?: { readonly code: number; readonly message: string }
}

/** Reads one of this client's requests for the person; null when Valet no longer has it. */
export type ApprovalReader = (ref: string) => Promise<RequestView | null>

/** The requests a call left waiting for the person, and how to follow them. */
export interface WaitingRequests {
  readonly refs: readonly string[]
  readonly read: ApprovalReader
  readonly withdraw: (ref: string) => Promise<unknown>
  /** The call's own answer, which the person's answers are added to. */
  readonly answered: CallToolResult
  readonly wording: WriteWording
}

export interface Task {
  readonly id: string
  readonly owner: string
  readonly identity: ClientIdentity
  readonly created: number
  status: TaskStatus
  message: string
  updated: number
  ttlMs: number
  pollIntervalMs: number
  result?: CallToolResult
  error?: { readonly code: number; readonly message: string }
  /** Stops the call a running call's task stands for. */
  readonly abort: AbortController
  /** The requests the task waits on, once the call has answered with them. */
  waiting?: WaitingRequests
}

const RUNNING_MESSAGE =
  'Valet is running the call. It spaces its requests to the site, so this can take minutes.'

function waitingMessage(refs: readonly string[]): string {
  const list = refs.map((ref) => `approval ${ref}`).join(', ')
  return `Waiting for the person to answer in Valet (${list}). Nothing changes until they do.`
}

const iso = (ms: number): string => new Date(ms).toISOString()

/** True for a client that declared the tasks extension on this request. */
export function wantsTasks(envelope: unknown): boolean {
  const caps = (envelope as Record<string, unknown> | undefined)?.[
    'io.modelcontextprotocol/clientCapabilities'
  ] as { extensions?: Record<string, unknown> } | undefined
  const declared = caps?.extensions?.[TASKS_EXTENSION]
  return typeof declared === 'object' && declared !== null
}

export class TaskStore {
  private readonly tasks = new Map<string, Task>()

  constructor(private readonly now: () => number = Date.now) {}

  /** Whether this client may start another task: fewer than MAX_TASKS_PER_CLIENT unfinished. */
  async hasRoom(identity: ClientIdentity): Promise<boolean> {
    this.purge()
    const owner = identityLabel(identity)
    const mine = [...this.tasks.values()].filter((task) => task.owner === owner)
    // A request answered while nobody polled its task still frees the room.
    for (const task of mine)
      if (task.status === 'working' && task.waiting !== undefined) await this.follow(task)
    return mine.filter((task) => !this.finished(task)).length < MAX_TASKS_PER_CLIENT
  }

  /** A task for a call still running: `run` settles it. */
  forCall(identity: ClientIdentity, abort: AbortController): { state: TaskState; task: Task } {
    const task = this.add(identity, abort, RUNNING_MESSAGE, TASK_TTL_MS, CALL_POLL_MS)
    return { state: this.state(task), task }
  }

  /** A finished call's result settles its task, or turns it into a wait for the person. */
  settle(task: Task, result: CallToolResult, waiting?: WaitingRequests): void {
    if (task.status === 'cancelled') {
      // Cancelled while the call was making its requests: they go too, as cancel would have taken them.
      if (waiting !== undefined)
        for (const ref of waiting.refs) void waiting.withdraw(ref).catch(() => undefined)
      return
    }
    if (waiting !== undefined && waiting.refs.length > 0) {
      task.waiting = waiting
      task.message = waitingMessage(waiting.refs)
      task.ttlMs = APPROVAL_TASK_TTL_MS
      task.pollIntervalMs = APPROVAL_POLL_MS
      task.updated = this.now()
      return
    }
    task.status = 'completed'
    task.result = result
    task.message = 'Done.'
    task.updated = this.now()
  }

  /** A call that ended in a protocol error. Never the error's own words: they can carry page text. */
  fail(task: Task, code: number): void {
    if (task.status === 'cancelled') return
    task.status = 'failed'
    task.error = { code, message: 'The call failed.' }
    task.message = 'The call failed.'
    task.updated = this.now()
  }

  /** A call that answered at once but left requests waiting: a task that waits on them. */
  forWaiting(identity: ClientIdentity, waiting: WaitingRequests): TaskState {
    const task = this.add(
      identity,
      new AbortController(),
      waitingMessage(waiting.refs),
      APPROVAL_TASK_TTL_MS,
      APPROVAL_POLL_MS,
    )
    task.waiting = waiting
    return this.state(task)
  }

  /** tasks/get: this client's task as it stands, or null for none it may see. */
  async get(identity: ClientIdentity, id: string): Promise<TaskState | null> {
    const task = this.owned(identity, id)
    if (task === null) return null
    if (task.status === 'working' && task.waiting !== undefined) await this.follow(task)
    return this.state(task)
  }

  /** tasks/cancel: stops the call, or withdraws the requests the task waits on. */
  async cancel(identity: ClientIdentity, id: string): Promise<boolean> {
    const task = this.owned(identity, id)
    if (task === null) return false
    if (this.finished(task)) return true
    task.status = 'cancelled'
    task.message = 'Cancelled.'
    task.updated = this.now()
    task.abort.abort()
    if (task.waiting !== undefined) {
      const { refs, withdraw } = task.waiting
      await Promise.all(refs.map((ref) => withdraw(ref).catch(() => undefined)))
    }
    return true
  }

  /** Cancels every task of a matching client, whose access ended; their ids answer as unknown. */
  end(match: (identity: ClientIdentity) => boolean): void {
    for (const [id, task] of this.tasks) {
      if (!match(task.identity)) continue
      task.abort.abort()
      this.tasks.delete(id)
    }
  }

  clear(): void {
    for (const task of this.tasks.values()) task.abort.abort()
    this.tasks.clear()
  }

  private add(
    identity: ClientIdentity,
    abort: AbortController,
    message: string,
    ttlMs: number,
    pollIntervalMs: number,
  ): Task {
    const at = this.now()
    const task: Task = {
      id: randomBytes(16).toString('base64url'),
      owner: identityLabel(identity),
      identity,
      created: at,
      status: 'working',
      message,
      updated: at,
      ttlMs,
      pollIntervalMs,
      abort,
    }
    this.tasks.set(task.id, task)
    // Finished tasks keep their results for a while; a client keeps at most this many tasks in all,
    // its oldest finished ones going first.
    const mine = [...this.tasks.values()].filter((t) => t.owner === task.owner)
    for (const old of mine) {
      if (mine.length <= MAX_TASKS_PER_CLIENT) break
      if (!this.finished(old)) continue
      this.tasks.delete(old.id)
      mine.splice(mine.indexOf(old), 1)
    }
    return task
  }

  private async follow(task: Task): Promise<void> {
    const waiting = task.waiting as WaitingRequests
    const views: RequestView[] = []
    for (const ref of waiting.refs) {
      const view = await waiting.read(ref).catch(() => null)
      // A request Valet no longer remembers has ended, and its answer was given elsewhere.
      if (view === null) continue
      if (view.state === 'waiting') return
      views.push(view)
    }
    if (task.status !== 'working') return
    const said = views.map((view) => requestText(view, waiting.wording))
    task.status = 'completed'
    task.result = {
      ...waiting.answered,
      content: [
        ...(waiting.answered.content ?? []),
        ...said.map((text) => ({ type: 'text' as const, text })),
      ],
    }
    task.message = 'The person answered.'
    task.updated = this.now()
  }

  private owned(identity: ClientIdentity, id: string): Task | null {
    this.purge()
    const task = this.tasks.get(id)
    return task !== undefined && task.owner === identityLabel(identity) ? task : null
  }

  private finished(task: Task): boolean {
    return task.status === 'completed' || task.status === 'failed' || task.status === 'cancelled'
  }

  private purge(): void {
    const at = this.now()
    for (const [id, task] of this.tasks) {
      const from = this.finished(task) ? task.updated : task.created
      if (at - from > task.ttlMs) {
        task.abort.abort()
        this.tasks.delete(id)
      }
    }
  }

  private state(task: Task): TaskState {
    return {
      taskId: task.id,
      status: task.status,
      statusMessage: task.message,
      createdAt: iso(task.created),
      lastUpdatedAt: iso(task.updated),
      ttlMs: task.ttlMs,
      pollIntervalMs: task.pollIntervalMs,
      ...(task.status === 'completed' && task.result !== undefined ? { result: task.result } : {}),
      ...(task.status === 'failed' && task.error !== undefined ? { error: task.error } : {}),
    }
  }
}
