import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getChromeMock } from '@/test/chrome'
import type { DomainMemory } from '@/shared/domains'
import { DOMAINS_SCHEMA_VERSION, DOMAINS_STORAGE_KEY } from '@/shared/domains'
import type { Settings } from '@/shared/settings'
import { DEFAULT_SETTINGS, SETTINGS_STORAGE_KEY } from '@/shared/settings'
import { STATS_STORAGE_KEY } from '@/shared/stats'

type Sender = chrome.runtime.MessageSender

const TAB: Sender = { tab: { id: 7 } as chrome.tabs.Tab, frameId: 0 }
const SUBFRAME: Sender = { tab: { id: 7 } as chrome.tabs.Tab, frameId: 3 }
const POPUP: Sender = {}

const WATCH_URL = 'https://www.youtube.com/watch?v=1'

/** A frame of a tab that is actually on a site, with a URL to key on. */
const onSite = ({
  url = WATCH_URL,
  frameId = 0,
  incognito = false,
  frameUrl,
}: {
  url?: string
  frameId?: number
  incognito?: boolean
  /** The frame's own URL, when it is not the tab's — an embedded player. */
  frameUrl?: string
} = {}): Sender =>
  ({
    tab: { id: 7, url, incognito } as chrome.tabs.Tab,
    frameId,
    url: frameUrl ?? url,
  }) as Sender

const seedSettings = (patch: Partial<Settings> = {}) => {
  getChromeMock().storage.local.seed({
    [SETTINGS_STORAGE_KEY]: { ...DEFAULT_SETTINGS, ...patch },
  })
}

/**
 * Seeded as it would be found in storage, which is why the entries are partial:
 * every read goes through `normalizeDomains`, and a marker carries no speed.
 */
const seedDomains = (
  entries: Record<
    string,
    { speed?: number; updatedAt: number; never?: boolean; off?: boolean }
  >,
) => {
  getChromeMock().storage.local.seed({
    [DOMAINS_STORAGE_KEY]: { schemaVersion: DOMAINS_SCHEMA_VERSION, entries },
  })
}

const storedDomains = (): Record<string, DomainMemory> => {
  const stored = getChromeMock().storage.local.snapshot()[DOMAINS_STORAGE_KEY]

  return (stored as { entries?: Record<string, DomainMemory> })?.entries ?? {}
}

const loadBackground = async () => {
  vi.resetModules()
  await import('./service-worker')

  const chromeMock = getChromeMock()

  return {
    chromeMock,
    send: (message: unknown, sender: Sender = TAB) => {
      const response = vi.fn()
      chromeMock.runtime.onMessage.emit(message, sender, response)
      return response
    },
    broadcasts: () =>
      chromeMock.tabs.sendMessage.mock.calls.map(call => call[1]),
  }
}

describe('background speed relay', () => {
  beforeEach(() => {
    getChromeMock().storage.local.seed({
      [SETTINGS_STORAGE_KEY]: { step: 0.05 },
    })
  })

  it('steps up from normal speed and tells every frame', async () => {
    const { send, broadcasts } = await loadBackground()

    const response = send({
      type: 'rebobinate:intent',
      action: 'increase',
      currentSpeed: 1,
    })

    expect(response).toHaveBeenCalledWith({ speed: 1.05 })
    expect(broadcasts()).toEqual([{ type: 'rebobinate:state', speed: 1.05 }])
  })

  it('accumulates across keystrokes from different frames of the same tab', async () => {
    const { send } = await loadBackground()

    send({ type: 'rebobinate:intent', action: 'increase', currentSpeed: 1 })
    const response = send(
      { type: 'rebobinate:intent', action: 'increase', currentSpeed: 1 },
      SUBFRAME,
    )

    expect(response).toHaveBeenCalledWith({ speed: 1.1 })
  })

  it('resumes from the sender when the service worker lost its state', async () => {
    const { send } = await loadBackground()

    // No prior intent for this tab: the frame's own speed is the only truth.
    const response = send({
      type: 'rebobinate:intent',
      action: 'increase',
      currentSpeed: 2,
    })

    expect(response).toHaveBeenCalledWith({ speed: 2.05 })
  })

  it('resets to normal speed', async () => {
    const { send } = await loadBackground()

    send({ type: 'rebobinate:intent', action: 'increase', currentSpeed: 1 })
    const response = send({
      type: 'rebobinate:intent',
      action: 'reset',
      currentSpeed: 1.05,
    })

    expect(response).toHaveBeenCalledWith({ speed: 1 })
  })

  it('honours a custom step', async () => {
    getChromeMock().storage.local.seed({
      [SETTINGS_STORAGE_KEY]: { step: 0.25 },
    })
    const { send } = await loadBackground()

    const response = send({
      type: 'rebobinate:intent',
      action: 'increase',
      currentSpeed: 1,
    })

    expect(response).toHaveBeenCalledWith({ speed: 1.25 })
  })

  it('clamps a speed set directly', async () => {
    const { send } = await loadBackground()

    const response = send({ type: 'rebobinate:set', speed: 99 })

    expect(response).toHaveBeenCalledWith({ speed: 16 })
  })

  it('hands a new sub-frame the speed the tab is already at', async () => {
    const { send } = await loadBackground()

    send({ type: 'rebobinate:intent', action: 'increase', currentSpeed: 1 })
    const response = send({ type: 'rebobinate:query' }, SUBFRAME)

    expect(response).toHaveBeenCalledWith(
      expect.objectContaining({ speed: 1.05, hasVideo: false }),
    )
  })

  it('starts over when the top frame navigates', async () => {
    const { send } = await loadBackground()

    send({ type: 'rebobinate:intent', action: 'increase', currentSpeed: 1 })
    const response = send({ type: 'rebobinate:query' }, TAB)

    expect(response).toHaveBeenCalledWith(
      expect.objectContaining({ speed: 1, hasVideo: false }),
    )
  })

  it('answers the popup for the active tab', async () => {
    const { send } = await loadBackground()

    send({ type: 'rebobinate:intent', action: 'increase', currentSpeed: 1 })
    // The mock resolves the active tab to id 1, not the tab used above.
    const response = send({ type: 'rebobinate:popup-state' }, POPUP)

    expect(response).toHaveBeenCalledWith({
      speed: 1,
      hasVideo: false,
      domain: null,
    })
  })

  it('turns a seek key into a seek for every frame, storing nothing', async () => {
    getChromeMock().storage.local.seed({
      [SETTINGS_STORAGE_KEY]: { seekSeconds: 15 },
    })
    const { send, broadcasts } = await loadBackground()

    send({ type: 'rebobinate:seek-intent', action: 'seekBack' }, SUBFRAME)
    send({ type: 'rebobinate:seek-intent', action: 'seekForward' })
    await vi.waitFor(() => expect(broadcasts()).toHaveLength(2))

    expect(broadcasts()).toEqual([
      { type: 'rebobinate:seek', seconds: -15 },
      { type: 'rebobinate:seek', seconds: 15 },
    ])
  })

  it('does not seek while switched off', async () => {
    getChromeMock().storage.local.seed({
      [SETTINGS_STORAGE_KEY]: { enabled: false },
    })
    const { send, broadcasts } = await loadBackground()

    send({ type: 'rebobinate:seek-intent', action: 'seekForward' })
    await new Promise(resolve => setTimeout(resolve, 0))

    expect(broadcasts()).toEqual([])
  })

  it('ignores messages that are not ours', async () => {
    const { send, broadcasts } = await loadBackground()

    send({ type: 'something-else' })

    expect(broadcasts()).toEqual([])
  })

  it('forgets a tab when it closes', async () => {
    const { send, chromeMock } = await loadBackground()

    send({ type: 'rebobinate:intent', action: 'increase', currentSpeed: 1 })
    chromeMock.tabs.onRemoved.emit(7, {} as chrome.tabs.OnRemovedInfo)

    const response = send({ type: 'rebobinate:query' }, SUBFRAME)

    expect(response).toHaveBeenCalledWith(
      expect.objectContaining({ speed: 1, hasVideo: false }),
    )
  })
})

