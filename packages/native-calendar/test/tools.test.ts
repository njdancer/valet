// The Calendar and Reminders tools over a fake EventKit: what agents see, what they may change, and
// what is refused. Nothing here touches the Mac's real calendars.

import { describe, expect, it } from 'vitest'
import {
  type CalendarInfo,
  type EventInfo,
  type EventKit,
  EventKitError,
  type ReminderInfo,
  type SaveEvent,
  type SaveReminder,
} from '../src/helper'
import {
  calendarOutputs,
  calendarTools,
  callCalendarTool,
  callReminderTool,
  type EventKitToolDeps,
  parseWhen,
  reminderOutputs,
  reminderTools,
} from '../src/tools'

const NOW = new Date(2026, 10, 25, 9, 0).getTime()

function ev(over: Partial<EventInfo> = {}): EventInfo {
  return {
    id: 'E1',
    occurrenceMs: NOW,
    calendarId: 'home',
    title: 'Dentist',
    start: '2026-11-25T10:00:00+10:00',
    end: '2026-11-25T11:00:00+10:00',
    allDay: false,
    location: null,
    notes: null,
    url: null,
    recurring: false,
    organizer: null,
    attendees: [],
    status: 'confirmed',
    ...over,
  }
}

function rem(over: Partial<ReminderInfo> = {}): ReminderInfo {
  return {
    id: 'R1',
    listId: 'todo',
    title: 'Buy milk',
    notes: null,
    due: '2026-11-26',
    priority: 0,
    completed: false,
    completedAt: null,
    url: null,
    ...over,
  }
}

class FakeKit implements EventKit {
  calendarsOf: Record<'events' | 'reminders', CalendarInfo[]> = {
    events: [
      { id: 'home', title: 'Home', account: 'iCloud', writable: true, subscribed: false },
      { id: 'work', title: 'Work', account: 'iCloud', writable: true, subscribed: false },
      { id: 'holidays', title: 'Holidays', account: 'Other', writable: false, subscribed: true },
    ],
    reminders: [
      { id: 'todo', title: 'To do', account: 'iCloud', writable: true, subscribed: false },
      { id: 'secret', title: 'Secret', account: 'iCloud', writable: true, subscribed: false },
    ],
  }
  events_: EventInfo[] = [
    ev(),
    ev({
      id: 'E2',
      calendarId: 'work',
      title: 'Standup',
      attendees: [{ name: 'A', email: 'a@x.com', status: 'accepted', me: false }],
    }),
  ]
  reminders_: ReminderInfo[] = [rem()]
  queries: unknown[] = []
  savedEvents: SaveEvent[] = []
  savedReminders: SaveReminder[] = []
  fail: EventKitError | null = null

  async access() {
    return 'full' as const
  }
  async requestAccess() {
    return 'full' as const
  }
  async refresh() {}
  async calendars(kind: 'events' | 'reminders') {
    if (this.fail !== null) throw this.fail
    return this.calendarsOf[kind]
  }
  async events(query: { calendars: readonly string[]; startMs: number; endMs: number; limit?: number }) {
    this.queries.push(query)
    return { events: this.events_.filter((e) => query.calendars.includes(e.calendarId ?? '')), more: false }
  }
  async reminders(query: { calendars: readonly string[]; completed: boolean | null }) {
    this.queries.push(query)
    return { reminders: this.reminders_.filter((r) => query.calendars.includes(r.listId ?? '')), more: false }
  }
  async saveEvent(request: SaveEvent) {
    if (this.fail !== null) throw this.fail
    this.savedEvents.push(request)
    return ev({ id: request.id ?? 'NEW', calendarId: request.calendar, title: request.title ?? 'Dentist' })
  }
  async saveReminder(request: SaveReminder) {
    this.savedReminders.push(request)
    return rem({ id: request.id ?? 'NEW', listId: request.calendar, completed: request.completed ?? false })
  }
  removed: unknown[] = []
  async removeEvent(request: { calendar: string; id: string; occurrenceMs?: number }) {
    this.removed.push(request)
    return ev({ id: request.id, calendarId: request.calendar })
  }
  async removeReminder(request: { calendar: string; id: string }) {
    this.removed.push(request)
    return rem({ id: request.id, listId: request.calendar })
  }
  created: { kind: string; title: string }[] = []
  async createCalendar(kind: 'events' | 'reminders', title: string) {
    if (this.fail !== null) throw this.fail
    this.created.push({ kind, title })
    const made = {
      id: `new-${this.created.length}`,
      title,
      account: 'iCloud',
      writable: true,
      subscribed: false,
    }
    this.calendarsOf[kind].push(made)
    return made
  }
  updated: { kind: string; calendar: string; change: { title?: string; color?: string } }[] = []
  async updateCalendar(
    kind: 'events' | 'reminders',
    calendar: string,
    change: { readonly title?: string; readonly color?: string },
  ) {
    if (this.fail !== null) throw this.fail
    this.updated.push({ kind, calendar, change: { ...change } })
    const found = this.calendarsOf[kind].find((c) => c.id === calendar)
    if (found === undefined) throw new EventKitError('not-found')
    const changed = { ...found, ...change }
    this.calendarsOf[kind] = this.calendarsOf[kind].map((c) => (c.id === calendar ? changed : c))
    return changed
  }
  async removeCalendar(kind: 'events' | 'reminders', calendar: string) {
    this.removed.push({ kind, calendar })
    const found = this.calendarsOf[kind].find((c) => c.id === calendar)
    if (found === undefined) throw new EventKitError('not-found')
    this.calendarsOf[kind] = this.calendarsOf[kind].filter((c) => c.id !== calendar)
    return found
  }
}

