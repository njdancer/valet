// Shared vectors between core and the iPhone app's Swift port (docs/ios-app.md, Testing). The
// Swift tests read ios/ValetPhoneKit/Tests/ValetCryptoTests/Vectors/core-vectors.json; this suite
// checks that file still agrees with core, so a contract change that breaks the phone fails here
// as well as there.
//
// - VALET_WRITE_IOS_VECTORS=<path> writes a fresh vector file (new keys and signatures).
// - VALET_IOS_SWIFT_OUT=<path> checks decisions the Swift code signed, with verifyDecision, as the
//   Mac will. The iOS CI job sets it after `swift test`.

import { createCipheriv, generateKeyPairSync, type KeyObject, randomBytes, sign } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  APPROVAL_KINDS,
  type ApprovalRequest,
  approvableOn,
  canonicalJson,
  type DeviceLookup,
  decisionPayload,
  domainDigest,
  envelopeInfo,
  isDisplayText,
  keyId,
  openSealed,
  PERMISSION_AREAS,
  pairingAad,
  pairingChallengePayload,
  pairingCode,
  pairingOfferId,
  pairingReplySchema,
  pairingSealKey,
  parseRequestText,
  type RequestCard,
  relayAuthPayload,
  requestCard,
  requestDisplaySchema,
  type SerializedRequest,
  SIGNING_DOMAINS,
  type SignedText,
  serializeRequest,
  signingInput,
  verifyDecision,
  verifyDeviceRecord,
  verifyPairingChallenge,
  withCard,
} from '../src'

const VECTORS = fileURLToPath(
  new URL('../../../ios/ValetPhoneKit/Tests/ValetCryptoTests/Vectors/core-vectors.json', import.meta.url),
)

interface Keys {
  readonly privateKey: KeyObject
  readonly spki: string
}

function p256(): Keys {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  return { privateKey, spki: publicKey.export({ type: 'spki', format: 'der' }).toString('base64url') }
}

function signText(
  keys: Keys,
  domain: (typeof SIGNING_DOMAINS)[keyof typeof SIGNING_DOMAINS],
  payload: string,
): SignedText {
  const signature = sign('sha256', signingInput(domain, payload), {
    key: keys.privateKey,
    dsaEncoding: 'ieee-p1363',
  })
  return { payload, signature: signature.toString('base64url') }
}

const HASH_A = 'a1'.repeat(32)
const HASH_B = 'b2'.repeat(32)
const created = '2026-11-12T08:40:00.000Z'
const agent = { kind: 'agent', clientId: 'local:claude-code', clientName: 'Claude Code' } as const

