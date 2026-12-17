# Code Overview

Three runtime surfaces — the content script (in every frame), the service
worker, and the popup — plus the shared contracts in `src/shared/`.

## Who owns the speed

The service worker does, per tab.

A keystroke only reaches the frame that has focus, and the popup is not a frame
at all. Both send an _intent_ (`increase`, `decrease`, `reset`) to the service
worker, which resolves it against the current tab speed and the user's step, and
broadcasts the result to **every frame of the tab**. That broadcast is what makes
the controls work on a page whose player lives in an iframe.

The map is in memory on purpose. If the service worker is evicted, the next
intent carries the sending frame's own speed (`currentSpeed`), so the tab
resumes from the truth on the page instead of snapping back to 1.0.

A `rebobinate:query` from the top frame (`frameId === 0`) means a new page: the
tab's speed and frame bookkeeping are cleared, and the speed is resolved again
from what the tab's domain is remembered at. Sub-frames use the same query to
inherit a speed that was set before they existed; one that asks before the top
frame has (which happens) resolves from the tab's domain too, rather than
sitting at 1.0 until the broadcast corrects it.

## Seeking

`seekBack` and `seekForward` reach the video the same way a speed intent does,
because the keystroke lands in the focused frame and the player may be in
another. The frame sends `rebobinate:seek-intent`; the service worker reads
`seekSeconds`, checks the master switch, and broadcasts `rebobinate:seek` with
signed seconds to every frame. Nothing is stored: a position is not tab-wide
state, so there is no map and nothing to resume from after eviction.

Each frame seeks its own primary video (`src/content/seek.ts`), clamped to
`[0, duration]`, and leaves alone a live stream (`duration === Infinity`) or a
video with no metadata yet. The defaults are `z` / `x`, bound by character only. Brackets were the obvious
pick and are wrong off a US layout: on Spanish or German they need AltGr, and
their physical keys (`BracketLeft`, `BracketRight`) type a dead accent and `+`,
so a position binding would seek on the accent and lose Forward to Faster.

A frame that seeked flashes `−10s` / `+10s` through
`badge.flashText`, which shows at 1.0× too and, on a badge set never to hide,
goes back to the speed a second later.

## An orphaned content script

An extension update, reload or disable does not reload open tabs. The content
script keeps running with its `chrome.runtime` invalidated: its listeners still
fire and every `sendMessage` throws. Since the key handler takes a bound key from
the page before sending the intent, an orphan would swallow `0`, `+` and `-`,
YouTube's own `0` included, until the tab is reloaded.

`alive()` in `src/content/content-script.ts` checks `chrome.runtime.id`, which
goes `undefined` once the context is gone. `canHandle` asks it first, so the key
goes back to the page. The first caller to see it dead also tears down every
listener, observer and the badge. A send that throws anyway tears down the same
way instead of escaping an event handler.

## The master switch

`settings.enabled` is the one control in the panel that is not about a
preference — it is about the extension — and it is enforced in the service
worker, at the points where a speed is decided, rather than in the surfaces that
ask for one.

Everything that would put a speed on a video is gated there:

- the intent/set handler answers with the speed the frame is already at and
  stops — no `tabSpeeds` write, no broadcast, no `remember()`;
- `resolveStartSpeed` answers `1` without consulting the domain map, so a
  remembered site loads at normal speed;
- `applyToTabOnDomain` writes the edited row and does not push it to the tab.

Gating the popup's buttons instead would only hide the bypass: the popup is one
caller of the same funnel, and so is whatever is added next.

Throwing the switch **forgets** every tab's speed and cancels every pending
per-domain write, rather than parking them. The content script puts its own
videos back to 1.0 on the same transition, so a parked number is a map
describing a speed nothing is holding — and the popup read that number straight
back off it. Losing it is free for the reason the map is in memory at all:
frames report their own speed with every intent, so the first press after the
switch goes back on steps from where the video actually is. Re-enabling
therefore leaves the video at 1.0 and the next page load resolves fresh from
per-site memory; the map itself is never touched, so the Sites tab keeps
listing what it listed.

The on-video badge takes the master switch through `badgeSettings()` in the
content script, which reports `badge.enabled` as false while the extension is
off. `shouldShow` only ever consulted the badge block's own switch, so without
this a speed arriving while the extension was off still flashed a marker.

In the popup the switch is presented rather than enforced. One `.rule` line
under the header — above the tab strip, so it is on screen whichever tab is
open — says the extension is off and that everything below it is kept. The Speed
tab collapses: its steppers, Reset and chips are `disabled`, and the readout
prints a dash rather than a number nothing is holding. Its per-site receipt
stays, because what is remembered for the site is still true. The **Sites and
Settings tabs stay fully live and undimmed**: pausing the extension is very
often the step before changing the setting that made you pause it, and dimming
is the grammar of unpressable. The header line is what tells those tabs they are
dormant.

## Switched off on one site

The master switch has a per-site counterpart: an `off` entry in the domain map,
set from the **On _site_** switch on the Speed tab or the `Off on this site`
option of a Sites row. On such a site the content script behaves as if the
master switch were off — no rate is enforced, the shortcuts reach the page, no
badge, no watch time — and the service worker refuses intents for the tab,
drops watch time filed under the domain, and leaves the toolbar icon blank with
an _"off on this site"_ tooltip. The two switches meet in `active()` in the
content script, the one predicate every gate reads.

Off means the page's own rate, not 1.0. With either switch off the content
script stops answering media events at all, so a site's own speed menu works;
the transition from on to off puts the videos back to 1.0 once, and from then
on the rate is the page's.

**Only the service worker knows the site.** A frame inside an embed cannot read
its top frame's address, so the start-up `rebobinate:query` answer carries the
tab's `domain` and `siteOff`, and from then on each frame follows that domain's
entry through `onDomainsChange` — switching a site off reaches every open frame
on it through storage, with no broadcast. Until the answer arrives a frame
counts as on; the service worker's own refusal covers that window.

