/**
 * Re-arming the live view when the panel grows.
 *
 * A screencast's frame size is fixed the moment Chrome creates the stream, and
 * no command changes it afterwards: `Page.startScreencast` answers "Screencast
 * is already active" and the encoder keeps encoding to the old ceiling.
 * Measured on this Chrome, a stream armed with 1120x1800 for a page that then
 * wanted 1350x2171 produced 1119x1800 frames, so the client enlarged a
 * downsampled picture back to the panel and the live view was soft.
 *
 * What made that read as an intermittent rendering bug rather than as a missing
 * feature is that it depends on state nobody can see: widening the sidebar
 * while the stream was stopped (a collapsed column, an idle release) armed
 * fresh caps and looked correct, while widening it with the stream running did
 * not. The same gesture, two outcomes.
 *
 * Every wrong version of the fix is quiet, which is why these cases are worth
 * pinning. Re-arming on each frame of a drag stops and starts Chrome's encoder
 * continuously and blanks the very picture the user is dragging; re-arming on a
 * shrink churns the encoder for a frame the client would have downscaled for
 * free; and a re-arm that fires after `stop()` resurrects a screencast the Host
 * has already released, on a page nobody is watching.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ScreencastBridge } from '../src/browser/screencast-bridge.ts'
import type {
  BrowserDriver as BrowserDriverType,
  BrowserTabInfo,
  PageViewportFacts,
  ScreencastFrameEvent,
  ScreencastOptions,
} from '../src/browser/driver.ts'
import { makeTab } from './helpers.ts'

/** The driver type the fake and the bridge are written against. */
type Driver = BrowserDriverType

/**
 * How long a burst of resizes is left to settle before a re-arm is expected.
 *
 * The module's own debounce is private, and hard-coding its exact value here
 * would turn a deliberate retune into a red suite. This only has to be longer
 * than the debounce; the cases that assert a re-arm did NOT happen wait many
 * times longer still.
 */
const SETTLE_MS = 300

/** A panel size, in CSS pixels. */
interface PanelSize {
  width: number
  height: number
}

/** The fake driver, its recorded calls, and the controls a case drives it with. */
interface RearmHarness {
  driver: Driver
  /** Tab ids a screencast was started for, in order. */
  started: string[]
  /** Encoder options each screencast was started with, in order. */
  encoderOptions: ScreencastOptions[]
  /** Tab ids a screencast was stopped for, in order. */
  stopped: string[]
  /** Every screencast call the bridge made, in order, as `method(tabId)` strings. */
  calls: string[]
  /** The tabs the fake tab model reports; change them to move the selection. */
  setTabs: (tabs: BrowserTabInfo[]) => void
}

/**
 * Build a fake driver for the bridge, recording everything the bridge asks of it.
 *
 * A stop/start pair is the only observable of a re-arm — what the user sees is
 * a sharper picture and nothing else — so the recorded call lists, in order, are
 * what these cases assert on rather than any internal state.
 * @param options - the tabs the fake reports initially.
 * @returns the harness.
 */
