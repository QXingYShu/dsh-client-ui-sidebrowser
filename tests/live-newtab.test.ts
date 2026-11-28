/**
 * Regression tests for auto-selecting a tab the PAGE opened.
 *
 * The bug, recorded in `docs/SESSION-HANDOFF.md` §11 P1 and §5.7:
 *
 * > `window.open` / `target=_blank` → the new tab is created and adopted, **but
 * > it is not auto-selected**, so the user sees nothing.
 *
 * A click that opens a tab and shows nothing is indistinguishable from a broken
 * plugin, so a page-opened tab the USER caused becomes the selected one. The tab
 * model learns about such a tab in exactly one place —
 * `BrowserDriver.refreshTargets`, the poll path that diffs the browser's live
 * `Target.getTargets` against the tracked model — and that is the seam these
 * cases pin.
 *
 * There is a second, opposite report to satisfy: the user's
 * "我随便改一个标签页,所有的页面就会跟着改" — a page opening a window *on its own*
 * must not take the picture away from what they are reading. Both events are
 * identical on the wire, so the driver distinguishes them by whether it recently
 * delivered real input (see `USER_GESTURE_WINDOW_MS` and
 * `BrowserDriver.noteUserInput`). Every case below therefore says explicitly
 * whether a gesture preceded the poll, by calling `noteGesture` or not: a case
 * that stays silent is asserting the page-acted-alone path.
 *
 * The rules that make the auto-select safe, each with a case below:
 *
 * 1. A new page target arriving after a user gesture becomes the selection.
 * 2. A new page target arriving with NO recent gesture is still adopted, but the
 *    selection stays where the user put it.
 * 3. A resync that sees the SAME tabs changes nothing. This is commit `4ed452b`'s
 *    guarantee ("stop concurrent refreshes from hijacking the selected tab") and
 *    the reason the decision rests on what a snapshot ADDED rather than on what
 *    it contains: `selectedTabId` stays the single source of truth for which tab
 *    is in front, and no second flag exists to disagree with it.
 * 4. A new NON-page target (service worker, iframe, worker) steals nothing.
 * 5. A user's deliberate selection survives every later poll.
 * 6. The opt-out path adopts without ever selecting, gesture or not.
 *
 * No Chrome is launched and nothing touches the network: the driver under test is
 * the shipped one, wired to a fake CDP client exactly as `session-healing.test.ts`
 * and `screencast-bridge.test.ts` do it. Every test case that could reach a launch
 * would fail loudly rather than open a window on the maintainer's desktop, because
 * `executablePath` names a path that does not exist.
 *
 * @module
 */

import { afterEach, describe, expect, it } from 'vitest'
import { BrowserDriver } from '../src/browser/driver.ts'
import type { BrowserTabInfo } from '../src/browser/driver.ts'

/** One target the fake browser reports from `Target.getTargets`. */
interface FakeTarget {
  targetId: string
  /** Defaults to `'page'`; the non-page cases set this explicitly. */
  type?: string
  url?: string
  title?: string
}

/** The private surface these cases reach into, as the other driver tests do. */
interface DriverInternals {
  tabs: Map<string, BrowserTabInfo>
  selectedTabId: string | undefined
  client: unknown
  /** The private poll under test; invoked exactly as the public methods do. */
  refreshTargets: () => Promise<void>
  /**
   * The private "real input just reached a page" stamp.
   *
   * Reached directly rather than by dispatching a click, because these cases are
   * about what the ADOPTION rule does with the stamp, not about how the stamp is
   * set — that is covered by the gesture cases further down, which go through the
   * public input methods.
   */
  noteUserInput: () => void
  /** Age the stamp past the gesture window without waiting in real time. */
  lastUserInputAt: number
}

