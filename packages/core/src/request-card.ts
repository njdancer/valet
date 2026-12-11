// The card every request carries, ready to show (docs/approval-broker.md#the-generic-card).
//
// A device that knows a request's kind builds its own, richer card from the subject. One that
// doesn't (an older phone, a kind or field added since it was built) shows this one instead, so
// a new kind never leaves the person with a card they can't read or answer. The Mac writes it from
// the same facts as the subject, and it is part of the signed request text.
//
// The same rules as every card: the title and tone come only from Mac-written facts; text an agent
// or an adapter's author wrote is a line marked as a claim, never the title.

import { type ApprovalRequest, approvableOn, type RequestCard, type RequestCardLine } from './approvals'
import { isDisplayText } from './display-text'

type Unsigned = ApprovalRequest
type Tone = RequestCardLine['tone']

const MAX_LINES = 30

const AREA_LABELS: Readonly<Record<string, string>> = {
  navigation: 'Pages it opens',
  egress: 'Hosts it reaches',
  'auth-frames': 'Login pages',
  secret: 'Logins it uses',
  'secret-origins': 'Where a login is typed',
  'messages-sender': 'Messages it reads codes from',
  requests: 'Requests it makes',
  tool: 'Tools',
  'side-effect': 'What a tool can change',
  'session-cookies': 'Cookies it keeps',
  'session-storage': 'Storage it keeps',
  setting: 'Settings',
  limits: 'Limits',
  'sandbox-mode': 'The sandbox',
  'sandbox-exception': 'Sandbox exceptions',
  'auth-steps': 'Login steps',
  probe: "How it checks you're signed in",
  runtime: 'What kind of adapter it is',
  'private-network': 'Devices on your network',
  credential: 'Credentials it uses',
}

