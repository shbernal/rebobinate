import type { RuntimeMessage, SpeedResponse } from '@/shared/messages'
import { isRuntimeMessage } from '@/shared/messages'
import { domainKeyFromUrl } from '@/shared/domain'
import type { DomainStore } from '@/shared/domains'
import {
  forgetDomain,
  isDomainOff,
  readDomains,
  rememberDomain,
  setDomainNever,
  setDomainOff,
  writeDomains,
} from '@/shared/domains'
import type { Settings } from '@/shared/settings'
import type { StatsSample } from '@/shared/stats'
import {
  mergeStats,
  normalizeStats,
  pruneStats,
  readStats,
  writeStats,
} from '@/shared/stats'
import {
  clampToSettings,
  onSettingsChange,
  readSettings,
} from '@/shared/settings'
import { stepSpeed } from '@/shared/speed'
import {
  applyToolbarDefault,
  applyToolbarOff,
  applyToolbarSpeed,
  clearToolbarBadge,
  initToolbarBadge,
} from './action-badge'
import { startSettingsSync } from './settings-sync'

/**
 * The background owns the speed of each tab.
 *
 * A keystroke only reaches the focused frame, and the popup is not a frame at
 * all, so both funnel their intent through here. The resolved speed is then
 * broadcast to every frame of the tab — which is what makes the controls work
 * on pages whose player lives in an iframe.
 *
 * The map is in-memory on purpose. An evicted service worker losing it is
 * harmless: content frames report their own speed with every intent, so the
 * next keystroke resumes from the truth on the page.
 *
 * It is also where per-domain memory belongs, for the same reason: the domain a
 * tab counts as is a property of the tab, not of the frame that happened to
 * receive the keystroke.
 */
const tabSpeeds = new Map<number, number>()

/**
 * Which frames of a tab currently hold a video. A frame with no video of its
 * own still handles the keyboard as long as some frame in the tab has one —
 * otherwise the controls would be dead on every page whose player is embedded.
 */
const tabFramesWithVideo = new Map<number, Set<number>>()

/**
 * Tabs whose top frame is on a site the extension is switched off on. They
 * hold no speed, so `tabSpeeds` cannot say so, and the icon needs to know
 * when it is redrawn for every tab at once.
 */
const tabsOff = new Set<number>()

/**
 * Writing on every keystroke would put twenty entries through storage for one
 * ramp from 1.0 to 2.0, so a domain's write waits for the user to stop and only
 * the last speed survives. The window is short on purpose: a pending timer dies
 * with the service worker, and eviction takes thirty seconds of idle, so a
 * second is comfortably inside the margin.
 */
const WRITE_DEBOUNCE_MS = 1000
const pendingWrites = new Map<string, ReturnType<typeof setTimeout>>()

/**
 * The tab a message is about. The URL is the *top* frame's, which is what makes
 * a YouTube embed on a blog follow the blog's setting rather than YouTube's:
 * the domain a page counts as is the one in the address bar.
 */
type TabContext = {
  id: number
  url: string | undefined
  incognito: boolean
}

const tabHasVideo = (tabId: number) => {
  return (tabFramesWithVideo.get(tabId)?.size ?? 0) > 0
}

const setFrameMedia = (
  tabId: number,
  frameId: number,
  hasVideo: boolean,
): boolean => {
  const before = tabHasVideo(tabId)
  const frames = tabFramesWithVideo.get(tabId) ?? new Set<number>()

  if (hasVideo) {
    frames.add(frameId)
  } else {
    frames.delete(frameId)
  }

  tabFramesWithVideo.set(tabId, frames)

  return tabHasVideo(tabId) !== before
}

const resolveSpeed = (
  current: number,
  message: RuntimeMessage,
  settings: Settings,
): number => {
  switch (message.type) {
    case 'rebobinate:intent':
      if (message.action === 'reset') {
        return clampToSettings(settings.defaultSpeed, settings)
      }

      return stepSpeed(
        current,
        settings.step,
        message.action === 'increase' ? 1 : -1,
        settings.minSpeed,
        settings.maxSpeed,
      )
    case 'rebobinate:set':
      return clampToSettings(message.speed, settings)
    default:
      return current
  }
}

/**
 * How a freshly loaded tab starts: the speed this domain is remembered at, or
 * the user's default, and whether the extension is switched off on the site.
 * Two storage reads, so it answers on a callback.
 *
 * The settings come back with the speed because every caller needs them too —
 * to decide whether the toolbar icon should carry the number — and reading them
 * a second time on the way out would be a read for an answer already in hand.
 */