function setup(options: { writes?: boolean; allowance?: number; readOnly?: string[] } = {}) {
  const kit = new FakeKit()
  let left = options.allowance ?? 100
  const deps = (allowed: string[]): EventKitToolDeps => ({
    kit,
    allowed: () => new Set(allowed),
    writes: () => options.writes ?? false,
    editable: () =>
      new Set(options.writes === true ? allowed.filter((id) => !(options.readOnly ?? []).includes(id)) : []),
    spend: () => left-- > 0,
    now: () => NOW,
  })
  return { kit, calendar: deps(['home', 'work', 'holidays']), reminders: deps(['todo']) }
}

describe('times', () => {
  it('takes days and ISO date-times, nothing else', () => {
    expect(parseWhen('2026-11-25')).toEqual({ day: '2026-11-25' })
    expect(parseWhen('2026-02-30')).toBeNull()
    expect(parseWhen('2026-11-25T10:00:00Z')).toEqual({ ms: Date.UTC(2026, 10, 25, 10) })
    expect(parseWhen('2026-11-25T10:00')).toEqual({ ms: new Date(2026, 10, 25, 10).getTime() })
    expect(parseWhen('next tuesday')).toBeNull()
    expect(parseWhen('1764000000000')).toBeNull()
  })
})

describe('listing', () => {
  it('lists the write tools only while writes are on', () => {
    expect(calendarTools({ writes: false }).map((t) => t.declaration.name)).toEqual(['calendars', 'events'])
    expect(calendarTools({ writes: true }).map((t) => t.declaration.name)).toEqual([
      'calendars',
      'events',
      'create_event',
      'update_event',
      'delete_event',
      'create_calendar',
      'update_calendar',
      'delete_calendar',
    ])
    expect(reminderTools({ writes: false }).map((t) => t.declaration.name)).toEqual(['lists', 'search'])
    for (const t of [...calendarTools({ writes: true }), ...reminderTools({ writes: true })])
      expect(
        t.declaration.sideEffect === 'read' ||
          t.declaration.destructive === t.declaration.name.startsWith('delete'),
      ).toBe(true)
  })
})