describe('tab media tracking', () => {
  it('tells every frame once the tab has a video somewhere', async () => {
    const { send, broadcasts } = await loadBackground()

    send({ type: 'rebobinate:media', hasVideo: true }, SUBFRAME)

    expect(broadcasts()).toEqual([
      { type: 'rebobinate:tab-media', hasVideo: true },
    ])
  })

  it('only announces the transitions, not every report', async () => {
    const { send, broadcasts } = await loadBackground()

    send({ type: 'rebobinate:media', hasVideo: true }, SUBFRAME)
    send({ type: 'rebobinate:media', hasVideo: true }, TAB)

    expect(broadcasts()).toHaveLength(1)
  })

  it('announces the tab losing its last video', async () => {
    const { send, broadcasts } = await loadBackground()

    send({ type: 'rebobinate:media', hasVideo: true }, SUBFRAME)
    send({ type: 'rebobinate:media', hasVideo: false }, SUBFRAME)

    expect(broadcasts()).toEqual([
      { type: 'rebobinate:tab-media', hasVideo: true },
      { type: 'rebobinate:tab-media', hasVideo: false },
    ])
  })

  it('keeps the tab flagged while another frame still has a video', async () => {
    const { send, broadcasts } = await loadBackground()

    send({ type: 'rebobinate:media', hasVideo: true }, SUBFRAME)
    send({ type: 'rebobinate:media', hasVideo: true }, TAB)
    send({ type: 'rebobinate:media', hasVideo: false }, SUBFRAME)

    expect(broadcasts()).toHaveLength(1)
  })

  it('reports the tab state to a frame that arrives late', async () => {
    const { send } = await loadBackground()

    send({ type: 'rebobinate:media', hasVideo: true }, TAB)
    const response = send({ type: 'rebobinate:query' }, SUBFRAME)

    expect(response).toHaveBeenCalledWith(
      expect.objectContaining({ speed: 1, hasVideo: true }),
    )
  })

  it('starts the frame bookkeeping over when the top frame navigates', async () => {
    const { send } = await loadBackground()

    send({ type: 'rebobinate:media', hasVideo: true }, SUBFRAME)
    send({ type: 'rebobinate:query' }, TAB)
    const response = send({ type: 'rebobinate:query' }, SUBFRAME)

    expect(response).toHaveBeenCalledWith(
      expect.objectContaining({ speed: 1, hasVideo: false }),
    )
  })

  it('asks frames to report again after that reset', async () => {
    const { send, broadcasts } = await loadBackground()

    send({ type: 'rebobinate:media', hasVideo: true }, SUBFRAME)
    send({ type: 'rebobinate:query' }, TAB)

    // A sub-frame that loaded before the top frame had its report discarded,
    // so the reset has to invite it to say so again.
    const last = broadcasts()[broadcasts().length - 1]

    expect(last).toEqual({
      type: 'rebobinate:tab-media',
      hasVideo: false,
    })
  })
})