/** A real driver wired to a fake browser, plus the controls a case needs. */
interface Harness {
  driver: BrowserDriver
  internals: DriverInternals
  /** Replace what the fake browser reports; takes effect on the next poll. */
  setTargets: (targets: readonly FakeTarget[]) => void
  /** How many `Target.getTargets` listings were taken. */
  polls: () => number
  /** How many sessions were attached (i.e. how many targets were adopted). */
  attaches: () => number
  /**
   * Announce that the user just acted on a page.
   *
   * The gesture window is real time, so a case that needs "the user clicked, then
   * a tab appeared" calls this immediately before the poll that finds it. A case
   * that models a page acting on its own simply never calls it — or calls
   * `ageGesture` to move the stamp safely into the past.
   */
  noteGesture: () => void
  /** Push the last gesture far enough back that it can no longer be the cause. */
  ageGesture: () => void
}

/**
 * The seeded tab's id.
 *
 * Deliberately NOT `tab-1`: the driver allocates ids from its own counter, so a
 * seeded `tab-1` would collide with the id the newly adopted target is given and
 * the assertion "the new tab is selected" could pass on the seed instead.
 */
const SEEDED = 'seeded-a'

/** A tracked tab row, as the driver stores one. */
function tab(id: string, targetId: string, sessionId: string, selected: boolean): BrowserTabInfo {
  return { id, name: id, targetId, sessionId, url: `https://${id}.example/`, title: id, selected }
}

/**
 * Build a driver over a seeded tab model and a fake browser.
 *
 * The seeds are inserted the way `session-healing.test.ts` inserts them: present
 * in the model but absent from `tabCreationOrder`, which is the state
 * `refreshTargets` treats as oldest-possible and therefore eligible for removal.
 * That is why every case's target list must contain the seeded target — a
 * snapshot that omitted it would legitimately drop the seed, and the test would be
 * measuring the wrong thing.
 * @param options - the world to model, and whether the auto-select is on.
 * @returns the driver, its private surface and the fake browser's controls.
 */