function makeRearmHarness(options: { tabs?: BrowserTabInfo[] } = {}): RearmHarness {
  let tabs = options.tabs ?? [makeTab()]
  const listeners = new Set<(event: ScreencastFrameEvent, tabId: string) => void>()
  const started: string[] = []
  const encoderOptions: ScreencastOptions[] = []
  const stopped: string[] = []
  const calls: string[] = []
  const viewportFacts: PageViewportFacts = { layoutWidth: 526, layoutHeight: 816, clientWidth: 527, contentWidth: 960 }

  const driver = {
    listTabs: async (): Promise<BrowserTabInfo[]> => tabs.map(tab => ({ ...tab })),
    // Read structurally by the bridge, and answered here so a re-arm's own
    // bookkeeping runs rather than being skipped on a driver that cannot measure.
    measureViewport: async (): Promise<PageViewportFacts> => viewportFacts,
    // Answered with what was asked for, so the frame size under test is the
    // panel's own numbers and every size below reads as CSS pixels.
    setDeviceScaleFactor: async (scale: number | undefined): Promise<number> => scale ?? 1,
    startScreencast: async (options: ScreencastOptions, tabId?: string): Promise<void> => {
      calls.push(`startScreencast(${String(tabId)})`)
      encoderOptions.push(options)
      if (tabId !== undefined) started.push(tabId)
    },
    stopScreencast: async (tabId?: string): Promise<void> => {
      calls.push(`stopScreencast(${String(tabId)})`)
      if (tabId !== undefined) stopped.push(tabId)
    },
    onScreencastFrame: (listener: (event: ScreencastFrameEvent, tabId: string) => void): (() => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    setDeviceMetrics: async (): Promise<void> => {},
  } as unknown as Driver

  return {
    driver,
    started,
    encoderOptions,
    stopped,
    calls,
    setTabs: (next: BrowserTabInfo[]) => { tabs = next },
  }
}

/**
 * Bring a bridge up streaming at a known size, the way the live gateway does.
 *
 * The two calls are made in the same tick, and start first, because that is
 * production's order rather than a convenience: `attach()` starts the source
 * and then hands it the metrics in force, awaiting neither, so the viewport is
 * assigned while the first `Page.startScreencast` is still deciding what caps
 * to send. It matters here for a reason worth stating — a stream created with NO
 * viewport is armed without frame caps, and such a stream is correctly never
 * re-armed, because an uncapped stream has no ceiling for the panel to outgrow.
 * A case that started first and resized afterwards would therefore be asserting
 * against a bridge that can never re-arm at all.
 * @param size - the panel size the stream should come up at.
 * @returns the harness, its bridge already running.
 */
async function startStreamingAt(size: PanelSize): Promise<{ harness: RearmHarness, bridge: ScreencastBridge }> {
  const harness = makeRearmHarness()
  const bridge = new ScreencastBridge(harness.driver)
  const starting = bridge.start()
  const viewport = bridge.setViewport({ ...size, deviceScaleFactor: 1 })
  await starting
  await viewport
  // The premise of every case below: the running stream was created with caps,
  // which is the only state in which "the panel outgrew them" can mean anything.
  expect(harness.encoderOptions.at(-1)).toMatchObject({ maxWidth: size.width, maxHeight: size.height })
  return { harness, bridge }
}

/**
 * Take a copy of a call log, so a later assertion can be about the delta.
 *
 * The first `start` belongs to the setup rather than to the resize under test,
 * and the streams themselves are extended in place by the fake.
 * @param log - the recorded call list.
 * @returns a copy, safe from later mutation.
 */
function snapshot(log: readonly string[]): string[] {
  return [...log]
}

beforeEach(() => {
  // A re-arm waits out a debounce and is otherwise noticed by the tab poll;
  // both are wall clock in production, so both are faked here.
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('re-arming a screencast when the panel grows', () => {
  it('stops and starts again with the larger caps when the viewport grows', async () => {
    // The defect itself. The stream is created at 300x300 and the page is then
    // re-emulated at 600x400; the running encoder stays capped at the old size,
    // so the client draws a 300-pixel picture into a 600-pixel panel and the
    // user sees the blur that widening the sidebar is supposed to avoid.
    const { harness, bridge } = await startStreamingAt({ width: 300, height: 300 })
    expect(harness.encoderOptions[0]).toMatchObject({ maxWidth: 300, maxHeight: 300 })

    await bridge.setViewport({ width: 600, height: 400, deviceScaleFactor: 1 })
    await vi.advanceTimersByTimeAsync(SETTLE_MS)

    expect(harness.stopped).toEqual(['tab-1'])
    expect(harness.started).toEqual(['tab-1', 'tab-1'])
    expect(harness.encoderOptions.at(-1)).toMatchObject({ maxWidth: 600, maxHeight: 400 })
    // In this order, which is not cosmetic: Chrome answers a start on a live
    // stream with "Screencast is already active" and keeps the old ceiling, so a
    // start issued before the stop is a re-arm that changed nothing at all.
    expect(harness.calls.slice(-2)).toEqual(['stopScreencast(tab-1)', 'startScreencast(tab-1)'])
    bridge.stop()
  })

  it('records the caps it re-armed with, so the next pixel is not another re-arm', async () => {
    // The bookkeeping half of the fix. If the new stream's caps were not
    // recorded, every later resize would still be measured against the OLD
    // ceiling and re-arm again: a stop/start per pixel of every drag from then
    // on, which is the churn the debounce exists to prevent, arriving one drag
    // later and lasting the rest of the session.
    const { harness, bridge } = await startStreamingAt({ width: 300, height: 300 })
    await bridge.setViewport({ width: 600, height: 400, deviceScaleFactor: 1 })
    await vi.advanceTimersByTimeAsync(SETTLE_MS)
    expect(harness.stopped).toEqual(['tab-1'])

    // Inside the tolerance of the size that was just armed: nothing to win.
    await bridge.setViewport({ width: 601, height: 400, deviceScaleFactor: 1 })
    await vi.advanceTimersByTimeAsync(SETTLE_MS)

    expect(harness.stopped).toEqual(['tab-1'])
    expect(harness.started).toEqual(['tab-1', 'tab-1'])
    bridge.stop()
  })

  it('leaves a shrinking panel alone', async () => {
    // A frame larger than the panel is downscaled by the client for free and
    // looks BETTER than one captured small, so nothing is won here — and a
    // stop/start on the way down is a visible blank on a drag the user is
    // already watching, paid for no gain.
    const { harness, bridge } = await startStreamingAt({ width: 600, height: 400 })
    await bridge.setViewport({ width: 300, height: 200, deviceScaleFactor: 1 })
    // Several poll ticks, not just the debounce: a re-arm driven by the poll
    // rather than by the resize would show up in that window too.
    await vi.advanceTimersByTimeAsync(2_000)

    expect(harness.stopped).toEqual([])
    expect(harness.started).toEqual(['tab-1'])
    expect(bridge.running).toBe(true)
    bridge.stop()
  })

  it('coalesces a drag into one re-arm instead of one per step', async () => {
    // A sidebar drag emits a new size per animation frame. One stop/start per
    // frame would blank the picture for the whole drag — the panel would look
    // MORE broken mid-drag than if nothing were done at all.
    const { harness, bridge } = await startStreamingAt({ width: 300, height: 300 })

    for (const width of [380, 420, 460]) {
      await bridge.setViewport({ width, height: 300, deviceScaleFactor: 1 })
      // Shorter than the settle window, so this is genuinely one burst.
      await vi.advanceTimersByTimeAsync(40)
    }
    // Mid-drag nothing has been torn down or rebuilt yet, which is the point of
    // coalescing rather than a side effect of it.
    expect(harness.stopped).toEqual([])
    expect(harness.started).toEqual(['tab-1'])

    await vi.advanceTimersByTimeAsync(SETTLE_MS)

    expect(harness.stopped).toEqual(['tab-1'])
    expect(harness.started).toEqual(['tab-1', 'tab-1'])
    bridge.stop()
  })

  it('re-arms at the size the drag ended on, not the one that started it', async () => {
    // The wanted size is read when the delayed re-arm fires, so the step that
    // triggered it is irrelevant. Arming at the FIRST size of a drag instead
    // would leave the panel soft again a few frames later, with a second
    // stop/start already spent to get there.
    const { harness, bridge } = await startStreamingAt({ width: 300, height: 300 })
    await bridge.setViewport({ width: 900, height: 300, deviceScaleFactor: 1 })
    await vi.advanceTimersByTimeAsync(40)
    await bridge.setViewport({ width: 1200, height: 700, deviceScaleFactor: 1 })
    await vi.advanceTimersByTimeAsync(SETTLE_MS)

    expect(harness.encoderOptions.at(-1)).toMatchObject({ maxWidth: 1200, maxHeight: 700 })
    expect(harness.stopped).toHaveLength(1)
    bridge.stop()
  })

  it('does not re-arm while the caps already cover the size wanted', async () => {
    // The ordinary case: most resizes are a pixel or two, or none at all, and
    // every one of them would otherwise cost a stop/start cycle. The tolerance
    // exists because a fractional panel drag lands on sizes that are not whole
    // pixels.
    const { harness, bridge } = await startStreamingAt({ width: 300, height: 300 })

    await bridge.setViewport({ width: 301, height: 300, deviceScaleFactor: 1 })
    await vi.advanceTimersByTimeAsync(SETTLE_MS)
    expect(harness.stopped).toEqual([])
    expect(harness.started).toEqual(['tab-1'])

    // Past the tolerance it is a real re-arm, which is what makes the case
    // above a statement about the tolerance rather than about a dead check.
    await bridge.setViewport({ width: 340, height: 300, deviceScaleFactor: 1 })
    await vi.advanceTimersByTimeAsync(SETTLE_MS)
    expect(harness.stopped).toEqual(['tab-1'])
    expect(harness.started).toEqual(['tab-1', 'tab-1'])
    bridge.stop()
  })

  it('drops a pending re-arm when the bridge is stopped', async () => {
    // The release path, and the failure worse than blur: the plugin is switched
    // off and its viewer torn down, and a re-arm still queued from a resize
    // starts Chrome encoding frames into nothing — the very "screencast still
    // running somewhere" the stop exists to prevent. The poll that would
    // otherwise notice is cancelled by the same stop, so clearing what is
    // already pending is the only thing that can prevent it.
    const { harness, bridge } = await startStreamingAt({ width: 300, height: 300 })
    await bridge.setViewport({ width: 900, height: 700, deviceScaleFactor: 1 })

    await bridge.stop()
    const stopped = snapshot(harness.stopped)
    const started = snapshot(harness.started)
    await vi.advanceTimersByTimeAsync(2_000)

    expect(harness.stopped).toEqual(stopped)
    expect(harness.started).toEqual(started)
    expect(bridge.running).toBe(false)
  })
})