describe('calendar', () => {
  it('shows only the calendars the person picked', async () => {
    const { calendar } = setup()
    const result = await callCalendarTool({ ...calendar, allowed: () => new Set(['home']) }, 'calendars', {})
    expect(result.status).toBe('ok')
    const out = calendarOutputs.calendars.parse((result as { output: unknown }).output)
    expect(out.calendars.map((c) => c.id)).toEqual(['home'])
    expect(out.calendars[0]?.writable).toBe(false)
    // A helper built before colours were given says nothing about one.
    expect(out.calendars[0]).not.toHaveProperty('color')
  })

  it('shows each calendar’s colour when the helper gives it', async () => {
    const { kit, calendar } = setup()
    kit.calendarsOf.events = kit.calendarsOf.events.map((c) => ({
      ...c,
      color: c.id === 'home' ? '#FF9500' : null,
    }))
    const out = calendarOutputs.calendars.parse(
      ((await callCalendarTool(calendar, 'calendars', {})) as { output: unknown }).output,
    )
    expect(out.calendars.map((c) => [c.id, c.color])).toEqual([
      ['home', '#FF9500'],
      ['work', null],
      ['holidays', null],
    ])
  })

  it('finds events in a week from today by default, in picked calendars only', async () => {
    const { kit, calendar } = setup()
    const result = await callCalendarTool({ ...calendar, allowed: () => new Set(['home']) }, 'events', {})
    const out = calendarOutputs.events.parse((result as { output: unknown }).output)
    expect(out.events.map((e) => e.title)).toEqual(['Dentist'])
    const query = kit.queries[0] as { calendars: string[]; startMs: number; endMs: number }
    expect(query.calendars).toEqual(['home'])
    expect(query.startMs).toBe(new Date(2026, 10, 25).getTime())
    expect(query.endMs - query.startMs).toBe(7 * 86_400_000)
  })

  it('refuses a calendar that is not picked, and too long a range', async () => {
    const { calendar } = setup()
    const only = { ...calendar, allowed: () => new Set(['home']) }
    expect(await callCalendarTool(only, 'events', { calendarIds: ['work'] })).toMatchObject({
      errorClass: 'not-found',
    })
    expect(await callCalendarTool(only, 'events', { from: '2026-01-01', to: '2027-06-01' })).toMatchObject({
      errorClass: 'invalid',
      issue: { path: ['to'], reason: 'too-large', limit: 366 },
    })
  })

  it('counts a day as to its end, and filters by words', async () => {
    const { kit, calendar } = setup()
    const result = await callCalendarTool(calendar, 'events', {
      from: '2026-11-25',
      to: '2026-11-25',
      text: 'stand',
    })
    const out = calendarOutputs.events.parse((result as { output: unknown }).output)
    expect(out.events.map((e) => e.title)).toEqual(['Standup'])
    const query = kit.queries[0] as { startMs: number; endMs: number; text?: string; limit?: number }
    expect(query.endMs - query.startMs).toBe(86_400_000)
    // The helper matches the words before its limit (feedback issue #9).
    expect(query).toMatchObject({ text: 'stand', limit: 50 })
  })

  it('marks events in writable calendars editable, with others on them too, and recurring ids name the occurrence', async () => {
    const { kit, calendar } = setup({ writes: true })
    kit.events_.push(ev({ id: 'E3', recurring: true, occurrenceMs: 1_800_000_000_000 }))
    const out = calendarOutputs.events.parse(
      ((await callCalendarTool(calendar, 'events', {})) as { output: unknown }).output,
    )
    expect(out.events.find((e) => e.title === 'Standup')?.editable).toBe(true)
    expect(out.events.find((e) => e.id === 'E1')?.editable).toBe(true)
    expect(out.events.some((e) => e.id === 'E3#1800000000000')).toBe(true)
  })

  it('does not add or change anything while writes are off', async () => {
    const { kit, calendar } = setup({ writes: false })
    const add = { calendarId: 'home', title: 'X', start: '2026-11-26T10:00', end: '2026-11-26T11:00' }
    expect(await callCalendarTool(calendar, 'create_event', add)).toMatchObject({ errorClass: 'not-found' })
    expect(
      await callCalendarTool(calendar, 'update_event', { id: 'E1', calendarId: 'home', title: 'Y' }),
    ).toMatchObject({
      errorClass: 'not-found',
    })
    expect(kit.savedEvents).toEqual([])
  })

  it('refuses a change to a calendar it may only read, and says how to ask for more', async () => {
    const { kit, calendar } = setup({ writes: true, readOnly: ['work'] })
    const add = { calendarId: 'work', title: 'X', start: '2026-11-26T10:00', end: '2026-11-26T11:00' }
    expect(await callCalendarTool(calendar, 'create_event', add)).toMatchObject({
      errorClass: 'invalid',
      issue: { path: ['calendarId'], reason: 'read-access-only' },
    })
    const listed = (await callCalendarTool(calendar, 'calendars', {})) as {
      output: { calendars: { id: string; writable: boolean }[] }
    }
    expect(listed.output.calendars.find((c) => c.id === 'work')?.writable).toBe(false)
    expect(listed.output.calendars.find((c) => c.id === 'home')?.writable).toBe(true)
    expect(kit.savedEvents).toEqual([])
  })

  it('adds timed and all-day events to a picked calendar', async () => {
    const { kit, calendar } = setup({ writes: true })
    const timed = await callCalendarTool(calendar, 'create_event', {
      calendarId: 'home',
      title: 'Lunch',
      start: '2026-11-26T12:00:00+10:00',
      end: '2026-11-26T13:00:00+10:00',
      location: 'Cafe',
    })
    expect(timed.status).toBe('ok')
    calendarOutputs.create_event.parse((timed as { output: unknown }).output)
    expect(kit.savedEvents[0]).toEqual({
      calendar: 'home',
      title: 'Lunch',
      start: { ms: Date.parse('2026-11-26T12:00:00+10:00') },
      end: { ms: Date.parse('2026-11-26T13:00:00+10:00') },
      location: 'Cafe',
    })
    expect(
      (
        await callCalendarTool(calendar, 'create_event', {
          calendarId: 'home',
          title: 'Leave',
          start: '2026-12-01',
          end: '2026-12-01',
        })
      ).status,
    ).toBe('ok')
    expect(kit.savedEvents[1]?.start).toEqual({ day: '2026-12-01' })
  })

  it('refuses mixed or backwards times, unpicked calendars, attendees and spent allowances', async () => {
    const { kit, calendar } = setup({ writes: true, allowance: 1 })
    const only = { ...calendar, allowed: () => new Set(['home']) }
    const base = { calendarId: 'home', title: 'X' }
    expect(
      await callCalendarTool(only, 'create_event', { ...base, start: '2026-12-01', end: '2026-12-01T10:00' }),
    ).toMatchObject({ errorClass: 'invalid', issue: { path: ['end'], reason: 'bad-format' } })
    expect(
      await callCalendarTool(only, 'create_event', {
        ...base,
        start: '2026-12-01T11:00',
        end: '2026-12-01T10:00',
      }),
    ).toMatchObject({ errorClass: 'invalid', issue: { path: ['end'], reason: 'before-start' } })
    expect(
      await callCalendarTool(only, 'update_event', {
        id: 'E1',
        calendarId: 'home',
        start: '2026-12-02',
        end: '2026-12-01',
      }),
    ).toMatchObject({ errorClass: 'invalid', issue: { path: ['end'], reason: 'before-start' } })
    expect(
      await callCalendarTool(only, 'create_event', {
        ...base,
        calendarId: 'work',
        start: '2026-12-01',
        end: '2026-12-01',
      }),
    ).toMatchObject({ errorClass: 'not-found' })
    expect(
      await callCalendarTool(only, 'create_event', {
        ...base,
        start: '2026-12-01',
        end: '2026-12-01',
        attendees: ['a@b.c'],
      }),
    ).toMatchObject({ errorClass: 'invalid', issue: { path: ['attendees'], reason: 'unknown-key' } })
    expect(
      (await callCalendarTool(only, 'create_event', { ...base, start: '2026-12-01', end: '2026-12-01' }))
        .status,
    ).toBe('ok')
    expect(
      await callCalendarTool(only, 'create_event', { ...base, start: '2026-12-02', end: '2026-12-02' }),
    ).toMatchObject({ errorClass: 'rate-limited' })
    expect(kit.savedEvents).toHaveLength(1)
  })

  it('changes one occurrence, and says when an event has other people on it', async () => {
    const { kit, calendar } = setup({ writes: true })
    const changed = await callCalendarTool(calendar, 'update_event', {
      id: 'E3#1800000000000',
      calendarId: 'home',
      notes: null,
    })
    expect(changed.status).toBe('ok')
    expect(kit.savedEvents[0]).toEqual({
      calendar: 'home',
      id: 'E3',
      occurrenceMs: 1_800_000_000_000,
      notes: null,
    })
    kit.fail = new EventKitError('read-only')
    expect(
      await callCalendarTool(calendar, 'update_event', { id: 'E2', calendarId: 'work', title: 'Z' }),
    ).toMatchObject({ errorClass: 'invalid', issue: { path: ['calendarId'], reason: 'read-only' } })
  })

  it('deletes one occurrence in a picked calendar, only while writes are on', async () => {
    const off = setup({ writes: false })
    expect(
      await callCalendarTool(off.calendar, 'delete_event', { id: 'E1', calendarId: 'home' }),
    ).toMatchObject({
      errorClass: 'not-found',
    })
    const { kit, calendar } = setup({ writes: true })
    const only = { ...calendar, allowed: () => new Set(['home']) }
    const done = await callCalendarTool(only, 'delete_event', { id: 'E3#1800000000000', calendarId: 'home' })
    expect(calendarOutputs.delete_event.parse((done as { output: unknown }).output).deleted.id).toBe('E3')
    expect(kit.removed).toEqual([{ calendar: 'home', id: 'E3', occurrenceMs: 1_800_000_000_000 }])
    expect(await callCalendarTool(only, 'delete_event', { id: 'E2', calendarId: 'work' })).toMatchObject({
      errorClass: 'not-found',
    })
    expect(kit.removed).toHaveLength(1)
  })

  it('asks the person when macOS access is not given', async () => {
    const { kit, calendar } = setup()
    kit.fail = new EventKitError('denied')
    expect(await callCalendarTool(calendar, 'calendars', {})).toEqual({
      status: 'needsUser',
      reason: 'other',
    })
  })
})