function requests(macId: string): ApprovalRequest[] {
  const base = (id: string, expiresAt: string) => ({
    v: 1 as const,
    id: id.padEnd(22, 'x'),
    macId,
    requester: agent,
    agentNote: 'You asked for stock quotes. "Quotes" é́ \u{1F600}',
    createdAt: created,
    expiresAt,
  })
  const day = '2026-11-13T08:40:00.000Z'
  return [
    {
      ...base('7B3F', day),
      kind: 'adapter-install',
      tier: 'approve',
      subject: {
        adapterId: 'yahoo-finance',
        adapterName: 'Yahoo Finance',
        version: '1.0.0',
        adapterHash: HASH_A,
        packageHash: HASH_B,
        previousHash: null,
        source: 'draft',
        inheritsSession: false,
        references: ['https://github.com/example/yahoo-adapter'],
        changes: [{ area: 'egress', change: 'added', items: ['query1.finance.yahoo.com'], risk: 'low' }],
        unsandboxed: false,
      },
    },
    {
      ...base('2A10', day),
      kind: 'secret-grant',
      tier: 'approve',
      subject: {
        adapterId: 'woolworths',
        adapterHash: HASH_A,
        secret: 'account',
        fields: ['username', 'password'],
        provider: 'onepassword-service-account',
        itemTitle: 'Woolworths',
        itemFingerprint: '0123456789abcdef',
        origins: ['https://auth.woolworths.com.au'],
      },
    },
    {
      ...base('3C7E', day),
      kind: 'credential-grant',
      tier: 'approve',
      subject: {
        adapterId: 'mail-raw',
        adapterHash: HASH_A,
        credential: 'mail',
        kind: 'password',
        custody: 'entrusted',
        provider: 'keychain-copy',
        itemTitle: 'iCloud app password',
        itemFingerprint: 'fedcba9876543210',
        targets: ['imap.mail.me.com:993', 'fd00::1:22'],
        description: 'The adapter’s own code gets the password, for the 2 endpoints listed.',
      },
    },
    {
      ...base('9D02', day),
      kind: 'tool-enable',
      tier: 'approve',
      subject: {
        adapterId: 'yahoo-finance',
        adapterHash: HASH_A,
        tool: 'search_symbols',
        scope: 'remote',
        clientId: 'remote:claude-app',
        sideEffect: 'read',
      },
    },
    {
      ...base('4C55', '2026-11-12T08:50:00.000Z'),
      requester: { kind: 'person' },
      agentNote: null,
      kind: 'remote-client',
      tier: 'approve',
      subject: {
        clientId: 'remote:new-client',
        host: 'claude.ai',
        sourceAddress: '203.0.113.7',
        tools: ['yahoo-finance.get_quote'],
        capabilities: ['see-valet', 'ask-for-changes'],
        items: [{ app: 'calendar', id: 'A1B2-C3', label: 'Home', level: 'read' }],
      },
    },
    {
      ...base('4A0C', day),
      kind: 'agent-access',
      tier: 'approve',
      subject: {
        clientId: 'remote:new-client',
        items: [
          { app: 'reminders', id: 'x-apple-reminder-list-7', label: 'Groceries', level: 'edit' },
          { app: 'mail', id: 'local', label: 'On My Mac', level: 'read' },
        ],
        full: ['calendar'],
        tools: [
          {
            adapterId: 'woolworths',
            adapterHash: 'a'.repeat(64),
            tool: 'add_to_cart',
            label: 'Add to cart',
            sideEffect: 'write',
          },
        ],
        capabilities: ['ask-for-changes'],
      },
    },
    {
      ...base('3B77', day),
      kind: 'setting',
      tier: 'approve',
      subject: {
        scope: 'adapter',
        adapterId: 'woolworths',
        setting: 'store',
        label: 'Woolworths store',
        from: 'Town Hall',
        to: 'Town Hall',
        choices: [
          { value: '1234', label: 'Woolworths Town Hall' },
          { value: '2050', label: 'Woolworths Bondi Junction' },
        ],
      },
      context: { kind: 'repair', repairId: 'R-4E1C' },
      display: {
        because: 'You asked Claude app to change your store',
        client: { label: 'Claude app', badge: 'remote' },
        domain: 'woolworths.com.au',
        followOns: ['Turn on "Search products" for Claude app'],
        checks: ['Valet read the store list from woolworths.com.au'],
        agentTests: { passed: 3, failed: 1 },
        fromAdapter: { siteName: 'Woolworths', toolTitles: { search_products: 'Search products' } },
      },
    },
    {
      ...base('7P00', '2026-11-12T09:10:00.000Z'),
      kind: 'private-network',
      tier: 'approve',
      subject: {
        adapterId: 'router',
        draftId: 'draft-7p00',
        address: '192.168.1.20',
        port: 8080,
        minutes: 30,
      },
    },
    {
      ...base('6E11', '2026-11-12T09:10:00.000Z'),
      kind: 'authoring-session',
      tier: 'approve',
      subject: {
        adapterId: 'woolworths',
        draftId: 'draft-4e1c',
        origins: ['https://www.woolworths.com.au'],
        minutes: 30,
      },
    },
    {
      ...base('6E12', '2026-11-12T09:11:00.000Z'),
      kind: 'browser-grant',
      tier: 'approve',
      subject: {
        adapterId: 'claude-ai',
        draftId: 'draft-5f2d',
        origins: ['https://claude.ai'],
        purpose: 'To build a tool that lists the threads in a project',
        mode: 'read',
        minutes: 45,
      },
    },
    {
      ...base('6E14', '2026-11-12T09:11:30.000Z'),
      kind: 'browser-grant',
      tier: 'approve',
      subject: {
        adapterId: 'woolworths',
        draftId: 'browse-0a1b2c3d4e',
        origins: ['https://www.woolworths.com.au'],
        purpose: 'To read your past shops',
        mode: 'full',
        minutes: 20,
      },
    },
    {
      ...base('6E16', '2026-11-12T09:11:45.000Z'),
      kind: 'site-sign-in',
      tier: 'approve',
      subject: {
        siteId: 'coles',
        origin: 'https://www.coles.com.au',
        purpose: 'Woolworths is down, so to shop at Coles for you instead',
        minutes: 30,
      },
    },
    {
      ...base('8F20', '2026-11-12T08:42:00.000Z'),
      kind: 'irreversible-call',
      tier: 'approve-each-use',
      subject: {
        adapterId: 'woolworths',
        adapterHash: HASH_A,
        tool: 'checkout',
        callId: 'call-6b3e',
        confirmationId: 'cf_order',
        preview: ['12 items, $84.20', 'Card ending 4421'],
      },
    },
    {
      // The raw confirmation: a raw adapter's irreversible tool, with what its run reaches.
      ...base('8F21', '2026-11-12T08:42:00.000Z'),
      kind: 'irreversible-call',
      tier: 'approve-each-use',
      subject: {
        adapterId: 'nas-files',
        adapterHash: HASH_A,
        tool: 'delete_folder',
        callId: 'call-9c41',
        confirmationId: 'cf_delete',
        preview: ['{', '"path": "/photos/2024"', '}'],
        raw: {
          endpoints: ['nas.example.com:443', '192.168.1.20:5001', 'fd00::5:22'],
          credentials: ['nas_token'],
          readFolders: ['~/Documents/NAS'],
          writeFolders: ['~/Downloads/NAS'],
          inputComplete: false,
        },
      },
    },
    {
      ...base('5R00', '2026-11-12T08:50:00.000Z'),
      requester: { kind: 'person' },
      agentNote: null,
      kind: 'resume',
      tier: 'approve',
      subject: { from: 'lockdown' },
    },
    {
      ...base('1P00', '2026-11-12T08:45:00.000Z'),
      kind: 'device-pair',
      tier: 'approve',
      subject: { deviceId: '0'.repeat(32), deviceName: 'iPhone', platform: 'ios', confirmation: '042917' },
    },
  ] as ApprovalRequest[]
}

