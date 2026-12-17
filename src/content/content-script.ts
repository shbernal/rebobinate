import { isDomainOff, onDomainsChange } from '@/shared/domains'
import type { RuntimeMessage, SpeedResponse } from '@/shared/messages'
import { isRuntimeMessage } from '@/shared/messages'
import type { Action } from '@/shared/keys'
import { isSeekAction } from '@/shared/keys'
import type { BadgeSettings, Settings } from '@/shared/settings'
import {
  DEFAULT_SETTINGS,
  onSettingsChange,
  readSettings,
} from '@/shared/settings'
import { speedsEqual } from '@/shared/speed'
import { createBadge } from './badge'
import { isControllableDocument } from './document'
import { createEnforcer } from './enforcer'
import { createKeyHandler } from './keys'
import { createMediaRegistry } from './media'
import { formatSeekLabel, seekVideo } from './seek'
import { createWatchTimeRecorder } from './watch-time'

if (isControllableDocument(document)) {
  let settings: Settings = DEFAULT_SETTINGS

  /**
   * Whether the extension is switched off on the site this tab is showing.
   * Only the service worker can say which site that is — a frame inside an
   * embed does not know its top frame's address — so this is `false` until
   * the start-up query answers, and then follows the stored map.
   */
  let siteOff = false

  /**
   * Both switches: the master one, and the one for this site. With either off
   * the frame leaves the page alone — no rate is enforced, the shortcuts go to
   * the page, no badge, no watch time.
   */
  const active = () => settings.enabled && !siteOff

  const enforcer = createEnforcer({ videos: () => registry.videos() })

  const registry = createMediaRegistry({
    document,
    onAdd: video => {
      // A newly discovered video starts at the frame's current speed, which is
      // what makes the setting survive a site swapping its player element.
      if (active()) {
        enforcer.apply(video)
      }

      reportMedia()
      announceSpeed()
    },
    onMediaEvent: (video, eventName) => {
      reportMedia()

      // Switched off, the rate is the site's and the user's through the
      // site's own controls; holding it at 1.0 would be a speed the extension
      // is still imposing.
      if (!active()) {
        return
      }

      if (eventName === 'ratechange') {
        enforcer.reconcile(video)

        // The moment the site wins is news, so it is flashed even when the
        // badge has faded out.
        if (syncOverridden()) {
          badge.flash(enforcer.getSpeed(), badgeSettings(), overridden)
          return
        }

        // A site that won the fight keeps firing `ratechange`, and each render
        // reads every video's layout. Nothing changed that the badge shows.
        if (!enforcer.isSuppressed(video)) {
          badge.render(enforcer.getSpeed(), badgeSettings(), overridden)
        }

        return
      }

      enforcer.apply(video)

      if (syncOverridden()) {
        badge.render(enforcer.getSpeed(), badgeSettings(), overridden)
      }
    },
  })

  const badge = createBadge({
    document,
    anchor: () => registry.primary(),
  })

  /**
   * The badge block's own switch, with the master one folded in.
   *
   * `shouldShow` only ever consulted `badge.enabled`, so a speed arriving while
   * the extension was switched off still drew the marker — a promise about a
   * video nothing is speeding up. Reported off rather than short-circuited at
   * each call site, because `render` and `flash` already do the right thing
   * with a disabled block: they take whatever is on screen down.
   */
  const badgeSettings = (): BadgeSettings =>
    active() ? settings.badge : { ...settings.badge, enabled: false }

  /**
   * Whether the site is holding the video the badge sits on at a rate of its
   * own, the enforcer having backed off it. The badge says so rather than go on
   * claiming the speed the user chose.
   */
  let overridden = false

  /** Re-reads `overridden`, and returns whether it changed. */
  function syncOverridden() {
    const primary = registry.primary()
    const next = primary !== null && enforcer.isSuppressed(primary)

    if (next === overridden) {
      return false
    }

    overridden = next
    return true
  }

  // Whether any frame of the tab holds a video. On a page whose player sits in
  // an iframe, the focused frame has none of its own, but the keystroke is
  // still meant for us.
  let tabHasVideo = false
  let reportedHasVideo = false

  /**
   * A speed the user did not just ask for still owes them an explanation. A
   * speed remembered for the site is applied at `document_start`, before there
   * is a video for the badge to sit on, so the announcement waits for the first
   * one to appear. Once per frame: a feed that recycles its player would
   * otherwise flash on every item.
   */
  let announced = false

  function announceSpeed() {
    if (announced || speedsEqual(enforcer.getSpeed(), 1)) {
      return
    }

    announced = true
    badge.flash(enforcer.getSpeed(), badgeSettings(), overridden)
  }

  const keyHandler = createKeyHandler({
    target: window,
    bindings: () => settings.keys,
    // Checked before the handler takes the key from the page, so an orphaned
    // script hands it back rather than swallowing it.
    canHandle: () =>
      alive() && active() && (registry.videos().length > 0 || tabHasVideo),
    onAction: action => sendIntent(action),
  })

  const watchTime = createWatchTimeRecorder({
    document,
    // The master switch stops the recording as well: an extension switched
    // off keeps no record of anything.
    isRecording: () => alive() && active() && settings.rememberStats,
    onFlush: samples => {
      send({ type: 'rebobinate:watch-time', samples }, () => {
        void chrome.runtime.lastError
      })
    },
  })

  let stopSettingsWatch = () => {}
  let stopDomainsWatch = () => {}
  let tornDown = false

  /**
   * An extension update, reload or disable leaves this script running in the
   * open tab with its `chrome.runtime` gone: every listener it installed still
   * fires, and every message it sends throws. `runtime.id` is what goes
   * `undefined` when that happens. The first caller to see it removes
   * everything the script put on the page.
   */
  function alive() {
    if (tornDown) {
      return false
    }

    if (chrome.runtime?.id !== undefined) {
      return true
    }

    teardown()
    return false
  }

  function teardown() {
    tornDown = true
    keyHandler.stop()
    registry.stop()
    watchTime.stop()
    badge.destroy()

    try {
      stopSettingsWatch()
      stopDomainsWatch()
    } catch {
      // The storage API is as gone as the runtime; nothing left to detach.
    }
  }

  /** Sends to the service worker, or tears down if the context died mid-way. */
  function send(message: RuntimeMessage, onResponse: () => void) {
    if (!alive()) {
      return
    }

    try {
      chrome.runtime.sendMessage(message, onResponse)
    } catch {
      teardown()
    }
  }

  function reportMedia() {
    const hasVideo = registry.videos().length > 0

    if (hasVideo === reportedHasVideo) {
      return
    }

    reportedHasVideo = hasVideo
    tabHasVideo = tabHasVideo || hasVideo

    send({ type: 'rebobinate:media', hasVideo }, () => {
      void chrome.runtime.lastError
    })
  }

  function sendIntent(action: Action) {
    send(
      isSeekAction(action)
        ? { type: 'rebobinate:seek-intent', action }
        : {
            type: 'rebobinate:intent',
            action,
            currentSpeed: enforcer.getSpeed(),
          },
      () => {
        // The outcome arrives as a broadcast to every frame of the tab,
        // so there is nothing to do with the direct response. Reading
        // `lastError` keeps Chrome from logging an unchecked-error warning when
        // the service worker is still starting.
        void chrome.runtime.lastError
      },
    )
  }

  const applySpeed = (speed: number) => {
    if (speedsEqual(speed, enforcer.getSpeed())) {
      // Still flash: the user pressed a key and deserves feedback even when the
      // speed is already at the limit.
      badge.flash(speed, badgeSettings(), overridden)
      return
    }

    // Setting a speed re-arms every video, so the site has not won this one.
    enforcer.setSpeed(speed)
    syncOverridden()
    badge.flash(speed, badgeSettings(), overridden)
  }

  chrome.runtime.onMessage.addListener(message => {
    if (!isRuntimeMessage(message)) {
      return
    }

    if (message.type === 'rebobinate:tab-media') {
      tabHasVideo = message.hasVideo

      // The tab-level answer contradicts what this frame is holding, which
      // means our report was lost or discarded. Say it again.
      if (!message.hasVideo && registry.videos().length > 0) {
        reportedHasVideo = false
        reportMedia()
      }

      return
    }

    if (message.type === 'rebobinate:state') {
      applySpeed(message.speed)
      return
    }

    if (message.type === 'rebobinate:seek') {
      const video = registry.primary()

      if (video && seekVideo(video, message.seconds)) {
        badge.flashText(formatSeekLabel(message.seconds), badgeSettings())
      }
    }
  })

  readSettings(initial => {
    settings = initial
    badge.render(enforcer.getSpeed(), badgeSettings(), overridden)
  })

  /**
   * Applies a change to either switch. Going off puts the videos back to
   * normal speed once, then leaves them to the page.
   */
  function update(change: () => void) {
    const wasActive = active()

    change()

    if (wasActive && !active()) {
      enforcer.setSpeed(1)
      syncOverridden()
    }

    badge.render(enforcer.getSpeed(), badgeSettings(), overridden)
  }

  /** Follows this site's entry in the map, once the site is known. */
  function watchSite(domain: string) {
    stopDomainsWatch = onDomainsChange(store => {
      if (alive()) {
        update(() => {
          siteOff = isDomainOff(store, domain)
        })
      }
    })
  }

  stopSettingsWatch = onSettingsChange(next => {
    update(() => {
      settings = next
    })
  })

  registry.start()
  keyHandler.start()
  watchTime.start()
  reportMedia()

  // Pick up a speed that was set before this frame existed — an iframe added
  // after the user already changed the speed, for instance.
  chrome.runtime.sendMessage(
    { type: 'rebobinate:query' } satisfies RuntimeMessage,
    (response?: SpeedResponse) => {
      void chrome.runtime.lastError

      if (response?.hasVideo) {
        tabHasVideo = true
      }

      if (typeof response?.domain === 'string' && !tornDown) {
        watchSite(response.domain)
      }

      if (response?.siteOff) {
        siteOff = true
        badge.render(enforcer.getSpeed(), badgeSettings(), overridden)
        return
      }

      if (typeof response?.speed === 'number') {
        enforcer.setSpeed(response.speed)
        syncOverridden()
        badge.render(response.speed, badgeSettings(), overridden)
        announceSpeed()
      }
    },
  )
}