type StartState = {
  speed: number
  settings: Settings
  domain: string | null
  siteOff: boolean
}

const resolveStartSpeed = (
  tab: TabContext,
  callback: (state: StartState) => void,
) => {
  const domain = domainKeyFromUrl(tab.url)

  readSettings(settings => {
    // Switched off, so there is no speed to start at. Per-site memory is not
    // consulted rather than not stored: the entry stays, the Sites tab keeps
    // listing it, and it answers again at the first load after the switch does.
    if (!settings.enabled) {
      callback({ speed: 1, settings, domain, siteOff: false })
      return
    }

    const fallback = clampToSettings(settings.defaultSpeed, settings)

    if (!domain) {
      callback({ speed: fallback, settings, domain, siteOff: false })
      return
    }

    // Read whether or not per-site memory is on: switching the extension off
    // on a site is not a memory, and turning memory off does not undo it.
    readDomains(store => {
      if (isDomainOff(store, domain)) {
        callback({ speed: 1, settings, domain, siteOff: true })
        return
      }

      const entry = settings.rememberPerDomain
        ? store.entries[domain]
        : undefined
      // A site switched off by hand starts at the default like any site the
      // extension has never seen.
      const remembered = entry?.never ? undefined : entry?.speed

      callback({
        speed: clampToSettings(remembered ?? fallback, settings),
        settings,
        domain,
        siteOff: false,
      })
    })
  })
}

/** Whether the extension is switched off on the site a tab is showing. */
const readSiteOff = (tab: TabContext, callback: (off: boolean) => void) => {
  const domain = domainKeyFromUrl(tab.url)

  if (!domain) {
    callback(false)
    return
  }

  readDomains(store => callback(isDomainOff(store, domain)))
}

/** The icon for a tab once its start state is known. */
const showToolbarStart = (tabId: number, state: StartState) => {
  if (state.siteOff) {
    tabsOff.add(tabId)

    if (state.settings.enabled && state.settings.toolbarBadge) {
      applyToolbarOff(tabId)
    }

    return
  }

  showToolbarSpeed(state.settings, tabId, state.speed)
}

/**
 * Puts a tab's speed on the toolbar icon, when the user wants it there.
 *
 * Every caller already holds the settings for its own reasons, so the decision
 * is made here rather than inside the badge module: nothing about drawing a
 * number should have to read storage.
 */
const showToolbarSpeed = (settings: Settings, tabId: number, speed: number) => {
  if (settings.enabled && settings.toolbarBadge) {
    applyToolbarSpeed(tabId, speed)
  }
}

/**
 * Brings the whole toolbar badge in line with the settings: the fallback every
 * untouched tab shows, plus a fresh override for every tab whose speed is
 * known. Called at start-up and whenever the settings change, which is what
 * makes switching the feature off — or back on — take effect immediately
 * rather than at the next keystroke.
 */
const refreshToolbarBadge = (settings: Settings) => {
  if (!settings.enabled || !settings.toolbarBadge) {
    clearToolbarBadge()
    return
  }

  applyToolbarDefault(settings.defaultSpeed)
  tabSpeeds.forEach((speed, tabId) => {
    applyToolbarSpeed(tabId, speed)
  })
  tabsOff.forEach(tabId => {
    applyToolbarOff(tabId)
  })
}

const cancelPendingWrite = (domain: string) => {
  const timer = pendingWrites.get(domain)

  if (timer !== undefined) {
    clearTimeout(timer)
    pendingWrites.delete(domain)
  }
}

const cancelAllPendingWrites = () => {
  pendingWrites.forEach(timer => {
    clearTimeout(timer)
  })
  pendingWrites.clear()
}

/**
 * Updates to one stored key, waiting their turn, the head being the one in
 * flight.
 *
 * Every update is a read of the whole value followed by a write of the whole
 * value back, so two left to overlap both read the same value and the second
 * write drops the first: a popup edit landing while a debounced browse write
 * fires, or two quick edits in the Sites tab. Each one reads only once the
 * write before it has landed.
 */
const createSerialQueue = () => {
  const tasks: ((done: () => void) => void)[] = []

  const runNext = () => {
    tasks[0]?.(() => {
      tasks.shift()
      runNext()
    })
  }

  return (task: (done: () => void) => void) => {
    tasks.push(task)

    if (tasks.length === 1) {
      runNext()
    }
  }
}