**It is not a memory.** The entry lives in the domain map because it is keyed
by domain, but it is read whether or not `rememberPerDomain` is on, and turning
memory off does not undo it. An `off` entry is always written with
`never: true` too, so every guard that keeps a marker from being re-remembered
or forgotten by browsing covers it, the LRU cap counts it with the markers, and
a version that predates the field reads it as a plain marker. Switching back on
removes the entry; picking a speed for the site lifts it the way it lifts a
marker. The Sites list is hidden while per-site memory is off, which is why the
switch also sits on the Speed tab.

## Per-site speed memory

The speed chosen on a site is written down and applied on the next visit. The
service worker owns it, for the same reason it owns the tab speed: the domain a
page counts as is a property of the tab, not of the frame the keystroke reached.

**The key is the registrable domain**, resolved by `src/shared/domain.ts`, so
`www.youtube.com` and `m.youtube.com` share one setting. Getting that exactly
right needs the public suffix list, which an extension can only have by bundling
it — tens of kilobytes in every build plus a refresh at every release. That is
not worth it here: when the guess is wrong two sites share a speed, and one
keypress fixes it. So the rule is "the last two labels", with a third kept when
the last two are a known multi-part suffix. That table is the part that earns
its keep — without it `bbc.co.uk` keys as `co.uk` and every UK site shares one
speed, which is the one failure anybody would notice. The table does not cover
hosting suffixes, so `alice.github.io` and `bob.github.io` share a key. The key
format is part of what installed copies store, so changing the rule later means
re-keying the map, not resetting it. IP literals and
single-label hosts are kept whole; `chrome://`, `about:`, `file://` and `data:`
pages get no key at all and are never written down.

**The domain is the top frame's.** A YouTube embed on a blog follows the blog's
setting, not YouTube's, because the site a page belongs to is the one in the
address bar. It also means one setting covers a site and everything it embeds.

**Writes are debounced by a second, per domain.** Ramping from 1.0 to 2.0 in
twenty keypresses is one write, not twenty. A pending timer dies with the
service worker, but eviction takes thirty seconds of idle, so a second is well
inside the margin.

**Writes to the map run one at a time.** Each is a read of the whole map and a
write of it back, so two overlapping ones would read the same map and the
second would drop the first: a popup edit landing while a debounced write
fires, or two quick edits in the Sites tab. `updateDomains` in the service
worker queues them, and a restore goes through the same queue.

**`reset` forgets rather than records.** `0` returns to `defaultSpeed` and drops
the entry: it is the "make this site normal again" gesture, and a map full of
entries that only repeat the default would spend the eviction budget on nothing.

**Private windows leave no trace.** The check is `sender.tab.incognito` rather
than `chrome.extension.inIncognitoContext`, which answers for the caller's own
context and is not what a shared background page needs to know.

`rememberPerDomain` turns the whole thing off: no per-domain state is read or
written, and every tab starts at `defaultSpeed`. At its default of `1.0` that is
exactly the behaviour of the first releases.

**A site can also be switched off on its own.** An entry in the map is either a
remembered speed or a `never` marker, and a marker means the site is left out
entirely: its speed is not applied on load and a keystroke on it writes nothing.
That guard lives in `rememberDomain` rather than at its call sites, so every
writer gets it. `forgetDomain` leaves a marker standing, because `0` on such a
site means "back to normal here", not "start watching me again", and the LRU cap
counts the two kinds of entry separately — a profile with 500 remembered speeds
must not quietly evict an opt-out and start remembering the site again.

The Speed tab says when it is writing one of these, and gives the user something
to do about it. `App.tsx` hands `SpeedPane` the resolved domain, whether it is
being remembered — memory on, a domain to hang it on, no marker on this one —
and the speed stored against that domain, or null while none is. The row under
the presets appears when the first three hold, and the fourth picks its tense:
_"Speeds set here are kept for X"_ with nothing stored, _"1.25× remembered for
X"_ once there is. The receipt names the stored speed rather than only the site,
which is also what makes the write's one-second debounce legible without a
spinner: for that second the number in the receipt trails the readout above it,
and that is the honest reading of what is in the map. The split exists
because per-site memory ships on: a receipt issued on a site nothing has ever
been written for is the extension's only claim about where a user's speed goes,
made false on every fresh install. The promise states the rule rather than
describing a state, for the same reason — the Sites tab says _"No sites are
remembered yet"_ at that moment, and both have to be true at once.

**Neither tense is only a sentence.** Stepping the speed writes a rule that
applies on every later visit and this is the only screen that says so as it
happens, so each half of the row carries the control its words imply: the
receipt is followed by a **Forget** button sending the same
`rebobinate:forget-domain` the Sites row's ✕ sends, and the promise is itself a
button that switches to the Sites tab, where the rule can be set for this site
and every other one. Undoing the write where it was announced is one click, and
a control appearing is also a louder change of state than a verb changing —
which is what the tense switch alone amounted to. The Sites tab's own
empty state splits on the same question: _"No other site is remembered yet."_
only while this tab's site really is remembered — a `never` marker is a stored
entry and the opposite of a memory, so it takes the _"No sites are remembered
yet."_ branch. For the same reason the list below is headed **Other sites (n)**:
it lists every site with a stored decision, including the ones switched off,
because the list is how an exclusion is undone, and counting those as
remembered was a claim about them that the rows themselves contradict. Under a
filter it says both numbers — **Other sites (3 of 12)** — because the stored
count was the only number on that pane a filter could stand at odds with the
rows beneath it.

The marker only ever appears from the Sites tab, which is also where a
remembered speed can be edited or dropped for any site rather than only the one
in front of the user. **A row is one control.** The select carries every state
the row can be in — `Off on this site`, `Never remember`, `Use default (N×)` with the user's own
default in it, or a speed — and the ✕ beside it is the one-click version of
that select's `Use default`, because it calls the same `clear`. Picking a speed
on a marker's row starts remembering the site at it: `rebobinate:set-domain-speed`
is the one writer that lifts the marker, in the same read-modify-write as the
speed, so it cannot be refused by the guard and leave the row showing a speed
nothing stored. It is named for
what it drops (_"Stop remembering X"_, or _"Start remembering X again"_ on a
marker, which is the opposite write) rather than for the speed the site lands
on: in the list what the user sees the click do is a row leave, and "back to the
default speed" named an effect that disappearance does not carry. It was three
controls once,
and two of them did the same thing: a blank option that meant "no entry", a
`Never` switch, and a ✕ that was disabled
on exactly the rows a marker made unreachable. The select is offered even with
nothing remembered yet, because deciding what a site should start at is what the
tab is for, and requiring a video to be stepped somewhere else first made that
the one thing it could not do.