describe('reminders', () => {
  it('finds open reminders in picked lists', async () => {
    const { kit, reminders } = setup()
    const result = await callReminderTool(reminders, 'search', {})
    const out = reminderOutputs.search.parse((result as { output: unknown }).output)
    expect(out.reminders.map((r) => r.title)).toEqual(['Buy milk'])
    expect(kit.queries[0]).toMatchObject({ calendars: ['todo'], completed: false })
    expect(await callReminderTool(reminders, 'search', { listIds: ['secret'] })).toMatchObject({
      errorClass: 'not-found',
    })
    const lists = reminderOutputs.lists.parse(
      ((await callReminderTool(reminders, 'lists', {})) as { output: unknown }).output,
    )
    expect(lists.lists.map((l) => l.id)).toEqual(['todo'])
  })

  it('adds, completes and clears due dates only while writes are on', async () => {
    const off = setup({ writes: false })
    expect(await callReminderTool(off.reminders, 'create', { listId: 'todo', title: 'X' })).toMatchObject({
      errorClass: 'not-found',
    })
    const { kit, reminders } = setup({ writes: true })
    const added = await callReminderTool(reminders, 'create', {
      listId: 'todo',
      title: 'Call Mum',
      due: '2026-11-27',
      priority: 'high',
    })
    expect(added.status).toBe('ok')
    expect(kit.savedReminders[0]).toEqual({
      calendar: 'todo',
      title: 'Call Mum',
      due: { day: '2026-11-27' },
      priority: 1,
    })
    const done = await callReminderTool(reminders, 'update', {
      id: 'R1',
      listId: 'todo',
      completed: true,
      due: null,
    })
    expect(reminderOutputs.update.parse((done as { output: unknown }).output).reminder.completed).toBe(true)
    expect(kit.savedReminders[1]).toEqual({ calendar: 'todo', id: 'R1', due: null, completed: true })
    const gone = await callReminderTool(reminders, 'delete', { id: 'R1', listId: 'todo' })
    expect(reminderOutputs.delete.parse((gone as { output: unknown }).output).deleted.id).toBe('R1')
    expect(await callReminderTool(reminders, 'delete', { id: 'R9', listId: 'secret' })).toMatchObject({
      errorClass: 'not-found',
    })
    expect(
      await callReminderTool(reminders, 'update', { id: 'R9', listId: 'secret', completed: true }),
    ).toMatchObject({ errorClass: 'not-found' })
  })

  it('passes words to the helper, reads cleared notes as none, and sets links', async () => {
    const { kit, reminders } = setup({ writes: true })
    await callReminderTool(reminders, 'search', { text: 'milk', status: 'all' })
    expect(kit.queries.at(-1)).toMatchObject({ text: 'milk', limit: 50, completed: null })
    kit.reminders_.push(rem({ id: 'R7', notes: '' }))
    const out = reminderOutputs.search.parse(
      ((await callReminderTool(reminders, 'search', {})) as { output: unknown }).output,
    )
    expect(out.reminders.find((r) => r.id === 'R7')?.notes).toBeNull()
    await callReminderTool(reminders, 'create', { listId: 'todo', title: 'X', url: 'https://example.com/a' })
    await callReminderTool(reminders, 'update', { id: 'R1', listId: 'todo', url: null })
    expect(kit.savedReminders.map((r) => r.url)).toEqual(['https://example.com/a', null])
    expect(
      await callReminderTool(reminders, 'update', { id: 'R1', listId: 'todo', priority: 'x' }),
    ).toMatchObject({
      errorClass: 'invalid',
      issue: { path: ['priority'], reason: 'not-allowed' },
    })
  })
})