const enqueueDomainUpdate = createSerialQueue()

const updateDomains = (
  change: (store: DomainStore) => DomainStore,
  callback?: (error?: string) => void,
) => {
  enqueueDomainUpdate(done => {
    readDomains(store => {
      writeDomains(change(store), error => {
        callback?.(error)
        done()
      })
    })
  })
}

/**
 * Watch time reported by frames, per domain, not yet written. Frames already
 * batch it, so this only coalesces the reports that arrive together — every
 * frame of every tab flushing on the same `pagehide` — into one write, on the
 * same short window as a domain write and for the same reason.
 */
const pendingStats = new Map<string, StatsSample[]>()
let statsTimer: ReturnType<typeof setTimeout> | undefined

const enqueueStatsUpdate = createSerialQueue()

const dropPendingStats = () => {
  clearTimeout(statsTimer)
  statsTimer = undefined
  pendingStats.clear()
}

const writePendingStats = () => {
  statsTimer = undefined

  const batch = [...pendingStats]

  pendingStats.clear()
  enqueueStatsUpdate(done => {
    readSettings(settings => {
      // Switched off while the batch waited: it is dropped, not written.
      if (!settings.rememberStats) {
        done()
        return
      }

      // A frame reports before it has heard that its site is switched off,
      // so the last word on whether a batch is kept is here.
      readDomains(domains => {
        readStats(store => {
          const merged = batch
            .filter(([domain]) => !isDomainOff(domains, domain))
            .reduce(
              (next, [domain, samples]) => mergeStats(next, domain, samples),
              store,
            )

          writeStats(
            pruneStats(merged, settings.statsRetentionDays, Date.now()),
            done,
          )
        })
      })
    })
  })
}

/**
 * Takes a frame's watch time for the tab's domain. The rules are site
 * memory's: a private window keeps no record, and a page with no domain has
 * nothing to file it under.
 */
const recordWatchTime = (
  sender: chrome.runtime.MessageSender,
  samples: StatsSample[],
) => {
  const tab = sender.tab
  const domain = domainKeyFromUrl(tab?.url)

  if (!tab || tab.incognito || !domain || samples.length === 0) {
    return
  }

  pendingStats.set(domain, [...(pendingStats.get(domain) ?? []), ...samples])
  statsTimer ??= setTimeout(writePendingStats, WRITE_DEBOUNCE_MS)
}

const forget = (domain: string) => {
  cancelPendingWrite(domain)
  updateDomains(store => forgetDomain(store, domain))
}

/**
 * Records the speed the user just chose for the tab's domain.
 *
 * `reset` drops the entry instead of storing the default under it. `0` is the
 * "make this site normal again" gesture, and a map full of entries that only
 * repeat the default would spend the eviction budget on nothing.
 */
const remember = (
  tab: TabContext,
  settings: Settings,
  speed: number,
  isReset: boolean,
) => {
  // A private window is not a place to leave a record of what was watched.
  if (!settings.rememberPerDomain || tab.incognito) {
    return
  }

  const domain = domainKeyFromUrl(tab.url)

  if (!domain) {
    return
  }

  cancelPendingWrite(domain)

  if (isReset) {
    updateDomains(store => forgetDomain(store, domain))
    return
  }

  pendingWrites.set(
    domain,
    setTimeout(() => {
      pendingWrites.delete(domain)
      updateDomains(store => rememberDomain(store, domain, speed, Date.now()))
    }, WRITE_DEBOUNCE_MS),
  )
}

const broadcast = (tabId: number, message: RuntimeMessage) => {
  // No `frameId`, so this reaches every frame in the tab.
  chrome.tabs.sendMessage(tabId, message, () => {
    // Frames without a content script (or a tab that just navigated) reject
    // the message; that is expected, not an error worth surfacing.
    void chrome.runtime.lastError
  })
}

const broadcastSpeed = (tabId: number, speed: number) => {
  broadcast(tabId, { type: 'rebobinate:state', speed })
}

const EXTENSION_PROTOCOLS = ['chrome-extension://', 'moz-extension://']

const isExtensionUrl = (url: string | undefined) => {
  return EXTENSION_PROTOCOLS.some(protocol => url?.startsWith(protocol))
}

const isExtensionPage = (sender: chrome.runtime.MessageSender) => {
  return isExtensionUrl(sender.url) || isExtensionUrl(sender.tab?.url)
}