describe('the speed a page starts at', () => {
  beforeEach(() => {
    seedSettings()
  })

  it('is the speed remembered for the tab domain', async () => {
    seedDomains({ 'youtube.com': { speed: 1.5, updatedAt: 1 } })
    const { send } = await loadBackground()

    const response = send({ type: 'rebobinate:query' }, onSite())

    expect(response).toHaveBeenCalledWith(
      expect.objectContaining({ speed: 1.5 }),
    )
  })

  it('is shared between the subdomains of one site', async () => {
    seedDomains({ 'youtube.com': { speed: 1.5, updatedAt: 1 } })
    const { send } = await loadBackground()

    const response = send(
      { type: 'rebobinate:query' },
      onSite({ url: 'https://m.youtube.com/watch?v=2' }),
    )

    expect(response).toHaveBeenCalledWith(
      expect.objectContaining({ speed: 1.5 }),
    )
  })

  it('follows the top frame for an embedded player', async () => {
    // A YouTube embed on a blog takes the blog's setting: the domain a page
    // counts as is the one in the address bar, not the one in the iframe.
    seedDomains({
      'blog.example': { speed: 1.75, updatedAt: 1 },
      'youtube.com': { speed: 3, updatedAt: 1 },
    })
    const { send } = await loadBackground()

    const response = send(
      { type: 'rebobinate:query' },
      onSite({
        url: 'https://blog.example/post',
        frameId: 3,
        frameUrl: 'https://www.youtube.com/embed/abc',
      }),
    )

    expect(response).toHaveBeenCalledWith(
      expect.objectContaining({ speed: 1.75 }),
    )
  })

  it('is the chosen default for a domain never seen before', async () => {
    seedSettings({ defaultSpeed: 1.25 })
    const { send } = await loadBackground()

    const response = send({ type: 'rebobinate:query' }, onSite())

    expect(response).toHaveBeenCalledWith(
      expect.objectContaining({ speed: 1.25 }),
    )
  })

  it('ignores what is remembered while the toggle is off', async () => {
    seedSettings({ rememberPerDomain: false })
    seedDomains({ 'youtube.com': { speed: 1.5, updatedAt: 1 } })
    const { send } = await loadBackground()

    const response = send({ type: 'rebobinate:query' }, onSite())

    expect(response).toHaveBeenCalledWith(expect.objectContaining({ speed: 1 }))
  })

  it('stays inside the user range', async () => {
    seedSettings({ maxSpeed: 1.2 })
    seedDomains({ 'youtube.com': { speed: 4, updatedAt: 1 } })
    const { send } = await loadBackground()

    const response = send({ type: 'rebobinate:query' }, onSite())

    expect(response).toHaveBeenCalledWith(
      expect.objectContaining({ speed: 1.2 }),
    )
  })
})

describe('remembering the speed', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    seedSettings({ step: 0.5 })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('writes once after a ramp, not once per keystroke', async () => {
    const { send, chromeMock } = await loadBackground()

    for (let press = 0; press < 4; press += 1) {
      send(
        { type: 'rebobinate:intent', action: 'increase', currentSpeed: 1 },
        onSite(),
      )
    }

    // Nothing yet: the user may not have stopped pressing.
    expect(storedDomains()['youtube.com']).toBeUndefined()

    vi.advanceTimersByTime(1000)

    expect(storedDomains()['youtube.com'].speed).toBe(3)
    expect(chromeMock.storage.local.set).toHaveBeenCalledTimes(1)
  })

  it('records a speed set straight from the popup', async () => {
    getChromeMock().tabs.seed([
      { id: 1, url: WATCH_URL, incognito: false, active: true },
    ])
    const { send } = await loadBackground()

    send({ type: 'rebobinate:set', speed: 2 }, POPUP)
    vi.advanceTimersByTime(1000)

    expect(storedDomains()['youtube.com'].speed).toBe(2)
  })

  it('records a sub-frame keystroke against the tab domain', async () => {
    const { send } = await loadBackground()

    send(
      { type: 'rebobinate:intent', action: 'increase', currentSpeed: 1 },
      onSite({
        url: 'https://blog.example/post',
        frameId: 3,
        frameUrl: 'https://www.youtube.com/embed/abc',
      }),
    )
    vi.advanceTimersByTime(1000)

    expect(Object.keys(storedDomains())).toEqual(['blog.example'])
  })

  it('forgets the site when the speed is reset', async () => {
    seedDomains({ 'youtube.com': { speed: 1.5, updatedAt: 1 } })
    const { send } = await loadBackground()

    // `0` is the "make this site normal again" gesture, so it drops the entry
    // rather than storing the default under it.
    const response = send(
      { type: 'rebobinate:intent', action: 'reset', currentSpeed: 1.5 },
      onSite(),
    )

    expect(storedDomains()['youtube.com']).toBeUndefined()
    expect(response).toHaveBeenCalledWith({ speed: 1 })
  })

  it('resets to the chosen default rather than to 1.0', async () => {
    seedSettings({ defaultSpeed: 1.5 })
    const { send } = await loadBackground()

    const response = send(
      { type: 'rebobinate:intent', action: 'reset', currentSpeed: 2 },
      onSite(),
    )

    expect(response).toHaveBeenCalledWith({ speed: 1.5 })
  })

  it('leaves no trace of a private window', async () => {
    const { send } = await loadBackground()

    send(
      { type: 'rebobinate:intent', action: 'increase', currentSpeed: 1 },
      onSite({ incognito: true }),
    )
    vi.advanceTimersByTime(1000)

    expect(storedDomains()).toEqual({})
  })

  it('writes nothing while the toggle is off', async () => {
    seedSettings({ rememberPerDomain: false })
    const { send } = await loadBackground()

    send(
      { type: 'rebobinate:intent', action: 'increase', currentSpeed: 1 },
      onSite(),
    )
    vi.advanceTimersByTime(1000)

    expect(storedDomains()).toEqual({})
  })

  it('writes nothing for a page that is not a site', async () => {
    const { send } = await loadBackground()

    send(
      { type: 'rebobinate:intent', action: 'increase', currentSpeed: 1 },
      onSite({ url: 'file:///home/user/clip.mp4' }),
    )
    vi.advanceTimersByTime(1000)

    expect(storedDomains()).toEqual({})
  })
})