describe('full access: whole calendars and lists', () => {
  it('adds a calendar only with full access, and gives it to the agent that added it', async () => {
    const { kit, calendar } = setup({ writes: true })
    // Edit everywhere isn't enough.
    expect(await callCalendarTool(calendar, 'create_calendar', { title: 'Trips' })).toMatchObject({
      errorClass: 'not-found',
    })
    const added: string[] = []
    const full = { ...calendar, full: () => true, added: async (id: string) => void added.push(id) }
    expect(await callCalendarTool(full, 'create_calendar', { title: '   ' })).toMatchObject({
      errorClass: 'invalid',
    })
    const done = await callCalendarTool(full, 'create_calendar', { title: ' Trips ' })
    const out = calendarOutputs.create_calendar.parse((done as { output: unknown }).output)
    expect(out.calendar).toMatchObject({ id: 'new-1', title: 'Trips', writable: true })
    expect(kit.created).toEqual([{ kind: 'events', title: 'Trips' }])
    expect(added).toEqual(['new-1'])
  })

  it('reports a calendar it added as added, even when its access to it could not be saved', async () => {
    const { kit, calendar } = setup({ writes: true })
    const full = {
      ...calendar,
      full: () => true,
      added: async (): Promise<void> => {
        throw new Error('disk full')
      },
    }
    const done = await callCalendarTool(full, 'create_calendar', { title: 'Trips' })
    expect(done).toMatchObject({ status: 'ok' })
    const out = calendarOutputs.create_calendar.parse((done as { output: unknown }).output)
    expect(out.note).toMatch(/Don’t add it again/)
    expect(kit.created).toHaveLength(1)
  })

  it('deletes only a calendar the agent may change, and counts it as a change', async () => {
    const { kit, calendar } = setup({ writes: true, readOnly: ['work'], allowance: 1 })
    const full = { ...calendar, full: () => true }
    // Read only, or not given at all: refused, and nothing is removed.
    expect(await callCalendarTool(full, 'delete_calendar', { calendarId: 'work' })).toMatchObject({
      issue: { reason: 'read-access-only' },
    })
    expect(await callCalendarTool(full, 'delete_calendar', { calendarId: 'nope' })).toMatchObject({
      errorClass: 'not-found',
    })
    const done = await callCalendarTool(full, 'delete_calendar', { calendarId: 'home' })
    expect(calendarOutputs.delete_calendar.parse((done as { output: unknown }).output).deleted.id).toBe(
      'home',
    )
    expect(kit.removed).toEqual([{ kind: 'events', calendar: 'home' }])
    // The hour's allowance is spent now.
    expect(await callCalendarTool(full, 'create_calendar', { title: 'More' })).toMatchObject({
      errorClass: 'rate-limited',
    })
    expect(
      await callCalendarTool({ ...full, full: () => false }, 'delete_calendar', { calendarId: 'home' }),
    ).toMatchObject({
      errorClass: 'not-found',
    })
  })

  it('adds and deletes reminder lists the same way', async () => {
    const { kit, reminders } = setup({ writes: true })
    expect(await callReminderTool(reminders, 'create_list', { title: 'Shopping' })).toMatchObject({
      errorClass: 'not-found',
    })
    const full = { ...reminders, full: () => true }
    const made = await callReminderTool(full, 'create_list', { title: 'Shopping' })
    expect(reminderOutputs.create_list.parse((made as { output: unknown }).output).list.title).toBe(
      'Shopping',
    )
    const gone = await callReminderTool(full, 'delete_list', { listId: 'todo' })
    expect(reminderOutputs.delete_list.parse((gone as { output: unknown }).output).deleted.id).toBe('todo')
    expect(kit.removed).toEqual([{ kind: 'reminders', calendar: 'todo' }])
    kit.fail = new EventKitError('unavailable')
    expect(await callReminderTool(full, 'create_list', { title: 'X' })).toMatchObject({
      errorClass: 'unavailable',
    })
  })
})