const toContext = (tab: chrome.tabs.Tab, id: number): TabContext => ({
  id,
  url: tab.url,
  incognito: tab.incognito === true,
})

const withTargetTab = (
  sender: chrome.runtime.MessageSender,
  callback: (tab: TabContext) => void,
) => {
  const senderTab = sender.tab
  const senderTabId = senderTab?.id

  // An extension page controls the web page the user is looking at, never
  // itself — which also covers the popup, whose sender carries no tab at all.
  if (
    senderTab &&
    typeof senderTabId === 'number' &&
    !isExtensionPage(sender)
  ) {
    callback(toContext(senderTab, senderTabId))
    return
  }

  // A tab with no `url` is not one we know to be a web page. Chromium omits the
  // key entirely for any tab the extension has no access to — every
  // `chrome-extension://` page, and every page at all while host access is
  // withheld — so an absent URL has to read as unknown rather than as a site.
  const isWebTab = (tab: chrome.tabs.Tab) =>
    typeof tab.url === 'string' && !isExtensionUrl(tab.url)

  chrome.tabs.query({ active: true, currentWindow: true }, activeTabs => {
    const active = activeTabs.find(isWebTab)

    if (typeof active?.id === 'number') {
      callback(toContext(active, active.id))
      return
    }

    // The active tab is an extension page in its own tab. Fall back to the web
    // page the user was on before opening it.
    chrome.tabs.query({ currentWindow: true }, tabs => {
      const recent = tabs
        .filter(isWebTab)
        .sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0))[0]

      // With host access withheld there is no readable tab to fall back to, and
      // the active one is still what the popup is asking about. Answering with
      // it says "this page, no site" — silence would leave the popup showing
      // defaults it never confirmed.
      const target = recent ?? activeTabs[0]

      if (typeof target?.id === 'number') {
        callback(toContext(target, target.id))
      }
    })
  })
}

/**
 * Applies a speed the popup set for a domain to the tab in front of the user,
 * when that tab is on it. Editing the row for the site being watched and seeing
 * nothing happen would read as broken; every other row is for the next visit.
 */
const applyToTabOnDomain = (
  sender: chrome.runtime.MessageSender,
  domain: string,
  speed: number,
) => {
  withTargetTab(sender, tab => {
    if (domainKeyFromUrl(tab.url) !== domain) {
      return
    }

    readSettings(settings => {
      // The row is written either way — editing the site list of a paused
      // extension is a legitimate thing to be doing — but nothing is put on a
      // video while the master switch is off.
      if (!settings.enabled) {
        return
      }

      const applied = clampToSettings(speed, settings)

      tabSpeeds.set(tab.id, applied)
      broadcastSpeed(tab.id, applied)
      showToolbarSpeed(settings, tab.id, applied)
    })
  })
}

/** The speed funnel's work once both switches have been read. */
const applyIntent = (
  tab: TabContext,
  message: RuntimeMessage,
  settings: Settings,
  current: number,
  sendResponse: (response: SpeedResponse) => void,
) => {
  const isReset =
    message.type === 'rebobinate:intent' && message.action === 'reset'
  const speed = resolveSpeed(current, message, settings)

  tabSpeeds.set(tab.id, speed)
  broadcastSpeed(tab.id, speed)
  showToolbarSpeed(settings, tab.id, speed)
  remember(tab, settings, speed, isReset)
  sendResponse({ speed })
}

/**
 * Brings the open tabs on a site in line with it being switched off or back
 * on. The frames put their own videos back and let go of the keyboard, since
 * they follow the stored map; what is left is the service worker's own state.
 * The tab's speed is forgotten either way — the next intent resumes from what
 * the frame reports, as after the master switch — and the icon says which of
 * the two the site now is.
 */
const settleTabsOnDomain = (domain: string, off: boolean) => {
  chrome.tabs.query({}, tabs => {
    readSettings(settings => {
      for (const tab of tabs) {
        if (
          typeof tab.id !== 'number' ||
          domainKeyFromUrl(tab.url) !== domain
        ) {
          continue
        }

        tabSpeeds.delete(tab.id)

        if (off) {
          tabsOff.add(tab.id)
        } else {
          tabsOff.delete(tab.id)
        }

        if (!settings.enabled || !settings.toolbarBadge) {
          continue
        }

        if (off) {
          applyToolbarOff(tab.id)
        } else {
          applyToolbarSpeed(tab.id, 1)
        }
      }
    })
  })
}