describe('forgetting a site from the popup', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    seedSettings({ step: 0.5 })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('drops the entry', async () => {
    seedDomains({ 'youtube.com': { speed: 1.5, updatedAt: 1 } })
    const { send } = await loadBackground()

    send({ type: 'rebobinate:forget-domain', domain: 'youtube.com' }, POPUP)

    expect(storedDomains()['youtube.com']).toBeUndefined()
  })

  it('cancels a write that was still in its debounce', async () => {
    const { send } = await loadBackground()

    send(
      { type: 'rebobinate:intent', action: 'increase', currentSpeed: 1 },
      onSite(),
    )
    send({ type: 'rebobinate:forget-domain', domain: 'youtube.com' }, POPUP)
    vi.advanceTimersByTime(1000)

    // Without the cancel, the pending write puts the entry straight back.
    expect(storedDomains()['youtube.com']).toBeUndefined()
  })
})

describe('editing a site from the popup', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    seedSettings({ step: 0.5 })
    getChromeMock().tabs.seed([
      { id: 1, url: WATCH_URL, incognito: false, active: true },
    ])
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('writes the speed set for a domain straight away', async () => {
    const { send } = await loadBackground()

    send(
      { type: 'rebobinate:set-domain-speed', domain: 'vimeo.com', speed: 1.5 },
      POPUP,
    )

    expect(storedDomains()['vimeo.com'].speed).toBe(1.5)
  })

  // The select lists speeds on a switched-off row too, and choosing one has to
  // mean something rather than snap back to "Never remember".
  it('starts remembering a switched-off site at the speed picked for it', async () => {
    seedDomains({ 'vimeo.com': { speed: 1, updatedAt: 1, never: true } })
    const { send } = await loadBackground()

    send(
      { type: 'rebobinate:set-domain-speed', domain: 'vimeo.com', speed: 1.5 },
      POPUP,
    )

    expect(storedDomains()['vimeo.com']).toMatchObject({
      speed: 1.5,
      never: false,
    })
  })

  // Editing the row for the site being watched and seeing nothing happen on
  // the page would read as broken.
  it('applies a speed set for the active tab domain to that tab', async () => {
    const { send, broadcasts } = await loadBackground()

    send(
      {
        type: 'rebobinate:set-domain-speed',
        domain: 'youtube.com',
        speed: 1.5,
      },
      POPUP,
    )

    expect(broadcasts()).toEqual([{ type: 'rebobinate:state', speed: 1.5 }])
  })

  it('leaves the tab alone for any other site in the list', async () => {
    const { send, broadcasts } = await loadBackground()

    send(
      { type: 'rebobinate:set-domain-speed', domain: 'vimeo.com', speed: 1.5 },
      POPUP,
    )

    expect(broadcasts()).toEqual([])
  })

  it('cancels a pending write for the domain it edits', async () => {
    const { send } = await loadBackground()

    send(
      { type: 'rebobinate:intent', action: 'increase', currentSpeed: 1 },
      onSite(),
    )
    send(
      {
        type: 'rebobinate:set-domain-speed',
        domain: 'youtube.com',
        speed: 1.5,
      },
      POPUP,
    )
    vi.advanceTimersByTime(1000)

    expect(storedDomains()['youtube.com'].speed).toBe(1.5)
  })

  it('drops the remembered speed when a site is switched off', async () => {
    seedDomains({ 'youtube.com': { speed: 1.5, updatedAt: 1 } })
    const { send } = await loadBackground()

    send(
      {
        type: 'rebobinate:set-domain-never',
        domain: 'youtube.com',
        never: true,
      },
      POPUP,
    )

    expect(storedDomains()['youtube.com'].never).toBe(true)
    expect(storedDomains()['youtube.com'].speed).toBe(1)
  })

  it('removes the entry when a site is let back in', async () => {
    seedDomains({ 'youtube.com': { updatedAt: 1, never: true } })
    const { send } = await loadBackground()

    send(
      {
        type: 'rebobinate:set-domain-never',
        domain: 'youtube.com',
        never: false,
      },
      POPUP,
    )

    expect(storedDomains()['youtube.com']).toBeUndefined()
  })

  // Each edit reads the whole map and writes it back; two reading the same map
  // would have the second write drop the first.
  it('keeps both of two edits made in quick succession', async () => {
    const { send, chromeMock } = await loadBackground()
    chromeMock.deferReads()

    send(
      { type: 'rebobinate:set-domain-speed', domain: 'vimeo.com', speed: 1.5 },
      POPUP,
    )
    send(
      {
        type: 'rebobinate:set-domain-never',
        domain: 'twitch.tv',
        never: true,
      },
      POPUP,
    )
    chromeMock.flushReads()
    chromeMock.flushReads()

    expect(storedDomains()['vimeo.com'].speed).toBe(1.5)
    expect(storedDomains()['twitch.tv'].never).toBe(true)
  })
})