const DISPLAY_CASES = [
  'Yahoo Finance',
  'Woolworths Bondi Junction',
  'café',
  'café',
  'á́́',
  'two  spaces',
  'four    spaces',
  'line\nbreak',
  'tab\there',
  'zero​width',
  'rtl ‮evil',
  'ㅤ',
  'braille⠀',
  'variation️',
  '́',
  ' ',
  'emoji \u{1F6D2}',
  'enclosing ⃝',
  'line sep',
  'שלום',
]

/**
 * Requests from a Mac newer than the phone: a kind it doesn't know, a field or value it doesn't
 * know, and keys added at the top and inside the card. The phone must show each from its card,
 * with the same digest, and the Mac-only one must stay Mac only. The last has no card: the phone
 * can only ask for an update.
 */
function futureRequests(serialized: readonly SerializedRequest[]) {
  const of = (kind: string) => {
    const found = serialized.find((s) => s.request.kind === kind && !s.text.includes('"mode":"read"'))
    if (found === undefined) throw new Error(`no ${kind}`)
    return JSON.parse(found.text) as Record<string, unknown> & { card: Record<string, unknown> }
  }
  const entry = (why: string, request: Record<string, unknown>) => {
    const text = canonicalJson(request)
    const card = request['card'] as RequestCard | undefined
    return {
      why,
      text,
      digest: domainDigest(SIGNING_DOMAINS.approvalRequest, text),
      card:
        card === undefined
          ? null
          : { title: card.title, kindWord: card.kindWord, phoneApprovable: card.phoneApprovable },
    }
  }
  const grant = of('browser-grant')
  const pair = of('device-pair')
  const setting = of('setting')
  const { card: _dropped, ...noCard } = { ...grant, kind: 'browser-share' }
  return [
    entry('unknown kind', { ...grant, kind: 'browser-share', subject: { tabs: 3 } }),
    entry('unknown field in a known kind', {
      ...grant,
      subject: { ...(grant['subject'] as object), tabs: 3 },
    }),
    entry('unknown value in a known kind', {
      ...grant,
      subject: { ...(grant['subject'] as object), mode: 'shared' },
    }),
    entry('new keys at the top and in the card', {
      ...grant,
      kind: 'browser-share',
      urgency: 'high',
      card: {
        ...grant.card,
        accent: 'blue',
        lines: (grant.card['lines'] as object[]).map((l) => ({ ...l, icon: 'globe' })),
      },
    }),
    entry('unknown kind the Mac keeps for itself', { ...pair, kind: 'device-share' }),
    entry('unknown kind with a pick', { ...setting, kind: 'store-pick', subject: {} }),
    entry('unknown kind with no card', noCard),
  ]
}

