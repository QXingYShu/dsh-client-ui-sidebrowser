// @vitest-environment jsdom
/**
 * Which conversation's agent activity is allowed to open the sidebar.
 *
 * The reveal watcher exists because the sidebar never came out on its own when
 * the agent drove the browser. The fix shipped with a defect of its own: every
 * panel polls the same Host counter, so before this scoping existed EVERY open
 * conversation revealed on EVERY other conversation's `browser_*` call. A page
 * the agent opened while working in one chat appeared in the sidebar of
 * whatever chat the user happened to have open — and because opening a tab
 * moves focus into the column, it took the caret out of the message box the
 * user was typing in. Losing a half-written message to somebody else's tool
 * call is the symptom these cases pin.
 *
 * The rule has two halves, and the second is the one that is easy to get wrong
 * later: a POSITIVE statement that the activity belongs elsewhere suppresses
 * the reveal, while MISSING bookkeeping never does. Attribution is a field the
 * Host may simply not know — an older Host, an execution with no agent on it —
 * and a watcher that refused to act on an unknown activity would turn a gap in
 * attribution into a feature that silently stops working, which is exactly the
 * complaint the feature was written to answer.
 *
 * @module
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { createRevealWatcher } from '../src/client/surfaces.tsx'
import type { RevealReading } from '../src/client/surfaces.tsx'

/** How often the fake Host is asked; short, because every wait here is faked. */
const TICK_MS = 100

/** The conversation the panel under test belongs to. */
const MINE = 'CHAT-MINE'

/** A different conversation, whose agent activity must not open this panel. */
const THEIRS = 'CHAT-THEIRS'

/** A running watcher and the levers a case drives it with. */
interface WatcherHarness {
  /** Replace what the next poll will read. */
  publish: (reading: RevealReading | undefined) => void
  /**
   * How many times the Host was asked.
   *
   * A suppression has to be told apart from a watcher that stopped asking: the
   * user-visible difference is a feature that ignores another chat's activity
   * versus one that never works again.
   */
  reads: () => number
  /** How many times the column was opened. */
  reveals: () => number
  /** Take this watcher out of the poll, as a plugin unload does. */
  stop: () => void
}

/** Options for {@link startWatcher}; anything omitted is the ordinary case. */
interface StartWatcherOptions {
  /** What the Host answers the first read with. */
  reading?: RevealReading
  /** Whether the column is already showing; false by default. */
  isExpanded?: () => boolean
  /** Whether the user wants the column revealed; true by default. */
  enabled?: () => boolean
  /**
   * The conversation the panel believes it is in.
   *
   * Omitted entirely when a case does not pass one, deliberately: "this panel
   * was never told which conversation it is in" is a different shape from "it
   * was told, and the answer was undefined", and only the second is a caller
   * that has the concept and lost the value.
   */
  sessionId?: () => string | undefined
}

/** Every watcher this file started, stopped exactly once after each case. */
const liveWatchers: Array<{ stop: () => void }> = []

/**
 * Start a watcher over a fake Host whose newest reading the case controls.
 * @param options - the reading to serve and the conditions around it.
 * @returns the controls the case asserts with.
 */
function startWatcher(options: StartWatcherOptions = {}): WatcherHarness {
  let reading = options.reading
  let reads = 0
  let reveals = 0
  const watcher = createRevealWatcher({
    read: async () => {
      reads += 1
      return reading
    },
    isExpanded: options.isExpanded ?? (() => false),
    enabled: options.enabled ?? (() => true),
    open: () => { reveals += 1 },
    ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
    intervalMs: TICK_MS,
  })
  watcher.start()
  liveWatchers.push(watcher)
  return {
    publish: next => { reading = next },
    reads: () => reads,
    reveals: () => reveals,
    stop: () => { watcher.stop() },
  }
}

afterEach(() => {
  for (const watcher of liveWatchers.splice(0)) watcher.stop()
  vi.useRealTimers()
})