**The list holds still while it is open.** The store's order is most recently
touched first, which is right for arriving and right for the 500-entry cap and
wrong as a live re-sort: setting a speed writes the entry, so the row travelled
to the top out from under the pointer that had just set it, off the top of a
scrolled pane. `SitesPane` keeps the keys in display order in state and merges
each store's sort into it — a placed key keeps its place, a new key goes on the
front, a key no longer stored falls out. The merge is stored during render
(React's pattern for state derived from the previous render), because an effect
would paint one frame in the store's order first, and it is memoized on the
store rather than the filter. Leaving the tab unmounts the
pane, so the next visit sorts afresh; that is the whole of the reset. The
`MAX_ROWS` slice and the filter both run on the merged order, so the visible
rows are still the recently-used ones.

That frozen order is what makes an in-place undo possible, so the ✕ has one. The
cleared entry is held in a single slot and its key keeps its place in the list,
where a quiet line naming the site and an **Undo** stands until the next row is
dropped, the filter is retyped, or the tab is left. There is no timer: a popup
closes the moment anything outside it is clicked, so a timed window is a promise
the panel cannot keep. The heading counts what is stored, so it has already
counted the entry out — the write really happened, and Undo re-sends the write
that makes it again rather than reaching for a restore path of its own.

Clearing a row takes two different messages, which is the one trap in that row.
`forgetDomain` leaves a marker standing on purpose, so `rebobinate:forget-domain`
would be a no-op on a switched-off site; the popup sends
`rebobinate:set-domain-never` with `never: false` for those, which removes the
entry outright. Both paths end with no entry, and both the ✕ and the
`Use default` option go through the same `clear` in `SitesPane.tsx` so they
cannot drift apart. Those edits go through the service worker
(`rebobinate:set-domain-speed`, `rebobinate:set-domain-never`, `rebobinate:set-domain-off`,
`rebobinate:forget-domain`) for the same reason: a speed change on that domain
may still be sitting in the debounce, and only the worker can cancel it. A speed
set for the domain the active tab is on is applied to that tab as well —
editing the row for the site being watched and seeing nothing happen would read
as broken.

## Watch time

Time watched is recorded per local day, site and speed, on the device only,
and shown in the popup's Stats tab and on the stats page.

**The shape is the privacy answer.** `rebobinate:stats`, in
`src/shared/stats.ts`, holds `days[YYYY-MM-DD][domain][speedBucket] = seconds`
and nothing else: no event log, no URLs, no time of day. Speeds are bucketed to
the nearest 0.25×. The day is the user's local date. Every read goes through
`normalizeStats`, which drops a malformed day, site or bucket on its own and
keeps the rest, and the store carries its own `schemaVersion` (`1`). Stats are
not in the backup envelope: they are bulky and rebuild themselves from use, and
leaving them out keeps `BACKUP_VERSION` unchanged.

**Frames count, the service worker writes.** `src/content/watch-time.ts` runs
on `timeupdate` alone, with no timer: each tick adds the wall-clock time since
the previous one, at the video's actual `playbackRate`, so a speed the site has
overridden counts at the site's rate. The clock is per frame, so two videos
playing at once count the time once. Nothing is counted while the document is
hidden, for a muted video with no box (a background preview or ad slot), across
a pause, seek or a gap over two seconds, or while the master switch or
`rememberStats` is off. A tick is filed under the day it lands on, so playback
across midnight starts the new day at the first tick after it.

A frame hands its totals over in `rebobinate:watch-time` every 30 seconds of
playback, when the document is hidden, and on `pagehide`. The service worker
files them under the tab's top-frame domain, with the same resolver and the
same exclusions as site memory: private windows and pages with no domain record
nothing. Reports are coalesced for a second, then merged and written through a
serial queue (the same one domain updates use), so tabs cannot overwrite each
other's time. Each write prunes days older than `statsRetentionDays` (90, 365,
or `0` for forever, default 365), counting today as one of them. With
`rememberStats` off, the store is neither read nor written, and a batch still
waiting is dropped.

## Whether a keystroke is ours

`src/content/keys.ts` listens on `window` in the **capture** phase and, when it
handles a key, calls both `preventDefault()` and `stopPropagation()` — otherwise
YouTube's own `0`-seeks-to-start binding fires as well.

It declines the keystroke when:

- a modifier is held (`Ctrl`/`Cmd`/`Alt` belong to the browser or the page);
- an IME composition is in progress;
- anything in `event.composedPath()` is editable — the composed path, not
  `event.target`, because a search box inside a web component is retargeted to
  its host and would otherwise slip through;
- **no frame in the tab has a video.** Not "this frame": a page whose only
  player is an embed has no video in the focused frame, and requiring a local
  one is exactly how a speed extension ends up feeling broken on embeds. Each
  frame reports its media presence (`rebobinate:media`); the service worker
  tracks which frames of the tab have one and broadcasts the tab-level answer
  (`rebobinate:tab-media`).

Bindings match on `KeyboardEvent.key` _or_ `KeyboardEvent.code`, because `+`
needs Shift on many layouts while the numpad keys are only reliably identified
by code.

## Finding the videos

`src/content/media.ts` uses three discovery paths, because none is sufficient
alone:

1. an initial sweep at `document_start` (plus one at `DOMContentLoaded`);
2. a `MutationObserver` for players added later — SPA navigation, lazy loading,
   and short-form feeds that recycle their element per item;
3. capture-phase media events (`loadstart`, `play`, `ratechange`, …) on the
   document. Media events do not bubble, but a capture listener still sees them
   on the way down, which catches players the observer missed.

Open shadow roots are traversed explicitly, and each one is observed. The
`attachShadow` patch other speed extensions use is not available here: a content
script runs in an isolated world, so its `Element.prototype` is not the page's.
Closed shadow roots are therefore out of reach — an accepted gap.