function writeVectors(path: string): void {
  const mac = { approval: p256() }
  const phone = { approval: p256(), transport: p256(), agreement: p256() }
  const macId = keyId(mac.approval.spki)
  const phoneId = keyId(phone.approval.spki)
  // As the broker sends them: each with its ready-to-show card.
  const serialized = requests(macId).map((r) => serializeRequest(withCard(r)))
  // Without one, to test the strict reading on its own (a card would be read instead).
  const plain = requests(macId).map((r) => serializeRequest(r))
  const valid = plain[0]
  if (valid === undefined) throw new Error('no requests')
  const raw = plain.find((r) => r.text.includes('"raw":'))
  if (raw === undefined) throw new Error('no raw confirmation')
  const access = plain.find((r) => r.request.kind === 'agent-access')
  if (access === undefined) throw new Error('no access change')
  const record = canonicalJson({
    v: 1,
    deviceId: phoneId,
    macId,
    role: 'phone',
    platform: 'ios',
    name: 'iPhone',
    approvalKey: phone.approval.spki,
    transportKey: phone.transport.spki,
    agreementKey: phone.agreement.spki,
    pairedAt: created,
  })
  const hello = {
    nonce: 'N'.repeat(43),
    relay: 'https://relay.valet.test',
    role: 'phone' as const,
    id: phoneId,
  }
  const decision = {
    v: 1 as const,
    decision: 'approve' as const,
    macId,
    requestId: valid.request.id,
    requestDigest: valid.digest,
    deviceId: phoneId,
    decidedAt: '2026-11-12T08:41:00.000Z',
    choice: '2050',
  }
  // Pairing, as the Mac and phone each compute it.
  const secret = randomBytes(32).toString('base64url')
  const offerText = JSON.stringify({
    v: 1,
    macId,
    macApprovalKey: mac.approval.spki,
    macAgreementKey: phone.agreement.spki,
    relay: 'https://relay.valet.test',
    secret,
    expiresAt: '2026-11-12T08:45:00.000Z',
  })
  const offerId = pairingOfferId(secret)
  const reply = JSON.stringify({
    v: 1,
    deviceName: 'iPhone',
    platform: 'ios',
    approvalKey: phone.approval.spki,
    transportKey: phone.transport.spki,
    agreementKey: phone.agreement.spki,
  })
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', pairingSealKey(secret, macId), iv)
  cipher.setAAD(Buffer.from(pairingAad('result', offerId)))
  const sealedResult = {
    iv: iv.toString('base64url'),
    ct: Buffer.concat([
      cipher.update('{"outcome":"declined"}', 'utf8'),
      cipher.final(),
      cipher.getAuthTag(),
    ]).toString('base64url'),
  }
  const macNonce = randomBytes(32).toString('base64url')
  const vectors = {
    note: 'Written by packages/core/test/ios-interop.test.ts with VALET_WRITE_IOS_VECTORS. Do not edit by hand.',
    macId,
    macApprovalKey: mac.approval.spki,
    requests: serialized.map((s) => ({ kind: s.request.kind, text: s.text, digest: s.digest })),
    futureRequests: futureRequests(serialized),
    invalidRequests: [
      { why: 'unknown key', text: valid.text.replace('"v":1', '"v":1,"extra":true') },
      { why: 'wrong tier', text: valid.text.replace('"tier":"approve"', '"tier":"approve-each-use"') },
      { why: 'bad display text', text: valid.text.replace('Yahoo Finance', 'Yahoo\\u200bFinance') },
      {
        why: 'expires before created',
        text: valid.text.replace('2026-11-13T08:40:00.000Z', '2026-11-12T08:39:00.000Z'),
      },
      {
        why: 'access grants nothing',
        text: access.text
          .replace('"capabilities":["ask-for-changes"]', '"capabilities":[]')
          .replace('"full":["calendar"]', '"full":[]')
          .replace(/"items":\[\{.*?\}\]/, '"items":[]')
          .replace(/"tools":\[\{.*?\}\]/, '"tools":[]'),
      },
      { why: 'raw: no endpoint', text: raw.text.replace(/"endpoints":\[[^\]]*\]/, '"endpoints":[]') },
      {
        why: 'raw: unknown key',
        text: raw.text.replace('"inputComplete":false', '"inputComplete":false,"more":1'),
      },
      {
        why: 'raw: endpoint repeats',
        text: raw.text.replace('"nas.example.com:443"', '"nas.example.com:443","nas.example.com:443"'),
      },
      { why: 'raw: inputComplete missing', text: raw.text.replace(',"inputComplete":false', '') },
      {
        why: 'unsandboxed refinement',
        text: valid.text
          .replace('"risk":"low"', '"risk":"critical"')
          .replace('"area":"egress"', '"area":"sandbox-mode"'),
      },
    ],
    deviceRecord: { signed: signText(mac.approval, SIGNING_DOMAINS.deviceRecord, record), deviceId: phoneId },
    hello: { ...hello, payload: relayAuthPayload(hello) },
    decision: { ...decision, payload: decisionPayload(decision) },
    pairing: {
      offerQr: `valet-pair:${Buffer.from(offerText).toString('base64url')}`,
      offerId,
      reply,
      sealedResult,
      resultPlaintext: '{"outcome":"declined"}',
      macNonce,
      code: pairingCode(secret, macId, offerText, reply, macNonce),
      challenge: signText(
        mac.approval,
        SIGNING_DOMAINS.pairingChallenge,
        pairingChallengePayload(offerId, macNonce, reply),
      ),
    },
    envelopeInfo: { from: macId, to: phoneId, info: envelopeInfo(macId, phoneId).toString('hex') },
    displayText: DISPLAY_CASES.map((value) => ({ value, valid: isDisplayText(value) })),
    permissionAreas: [...PERMISSION_AREAS],
  }
  writeFileSync(path, `${JSON.stringify(vectors, null, 2)}\n`)
}