function makeHarness(options: {
  /** Tabs to seed, in creation order; defaults to one selected page. */
  tabs?: readonly BrowserTabInfo[]
  /** Which seeded tab is selected; defaults to the first. */
  selected?: string
  /** What the fake browser reports; defaults to exactly the seeded targets. */
  targets?: readonly FakeTarget[]
  /** Whether the driver should auto-select a page-opened tab; default true. */
  autoSelect?: boolean
} = {}): Harness {
  const tabs = options.tabs ?? [tab(SEEDED, 'T-A', 'S-A', true)]
  let targets: readonly FakeTarget[] = options.targets ?? [
    { targetId: 'T-A', type: 'page', url: 'https://a.example/', title: 'A' },
  ]

  let polls = 0
  let attaches = 0

  // An impossible executable on purpose: a case that ever reaches a launch fails
  // loudly instead of popping a browser window onto the maintainer's desktop
  // (docs/SESSION-HANDOFF.md §12: headed mode is under a hard ban).
  const driver = new BrowserDriver({
    executablePath: '/definitely/not/a/browser',
    ...(options.autoSelect === undefined ? {} : { autoSelectNewTabs: options.autoSelect }),
  })
  const internals = driver as unknown as DriverInternals

  internals.client = {
    isOpen: true,
    sendObject: async (method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>> => {
      if (method === 'Target.getTargets') {
        polls += 1
        return { targetInfos: targets.map(target => ({ type: 'page', ...target })) }
      }
      if (method === 'Target.attachToTarget') {
        attaches += 1
        return { sessionId: `ATTACHED-${String(params?.targetId)}` }
      }
      // Resolving the page global; the driver tolerates its absence, but a real
      // attach always produces one.
      if (method === 'Runtime.evaluate') return { result: { objectId: 'global-x' } }
      return {}
    },
    send: async (): Promise<Record<string, unknown>> => ({}),
    on: (): (() => void) => () => {},
    dispose: (): void => {},
  }

  for (const seeded of tabs) internals.tabs.set(seeded.id, seeded)
  internals.selectedTabId = options.selected ?? tabs[0]?.id

  return {
    driver,
    internals,
    setTargets: next => { targets = next },
    polls: () => polls,
    attaches: () => attaches,
    noteGesture: () => { internals.noteUserInput() },
    ageGesture: () => { internals.lastUserInputAt = 0 },
  }
}

/** Every driver built here, disposed exactly once afterwards. */
const live: BrowserDriver[] = []

afterEach(async () => {
  for (const driver of live.splice(0)) await driver.dispose()
})

/** Register a driver for teardown and hand it back. */
function track(driver: BrowserDriver): BrowserDriver {
  live.push(driver)
  return driver
}

/** The tab ids the model marks selected. */
function selectedIds(internals: DriverInternals): string[] {
  return [...internals.tabs.values()].filter(tab => tab.selected).map(tab => tab.id)
}

describe('a tab the user caused becomes the selected one', () => {
  it('selects a newly appeared page target on the poll that first sees it', async () => {
    // The user-visible bug: clicking a `target=_blank` link created and adopted a
    // tab, left the old page selected, and showed the user no change at all.
    const harness = makeHarness()
    track(harness.driver)

    // The first poll is the world as it already was: one tab, already selected.
    await harness.internals.refreshTargets()
    expect(harness.internals.selectedTabId).toBe(SEEDED)

    // The user clicks; the page opens a tab in response. The target is new on the
    // very next poll — this is a POLL path, not an event, so nothing may depend on
    // `Target.targetCreated`.
    harness.noteGesture()
    harness.setTargets([
      { targetId: 'T-A', type: 'page', url: 'https://a.example/', title: 'A' },
      { targetId: 'T-NEW', type: 'page', url: 'https://opened.example/', title: 'Opened' },
    ])
    await harness.internals.refreshTargets()

    const opened = [...harness.internals.tabs.values()].find(tab => tab.targetId === 'T-NEW')
    expect(opened, 'the page-opened target must be adopted').toBeDefined()
    expect(harness.internals.selectedTabId, 'the page-opened tab must become the selection').toBe(opened?.id)
    // Exactly one tab is in front, and the seed is no longer it.
    expect(selectedIds(harness.internals)).toEqual([opened?.id])
    // It was attached to (adopted) exactly once, on the poll that found it.
    expect(harness.attaches()).toBe(1)
  })

  it('selects it exactly once, not again on every later poll', async () => {
    // "Selected exactly once" is the load-bearing half: a poll fires every 500ms
    // while the live view runs, and a rule that re-selected on presence rather
    // than on adoption would fight the user forever.
    const harness = makeHarness()
    track(harness.driver)

    harness.noteGesture()
    harness.setTargets([
      { targetId: 'T-A', type: 'page', url: 'https://a.example/', title: 'A' },
      { targetId: 'T-NEW', type: 'page', url: 'https://opened.example/', title: 'Opened' },
    ])
    await harness.internals.refreshTargets()
    const opened = [...harness.internals.tabs.values()].find(tab => tab.targetId === 'T-NEW')
    expect(harness.internals.selectedTabId).toBe(opened?.id)

    // The user then picks the original tab back. Every later poll re-lists the same
    // world, so nothing is new and the deliberate choice must hold — even though
    // the gesture stamp is still warm. This is the case that would break if the
    // rule keyed on the gesture rather than on what the snapshot ADDED.
    harness.noteGesture()
    await harness.driver.selectTab(SEEDED)
    expect(harness.internals.selectedTabId).toBe(SEEDED)

    // Three more polls over the same world: the target is no longer new, so it
    // must not be adopted a second time and must not re-seat the selection.
    for (let tick = 0; tick < 3; tick += 1) await harness.internals.refreshTargets()
    expect(harness.internals.selectedTabId).toBe(SEEDED)
    expect(harness.attaches(), 'a known target must not be re-attached').toBe(1)
    expect(harness.internals.tabs.size).toBe(2)
  })
})

describe('a tab the page opened on its own is adopted but not followed', () => {
  it('does not move the selection for a tab nothing the user did can explain', async () => {
    // The opposite report: "我随便改一个标签页,所有的页面就会跟着改". A page that
    // opens a window on a timer, an ad, or a script reacting to something that is
    // not the user must not take the picture away from what they are reading.
    const harness = makeHarness()
    track(harness.driver)

    await harness.internals.refreshTargets()
    expect(harness.internals.selectedTabId).toBe(SEEDED)

    // No `noteGesture`: the page acted alone.
    harness.setTargets([
      { targetId: 'T-A', type: 'page', url: 'https://a.example/', title: 'A' },
      { targetId: 'T-POPUP', type: 'page', url: 'https://popup.example/', title: 'Popup' },
    ])
    await harness.internals.refreshTargets()

    const popup = [...harness.internals.tabs.values()].find(tab => tab.targetId === 'T-POPUP')
    expect(popup, 'the popup must still be adopted, so the strip can show it').toBeDefined()
    expect(harness.attaches(), 'adopted exactly once').toBe(1)
    expect(
      harness.internals.selectedTabId,
      'the panel must go on showing the page the user was reading',
    ).toBe(SEEDED)
    expect(selectedIds(harness.internals)).toEqual([SEEDED])
  })

  it('stops following once the gesture is too old to be the cause', async () => {
    // The gesture test is a window, not a latch: an old click must not license
    // every popup for the rest of the session. Ages the stamp instead of waiting,
    // so the case proves the rule rather than the clock.
    const harness = makeHarness()
    track(harness.driver)

    harness.noteGesture()
    harness.ageGesture()
    harness.setTargets([
      { targetId: 'T-A', type: 'page', url: 'https://a.example/', title: 'A' },
      { targetId: 'T-LATE', type: 'page', url: 'https://late.example/', title: 'Late' },
    ])
    await harness.internals.refreshTargets()

    const late = [...harness.internals.tabs.values()].find(tab => tab.targetId === 'T-LATE')
    expect(late, 'still adopted').toBeDefined()
    expect(harness.internals.selectedTabId, 'but no longer followed').toBe(SEEDED)
  })
})

describe('a resync that sees no new tab moves nothing', () => {
  it('leaves the selection alone when the same tabs are re-listed', async () => {
    // The `4ed452b` guarantee: `adoptExistingTargets` is fire-and-forget, and a
    // poll that re-lists the same world must not touch the selection. Before the
    // fix this exact shape handed selection to whatever the snapshot happened to
    // contain — Chrome's chrome://newtab in the case that was measured.
    const harness = makeHarness()
    track(harness.driver)

    for (let tick = 0; tick < 5; tick += 1) await harness.internals.refreshTargets()

    expect(harness.internals.selectedTabId).toBe(SEEDED)
    expect(selectedIds(harness.internals)).toEqual([SEEDED])
    // Nothing new, so nothing was attached.
    expect(harness.attaches()).toBe(0)
    expect(harness.polls()).toBe(5)
  })

  it('does not override a deliberate selection with a poll that finds nothing new', async () => {
    // The user (or the tab strip) picked a tab on purpose. Every subsequent poll
    // re-lists the same world, and the choice must hold — this is the difference
    // between "auto-select what the page opens" and "always jump to some tab".
    const harness = makeHarness({
      tabs: [tab(SEEDED, 'T-A', 'S-A', false), tab('seeded-b', 'T-B', 'S-B', false)],
      targets: [
        { targetId: 'T-A', type: 'page', url: 'https://a.example/', title: 'A' },
        { targetId: 'T-B', type: 'page', url: 'https://b.example/', title: 'B' },
      ],
    })
    track(harness.driver)

    // The deliberate choice, made the way the user makes it.
    await harness.driver.selectTab('seeded-b')
    expect(harness.internals.selectedTabId).toBe('seeded-b')

    for (let tick = 0; tick < 4; tick += 1) await harness.internals.refreshTargets()

    expect(harness.internals.selectedTabId).toBe('seeded-b')
    expect(selectedIds(harness.internals)).toEqual(['seeded-b'])
  })
})

describe('a target that is not a page cannot steal the selection', () => {
  // A service worker, an iframe or a dedicated worker attaching is routine on a
  // real site, and it must not move the picture: it is not a tab the user can
  // read, it has no strip entry, and selecting it would blank the panel.
  for (const type of ['service_worker', 'iframe', 'worker', 'shared_worker', 'browser', 'other']) {
    it(`ignores a new ${type} target`, async () => {
      const harness = makeHarness()
      track(harness.driver)

      harness.setTargets([
        { targetId: 'T-A', type: 'page', url: 'https://a.example/', title: 'A' },
        { targetId: 'T-WORKER', type, url: 'https://a.example/sw.js', title: '' },
      ])
      await harness.internals.refreshTargets()

      expect(harness.internals.selectedTabId).toBe(SEEDED)
      expect(selectedIds(harness.internals)).toEqual([SEEDED])
      // Not adopted either: the model still holds exactly the one real page.
      expect(harness.internals.tabs.size).toBe(1)
      expect(harness.attaches()).toBe(0)
    })
  }

  it('still selects a real page that appears in the same poll as a non-page target', async () => {
    // The discrimination must be per-target, not "this poll contained something
    // unusual, so ignore the whole snapshot".
    const harness = makeHarness()
    track(harness.driver)

    harness.noteGesture()
    harness.setTargets([
      { targetId: 'T-A', type: 'page', url: 'https://a.example/', title: 'A' },
      { targetId: 'T-WORKER', type: 'service_worker', url: 'https://a.example/sw.js', title: '' },
      { targetId: 'T-NEW', type: 'page', url: 'https://opened.example/', title: 'Opened' },
    ])
    await harness.internals.refreshTargets()

    const opened = [...harness.internals.tabs.values()].find(tab => tab.targetId === 'T-NEW')
    expect(harness.internals.selectedTabId).toBe(opened?.id)
    expect(harness.internals.tabs.has('tab-1')).toBe(true)
    expect(harness.internals.tabs.size).toBe(2)
  })
})

describe('the gesture the adoption rule reads is real input', () => {
  // The rule above is only as good as what sets the stamp, and the stamp is set by
  // the public input methods. These cases go through them rather than reaching for
  // `noteUserInput`, because a stamp that nothing ever sets would leave every
  // user-clicked `target=_blank` unfollowed — the original bug, restored.

  it('counts a synthesized click as a gesture', async () => {
    const harness = makeHarness()
    track(harness.driver)

    await harness.driver.click({ x: 10, y: 20 })

    harness.setTargets([
      { targetId: 'T-A', type: 'page', url: 'https://a.example/', title: 'A' },
      { targetId: 'T-NEW', type: 'page', url: 'https://opened.example/', title: 'Opened' },
    ])
    await harness.internals.refreshTargets()

    const opened = [...harness.internals.tabs.values()].find(tab => tab.targetId === 'T-NEW')
    expect(harness.internals.selectedTabId).toBe(opened?.id)
  })

  it('counts a keystroke and a composition commit as gestures too', async () => {
    // Any input path can be what a page answers with `window.open` — a form whose
    // submit handler opens a window is the ordinary case, and it arrives as a
    // keystroke or a committed composition rather than as a click.
    for (const act of ['key', 'commit'] as const) {
      const harness = makeHarness()
      track(harness.driver)

      if (act === 'key') await harness.driver.dispatchKey({ type: 'keyDown', key: 'Enter' })
      else await harness.driver.setComposition({ action: 'commit', text: 'hello' })

      harness.setTargets([
        { targetId: 'T-A', type: 'page', url: 'https://a.example/', title: 'A' },
        { targetId: 'T-NEW', type: 'page', url: 'https://opened.example/', title: 'Opened' },
      ])
      await harness.internals.refreshTargets()

      const opened = [...harness.internals.tabs.values()].find(tab => tab.targetId === 'T-NEW')
      expect(opened, `${act}: the target must be adopted`).toBeDefined()
      expect(harness.internals.selectedTabId, `${act} must count as a gesture`).toBe(opened?.id)
    }
  })

  it('does not count an in-progress composition, only a committed one', async () => {
    // A preedit is not the user's decision yet: the composition is still the IME's
    // to change, and a page reacting to it has not been told anything final.
    const harness = makeHarness()
    track(harness.driver)

    await harness.driver.setComposition({ action: 'update', text: 'ni' })
    harness.setTargets([
      { targetId: 'T-A', type: 'page', url: 'https://a.example/', title: 'A' },
      { targetId: 'T-NEW', type: 'page', url: 'https://opened.example/', title: 'Opened' },
    ])
    await harness.internals.refreshTargets()

    expect(harness.internals.tabs.size, 'still adopted').toBe(2)
    expect(harness.internals.selectedTabId, 'but not followed').toBe(SEEDED)
  })

  it('does not count hover, wheel, keyUp or a lone modifier', async () => {
    // The exclusions are what keep the window meaningful. Each of these is input a
    // page receives continuously while the user is merely looking at it, so
    // counting any one of them would hold the gesture window open for as long as
    // the pointer is over the panel — and a popup on a timer would then always look
    // user-caused, which is the bug this whole mechanism exists to prevent.
    for (const act of ['hover', 'wheel', 'keyUp', 'ctrl'] as const) {
      const harness = makeHarness()
      track(harness.driver)

      if (act === 'hover') {
        await harness.driver.dispatchMouse({ type: 'mouseMoved', x: 5, y: 5 })
      } else if (act === 'wheel') {
        await harness.driver.dispatchMouse({ type: 'mouseWheel', x: 5, y: 5, deltaY: 120 })
      } else if (act === 'keyUp') {
        await harness.driver.dispatchKey({ type: 'keyUp', key: 'Enter' })
      } else {
        await harness.driver.dispatchKey({ type: 'keyDown', key: 'Control' })
      }

      harness.setTargets([
        { targetId: 'T-A', type: 'page', url: 'https://a.example/', title: 'A' },
        { targetId: 'T-NEW', type: 'page', url: 'https://opened.example/', title: 'Opened' },
      ])
      await harness.internals.refreshTargets()

      expect(harness.internals.tabs.size, `${act}: still adopted`).toBe(2)
      expect(harness.internals.selectedTabId, `${act} must not count as a gesture`).toBe(SEEDED)
    }
  })
})

describe('the opt-out changes nothing about adoption', () => {
  it('adopts a page-opened tab without selecting it when auto-select is off', async () => {
    // The configurable path, for a caller that wants the strip to learn about the
    // tab while the selection stays where a person put it. Turning it off must
    // affect the SELECTION only — the tab is still real and still usable. The
    // gesture is present on purpose: the opt-out must win even over a real click,
    // or it is not an opt-out.
    const harness = makeHarness({ autoSelect: false })
    track(harness.driver)

    harness.noteGesture()
    harness.setTargets([
      { targetId: 'T-A', type: 'page', url: 'https://a.example/', title: 'A' },
      { targetId: 'T-NEW', type: 'page', url: 'https://opened.example/', title: 'Opened' },
    ])
    await harness.internals.refreshTargets()

    expect(harness.internals.tabs.size, 'the tab is still adopted').toBe(2)
    expect(harness.attaches()).toBe(1)
    expect(harness.internals.selectedTabId, 'but the selection did not move').toBe(SEEDED)
    expect(selectedIds(harness.internals)).toEqual([SEEDED])
    // And a later poll over the same world still does not move it.
    await harness.internals.refreshTargets()
    expect(harness.internals.selectedTabId).toBe(SEEDED)
  })
})