The shadow walk visits every element it covers, and busy pages mutate
constantly, so it is batched: every 250 ms, it walks only the subtrees the
mutations since the last batch added. A walk of the whole frame runs at most
every 5 s, and only while the page mutates. It is the backstop for a root
attached to an element already in the page, which no light-DOM mutation
reports. The same walk prunes the observer. A `MutationObserver` holds every
node it observes strongly and has no per-node unobserve, so the walk disconnects
it and re-observes only the roots whose host is still connected. Otherwise a
site recycling a custom-element player would pin every root it ever made.

The registry drops detached elements lazily, so a recycled player does not leave
stale nodes behind.

## Holding the speed

`src/content/enforcer.ts` sets `playbackRate` (and `defaultPlaybackRate`) on
every known video, and re-asserts on `ratechange` whenever the reported rate is
not the desired one. Setting the rate once is why speed extensions lose it on
sites that reset the player.

A site that rewrites the rate in a loop would turn that into a pegged CPU, so
corrections are capped at 12 within a one-second window per video. Past that
the enforcer backs off for that video, and time alone does not re-arm it: only
the user setting a speed, or the video's next media event (`apply` on a new
source or a play), does. While backed off, the content script skips the badge
re-render a `ratechange` would cost, since each one reads every video's
layout.

The badge does not go on claiming a speed the video is not at. When the enforcer
backs off the video the badge sits on, the content script flashes the badge with
the speed struck through, and draws it plain again once a speed is set or a
media event re-arms the video.

## The badge

`src/content/badge.ts` renders a fixed-position host with a shadow root, laid
over the primary video's bounding box and aligned to the configured corner. It
is never inserted into the site's own tree: re-parenting player DOM is what
breaks layouts, and players wipe children they do not own.

The root is closed. With an open one, any page could read the user's speed off
the badge (a behavioural signal, and proof the extension is installed) or write
a speed the user is not at into the extension's only feedback channel. The
module keeps its own references to what it renders. Tests take the root from an
`attachShadow` spy, and e2e reads the label through the DevTools protocol
(`e2e/fixtures/badge.ts`), which pierces closed roots.

Two consequences worth remembering:

- a `position: fixed` element is not painted while another element is
  fullscreen, so the host is moved into `document.fullscreenElement` on
  `fullscreenchange` and back out on exit;
- the position is kept in sync by hand, and one measurement per event is not
  enough to do it.

Everything that can disturb the layout — scroll, resize, `visualViewport`
changes, a `ResizeObserver` on the video, a fullscreen transition, a speed
change — goes through `startBurst`, which measures immediately and then keeps
re-measuring on `requestAnimationFrame` for `REPOSITION_BURST_MS`. The burst is
what makes the badge land where a transition ends rather than where the video
was when the event fired: the page's own handlers run after the extension's, and
a player that slides a panel in reaches its final layout some frames later.

The burst only covers changes something announced. A site that reflows around a
panel it just opened moves the video sideways at an unchanged size, which fires
no resize, no scroll, and no `ResizeObserver` entry — the observer watches the
box's size, and a pure translation does not change it. So while the badge is on
screen it also re-measures every `IDLE_WATCH_MS`, and hands over to a burst when
it finds the video somewhere new. That watch stops as soon as the badge hides,
so a badge that has faded out costs nothing. `/shifting-panel` in
`e2e/fixtures/pages.ts` is that layout, and the e2e test against it waits out
the post-keystroke burst before opening the panel — otherwise the burst alone
would carry it and the test would prove nothing.

The label's opacity transition is dropped when `(prefers-reduced-motion:
reduce)` matches. The query is read each time the label is styled, which is
every time the badge is shown, so changing the system setting takes effect on
the next speed change without a listener the badge would have to tear down. The
popup honours the same preference in `src/popup/App.css`.

The primary video is the one with the largest visible area, with a playing video
scoring double: on a page full of preview players, the one making noise is the
one the user means.

## The speed on the toolbar icon

`src/background/action-badge.ts` owns every `chrome.action` call the extension
makes. The on-video badge answers "what is this video doing"; the action badge
answers "what is this tab at", without opening anything, and it is drawn both
where the icon is pinned and in the puzzle-piece overflow list.

It is two layers, and both are needed for every tab to carry a number:

- the **global** text, set from `defaultSpeed` at every service-worker start, is
  what a tab the extension has never heard from renders — a `chrome://` page,
  the Web Store, the PDF viewer, anywhere the content script cannot run;
- a **per-tab** override sits on top of it, written wherever the service worker
  resolves a speed. Those are the same four places that write `tabSpeeds`, plus
  the sub-frame branch of `rebobinate:query`.

Three things follow from how the browser stores that state:

- A per-tab override **outlives the service worker that wrote it**, while
  `tabSpeeds` does not. That is the right way round: the page is still playing
  at the speed the badge claims, and the next `rebobinate:query` re-asserts it
  anyway. It is also why switching the feature off walks every open tab through
  `chrome.tabs.query` rather than just clearing the global text — otherwise a
  number written by an earlier instance would sit there for the life of the tab.
- A tab that **navigates away is showing the previous page's number**, and the
  next page may be one the content script never runs on, so nothing would ever
  correct it. `chrome.tabs.onUpdated` puts the default back on `status:
  'loading'`. `status` is delivered whatever the host access is, so this still
  works under "Site access: on click". The tab's _speed_ is deliberately not
  touched there — that is the new top frame's `rebobinate:query` to do, and
  clearing it here would race that.
- Nothing has to be undone when a tab closes: the browser drops a tab's action
  state with the tab.

`formatToolbarSpeed` in `src/shared/speed.ts` is a second formatter rather than
a reuse of `formatSpeedLabel` because roughly four characters fit on an icon
before the browser starts squeezing glyphs. It drops the `×` and, from 10×
upwards, the decimals; below that every value the settings allow already fits.
The full `Rebobinate — 1.05×` goes in the tooltip, which is what carries the
speed in the overflow list where the badge is smallest.