describe('scoping the reveal to the conversation it belongs to', () => {
  it('reveals for activity attributed to this conversation', async () => {
    // The feature working at all: the agent drove the page in the chat the user
    // is looking at, so the column comes out and shows them what it did.
    vi.useFakeTimers()
    const harness = startWatcher({ reading: { seq: 1, sessionId: MINE }, sessionId: () => MINE })
    await vi.advanceTimersByTimeAsync(0)
    expect(harness.reveals()).toBe(0)

    harness.publish({ seq: 2, sessionId: MINE })
    await vi.advanceTimersByTimeAsync(TICK_MS)
    expect(harness.reveals()).toBe(1)
    harness.stop()
  })

  it('does not reveal for activity attributed to another conversation', async () => {
    // The defect. Both panels read the same counter, so without this the page
    // opened by an agent working in another chat opens THIS panel, focuses the
    // column, and takes the caret out of the message box mid-sentence.
    vi.useFakeTimers()
    const harness = startWatcher({ reading: { seq: 1, sessionId: MINE }, sessionId: () => MINE })
    await vi.advanceTimersByTimeAsync(0)

    harness.publish({ seq: 2, sessionId: THEIRS })
    for (let tick = 0; tick < 3; tick += 1) await vi.advanceTimersByTimeAsync(TICK_MS)

    expect(harness.reveals()).toBe(0)
    // Still polling, not switched off: the suppression is a decision about one
    // reading, and the next thing this conversation's agent does must still
    // bring the column out.
    expect(harness.reads()).toBeGreaterThan(1)
    harness.stop()
  })

  it('keeps revealing after another conversation has been ignored', async () => {
    // The suppression must not be sticky. A watcher that latched on the first
    // foreign reading would look identical from the outside on the day it
    // breaks, and only in the chat the user actually cared about.
    vi.useFakeTimers()
    const harness = startWatcher({ reading: { seq: 1, sessionId: MINE }, sessionId: () => MINE })
    await vi.advanceTimersByTimeAsync(0)
    harness.publish({ seq: 2, sessionId: THEIRS })
    await vi.advanceTimersByTimeAsync(TICK_MS)
    expect(harness.reveals()).toBe(0)

    harness.publish({ seq: 3, sessionId: MINE })
    await vi.advanceTimersByTimeAsync(TICK_MS)
    expect(harness.reveals()).toBe(1)
    harness.stop()
  })

  it('reveals for activity the Host could not attribute to anyone', async () => {
    // A Host too old to name the conversation, or an execution with no agent on
    // it. Absent means "unknown", not "somebody else": refusing here would make
    // the agent opening a page quietly stop revealing on exactly those Hosts,
    // which is the original complaint arriving by another route.
    vi.useFakeTimers()
    const harness = startWatcher({ reading: { seq: 1, sessionId: MINE }, sessionId: () => MINE })
    await vi.advanceTimersByTimeAsync(0)

    harness.publish({ seq: 2 })
    await vi.advanceTimersByTimeAsync(TICK_MS)
    expect(harness.reveals()).toBe(1)
    harness.stop()
  })

  it('reveals when the panel cannot name its own conversation', async () => {
    // The panel holds the id but has lost it — a conversation whose identity is
    // not resolvable yet. It cannot claim the foreign activity is someone
    // else's, so it falls back to revealing.
    vi.useFakeTimers()
    const harness = startWatcher({ reading: { seq: 1, sessionId: MINE }, sessionId: () => undefined })
    await vi.advanceTimersByTimeAsync(0)

    harness.publish({ seq: 2, sessionId: THEIRS })
    await vi.advanceTimersByTimeAsync(TICK_MS)
    expect(harness.reveals()).toBe(1)
    harness.stop()
  })

  it('reveals when it was never given a way to name its conversation', async () => {
    // The shape a deployment without the conversation identity has: the option
    // is not passed at all. Nothing here may be read as "this panel knows it is
    // in a different chat".
    vi.useFakeTimers()
    const harness = startWatcher({ reading: { seq: 1, sessionId: MINE } })
    await vi.advanceTimersByTimeAsync(0)

    harness.publish({ seq: 2, sessionId: THEIRS })
    await vi.advanceTimersByTimeAsync(TICK_MS)
    expect(harness.reveals()).toBe(1)
    harness.stop()
  })

  it('seeds the watermark on the first read and only reveals on a later change', async () => {
    // The counter's value at load is the state the panel found, not something
    // that just happened. Revealing on it would fling the column open every
    // time a conversation is reloaded, long after the call that moved it.
    vi.useFakeTimers()
    const harness = startWatcher({ reading: { seq: 7, sessionId: MINE }, sessionId: () => MINE })
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(TICK_MS)
    expect(harness.reveals()).toBe(0)

    harness.publish({ seq: 8, sessionId: MINE })
    await vi.advanceTimersByTimeAsync(TICK_MS)
    expect(harness.reveals()).toBe(1)
    harness.stop()
  })

  it('does not even ask while the column is already showing', async () => {
    // There is nothing to reveal, and the route would be spent every two
    // seconds forever on a column that is already displaying whatever the agent
    // did — including on panels whose chat is not the one the activity
    // belongs to, where the question is not even worth answering.
    vi.useFakeTimers()
    const harness = startWatcher({ reading: { seq: 1, sessionId: THEIRS }, isExpanded: () => true, sessionId: () => MINE })
    await vi.advanceTimersByTimeAsync(TICK_MS * 5)

    expect(harness.reads()).toBe(0)
    expect(harness.reveals()).toBe(0)
    harness.stop()
  })

  it('does not reveal while the user has the feature switched off', async () => {
    // The switch is a user's deliberate choice, and this watcher is the one
    // thing that could override it from off-screen. The cadence carries on so
    // the choice can be reversed without a reload — but the reading it consumes
    // while off is not replayed when it comes back on, because nothing is worse
    // than a year of ignored calls arriving at once the moment it is enabled.
    vi.useFakeTimers()
    const harness = startWatcher({ reading: { seq: 1, sessionId: MINE }, enabled: () => false, sessionId: () => MINE })
    await vi.advanceTimersByTimeAsync(0)
    harness.publish({ seq: 2, sessionId: MINE })
    for (let tick = 0; tick < 3; tick += 1) await vi.advanceTimersByTimeAsync(TICK_MS)

    expect(harness.reveals()).toBe(0)
    expect(harness.reads()).toBeGreaterThan(1)
    harness.stop()
  })
})