const writeTo = process.env['VALET_WRITE_IOS_VECTORS']
if (writeTo !== undefined && writeTo !== '') writeVectors(writeTo)

interface Vectors {
  macId: string
  macApprovalKey: string
  requests: { kind: string; text: string; digest: string }[]
  futureRequests: {
    why: string
    text: string
    digest: string
    card: { title: string; kindWord: string; phoneApprovable: boolean } | null
  }[]
  invalidRequests: { why: string; text: string }[]
  deviceRecord: { signed: SignedText; deviceId: string }
  hello: { id: string; nonce: string; relay: string; role: 'phone'; payload: string }
  decision: Record<string, unknown> & { payload: string }
  pairing: {
    offerQr: string
    offerId: string
    reply: string
    sealedResult: { iv: string; ct: string }
    resultPlaintext: string
    macNonce: string
    code: string
    challenge: SignedText
  }
  envelopeInfo: { from: string; to: string; info: string }
  displayText: { value: string; valid: boolean }[]
  permissionAreas: string[]
}

describe('iOS vectors', () => {
  const vectors = JSON.parse(readFileSync(VECTORS, 'utf8')) as Vectors

  it('has one valid request per kind, whose text and digest are what core produces', () => {
    expect(new Set(vectors.requests.map((r) => r.kind)).size).toBe(APPROVAL_KINDS.length)
    for (const r of vectors.requests) {
      const parsed = parseRequestText(r.text)
      expect(parsed?.digest).toBe(r.digest)
      expect(parsed?.digest).toBe(domainDigest(SIGNING_DOMAINS.approvalRequest, r.text))
      expect(canonicalJson(JSON.parse(r.text))).toBe(r.text)
    }
  })

  it('has a ready-to-show card on every request, as the broker sends it', () => {
    for (const r of vectors.requests) {
      const parsed = parseRequestText(r.text)
      expect(parsed?.request.card, r.kind).toBeDefined()
      if (parsed?.request.card === undefined) continue
      expect(parsed.request.card).toEqual(requestCard(parsed.request))
      expect(parsed.request.card.phoneApprovable).toBe(
        approvableOn(parsed.request.kind, parsed.request.subject).includes('phone'),
      )
    }
  })

  it('has requests from a newer Mac, which the phone shows from their cards', () => {
    expect(vectors.futureRequests.length).toBeGreaterThanOrEqual(5)
    for (const r of vectors.futureRequests) {
      expect(domainDigest(SIGNING_DOMAINS.approvalRequest, r.text), r.why).toBe(r.digest)
      // This Mac would refuse them; the point is that an older phone doesn't go blind.
      expect(parseRequestText(r.text), r.why).toBeNull()
    }
    expect(vectors.futureRequests.some((r) => r.card?.phoneApprovable === false)).toBe(true)
    expect(vectors.futureRequests.some((r) => r.card === null)).toBe(true)
  })

  it('uses every display field core can send, so the phone is tested on each one', () => {
    // A field core adds but the phone's strict parser doesn't know makes the whole card
    // unreadable on the phone, so every key must appear in at least one vector.
    const used = new Set(vectors.requests.flatMap((r) => Object.keys(JSON.parse(r.text).display ?? {})))
    for (const key of Object.keys(requestDisplaySchema.shape)) expect(used, key).toContain(key)
  })

  it('has a raw confirmation, which only the Mac may approve when its input isn’t whole', () => {
    const raw = vectors.requests.find((r) => r.text.includes('"raw":'))
    const parsed = raw === undefined ? null : parseRequestText(raw.text)
    expect(parsed?.request.kind).toBe('irreversible-call')
    expect(parsed === null ? null : approvableOn(parsed.request.kind, parsed.request.subject)).toEqual([
      'mac',
    ])
  })

  it('has invalid requests that core refuses', () => {
    for (const r of vectors.invalidRequests) expect(parseRequestText(r.text), r.why).toBeNull()
  })

  it('has a device record the Mac signed', () => {
    const check = verifyDeviceRecord(vectors.deviceRecord.signed, vectors.macApprovalKey)
    expect(check.ok).toBe(true)
  })

  it('has the hello and decision payloads core writes', () => {
    const { payload, ...hello } = vectors.hello
    expect(relayAuthPayload(hello)).toBe(payload)
    const { payload: decisionText, ...decision } = vectors.decision
    expect(decisionPayload(decision as never)).toBe(decisionText)
  })

  it('has pairing values core computes', () => {
    const p = vectors.pairing
    const offerText = Buffer.from(p.offerQr.slice('valet-pair:'.length), 'base64url').toString('utf8')
    const offer = JSON.parse(offerText) as { secret: string; macId: string; macApprovalKey: string }
    expect(pairingOfferId(offer.secret)).toBe(p.offerId)
    expect(pairingReplySchema.safeParse(JSON.parse(p.reply)).success).toBe(true)
    expect(pairingCode(offer.secret, offer.macId, offerText, p.reply, p.macNonce)).toBe(p.code)
    expect(p.challenge.payload).toBe(pairingChallengePayload(p.offerId, p.macNonce, p.reply))
    expect(
      verifyPairingChallenge(offer.macApprovalKey, p.offerId, p.macNonce, p.reply, p.challenge.signature),
    ).toBe(true)
    expect(
      openSealed(pairingSealKey(offer.secret, offer.macId), p.sealedResult, pairingAad('result', p.offerId)),
    ).toBe(p.resultPlaintext)
    expect(envelopeInfo(vectors.envelopeInfo.from, vectors.envelopeInfo.to).toString('hex')).toBe(
      vectors.envelopeInfo.info,
    )
  })

  it('lists every permission area core has, so the phone parses every install line', () => {
    expect(vectors.permissionAreas).toEqual([...PERMISSION_AREAS])
  })

  it('has display text verdicts core agrees with', () => {
    for (const c of vectors.displayText) expect(isDisplayText(c.value), JSON.stringify(c.value)).toBe(c.valid)
  })
})

