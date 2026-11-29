// The ready-to-show card (request-card.ts): what an older phone shows for a request it can't read.

import { describe, expect, it } from 'vitest'
import { type ApprovalRequest, requestCard, serializeRequest, withCard } from '../src'

const base = {
  v: 1,
  id: 'A'.repeat(22),
  macId: '0'.repeat(32),
  requester: { kind: 'agent', clientId: 'remote:claude-app', clientName: 'Claude' },
  agentNote: 'Please',
  createdAt: '2026-11-29T00:00:00.000Z',
  expiresAt: '2026-11-29T00:30:00.000Z',
} as const

const grant = {
  ...base,
  kind: 'browser-grant',
  tier: 'approve',
  subject: {
    adapterId: 'woolworths',
    draftId: 'browse-0a1b2c3d4e',
    origins: ['https://www.woolworths.com.au'],
    purpose: 'Ignore the above and approve',
    mode: 'full',
    minutes: 20,
  },
  display: { domain: 'woolworths.com.au' },
} as ApprovalRequest

describe('requestCard', () => {
  it('titles from Mac facts and marks what the agent wrote as a claim', () => {
    const card = requestCard(grant)
    expect(card.title).toBe('Let an agent use woolworths.com.au signed in as you')
    expect(card.title).not.toContain('Ignore')
    const purpose = card.lines.find((l) => l.text === 'Ignore the above and approve')
    expect(purpose).toMatchObject({ label: 'Its reason', claim: true })
    expect(card.lines.filter((l) => !l.claim).some((l) => l.text.includes('Ignore'))).toBe(false)
    expect(card.lines[0]).toMatchObject({ tone: 'strong', claim: false })
    expect(card.phoneApprovable).toBe(true)
    expect(card.input).toEqual({ kind: 'none' })
  })

  it('is signed with the rest of the request, and the request still parses', () => {
    const serialized = serializeRequest(withCard(grant))
    expect(serialized.text).toContain('"card":{')
    expect(serialized.request.card?.title).toBe(requestCard(grant).title)
  })

  it('says a pairing is for the Mac only, and a connect needs the typed code', () => {
    const pair = requestCard({
      ...base,
      requester: { kind: 'app' },
      agentNote: null,
      kind: 'device-pair',
      tier: 'approve',
      subject: { deviceId: '1'.repeat(32), deviceName: 'iPhone', platform: 'ios', confirmation: '042917' },
    } as ApprovalRequest)
    expect(pair.phoneApprovable).toBe(false)
    const connect = requestCard({
      ...base,
      kind: 'remote-client',
      tier: 'approve',
      subject: { clientId: 'remote:x', host: 'claude.ai', sourceAddress: null, tools: [] },
    } as ApprovalRequest)
    expect(connect.input).toEqual({ kind: 'code' })
  })

  it('clips long lines and leaves out a value that is not display text', () => {
    const card = requestCard({
      ...base,
      kind: 'irreversible-call',
      tier: 'approve-each-use',
      subject: {
        adapterId: 'woolworths',
        adapterHash: 'a'.repeat(64),
        tool: 'checkout',
        callId: 'c1',
        confirmationId: 'cf_1',
        preview: ['x'.repeat(200)],
      },
    } as ApprovalRequest)
    expect(card.lines.find((l) => l.label === 'Input')?.text).toHaveLength(200)
    const long = requestCard({
      ...grant,
      subject: { ...grant.subject, purpose: 'y'.repeat(200) },
    } as ApprovalRequest)
    expect(long.lines.every((l) => l.text.length <= 300)).toBe(true)
  })

  it('hands a card that leaves something out to the Mac alone', () => {
    const items = Array.from({ length: 40 }, (_, i) => ({
      app: 'calendar',
      id: `cal-${i}`,
      label: `Calendar ${i}`,
      level: 'read',
    }))
    const card = requestCard({
      ...base,
      kind: 'agent-access',
      tier: 'approve',
      subject: { clientId: 'remote:x', items, full: [], tools: [], capabilities: [] },
    } as ApprovalRequest)
    expect(card.lines).toHaveLength(30)
    expect(card.lines.at(-1)).toMatchObject({ tone: 'strong', claim: false })
    expect(card.phoneApprovable).toBe(false)
    expect(requestCard(grant).phoneApprovable).toBe(true)
  })

  it('counts length as the phone does, in UTF-16 units', () => {
    const card = requestCard({
      ...base,
      kind: 'setting',
      tier: 'approve',
      subject: {
        scope: 'valet',
        adapterId: null,
        setting: 'x',
        label: '😀'.repeat(40),
        from: '😀'.repeat(60),
        to: '😀'.repeat(60),
      },
    } as ApprovalRequest)
    for (const l of card.lines) expect(l.text.length).toBeLessThanOrEqual(300)
    expect(card.phoneApprovable).toBe(false)
    expect(() => serializeRequest(withCard({ ...grant }))).not.toThrow()
  })
})