The colours are fixed in the module, not taken from `settings.badge`. Those are
chosen to read over a video frame, which is a different problem, and the badge's
opacity and corner have no meaning in browser chrome. White on `#111827` was
picked against the icon: it is a deep indigo square, so an indigo badge painted
over its corner disappears into it.

## Settings

`src/shared/settings.ts` is the single contract between popup, content script,
and service worker. Every read goes through `normalizeSettings`, which clamps
numbers, rejects unknown corners and non-colors, repairs partial objects, and
stamps `schemaVersion`. Storage can hold a half-written object from an
interrupted write or a shape from an older version, so the rest of the code only
ever sees a complete `Settings`.

Schema `2` added `defaultSpeed` and `rememberPerDomain`. It needed no migration
code: both are new keys, so a stored `1` object has them filled from the
defaults like any other missing field and nothing an installed copy holds is
reset. Schema `3` added `toolbarBadge` on the same terms.
Schema `4` added `seekSeconds` and the two seek bindings, on the same terms: an
action missing from a stored `keys` object gets its default bindings. Schema `5`
added `rememberStats` and `statsRetentionDays`, on the same terms.

**Settings follow the user between browsers through `storage.sync`.**
`storage.local` stays the copy every surface reads, writes and listens to, and
`src/background/settings-sync.ts` in the service worker keeps a replica under
the same key in `storage.sync`. A local change is copied to sync a second after
the last one, re-read at that moment, so a drag becomes one write: Chrome
allows about 120 sync writes a minute, and the popup writes on every input
event, so writing sync directly made a slider jump back under the cursor when
the quota refused it. A sync change, which is another browser's edit arriving,
is copied into local when it differs, and every surface hears it there as an
ordinary settings change. At start-up a synced copy wins over local, which is
how a second browser or a reinstall picks up settings made elsewhere; with
nothing synced yet, local seeds sync, so an upgrade changes nothing. The cost of
that rule is a change made in the second before the browser closed, which the
next start reverts to the synced copy. A refused sync write leaves local as it
is and the next change tries again; the callers' own write errors still come
from local, as before. A backup restore writes settings through the same path.
Firefox without an account keeps sync storage on the device. The domain map and
the stats stay local: the map would need chunking under sync's per-item quota,
and watch time belongs to the device it was watched on.

`toolbarBadge` is a flat boolean and deliberately not a field of `badge`: that
object configures the badge drawn over the video down to its corner and
opacity, and none of it means anything on a toolbar icon. Two names that cannot
be confused are worth more than one grouping.

The remembered speeds live under a **second storage key**, in
`src/shared/domains.ts`, rather than inside `Settings`. The two are written by
different owners at very different rates — the popup rewrites the whole settings
object whenever a control moves, while the service worker writes a domain entry
a second after the last keystroke — and in one key those writes clobber each
other: the popup would save a settings object it read before the last speed
change. The same rule applies to both, though. Storage is untrusted input, and
every read of the domain map goes through `normalizeDomains`, which drops
entries that are neither a speed nor a marker, clamps the speeds, and trims the
map to its 500-entry cap by dropping the least recently updated. A map that only
ever grows is a slow leak on a profile that lives for years; a site whose speed
mattered gets visited again and re-remembered on the next keypress.

The domain map carries its own `schemaVersion`, now `3`: `2` added the `never`
marker and `3` the `off` one. Like the settings `1` → `2` step neither needed
migration code: an entry written before a field existed has no such field, so
it normalizes to `false` like any other missing key and keeps the speed it
already held.

Speed arithmetic lives in `src/shared/speed.ts`. Steps land on the multiple of
the step size in the direction of travel, so a site that left the video at 1.07
does not drag that stray 0.02 through every later press.

The step field in the popup — labelled **Speed step**, since the buttons and
keys it moves live on other tabs — and the **Seek seconds** field under it are
typed a character at a time, and their halfway states are not valid settings: going from `0.2` to `0.15` passes
through `''`, `'0'` and `'0.'`. Normalizing each keystroke back into the field
would rewrite it under the cursor and make those targets unreachable, so
`useNumberDraft` in `src/popup/SettingsPane.tsx` holds the raw text while the
field is being edited. A value that is already valid saves as it is typed;
anything else waits for blur, which clamps it (`clampStep`, `clampSeekSeconds`)
or, for an empty field, restores the saved value.

**What is shown is derived, not stored.** `src/shared/stats-summary.ts` turns
the buckets into real time (`real`), the video it covered (`content`, real ×
speed) and time saved (`content − real`). Time saved goes negative below 1×,
and every surface shows it that way rather than flooring it at zero: watching
slowed down costs time.

The popup's **Stats** tab shows the last 7 and last 30 days and opens the stats
page with `tabs.create`. That page, `src/stats/stats-page.html`, is a second
extension page in both builds: daily time saved as columns for the chosen
period, sites ranked by time saved, the retention selector, and Clear all
stats. Both follow the stats store while open. The chart is inline SVG drawn at
the plot's measured width (scaled through a `viewBox`, its axis text shrank to
6px at phone width), one series in `AccentColor` with no legend, a day spent
below 1× drawn down in the muted ink, and a hover tooltip per column. The SVG
is a labelled image; the numbers are in a table under it, which is what a
screen reader reads. Clear asks inline rather than through `confirm()`, and goes
through the service worker as `rebobinate:clear-stats`, so a batch still waiting
to be written cannot land on the emptied store.

The page sets its font size on `body`, not `:root`: Chromium gives extension
pages a stylesheet of its own with `body { font-size: 75% }`.

## The popup

`src/popup/App.tsx` is a shell rather than a screen. It owns the state every
pane reads — settings, the tab's speed, the domain the tab counts as, the domain
map — and renders one of `SpeedPane`, `SitesPane`, `StatsPane` or
`SettingsPane`. `StatsPane` reads the stats store itself: nothing else in the
popup needs it, and it is the one store that can be large. Only the
selected pane is mounted, so nothing off screen holds state or listens for keys.

Two things about it are load-bearing:

- **The first paint does not wait on storage.** Both reads answer on a callback,
  and a popup that gates its first render on them flashes an empty box every
  time it is opened. The defaults render immediately and the stored values
  arrive underneath. What is not yet known is not guessed at, though. A
  settings read answering after a save or a change event is dropped, or it
  would revert the control just moved. The tab's domain stays `undefined`
  until the service worker answers. A lost reply is asked once more, then left
  unknown, so neither pane calls the page one no speed can be remembered for
  over a transport failure. The Speed pane promises nothing for a site until
  the domain map is read, since before then a switched-off site looks
  unmarked. `deferReads()`/`flushReads()` on the Chrome mock hold callbacks
  back so tests can reach these orderings.
- **The tab strip follows the ARIA tab pattern**, including the part that is
  easy to skip: only the selected tab is in the focus order, the arrow keys
  move between them and Home/End jump to the ends. Without that a keyboard user tabs through every tab to
  reach the pane. Only the selected pane is mounted, so only the selected tab
  carries `aria-controls`. The pane itself is in the focus order: it scrolls
  with its scrollbar hidden, and the notes between controls are otherwise out
  of a keyboard's reach. The selected tab is not persisted — the popup opens on
  Speed.

The strip is data-driven (`TABS` in `App.tsx`), which is what makes the Stats
tab the metrics feature will need one entry rather than a rewrite. It is not
there yet because a tab that opens onto a placeholder is worse than one that is
not there.

The pane scrolls rather than the popup window, so the header and the strip stay
put on the long Settings pane. The popup is still fixed at 320px wide.

The pane has a ceiling and no floor, so the window is as tall as whatever is in
it — and a list narrowing under a filter took 250px out of the window on every
keystroke. `App` owns a `paneFloor`, a `min-height` in pixels measured off the
pane itself, and hands the panes an `onHoldHeight` to ask for it. Only the Sites
filter does: it holds the floor while the box is in use and gives it back when
the box is left, so the window settles once rather than per character. A floored
pane that is not overflowing still lands in the flat case the scroll cues below
assume, because both the cover and the shadow are positioned against the same
box.

`src/popup/speeds.ts` holds the handful of speeds the popup offers directly:
`SPEEDS`, behind the Sites pane's selects and the default speed, and
`SPEED_PRESETS`, the chip row under the Speed pane's readout. The chips are a
shortcut past the step grid — at the default 0.1 step, 1.0× to 2.0× is ten
presses — and they send the same `rebobinate:set` a frame does, so
`resolveSpeed` clamps them like anything else. With a non-default step a chip
can land off the grid; `stepSpeed` snaps back on the next press.

The one chip that is not a set is the one whose speed equals `defaultSpeed`:
it sends the reset intent, because that is what the Reset button four pixels
above it sends and both land on the same number. As an ordinary set it wrote an
entry at the default speed while Reset dropped that entry, so two controls
reaching the same speed left opposite stored state with nothing on screen
saying so — and a map full of entries repeating the default is the waste
`remember` exists to avoid.

Three things about the panes follow from that width:

- **`Toggle` names itself only to a screen reader.** `src/popup/Toggle.tsx`
  puts its `label` prop on the checkbox's `aria-label` and renders a bare track,
  so every switch needs a visible caption of its own in the row around it —
  the `Enabled` span in the header, the label column of a `.field`. A switch added without one is a coloured track that
  says nothing.
- **The badge block pins its own header.** `.badge-settings` wraps everything
  the preview previews; `.badge-header` leads that block, holds the On-video
  badge switch and the `.preview` canvas, and is `position: sticky; top: 0` on
  an opaque `Canvas`. The canvas is sized from the sample rather than around
  the largest possible one: `SettingsPane` passes the badge's font size in as
  `--sample-size` and the floor is 44px at the default, keeping roughly the
  same slack over the badge at every size. A pinned block is paid for on every
  visit to the pane, and a flat box tall enough for a 48px badge held about
  110px of a 440px pane in order to show a 14px one, which is what let a
  half-scrolled control be orphaned underneath it. Scoping the containing block to the block is what makes it
  release at the end rather than covering the Backup section below; sticking it
  to the _top_ is what stops it covering Size, Opacity and the colour rows,
  since a top-stuck element only ever paints over what has already scrolled
  past it. The switch travels with the canvas rather than scrolling away,
  because a master switch off screen while its block is being edited leaves no
  way to turn the block off, and half of one under the pane's 18px scroll cue
  reads as a rendering fault. With the badge off, `.preview[hidden]` and
  `.corners[hidden]` collapse the whole block to the switch and one `.note`
  line, _"Size, colours and timing are kept."_ — the only thing left on screen
  that says where the sample, the corner grid, the sliders, the colour rows,
  the dropdown, the second switch and the sentence went. Hiding the corner grid
  costs about 60px more of the scroll shift that the collapse already causes,
  since a shorter tab has less left to scroll and the browser clamps
  `scrollTop`; the note gives about half of that back. A collapse that reads as
  one deliberate event is worth more than a smaller jump with a dead control
  left standing in it. The fieldset keeps `disabled` alongside `hidden`: `hidden` takes
  it out of the layout, `disabled` is what a stylesheet override cannot undo.

  Its opaque `Canvas` has to reach past its own content. `.badge-settings`
  separates its children with `gap: 8px`, a flex gap belongs to no child and so
  paints nothing, and whatever was scrolling underneath showed through an 8px
  band right below the sample — the top of the corner grid, the Size slider's
  filled track, the middle of a sentence, all of which read as a rendering
  fault rather than as a scroll. `padding-bottom: 7px` plus a 1px hairline
  extends the background across the band and `margin-bottom: -8px` gives the
  space back, so nothing moves and the content passing under it stops at an
  edge instead of being cut.

- **Small text comes in two tiers, and the split is load-bearing.** `.note` is
  11px at `opacity: 0.7` and belongs to asides — what the step field moves, "No
  sites are remembered yet.", "n more not shown". `.rule` is 12px at `0.9` and
  takes the sentences that are the only statement of a consequence: the Speed
  pane's receipt and promise, the badge's visibility sentence, and the note
  under Import that counts what a restore would overwrite. Those are the rule
  and not a footnote to it, and painted at the aside's weight they were quieter
  than the field labels beside them, which merely name a control already on
  screen. Keeping them apart is what leaves the quiet tier meaning something.
