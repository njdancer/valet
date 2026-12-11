// Messages from paired phones, after workstream G's channel opened their envelope
// (docs/approval-broker.md#approving-on-a-phone). The Mac reads a phone's message only through
// core's parsePhoneToMac, and only from a phone that is paired and not revoked.
//
// - An approval goes to the broker, which checks its signature; the envelope's sender must be the
//   device that signed it.
// - A decline needs no signature.
// - Commands only tighten: pause remote, lock down, revoke a client, revoke a device (never the
//   Mac). Undoing any of them is a `resume` approval.

import { type PhoneToMacMessage, parsePhoneToMac, type SiteCookie } from '@valet/core'
import type { AnswerResult, ApprovalBroker } from './broker'
import type { DeviceStore } from './devices'

/** The app's safety switches, which the service owns (lockdown also revokes remote clients). */
export interface SafetySwitches {
  pauseRemote(by: string): Promise<void>
  lockdown(by: string): Promise<void>
  revokeClient(clientId: string, by: string): Promise<void>
  revokeDevice(deviceId: string, by: string): Promise<void>
}

/**
 * What a phone may start but not decide: an `ask` (the Mac builds the request itself, exactly as
 * for an agent, and the ask approves nothing), and a one-time code typed for a login hand-off (J6).
 * The service provides both; until it does, they are dropped.
 */
export interface PhoneRequests {
  ask?(from: string, ask: Extract<PhoneToMacMessage, { type: 'ask' }>): Promise<void>
  loginCode?(from: string, handoffId: string, code: string): Promise<void>
  /** The cookies of a phone sign-in the person approved (docs/agent-browser.md#phone-sign-in). */
  siteSession?(from: string, requestId: string, cookies: readonly SiteCookie[]): Promise<void>
}

export type InboxResult =
  | { readonly handled: 'decision'; readonly result: AnswerResult }
  | { readonly handled: 'decline'; readonly declined: boolean }
  | { readonly handled: 'command' }
  | { readonly handled: 'ack'; readonly ackSeq: number }
  | { readonly handled: 'ask' | 'login-code' | 'site-session' }
  | { readonly handled: 'dropped'; readonly why: 'unknown-device' | 'malformed' | 'unsupported' }

export class PhoneInbox {
  constructor(
    private readonly broker: ApprovalBroker,
    private readonly devices: DeviceStore,
    private readonly safety: SafetySwitches,
    private readonly requests: PhoneRequests | null = null,
  ) {}

  /** `plaintext` is the opened envelope's content; `from` the envelope's authenticated sender. */
  async receive(from: string, plaintext: string): Promise<InboxResult> {
    if (!this.devices.isActivePhone(from)) return { handled: 'dropped', why: 'unknown-device' }
    let raw: unknown
    try {
      raw = JSON.parse(plaintext)
    } catch {
      return { handled: 'dropped', why: 'malformed' }
    }
    const message: PhoneToMacMessage | null = parsePhoneToMac(raw, this.devices.macId)
    if (message === null) return { handled: 'dropped', why: 'malformed' }
    switch (message.type) {
      case 'approval-decision':
        return {
          handled: 'decision',
          result: await this.broker.answer(message.decision, { via: 'phone', deviceId: from }),
        }
      case 'approval-decline':
        return {
          handled: 'decline',
          declined: await this.broker.decline(
            message.requestId,
            { via: 'phone', deviceId: from },
            {
              ...(message.note === undefined ? {} : { note: message.note }),
              ...(message.stopAsking === undefined ? {} : { stopAsking: message.stopAsking }),
            },
          ),
        }
      case 'command': {
        const command = message.command
        if (command.kind === 'pause-remote') await this.safety.pauseRemote(from)
        else if (command.kind === 'lockdown') await this.safety.lockdown(from)
        else if (command.kind === 'revoke-client') await this.safety.revokeClient(command.clientId, from)
        else await this.safety.revokeDevice(command.deviceId, from)
        return { handled: 'command' }
      }
      case 'ack':
        return { handled: 'ack', ackSeq: message.ackSeq }
      case 'ask':
        if (this.requests?.ask === undefined) return { handled: 'dropped', why: 'unsupported' }
        await this.requests.ask(from, message)
        return { handled: 'ask' }
      case 'login-code':
        if (this.requests?.loginCode === undefined) return { handled: 'dropped', why: 'unsupported' }
        await this.requests.loginCode(from, message.handoffId, message.code)
        return { handled: 'login-code' }
      case 'site-session':
        if (this.requests?.siteSession === undefined) return { handled: 'dropped', why: 'unsupported' }
        await this.requests.siteSession(from, message.requestId, message.cookies)
        return { handled: 'site-session' }
    }
  }
}