/** The card for a request the Mac is about to serialise. Never throws: a value that isn't display text is left out. */
export function requestCard(request: Unsigned): RequestCard {
  const lines: RequestCardLine[] = []
  // Anything left out or cut short: then the card isn't the whole request, so only the Mac, which
  // shows it all, may approve it (as with a raw call whose input the phone can't show whole).
  let lost = false
  const line = (text: string, tone: Tone = 'neutral', label?: string, claim = false) => {
    if (lines.length >= MAX_LINES - 1) {
      lost = true
      return
    }
    const clipped = clip(text, 300)
    const l = label === undefined ? undefined : clip(label, 40)
    if (clipped === null || l === null) {
      lost = true
      return
    }
    if (clipped !== text || (label !== undefined && l !== label)) lost = true
    lines.push({ ...(l === undefined ? {} : { label: l }), text: clipped, tone, claim })
  }
  const site = (adapterId: string) => request.display?.domain ?? adapterId
  let kindWord: string
  let title: string
  let input: RequestCard['input'] = { kind: 'none' }

  switch (request.kind) {
    case 'adapter-install': {
      const s = request.subject
      if (s.source === 'rollback') {
        kindWord = `Restore · ${s.version}`
        title = `Go back to ${s.adapterId} ${s.version}`
      } else if (s.previousHash === null) {
        kindWord = `Install · ${s.version}`
        title = `Install an adapter for ${site(s.adapterId)}`
      } else {
        kindWord = `Update · ${s.version}`
        title = `Update ${s.adapterId} to ${s.version}`
      }
      if (s.unsandboxed)
        line('Runs without the sandbox: it can reach anything you can on this Mac.', 'strong')
      if (s.inheritsSession) line(`Takes over your signed-in ${s.adapterId} and its logins.`, 'strong')
      const rank = { low: 0, medium: 1, high: 2, critical: 3 } as const
      for (const c of [...s.changes].sort((a, b) => rank[b.risk] - rank[a.risk])) {
        const tone: Tone = c.risk === 'low' ? 'neutral' : c.risk === 'medium' ? 'caution' : 'strong'
        line(`${AREA_LABELS[c.area] ?? c.area}: ${c.items.join(', ')}`, tone, changeWord(c.change), true)
      }
      if (s.changes.length === 0)
        line(s.previousHash === null ? 'Lists no permissions.' : 'No new permissions.')
      if (s.source === 'local-folder') line('From a folder on your Mac, not a draft.', 'caution')
      line(s.adapterName, 'neutral', 'The adapter calls itself', true)
      break
    }
    case 'secret-grant': {
      const s = request.subject
      kindWord = 'Login'
      title = `Let ${site(s.adapterId)} use your login`
      line(`${s.fields.join(', ')} from ${s.itemTitle}`, 'caution', 'Uses')
      line(s.origins.join(', '), 'caution', 'Typed only into')
      line(s.itemFingerprint, 'neutral', 'Item fingerprint')
      break
    }
    case 'credential-grant': {
      const s = request.subject
      kindWord = 'Credential'
      title = `Let ${site(s.adapterId)} use a credential`
      if (s.custody === 'entrusted') line("Hands the credential itself to the adapter's code.", 'strong')
      line(`${s.kind} from ${s.itemTitle}`, 'caution', 'Uses')
      line(s.targets.join(', '), 'caution', 'For')
      line(s.description, 'neutral', 'What Valet does with it')
      break
    }
    case 'tool-enable': {
      const s = request.subject
      kindWord = s.scope === 'remote' ? 'Remote tool' : 'Local tool'
      title =
        s.scope === 'remote'
          ? `Turn on ${s.tool} for ${s.clientId ?? 'every cloud agent'}`
          : `Turn on ${s.tool} on this Mac`
      line(
        sideEffectText(s.sideEffect),
        s.sideEffect === 'read' ? 'neutral' : s.sideEffect === 'write' ? 'caution' : 'strong',
      )
      line(s.adapterId, 'neutral', 'Site')
      break
    }
    case 'agent-access': {
      const s = request.subject
      kindWord = 'Access'
      title = `Let ${s.clientId} use more`
      for (const item of s.items)
        line(
          `${appName(item.app)} › ${item.label}`,
          item.level === 'edit' ? 'caution' : 'neutral',
          item.level === 'edit' ? 'Edit' : 'Read',
        )
      for (const app of s.full)
        line(`Add and delete whole ${app === 'calendar' ? 'calendars' : 'lists'}`, 'strong', 'Full')
      for (const t of s.tools)
        line(
          `${t.adapterId}.${t.tool} (${t.sideEffect})`,
          t.sideEffect === 'read' ? 'neutral' : 'caution',
          'Tool',
        )
      for (const c of s.capabilities) line(capabilityText(c), 'caution', 'Also')
      break
    }
    case 'remote-client': {
      const s = request.subject
      kindWord = 'Connect'
      title = 'Did you just add Valet to an agent?'
      input = { kind: 'code' }
      line('Only approve if you just added Valet in a browser. Type the code that browser shows.', 'caution')
      line(`${s.tools.length} ${s.tools.length === 1 ? 'tool' : 'tools'}`, 'neutral', 'Can use')
      for (const c of s.capabilities ?? []) line(capabilityText(c), 'caution', 'Also')
      for (const item of s.items ?? [])
        line(
          `${appName(item.app)} › ${item.label}`,
          item.level === 'edit' ? 'caution' : 'neutral',
          item.level === 'edit' ? 'Edit' : 'Read',
        )
      line(s.host, 'neutral', 'Returns to (the agent says)', true)
      if (s.sourceAddress !== null) line(s.sourceAddress, 'neutral', 'From address (as reported)', true)
      break
    }
    case 'setting': {
      const s = request.subject
      kindWord = 'Setting'
      const claim = s.scope === 'adapter'
      if (s.choices !== undefined) {
        title = s.adapterId === null ? 'Choose a Valet setting' : `Choose a ${site(s.adapterId)} setting`
        input = { kind: 'choice', choices: s.choices }
        line(`${s.label}: ${s.from}`, 'neutral', 'Now', claim)
      } else {
        title = s.adapterId === null ? 'Change a Valet setting' : `Change a ${site(s.adapterId)} setting`
        line(`${s.label}: ${s.from} → ${s.to}`, 'caution', 'Changes', claim)
      }
      break
    }
    case 'authoring-session': {
      const s = request.subject
      kindWord = 'Signed-in session'
      title = `Let an agent use your signed-in ${s.adapterId}`
      line(`For ${s.minutes} minutes, to build or repair the adapter.`, 'caution')
      line(s.origins.join(', '), 'neutral', 'Sites')
      break
    }
    case 'browser-grant': {
      const s = request.subject
      kindWord = s.mode === 'full' ? 'Signed-in session' : 'Browser grant'
      title =
        s.mode === 'full'
          ? `Let an agent use ${site(s.adapterId)} signed in as you`
          : `Let an agent browse ${site(s.adapterId)} signed in, read only`
      if (s.mode === 'full')
        line(
          "It isn't given your password or cookies, but it can see and do anything the site lets you.",
          'strong',
        )
      line(`${s.minutes} minutes`, 'neutral', 'For')
      line(s.origins.join(', '), 'neutral', 'Sites')
      line(s.purpose, 'neutral', 'Its reason', true)
      break
    }
    case 'site-sign-in': {
      const s = request.subject
      kindWord = 'Sign in on this phone'
      title = `Sign in to ${s.origin.replace(/^https:\/\//, '')} for an agent`
      line(
        "You sign in here, on the phone. The agent gets a browser signed in as you, but isn't given your password or cookies; it can see and do anything the site lets you.",
        'strong',
      )
      line(`${s.minutes} minutes`, 'neutral', 'For')
      line(s.origin, 'neutral', 'Site')
      line(s.purpose, 'neutral', 'Its reason', true)
      break
    }
    case 'private-network': {
      const s = request.subject
      kindWord = 'Private network'
      title = `Let an agent's scratch browser reach ${s.address}${s.port === null ? '' : `:${s.port}`}`
      line(`A device on your own network, for ${s.minutes} minutes.`, 'caution')
      break
    }
    case 'irreversible-call': {
      const s = request.subject
      kindWord = s.raw === undefined ? 'Confirm' : 'Confirm · own code'
      title = `Confirm: ${s.tool} (${site(s.adapterId)})`
      line("This can't be undone.", 'strong')
      for (const p of s.preview) line(p, 'neutral', 'Input', true)
      if (s.raw !== undefined) {
        line(s.raw.endpoints.join(', '), 'strong', 'Reaches')
        if (s.raw.credentials.length > 0) line(s.raw.credentials.join(', '), 'strong', 'Credentials')
      }
      break
    }
    case 'resume':
      kindWord = 'Unlock'
      title = request.subject.from === 'lockdown' ? 'Unlock Valet' : 'Resume Valet'
      break
    case 'device-pair':
      kindWord = 'Pair'
      title = 'Pair a new device'
      line(request.subject.confirmation, 'strong', 'Both screens show')
      line(request.subject.deviceName, 'neutral', 'It calls itself', true)
      break
  }

  if (lost)
    lines.push({ text: 'Not all of this fits here. See it whole on your Mac.', tone: 'strong', claim: false })
  return {
    v: 1,
    kindWord: clip(kindWord, 40) ?? 'Request',
    title: clip(title, 160) ?? 'A request from Valet',
    lines,
    input,
    phoneApprovable: !lost && approvableOn(request.kind, request.subject).includes('phone'),
  }
}