- **Selected is a fill, focused is an outline.** One outline used to mark the open Export panel, the chosen corner, the matching preset
  chip, the open swatch _and_ `:focus-visible`, so three different meanings were
  one ring and a focused selected control could not show both. Selection is now
  an accent border over `color-mix(in srgb, AccentColor 18%, Canvas)` and the
  outline belongs to the focus ring alone, drawn in `AccentColor`: Chromium
  resolves `Highlight` to the same translucent dark blue in both themes, under
  2:1 against the dark Canvas, where `AccentColor` clears the 3:1 a focus
  indicator needs in both. The colour presets keep their own
  inline background, so on those it is the border that carries it — and the open
  swatch is the one place where a border could not: 44x24 of a user-chosen
  colour with a 1px accent edge was the entire signal that this row's panel was
  the one open, and the fill the rule set never rendered on it, because an
  inline `style` beats a stylesheet. `.swatch.active` is split out of that rule
  block for an offset `outline: 2px solid AccentColor`, a ring no inline
  background can paint over.
- **`.pane` carries a scroll cue at each edge** as a pair of gradients apiece —
  an opaque cover at `background-attachment: local` over a shadow at `scroll` —
  so a fading edge appears only while there is more pane past it, with no
  scroll listener. Each cover turns fully opaque a third of the way in rather
  than at its last pixel: two gradients ramping over the same rows do not
  cancel, and the leftover shadow shows as a grey band on every pane too short
  to scroll. Fractional layout leaves such a pane a pixel of scrollable
  overflow, which is also why each shadow fades back out before its edge
  instead of running into it.

The badge preview shows the styling and says the rest. It renders whenever the
on-video badge is on, which cannot be made to demonstrate `autoHideMs` or
`hideAtNormalSpeed`: a preview that vanishes two seconds after a slider moves is
not a preview, and honouring "show at 1.0×" would blank it for most users at
rest, since it previews the tab's current speed. So `visibilityNote` in
`SettingsPane.tsx` composes both settings into a sentence —
_"Shown for 2 seconds after a speed change, and hidden at 1.0×."_ — which
updates as the controls move.

**It is rendered last in the block**, under both controls it reads. Under the
sample it was the first thing to pass beneath the pinned header, so at any
scroll position that reached "Hide after" and "Show at 1.0×" the sentence
describing what they had just done was off screen — and feedback out of reach
at the moment it is needed cannot be told apart from no feedback at all. Last in
the block, the two settings and their result are on screen together.

That switch is asked as **"Show at 1.0×"** while the stored key stays
`hideAtNormalSpeed`. Every other switch on the pane means "more visible" when it
is on, and the block asked the user to change reading direction halfway down.
The inversion is in the `checked` and `onChange` props only; installed copies
hold the stored key and the content script reads it. "Hide after" is left alone,
because "Show for" would make its `Never` option read backwards.

One cascade trap lives with them: the badge rows, the preview and the corner
fieldset are hidden with the `hidden` attribute, whose UA rule loses to any
author `display`. `.field` and `.preview` set `display: flex` and `.corners`
sets `display: block`, so `App.css` matches the attribute explicitly
(`.field[hidden]`) to put the author rule on the winning side. Anything else in
the block that grows a `display` of its own has to join that selector list.

## Rebinding a key

`src/popup/KeyEditor.tsx` captures a keystroke and writes it into
`settings.keys`, which the content script already follows live.

Which of `key` and `code` to store is decided by `bindingToken` in
`src/shared/keys.ts`. The numpad is stored as its `code` — its `key` is the same
`0` as the digit row's, so binding one would bind both — and everything else as
its `key`, which is the character on the cap the user pressed. Storing
`Semicolon` would bind whatever that physical key types on another layout, which
is not what somebody who pressed `;` asked for.

`captureBinding` decides what a press means, and its rules follow
`resolveAction`: a keystroke the matcher would never accept must not be offered
as a binding. A modifier held alone leaves the capture open, `Escape` cancels,
`Tab` closes the capture and still moves the focus, because it is how a
keyboard user leaves the row, and a
modified keystroke is refused because the content script deliberately hands
those to the browser — binding one would produce a key that silently never
fires. A key already bound to another action is refused too, since the content
script resolves the actions in a fixed order and a duplicate would silently
belong to whichever is checked first.

The defaults hold both forms of the same key (`=` and `Equal`), so the editor
groups the chips by `formatBinding` label and removes a whole group at once. The
last chip of an action cannot be removed: `normalizeSettings` reads an empty
binding list as a missing one and fills it from the defaults, so the key would
come straight back.

## The badge colours