describe('full access: renaming and recolouring', () => {
  it('renames or recolours only with full access, and keeps what is in it', async () => {
    const { kit, calendar } = setup({ writes: true })
    const events = structuredClone(kit.events_)
    // Edit everywhere isn't enough: without Full access the tool isn't there.
    expect(
      await callCalendarTool(calendar, 'update_calendar', {
        calendarId: 'home',
        title: 'House',
      }),
    ).toMatchObject({ errorClass: 'not-found' })
    expect(kit.updated).toEqual([])
    const full = { ...calendar, full: () => true }
    const done = await callCalendarTool(full, 'update_calendar', {
      calendarId: 'home',
      title: ' House ',
      color: '#ff9500',
    })
    const out = calendarOutputs.update_calendar.parse((done as { output: unknown }).output)
    expect(out.calendar).toMatchObject({
      id: 'home',
      title: 'House',
      writable: true,
      color: '#FF9500',
    })
    expect(kit.updated).toEqual([
      {
        kind: 'events',
        calendar: 'home',
        change: { title: 'House', color: '#FF9500' },
      },
    ])
    // Only a colour: the name is left alone.
    await callCalendarTool(full, 'update_calendar', {
      calendarId: 'home',
      color: '#00AA11',
    })
    expect(kit.updated[1]?.change).toEqual({ color: '#00AA11' })
    // Its events are as they were.
    expect(kit.events_).toEqual(events)
  })

  it('refuses nothing to change, a blank name, a bad colour, and a calendar it may only read', async () => {
    const { kit, calendar } = setup({
      writes: true,
      readOnly: ['work'],
      allowance: 1,
    })
    const full = { ...calendar, full: () => true }
    expect(await callCalendarTool(full, 'update_calendar', { calendarId: 'home' })).toMatchObject({
      errorClass: 'invalid',
      issue: { path: ['title'], reason: 'missing' },
    })
    expect(
      await callCalendarTool(full, 'update_calendar', {
        calendarId: 'home',
        title: '   ',
      }),
    ).toMatchObject({ errorClass: 'invalid' })
    for (const color of ['orange', '#FF95', '#FF95001', 'FF9500', '#GG9500'])
      expect(
        await callCalendarTool(full, 'update_calendar', {
          calendarId: 'home',
          color,
        }),
      ).toMatchObject({
        errorClass: 'invalid',
      })
    expect(
      await callCalendarTool(full, 'update_calendar', {
        calendarId: 'work',
        title: 'Mine',
      }),
    ).toMatchObject({ issue: { reason: 'read-access-only' } })
    expect(
      await callCalendarTool(full, 'update_calendar', {
        calendarId: 'nope',
        title: 'Mine',
      }),
    ).toMatchObject({ errorClass: 'not-found' })
    expect(kit.updated).toEqual([])
    // A rename is a change: it takes from the hour's allowance.
    expect(
      await callCalendarTool(full, 'update_calendar', {
        calendarId: 'home',
        title: 'House',
      }),
    ).toMatchObject({ status: 'ok' })
    expect(
      await callCalendarTool(full, 'update_calendar', {
        calendarId: 'home',
        title: 'Again',
      }),
    ).toMatchObject({ errorClass: 'rate-limited' })
  })

  it('renames reminder lists the same way, and says when the account refuses', async () => {
    const { kit, reminders } = setup({ writes: true })
    expect(
      await callReminderTool(reminders, 'update_list', {
        listId: 'todo',
        title: 'Chores',
      }),
    ).toMatchObject({ errorClass: 'not-found' })
    const full = { ...reminders, full: () => true }
    const done = await callReminderTool(full, 'update_list', {
      listId: 'todo',
      title: 'Chores',
    })
    expect(reminderOutputs.update_list.parse((done as { output: unknown }).output).list).toMatchObject({
      id: 'todo',
      title: 'Chores',
    })
    expect(kit.updated).toEqual([{ kind: 'reminders', calendar: 'todo', change: { title: 'Chores' } }])
    kit.fail = new EventKitError('read-only')
    expect(
      await callReminderTool(full, 'update_list', {
        listId: 'todo',
        color: '#123456',
      }),
    ).toMatchObject({
      issue: { path: ['listId'], reason: 'read-only' },
    })
  })
})