/** The request with its card filled in. */
export function withCard<R extends Unsigned>(request: R): R & { card: RequestCard } {
  return { ...request, card: requestCard(request) }
}

/**
 * At most `max` UTF-16 units, as the phone counts (zod counts code points, which is never more),
 * cut at a code point and ended with an ellipsis; null if the result isn't display text.
 */
function clip(text: string, max: number): string | null {
  let out = text
  if (text.length > max) {
    let cut = ''
    for (const ch of text) {
      if (cut.length + ch.length > max - 1) break
      cut += ch
    }
    out = `${cut}…`
  }
  return isDisplayText(out) ? out : null
}

function changeWord(change: string): string {
  return change === 'added'
    ? 'Adds'
    : change === 'removed'
      ? 'Removes'
      : change === 'widened'
        ? 'Widens'
        : 'Narrows'
}

function appName(app: string): string {
  return app === 'mail' ? 'Mail' : app === 'calendar' ? 'Calendar' : 'Reminders'
}

function sideEffectText(sideEffect: string): string {
  if (sideEffect === 'read') return 'It only reads.'
  if (sideEffect === 'write') return 'It can change things.'
  return "It can do things that can't be undone."
}

function capabilityText(capability: string): string {
  return capability === 'see-valet' ? 'See what Valet is doing' : 'Ask for changes, such as new adapters'
}