`src/popup/ColorPicker.tsx` is a colour picker written out by hand — preset
swatches, hue/saturation/lightness sliders, and a hex field — because
`<input type="color">` cannot be used in the popup at all. On Firefox the native
chooser is a separate toplevel window whose focus closes the popup, so the
choice is dropped before it can be saved; see
[Build Targets](./build-targets.md#no-native-pickers-in-the-popup) for the trace
and the upstream bugs.

The conversions live in `src/shared/color.ts` for the same reason the speed
arithmetic does — they are load-bearing and testable without a DOM. `toHex` also
reads the `rgb()` and `rgba()` forms, because `normalizeSettings` still accepts
them and a value written before this picker existed need not be hex.

One detail is not obvious from the component: the picker holds its HSL in state
rather than deriving it from the stored hex on every render. Whole degrees and
percents cannot round-trip through eight bits per channel, so re-deriving would
make a dragged slider drift under the cursor. It re-seeds when the hex changes
from anywhere other than the sliders themselves.

The hex field repeats the step field's draft pattern above: `#ff88` is not a
colour, so the raw text is held while it is typed, a complete six-digit value
saves as it is typed, and blur expands a three-digit one.

`SettingsPane` renders both swatch rows and then one picker beneath the pair,
not one under whichever row is open. A badge's legibility is the contrast
between its text and its background, so both swatches have to stay on screen
while either is being picked. The `key={openColor}` on that single element keeps
what the per-row mount was buying: React remounts the panel when the open field
changes, so a half-typed hex cannot travel from one colour to the other.

Because the panel's position cannot say which row it edits, **it captions
itself**: `label` is rendered at the top of `.color-picker` as well as going
into the group's `aria-label`, so the answer is on screen and not only in the
accessibility tree. That plus the open swatch's accent ring and `aria-expanded`
is what carries ownership. The caption row also carries the way out — a ✕
calling `setOpenColor(null)`, `aria-label`ed with the field it closes, because
the ring on the open swatch reads as "this is the one being edited" rather than
as "press me again", and the panel is about 200px of a 440px pane. Being the
only exit the panel advertises, it is drawn as one: a 24px square at the
caption's own colour. The `opacity: 0.8` that dims the caption sits on the
caption `<span>` rather than on `.picker-label`, since `opacity` paints a group
and dimming the row dimmed the ✕ with it.

**Everything in the colour rows states its value in words**, which the default
settings are what force. `badge.textColor` ships `#ffffff` and the pane paints
on `Canvas`, so a swatch showing that colour is a white rectangle inside a
faint border — the same shape as a text input, carrying nothing. Each row in
`COLOR_FIELDS` renders its hex beside its swatch in the type the Size and
Opacity `<output>`s use — a `.field` is `justify-content: space-between`, which
spreads a three-child row evenly and left the hex stranded mid-row belonging to
neither end, so `.field > :first-child` takes `margin-right: auto` and groups
the value with the control it names. Every other row on the popup has two
children and does not move. Inside the picker each slider renders its channel
name: at `#ffffff` the saturation track runs white to white, so the gradient
that normally describes itself describes nothing on the first colour anyone
opens. The hex field's sample square is gone for the same reason — flat white
on white, beside a field already spelling the value, under a swatch already
showing the colour.

## Backup and restore

`src/shared/backup.ts` turns both stores into one JSON document and back.
`src/popup/Backup.tsx` is the panel at the bottom of the Settings pane: **Export**
shows the document in a read-only textarea with a Copy button, **Import** takes a
pasted one and replaces what is stored. The two are one two-way switch over a
single slot rather than two actions, so they are drawn as one joined segmented
pair with the chosen half filled and carry `aria-pressed`: one of the two is
always chosen and neither opens or closes anything. The switch arrives on
**Export**, so the pair reads as a switch with a side chosen rather than as two
untouched buttons at the bottom of a long scroll; Export is the safe half to
land on, being read-only and the one needed first, and nothing sits below Backup
for its panel to push down. A restore returns the pair to Export, which leaves
the settings that were just restored on screen. Each half also names the other,
since the two are used on different computers: Export's note says to paste it
into Import there, and Import's placeholder says where the text comes from. The button that overwrites
both stores is disabled until `parseBackup` accepts what is in the box — it is
parsed as the box changes and `restore` reads that same result rather than
parsing twice — and the note under it either says why the button is dead or
counts what pressing it would replace. Both branches stay one statement about
the loss — _"Replaces your settings. You have no remembered sites to lose."_ on
a profile with nothing stored, rather than counting zero sites or reporting the
profile's present state alongside the warning. The refusal takes
`.rule-refused`, the larger tier of the same colour token `.note-refused`
carries, so the panel does not say no in the voice it says how. There is no
confirmation step by design: on Gecko the popup autohides on focus loss, so an
extra step is another way to lose the paste.

Under that warning, in the quiet tier, is what the paste _holds_ rather than
what it costs: _"This backup holds your settings and 12 sites."_, or _"This
backup holds settings only. Your remembered sites are kept."_ The counts come
from `ParseResult`'s ok branch, which carries `siteCount` and `hasSettings`
beside the two stores, so the preview and the message after the press cannot
count differently. Two tiers rather than one sentence: a price and a preview
read as one warning if they are painted the same. The settings-only case is the
one this exists for — it changes what the warning above it means, and it was
invisible.

The status line — `role="status"`, mounted while empty, because a live region
added to the page at the same moment as its text is not reliably announced —
sits directly under the action row and above the paragraph explaining the box.
That is why both halves render into one skeleton (box, buttons, status,
explanation) rather than as two blocks: a restore flips the pair back to Export
and writes the status in the same breath, and two separately-rendered status
lines would remount the region exactly then. It reports the copy in `.note` and
the restore in `.rule` — _"Restored your settings and 12 sites."_, the preview
sentence in the past tense — by changing the class on the one node.

It is text in a textarea on both engines because of the same Gecko constraint
the colour picker works around: an `<input type="file">` opens a native chooser,
whose focus closes the XUL panel the popup is, so the file would be picked into
a document that no longer exists. See
[Build Targets](./build-targets.md#no-native-pickers-in-the-popup). Once import
has to be a paste, export being a copy keeps the pair symmetrical — and neither
half needs a permission the extension does not already hold.

The document is wrapped in a `{ format: 'rebobinate-backup', version }`
envelope, and that envelope is the safety property rather than decoration.
`normalizeSettings` turns _anything_ into a complete `Settings`, so pointing it
straight at pasted text would make `{}` a successful restore that silently
replaces everything with the defaults. `parseBackup` refuses text without the
marker, refuses an envelope whose `version` is newer than this build understands
— that one could carry a settings shape this version would normalize away — and
otherwise runs both normalizers over what it found. It restores only the keys
the document actually carries, so a hand-written settings-only backup does not
wipe the site list to make its point.

The two halves are then written by their usual owners: the popup saves the
settings object itself, and the domain map goes to the service worker as
`rebobinate:import-domains`. That is not ceremony — a debounced per-domain write
may still be pending, and only the service worker can cancel it. It cancels
_every_ pending write, not one domain's, since a restore replaces the whole map.
Nothing is applied to the tab in front of the user: a restored map is a
statement about the next visit to each site.

A restore is also the write most likely to hit the `storage.local` quota, and a
failed `set` fires no `onChanged`, so nothing following storage would ever hear
of it. `writeSettings` and `writeDomains` therefore always read `lastError` and
call back with its message, the service worker answers `import-domains` with
that, and the status line says _"Could not restore: …"_ in place of the
receipt. Every other settings save is optimistic in the panel, and on a failed
write the popup reads the stored settings back so no control shows a value that
was not saved.