chrome.runtime.onMessage.addListener(
  (message: unknown, sender, sendResponse) => {
    if (!isRuntimeMessage(message)) {
      return false
    }

    if (
      message.type === 'rebobinate:state' ||
      message.type === 'rebobinate:tab-media' ||
      message.type === 'rebobinate:seek'
    ) {
      return false
    }

    if (message.type === 'rebobinate:seek-intent') {
      const tabId = sender.tab?.id

      if (typeof tabId !== 'number') {
        return false
      }

      readSettings(settings => {
        // The master switch, for the reason it is read at the speed funnel.
        if (!settings.enabled) {
          return
        }

        broadcast(tabId, {
          type: 'rebobinate:seek',
          seconds:
            message.action === 'seekBack'
              ? -settings.seekSeconds
              : settings.seekSeconds,
        })
      })

      return false
    }

    if (message.type === 'rebobinate:media') {
      const tabId = sender.tab?.id

      if (typeof tabId === 'number' && typeof sender.frameId === 'number') {
        if (setFrameMedia(tabId, sender.frameId, message.hasVideo)) {
          broadcast(tabId, {
            type: 'rebobinate:tab-media',
            hasVideo: tabHasVideo(tabId),
          })
        }
      }

      return false
    }

    if (message.type === 'rebobinate:watch-time') {
      recordWatchTime(sender, message.samples)

      return false
    }

    if (message.type === 'rebobinate:clear-stats') {
      dropPendingStats()
      enqueueStatsUpdate(done => {
        writeStats(normalizeStats(undefined), done)
      })

      return false
    }

    if (message.type === 'rebobinate:forget-domain') {
      forget(message.domain)

      // The popup follows the stored map, so the write itself is the answer.
      return false
    }

    if (message.type === 'rebobinate:set-domain-speed') {
      cancelPendingWrite(message.domain)

      // Picking a speed for a site from the list is the explicit form of
      // "remember this site", so it lifts a never marker first. Browsing
      // stays bound by the marker: `rememberDomain` refuses to write under it.
      // One update rather than two messages, since each update reads the map
      // before writing it back and two in flight would undo each other.
      updateDomains(store => {
        const now = Date.now()
        const lifted = setDomainNever(store, message.domain, false, now)

        return rememberDomain(lifted, message.domain, message.speed, now)
      })
      applyToTabOnDomain(sender, message.domain, message.speed)

      return false
    }

    if (message.type === 'rebobinate:set-domain-never') {
      cancelPendingWrite(message.domain)
      updateDomains(store =>
        setDomainNever(store, message.domain, message.never, Date.now()),
      )

      // The tab keeps the speed it is playing at. Switching a site off says
      // what happens on the next visit; it is not a reset of what is on screen.
      return false
    }

    if (message.type === 'rebobinate:set-domain-off') {
      cancelPendingWrite(message.domain)
      updateDomains(
        store => setDomainOff(store, message.domain, message.off, Date.now()),
        error => {
          if (!error) {
            settleTabsOnDomain(message.domain, message.off)
          }
        },
      )

      // The frames on the site follow the stored map themselves, so the write
      // is what reaches them.
      return false
    }

    if (message.type === 'rebobinate:import-domains') {
      // Every pending write, not just this domain's: a restore replaces the
      // whole map, so any debounced entry would otherwise re-appear in it a
      // second later.
      cancelAllPendingWrites()

      // Nothing is applied to the tab in front of the user. A restored map is a
      // statement about the next visit to each site, and re-speeding whatever
      // happens to be playing is not what "restore my settings" asks for. The
      // answer is whether the write landed, which the popup reports.
      updateDomains(
        () => message.store,
        error => {
          sendResponse({ error })
        },
      )

      return true
    }

    if (message.type === 'rebobinate:query') {
      withTargetTab(sender, tab => {
        // A top-frame load means a new page: speed and frame bookkeeping both
        // start over, and the speed comes back from what this domain is
        // remembered at.
        if (sender.frameId === 0) {
          tabSpeeds.delete(tab.id)
          tabsOff.delete(tab.id)
          tabFramesWithVideo.delete(tab.id)

          // A sub-frame may have loaded and reported before the top frame did,
          // in which case that report was just discarded. Telling every frame
          // the tab has no video makes the ones that do say so again.
          broadcast(tab.id, { type: 'rebobinate:tab-media', hasVideo: false })

          resolveStartSpeed(tab, state => {
            if (!state.siteOff) {
              tabSpeeds.set(tab.id, state.speed)
            }

            showToolbarStart(tab.id, state)
            sendResponse({
              speed: state.speed,
              hasVideo: tabHasVideo(tab.id),
              domain: state.domain,
              siteOff: state.siteOff,
            })
          })

          return
        }

        // A sub-frame resolves from the tab's own domain whatever is known
        // about the tab: that is what tells it whether the site is switched
        // off. One that loaded before the top frame asked also gets the speed
        // the top frame is about to, instead of a second of 1.0 before the
        // broadcast corrects it.
        resolveStartSpeed(tab, state => {
          const known = tabSpeeds.get(tab.id)

          if (known === undefined) {
            showToolbarStart(tab.id, state)
          }

          sendResponse({
            speed: state.siteOff ? state.speed : (known ?? state.speed),
            hasVideo: tabHasVideo(tab.id),
            domain: state.domain,
            siteOff: state.siteOff,
          })
        })
      })

      return true
    }

    if (message.type === 'rebobinate:popup-state') {
      withTargetTab(sender, tab => {
        sendResponse({
          speed: tabSpeeds.get(tab.id) ?? 1,
          hasVideo: tabHasVideo(tab.id),
          domain: domainKeyFromUrl(tab.url),
        })
      })

      return true
    }

    withTargetTab(sender, tab => {
      readSettings(settings => {
        const known = tabSpeeds.get(tab.id)
        const current =
          known ??
          (message.type === 'rebobinate:intent' ? message.currentSpeed : 1)

        // The master switch, read at the one funnel the keyboard and the popup
        // both come through. Gating the popup's buttons instead would leave the
        // hole open to whatever calls this next: with the switch off an intent
        // resolves to the speed the page is already at and stops there — no
        // write to the map, no broadcast, nothing remembered for the domain.
        if (!settings.enabled) {
          sendResponse({ speed: current })
          return
        }

        readSiteOff(tab, siteOff => {
          // The same refusal for a site the extension is switched off on.
          if (siteOff) {
            sendResponse({ speed: 1 })
            return
          }

          applyIntent(tab, message, settings, current, sendResponse)
        })
      })
    })

    return true
  },
)