describe('a site switched out of the memory', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    seedSettings({ step: 0.5, defaultSpeed: 1.25 })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('starts at the default like a site never seen', async () => {
    seedDomains({ 'youtube.com': { speed: 2, updatedAt: 1, never: true } })
    const { send } = await loadBackground()

    const response = send({ type: 'rebobinate:query' }, onSite())

    expect(response).toHaveBeenCalledWith(
      expect.objectContaining({ speed: 1.25 }),
    )
  })

  it('is not re-remembered by a keystroke on it', async () => {
    seedDomains({ 'youtube.com': { updatedAt: 1, never: true } })
    const { send } = await loadBackground()

    send(
      { type: 'rebobinate:intent', action: 'increase', currentSpeed: 1 },
      onSite(),
    )
    vi.advanceTimersByTime(1000)

    expect(storedDomains()['youtube.com'].never).toBe(true)
  })

  it('keeps its marker through a reset', async () => {
    seedDomains({ 'youtube.com': { updatedAt: 1, never: true } })
    const { send } = await loadBackground()

    send(
      { type: 'rebobinate:intent', action: 'reset', currentSpeed: 2 },
      onSite(),
    )

    expect(storedDomains()['youtube.com'].never).toBe(true)
  })
})

describe('a site the extension is switched off on', () => {
  const OFF = { 'youtube.com': { updatedAt: 1, never: true, off: true } }

  beforeEach(() => {
    vi.useFakeTimers()
    seedSettings({ step: 0.5, defaultSpeed: 1.25 })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('tells a frame on it that it is off, at normal speed', async () => {
    seedDomains(OFF)
    const { send } = await loadBackground()

    const response = send({ type: 'rebobinate:query' }, onSite())

    expect(response).toHaveBeenCalledWith(
      expect.objectContaining({
        speed: 1,
        domain: 'youtube.com',
        siteOff: true,
      }),
    )
  })

  // Not a memory: turning memory off must not turn the extension back on.
  it('stays off with per-site memory off', async () => {
    seedSettings({ rememberPerDomain: false })
    seedDomains(OFF)
    const { send } = await loadBackground()

    const response = send({ type: 'rebobinate:query' }, onSite())

    expect(response).toHaveBeenCalledWith(
      expect.objectContaining({ siteOff: true }),
    )
  })

  it('refuses intents, broadcasts nothing and writes nothing', async () => {
    seedDomains(OFF)
    const { send, broadcasts } = await loadBackground()

    const response = send(
      { type: 'rebobinate:intent', action: 'increase', currentSpeed: 1 },
      onSite(),
    )
    vi.advanceTimersByTime(1000)

    expect(response).toHaveBeenCalledWith({ speed: 1 })
    expect(broadcasts()).not.toContainEqual(
      expect.objectContaining({ type: 'rebobinate:state' }),
    )
    expect(storedDomains()['youtube.com'].off).toBe(true)
  })

  it('takes the number off the icon', async () => {
    seedDomains(OFF)
    const { send } = await loadBackground()

    send({ type: 'rebobinate:query' }, onSite())

    expect(getChromeMock().action.badgeText(7)).toBe('')
    expect(getChromeMock().action.badgeTitle(7)).toBe(
      'Rebobinate — off on this site',
    )
  })

  it('keeps no watch time for it', async () => {
    seedDomains(OFF)
    const { send } = await loadBackground()

    send(
      {
        type: 'rebobinate:watch-time',
        samples: [{ day: '2026-01-05', bucket: '1', seconds: 30 }],
      },
      onSite(),
    )
    vi.advanceTimersByTime(1000)

    expect(
      (
        getChromeMock().storage.local.snapshot()[STATS_STORAGE_KEY] as {
          days: unknown
        }
      ).days,
    ).toEqual({})
  })

  it('switches a site off and back on from the popup', async () => {
    seedDomains({ 'youtube.com': { speed: 2, updatedAt: 1 } })
    getChromeMock().tabs.seed([{ id: 7, url: WATCH_URL, active: true }])
    const { send } = await loadBackground()

    send({ type: 'rebobinate:query' }, onSite())
    expect(getChromeMock().action.badgeText(7)).toBe('2')

    send(
      { type: 'rebobinate:set-domain-off', domain: 'youtube.com', off: true },
      POPUP,
    )

    expect(storedDomains()['youtube.com']).toEqual({
      speed: 1,
      updatedAt: expect.any(Number),
      never: true,
      off: true,
    })
    expect(getChromeMock().action.badgeText(7)).toBe('')

    send(
      { type: 'rebobinate:set-domain-off', domain: 'youtube.com', off: false },
      POPUP,
    )

    expect(storedDomains()['youtube.com']).toBeUndefined()
    expect(getChromeMock().action.badgeText(7)).toBe('1')
  })

  it('lifts the switch when a speed is picked for the site', async () => {
    seedDomains(OFF)
    const { send } = await loadBackground()

    send(
      { type: 'rebobinate:set-domain-speed', domain: 'youtube.com', speed: 2 },
      POPUP,
    )

    expect(storedDomains()['youtube.com']).toEqual(
      expect.objectContaining({ speed: 2, off: false }),
    )
  })
})

describe('restoring a site list from a backup', () => {
  const RESTORED = {
    schemaVersion: DOMAINS_SCHEMA_VERSION,
    entries: {
      'vimeo.com': { speed: 2, updatedAt: 9, never: false, off: false },
    },
  }

  beforeEach(() => {
    vi.useFakeTimers()
    seedSettings({ step: 0.5 })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('replaces the whole map rather than merging into it', async () => {
    seedDomains({ 'youtube.com': { speed: 1.5, updatedAt: 1 } })
    const { send } = await loadBackground()

    send({ type: 'rebobinate:import-domains', store: RESTORED }, POPUP)

    expect(storedDomains()).toEqual(RESTORED.entries)
  })

  // The popup prints "Restored…" on this answer, so a write that did not land
  // has to say so.
  it('answers with whether the map was written', async () => {
    const { send, chromeMock } = await loadBackground()

    expect(
      send({ type: 'rebobinate:import-domains', store: RESTORED }, POPUP),
    ).toHaveBeenCalledWith({ error: undefined })

    chromeMock.storage.local.failWrites('QUOTA_BYTES quota exceeded')

    expect(
      send({ type: 'rebobinate:import-domains', store: RESTORED }, POPUP),
    ).toHaveBeenCalledWith({ error: 'QUOTA_BYTES quota exceeded' })
  })

  // Every pending write, not just one domain's: a restore that let a debounced
  // entry land a second later would silently gain a site the backup never had.
  it('cancels the writes still in their debounce', async () => {
    const { send } = await loadBackground()

    send(
      { type: 'rebobinate:intent', action: 'increase', currentSpeed: 1 },
      onSite(),
    )
    send({ type: 'rebobinate:import-domains', store: RESTORED }, POPUP)
    vi.advanceTimersByTime(1000)

    expect(storedDomains()).toEqual(RESTORED.entries)
  })

  // The map is untrusted input wherever it came from, and a backup is a file a
  // user can edit.
  it('normalizes what the backup carried', async () => {
    const { send } = await loadBackground()

    send(
      {
        type: 'rebobinate:import-domains',
        store: {
          schemaVersion: 1,
          entries: { 'a.test': { speed: 900, updatedAt: 2 }, '': {} },
        },
      },
      POPUP,
    )

    expect(storedDomains()).toEqual({
      'a.test': { speed: 16, updatedAt: 2, never: false, off: false },
    })
  })
})

describe('the domain the popup shows', () => {
  beforeEach(() => {
    seedSettings()
  })

  it('is the registrable domain of the active tab', async () => {
    getChromeMock().tabs.seed([
      {
        id: 1,
        url: 'https://news.bbc.co.uk/video',
        incognito: false,
        active: true,
      },
    ])
    const { send } = await loadBackground()

    const response = send({ type: 'rebobinate:popup-state' }, POPUP)

    expect(response).toHaveBeenCalledWith(
      expect.objectContaining({ domain: 'bbc.co.uk' }),
    )
  })

  it('is null on a page nothing can be remembered against', async () => {
    getChromeMock().tabs.seed([
      { id: 1, url: 'about:blank', incognito: false, active: true },
    ])
    const { send } = await loadBackground()

    const response = send({ type: 'rebobinate:popup-state' }, POPUP)

    expect(response).toHaveBeenCalledWith(
      expect.objectContaining({ domain: null }),
    )
  })

  // The popup document opened in a tab of its own is the active tab, and
  // Chromium answers for it with no `url` key at all rather than with the
  // `chrome-extension://` one. Reading that absence as an ordinary web page is
  // how the popup ends up describing itself instead of the site behind it.
  it('is the page behind an extension page in a tab of its own', async () => {
    getChromeMock().tabs.seed([
      { id: 9, active: true },
      { id: 1, url: WATCH_URL, incognito: false, lastAccessed: 20 },
      { id: 2, url: 'https://news.bbc.co.uk/video', lastAccessed: 10 },
    ])
    const { send } = await loadBackground()

    const response = send({ type: 'rebobinate:popup-state' }, POPUP)

    expect(response).toHaveBeenCalledWith(
      expect.objectContaining({ domain: 'youtube.com' }),
    )
  })

  it('skips a tab whose URL is an extension page', async () => {
    getChromeMock().tabs.seed([
      {
        id: 9,
        url: 'chrome-extension://abc/src/popup/index.html',
        active: true,
      },
      { id: 1, url: WATCH_URL, incognito: false, lastAccessed: 20 },
    ])
    const { send } = await loadBackground()

    const response = send({ type: 'rebobinate:popup-state' }, POPUP)

    expect(response).toHaveBeenCalledWith(
      expect.objectContaining({ domain: 'youtube.com' }),
    )
  })

  // Host access withheld — "Site access: on click" — leaves every tab without a
  // readable URL. There is no site to name, but staying silent would leave the
  // popup showing defaults it never confirmed.
  it('still answers when no tab has a readable URL', async () => {
    getChromeMock().tabs.seed([
      { id: 9, active: true },
      { id: 1, lastAccessed: 20 },
    ])
    const { send } = await loadBackground()

    const response = send({ type: 'rebobinate:popup-state' }, POPUP)

    expect(response).toHaveBeenCalledWith(
      expect.objectContaining({ domain: null }),
    )
  })
})

/**
 * The master switch, enforced where both ways in meet.
 *
 * The keyboard was gated in the content script and the toolbar number in the
 * badge helpers, which left the popup — and anything else that ever sends one
 * of these — driving the video with the extension switched off.
 */
describe('the extension switched off', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('refuses a speed set from the popup, and remembers nothing', async () => {
    seedSettings({ enabled: false })
    getChromeMock().tabs.seed([
      { id: 7, url: WATCH_URL, incognito: false, active: true },
    ])
    const { send, broadcasts } = await loadBackground()

    const response = send({ type: 'rebobinate:set', speed: 2 }, POPUP)
    vi.advanceTimersByTime(1000)

    // The speed the tab was already at comes straight back: nothing resolved.
    expect(response).toHaveBeenCalledWith({ speed: 1 })
    expect(broadcasts()).toEqual([])
    expect(storedDomains()).toEqual({})
    expect(
      send({ type: 'rebobinate:popup-state' }, POPUP),
    ).toHaveBeenCalledWith(expect.objectContaining({ speed: 1 }))
  })

  it('answers a keystroke with the speed the frame reported', async () => {
    seedSettings({ enabled: false, step: 0.5 })
    const { send, broadcasts } = await loadBackground()

    const response = send(
      { type: 'rebobinate:intent', action: 'increase', currentSpeed: 1.5 },
      onSite(),
    )
    vi.advanceTimersByTime(1000)

    expect(response).toHaveBeenCalledWith({ speed: 1.5 })
    expect(broadcasts()).toEqual([])
    expect(storedDomains()).toEqual({})
  })

  /**
   * Forgotten rather than parked. The content script puts the video back to
   * 1.0× on the same transition, so a parked 1.5× is a map describing a speed
   * nothing is holding — and the popup read that number back off it.
   */
  it('forgets every tab speed when the switch is thrown', async () => {
    seedSettings({ step: 0.5 })
    const { send, chromeMock } = await loadBackground()

    send(
      { type: 'rebobinate:intent', action: 'increase', currentSpeed: 1 },
      onSite(),
    )
    expect(
      send({ type: 'rebobinate:popup-state' }, onSite()),
    ).toHaveBeenCalledWith(expect.objectContaining({ speed: 1.5 }))

    chromeMock.storage.local.set({
      [SETTINGS_STORAGE_KEY]: {
        ...DEFAULT_SETTINGS,
        step: 0.5,
        enabled: false,
      },
    })
    // The write behind that keystroke was still in its debounce, and a restore
    // of the switch is not a reason to let it land.
    vi.advanceTimersByTime(1000)

    expect(
      send({ type: 'rebobinate:popup-state' }, onSite()),
    ).toHaveBeenCalledWith(expect.objectContaining({ speed: 1 }))
    expect(storedDomains()).toEqual({})
  })

  // Which is the point of forgetting it: the first press after the switch goes
  // back on steps from the video, not from the number it was at before.
  it('steps from normal speed once the switch goes back on', async () => {
    seedSettings({ step: 0.5 })
    const { send, chromeMock } = await loadBackground()

    send(
      { type: 'rebobinate:intent', action: 'increase', currentSpeed: 1 },
      onSite(),
    )

    for (const enabled of [false, true]) {
      chromeMock.storage.local.set({
        [SETTINGS_STORAGE_KEY]: { ...DEFAULT_SETTINGS, step: 0.5, enabled },
      })
    }

    // What the content script reports, having put its own video back to 1.
    const response = send(
      { type: 'rebobinate:intent', action: 'increase', currentSpeed: 1 },
      onSite(),
    )

    expect(response).toHaveBeenCalledWith({ speed: 1.5 })
  })

  // The other way a video gets sped up without anybody pressing anything: a
  // page loading on a site the extension remembers.
  it('starts a remembered site at normal speed', async () => {
    seedSettings({ enabled: false })
    seedDomains({ 'youtube.com': { speed: 1.5, updatedAt: 1 } })
    const { send } = await loadBackground()

    const response = send({ type: 'rebobinate:query' }, onSite())

    expect(response).toHaveBeenCalledWith(expect.objectContaining({ speed: 1 }))
    // Not consulted rather than not stored: the Sites tab stays live while the
    // extension is paused, so what it lists has to survive the pause.
    expect(storedDomains()['youtube.com'].speed).toBe(1.5)
  })

  // The Sites tab keeps working while the extension is off, so a row edited
  // there is written — but it is not applied to whatever is on screen.
  it('writes an edited site without speeding the tab it is on', async () => {
    seedSettings({ enabled: false })
    getChromeMock().tabs.seed([
      { id: 7, url: WATCH_URL, incognito: false, active: true },
    ])
    const { send, broadcasts } = await loadBackground()

    send(
      { type: 'rebobinate:set-domain-speed', domain: 'youtube.com', speed: 2 },
      POPUP,
    )

    expect(storedDomains()['youtube.com'].speed).toBe(2)
    expect(broadcasts()).toEqual([])
  })
})

describe('the speed on the toolbar icon', () => {
  const badgeText = (tabId?: number) => getChromeMock().action.badgeText(tabId)

  it('shows the default on a tab nothing is known about', async () => {
    seedSettings({ defaultSpeed: 1.5 })
    await loadBackground()

    expect(badgeText()).toBe('1.5')
    expect(getChromeMock().action.badgeTitle()).toBe('Rebobinate — 1.5×')
  })

  it('follows the tab as the speed changes', async () => {
    seedSettings()
    const { send } = await loadBackground()

    send({ type: 'rebobinate:intent', action: 'increase', currentSpeed: 1 })

    expect(badgeText(7)).toBe('1.1')
    expect(getChromeMock().action.badgeTitle(7)).toBe('Rebobinate — 1.1×')
  })

  // The number has to be right before the first keystroke, or a tab that came
  // back at 2× says 1 until the user touches it.
  it('shows a remembered speed as soon as the page reports in', async () => {
    seedSettings()
    seedDomains({ 'youtube.com': { speed: 2, updatedAt: 1 } })
    const { send } = await loadBackground()

    send({ type: 'rebobinate:query' }, onSite())

    expect(badgeText(7)).toBe('2')
  })

  it('goes back to the default when the tab starts loading something else', async () => {
    seedSettings({ defaultSpeed: 1.25 })
    const { send, chromeMock } = await loadBackground()

    send({ type: 'rebobinate:intent', action: 'increase', currentSpeed: 2 })
    expect(badgeText(7)).toBe('2.1')

    chromeMock.tabs.onUpdated.emit(
      7,
      { status: 'loading' } as chrome.tabs.OnUpdatedInfo,
      { id: 7 } as chrome.tabs.Tab,
    )

    expect(badgeText(7)).toBe('1.25')
  })

  it('ignores a tab update that is not the start of a load', async () => {
    seedSettings({ defaultSpeed: 1.25 })
    const { send, chromeMock } = await loadBackground()

    send({ type: 'rebobinate:intent', action: 'increase', currentSpeed: 2 })

    chromeMock.tabs.onUpdated.emit(
      7,
      { status: 'complete' } as chrome.tabs.OnUpdatedInfo,
      { id: 7 } as chrome.tabs.Tab,
    )

    expect(badgeText(7)).toBe('2.1')
  })

  // A tab's override outlives the service worker that wrote it, so switching
  // the setting off has to walk every open tab rather than just the global one.
  it('clears every tab when the setting is switched off', async () => {
    seedSettings()
    getChromeMock().tabs.seed([{ id: 7, url: WATCH_URL, active: true }])
    const { send, chromeMock } = await loadBackground()

    send({ type: 'rebobinate:intent', action: 'increase', currentSpeed: 1 })
    expect(badgeText(7)).toBe('1.1')

    chromeMock.storage.local.set({
      [SETTINGS_STORAGE_KEY]: { ...DEFAULT_SETTINGS, toolbarBadge: false },
    })

    expect(badgeText()).toBe('')
    expect(badgeText(7)).toBe('')
  })

  it('clears the icon when the whole extension is switched off', async () => {
    seedSettings()
    getChromeMock().tabs.seed([{ id: 7, url: WATCH_URL, active: true }])
    const { send, chromeMock } = await loadBackground()

    send({ type: 'rebobinate:intent', action: 'increase', currentSpeed: 1 })

    chromeMock.storage.local.set({
      [SETTINGS_STORAGE_KEY]: { ...DEFAULT_SETTINGS, enabled: false },
    })

    expect(badgeText(7)).toBe('')
  })

  it('writes nothing while the setting is off', async () => {
    seedSettings({ toolbarBadge: false })
    const { send } = await loadBackground()

    send({ type: 'rebobinate:intent', action: 'increase', currentSpeed: 1 })

    expect(badgeText(7)).toBe('')
  })

  it('puts the numbers back when the setting is switched on again', async () => {
    seedSettings({ toolbarBadge: false })
    const { send, chromeMock } = await loadBackground()

    send({ type: 'rebobinate:intent', action: 'increase', currentSpeed: 1 })

    chromeMock.storage.local.set({
      [SETTINGS_STORAGE_KEY]: { ...DEFAULT_SETTINGS, toolbarBadge: true },
    })

    expect(badgeText()).toBe('1')
    expect(badgeText(7)).toBe('1.1')
  })
})

describe('recording watch time', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 0, 5, 12))
    seedSettings()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  const watched = (seconds: number, bucket = '1.5') => ({
    type: 'rebobinate:watch-time',
    samples: [{ day: '2026-01-05', bucket, seconds }],
  })

  const storedStats = () =>
    (
      getChromeMock().storage.local.snapshot()[STATS_STORAGE_KEY] as
        | { days?: Record<string, unknown> }
        | undefined
    )?.days

  it('files frames under the tab domain and writes them together', async () => {
    const { send, chromeMock } = await loadBackground()

    send(watched(30), onSite())
    send(
      watched(10),
      onSite({ frameId: 3, frameUrl: 'https://player.vimeo.com/x' }),
    )
    vi.advanceTimersByTime(1000)

    expect(storedStats()).toEqual({
      '2026-01-05': { 'youtube.com': { '1.5': 40 } },
    })
    expect(chromeMock.storage.local.set).toHaveBeenCalledTimes(1)
  })

  it('adds to what is stored and prunes past the retention', async () => {
    getChromeMock().storage.local.seed({
      [STATS_STORAGE_KEY]: {
        schemaVersion: 1,
        days: {
          '2025-01-01': { 'youtube.com': { '1': 5 } },
          '2026-01-05': { 'youtube.com': { '1.5': 20 } },
        },
      },
    })
    seedSettings({ statsRetentionDays: 90 })
    const { send } = await loadBackground()

    send(watched(30), onSite())
    vi.advanceTimersByTime(1000)

    expect(storedStats()).toEqual({
      '2026-01-05': { 'youtube.com': { '1.5': 50 } },
    })
  })

  it('clears the store and drops a batch still waiting', async () => {
    getChromeMock().storage.local.seed({
      [STATS_STORAGE_KEY]: {
        schemaVersion: 1,
        days: { '2026-01-05': { 'youtube.com': { '1': 5 } } },
      },
    })
    const { send } = await loadBackground()

    send(watched(30), onSite())
    send({ type: 'rebobinate:clear-stats' }, POPUP)
    vi.advanceTimersByTime(1000)

    expect(storedStats()).toEqual({})
  })

  it('keeps nothing from a private window, a page with no site, or with recording off', async () => {
    const { send } = await loadBackground()

    send(watched(30), onSite({ incognito: true }))
    send(watched(30), onSite({ url: 'file:///home/me/clip.mp4' }))
    vi.advanceTimersByTime(1000)

    expect(storedStats()).toBeUndefined()

    seedSettings({ rememberStats: false })
    send(watched(30), onSite())
    vi.advanceTimersByTime(1000)

    expect(storedStats()).toBeUndefined()
  })
})