interface SwiftOut {
  macId: string
  phoneApprovalKey: string
  phoneDeviceId: string
  requestText: string
  decision: SignedText
  /** The phone's sealed pairing reply for the vectors' offer, and the code it computed. */
  pairing: { sealedReply: { iv: string; ct: string }; reply: string; code: string }
}

const swiftOut = process.env['VALET_IOS_SWIFT_OUT']
describe.runIf(swiftOut !== undefined && swiftOut !== '')('decisions the Swift code signed', () => {
  it('pass verifyDecision as the Mac will check them', () => {
    expect(existsSync(swiftOut as string)).toBe(true)
    const out = JSON.parse(readFileSync(swiftOut as string, 'utf8')) as SwiftOut
    const request = parseRequestText(out.requestText)
    if (request === null) throw new Error('request text from Swift does not parse')
    const devices: DeviceLookup = {
      device: (id) =>
        id === out.phoneDeviceId
          ? {
              v: 1,
              deviceId: out.phoneDeviceId,
              macId: out.macId,
              role: 'phone',
              platform: 'ios',
              name: 'iPhone',
              approvalKey: out.phoneApprovalKey,
              transportKey: out.phoneApprovalKey,
              agreementKey: out.phoneApprovalKey,
              pairedAt: created,
            }
          : null,
      revokedAt: () => null,
    }
    const check = verifyDecision(out.decision, request, {
      macId: out.macId,
      devices,
      mode: 'live',
      isPending: (id) => id === request.request.id,
      now: new Date(Date.parse(request.request.createdAt) + 1000),
    })
    expect(check).toMatchObject({ ok: true, role: 'phone' })
    // The phone's pairing reply opens with core's key and AAD, and its code is core's.
    const vectors = JSON.parse(readFileSync(VECTORS, 'utf8')) as Vectors
    const offerText = Buffer.from(vectors.pairing.offerQr.slice('valet-pair:'.length), 'base64url').toString(
      'utf8',
    )
    const offer = JSON.parse(offerText) as { secret: string; macId: string; macApprovalKey: string }
    const opened = openSealed(
      pairingSealKey(offer.secret, offer.macId),
      out.pairing.sealedReply,
      pairingAad('reply', pairingOfferId(offer.secret)),
    )
    expect(opened).toBe(out.pairing.reply)
    expect(pairingReplySchema.safeParse(JSON.parse(opened as string)).success).toBe(true)
    expect(
      pairingCode(offer.secret, offer.macId, offerText, out.pairing.reply, vectors.pairing.macNonce),
    ).toBe(out.pairing.code)
    // A tampered payload or another request fails.
    const tampered = { ...out.decision, payload: out.decision.payload.replace(out.macId, '0'.repeat(32)) }
    expect(
      verifyDecision(tampered, request, { macId: out.macId, devices, mode: 'live', isPending: () => true })
        .ok,
    ).toBe(false)
  })
})