chrome.tabs.onRemoved.addListener(tabId => {
  tabSpeeds.delete(tabId)
  tabsOff.delete(tabId)
  tabFramesWithVideo.delete(tabId)

  // Nothing to undo on the icon: the browser drops a tab's action state with
  // the tab itself.
})

/**
 * A tab starting a navigation is showing a number for the page it is leaving,
 * and the next page may be one the content script never runs on — a
 * `chrome://` page, the Web Store, the PDF viewer — in which case nothing
 * would ever correct it. Putting the default back is both the honest answer
 * for those and the right first frame for a page that is about to report in.
 *
 * `status` is delivered whatever the host access, so this survives "on click".
 */
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status !== 'loading') {
    return
  }

  // Only the icon is put back. The tab's speed is the `rebobinate:query` from
  // the new top frame's business, and clearing it here would race that.
  readSettings(settings => {
    showToolbarSpeed(
      settings,
      tabId,
      clampToSettings(settings.defaultSpeed, settings),
    )
  })
})

/**
 * What `enabled` was when the settings were last seen, so the subscription
 * below can tell the master switch being thrown from any other edit.
 */
let wasEnabled = true

/**
 * Throwing the master switch off forgets every tab's speed rather than parking
 * it.
 *
 * Parking is what left the panel reading 1.5× over a video the content script
 * had already put back to 1.0×, and what made the first keystroke after the
 * switch went back on step from the parked number instead of from the video.
 * The map is safe to lose for the reason given where it is declared, so the
 * next intent resumes from what the frame reports — 1.0× — and the next visit
 * to the site resolves fresh from per-site memory.
 */
const onSettingsSeen = (settings: Settings) => {
  if (wasEnabled && !settings.enabled) {
    tabSpeeds.clear()
    cancelAllPendingWrites()
  }

  if (!settings.enabled || !settings.rememberStats) {
    dropPendingStats()
  }

  wasEnabled = settings.enabled
  refreshToolbarBadge(settings)
}

initToolbarBadge()
startSettingsSync()
readSettings(settings => {
  wasEnabled = settings.enabled
  refreshToolbarBadge(settings)
})
onSettingsChange(onSettingsSeen)
