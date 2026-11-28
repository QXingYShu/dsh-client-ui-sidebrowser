/**
 * Tests for the CDP screencast: the driver's plumbing and the bridge that runs it.
 *
 * The properties that matter most are the ones this design bought: an idle page
 * must cost nothing, and a frame must carry every pixel the panel will draw.
 * That is why Chrome pushes frames on change and the Host acknowledges them,
 * and a regression here — an unacknowledged frame, a duplicated subscription, a
 * listener left attached after a stop, a frame published at the wrong scale — is
 * not a visible error but a live view that goes quiet, doubles its bandwidth,
 * keeps a stale picture on screen, or arrives blurry and cannot be fixed by any
 * encoder setting afterwards.
 *
 * Two levels of test, following the patterns already in `tests/`:
 *
 * - The **bridge** is tested against a fake driver, the same way
 *   `screenshot-stream.test.ts` tests the poll loop.
 * - The **driver's** screencast plumbing is tested against a real `BrowserDriver`
 *   over a fake CDP client, the way `session-healing.test.ts` does, so the
 *   shipped tab bookkeeping and command construction are what runs here.
 *
 * No Chrome, no network, no real timers: a tick that waits 500 ms of wall clock
 * is a test that can be flaky. `spawn` is mocked the way `launch.test.ts` mocks
 * it, so the cases that reach a launch can read the command line without a
 * browser ever starting.
 *
 * @module
 */

import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'

/** Every launch command line the driver produced, in order. */
const launches: string[][] = []

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return {
    ...actual,
    spawn: vi.fn((_executable: string, args: string[]) => {
      const child = new EventEmitter() as EventEmitter & { exitCode: number | null, kill: () => boolean }
      child.exitCode = null
      child.kill = () => true
      launches.push(args)
      // Reported asynchronously, as Node reports a spawn failure; the driver
      // fails the launch on it instead of waiting out the whole port budget.
      process.nextTick(() => { child.emit('error', new Error('spawn ENOENT (simulated)')) })
      return child
    }),
  }
})

const { BrowserDriver, BrowserError } = await import('../src/browser/driver.ts')
const { ScreencastBridge, clampFrameQuality } = await import('../src/browser/screencast-bridge.ts')
import type { BrowserDriver as BrowserDriverType, BrowserTabInfo, FrameCaptureRequest, PageViewportFacts, ScreencastFrameEvent, ScreencastOptions } from '../src/browser/driver.ts'
import type { ScreencastFrame } from '../src/browser/screencast-bridge.ts'
import { makeTab } from './helpers.ts'

/** The driver type the fakes and the bridge are written against. */
type Driver = BrowserDriverType

/** What a fake driver recorded about one viewport request. */
interface RecordedViewport {
  /** The size asked for, or undefined to clear the override. */
  size: { width: number, height: number, deviceScaleFactor: number } | undefined
  /** The tab it was addressed at. */
  tabId: string | undefined
}

/** A scripted frame, before the bridge sees it. */
interface ScriptedFrame {
  data: string
  deviceWidth?: number
  deviceHeight?: number
}

/** A fake driver, its recorded calls, and the controls a test drives it with. */
interface BridgeHarness {
  driver: Driver
  /** Frames the test pushes into whatever the bridge has subscribed. */
  emit: (frame: ScriptedFrame, tabId?: string) => void
  /** Tabs the fake tab model currently reports. */
  setTabs: (tabs: BrowserTabInfo[]) => void
  /** Tab ids a screencast was started for, in order. */
  started: string[]
  /** Encoder options each screencast was started with, in order. */
  encoderOptions: ScreencastOptions[]
  /** Tab ids a screencast was stopped for, in order. */
  stopped: string[]
  /** Viewport requests, in order. */
  viewports: RecordedViewport[]
  /** Device ratios the bridge asked the driver to render at, in order. */
  renderRatios: number[]
  /** What the page reports about its own geometry; change it between frames. */
  setViewportFacts: (facts: PageViewportFacts) => void
  /** How many times the page was asked about its geometry. */
  viewportMeasurements: () => number
  /** Every driver call the bridge made, in order, as `method(args)` strings. */
  calls: string[]
  /** How many times the tab model was read. */
  tabListings: () => number
  onError: Mock
  /**
   * What the fake driver answers `setDeviceScaleFactor` with.
   *
   * Defaults to the requested ratio, which is a driver that applied it. A test
   * for a driver that could not (an adopted browser it may not restart) sets it
   * to 1.
   */
  renderRatioApplies: (requested: number) => number
  /** Make the next `setDeviceScaleFactor` call fail, as a relaunch would. */
  failNextRenderRatio: (failure: Error) => void
  /** Fire the scroll signal, once per gesture event, as the driver does. */
  scroll: () => void
  /** The capture requests the bridge made, in order. */
  captures: Array<{ request: FrameCaptureRequest, tabId: string | undefined }>
  /** Make the next capture fail, as a dead session or a dead browser would. */
  failNextCapture: (failure: Error) => void
  /** The base64 payload the fake capture answers with. */
  setCaptureAnswer: (data: string) => void
  /** Hold every capture open on `gate`, so a slow capture can be tested. */
  holdCaptures: (gate: Promise<void>) => void
  /** Let held captures finish. */
  releaseCaptures: () => void
}

/**
 * Build a fake driver for the bridge, recording everything the bridge asks of it.
 *
 * The fake implements exactly the surface {@link ScreencastBridge} uses; a method
 * it does not implement throws at run time rather than letting a test pass
 * against a driver that could not exist.
 * @param options - the tabs the fake reports initially.
 * @returns the harness.
 */
function makeBridgeHarness(options: { tabs?: BrowserTabInfo[] } = {}): BridgeHarness {
  let tabs = options.tabs ?? [makeTab()]
  const listeners = new Set<(event: ScreencastFrameEvent, tabId: string) => void>()
  const started: string[] = []
  const encoderOptions: ScreencastOptions[] = []
  const stopped: string[] = []
  const viewports: RecordedViewport[] = []
  const renderRatios: number[] = []
  const calls: string[] = []
  const onError = vi.fn()
  let listings = 0
  let ratioFailure: Error | undefined
  let measurements = 0
  let captureFailure: Error | undefined
  let captureData = 'CAPTURED-JPEG'
  let captureGate: Promise<void> | undefined
  const scrollListeners = new Set<() => void>()
  const captures: Array<{ request: FrameCaptureRequest, tabId: string | undefined }> = []
  // The page the fake describes: narrower than its own layout viewport by the
  // scrollbar, and wider than that because it overflows.
  let viewportFacts: PageViewportFacts = { layoutWidth: 526, layoutHeight: 816, clientWidth: 527, contentWidth: 960 }

  const driver = {
    listTabs: async (): Promise<BrowserTabInfo[]> => {
      listings += 1
      return tabs.map(tab => ({ ...tab }))
    },
    measureViewport: async (tabId?: string): Promise<PageViewportFacts> => {
      measurements += 1
      calls.push(`measureViewport(${String(tabId)})`)
      return viewportFacts
    },
    setDeviceScaleFactor: async (scale: number | undefined): Promise<number> => {
      calls.push(`setDeviceScaleFactor(${String(scale)})`)
      if (ratioFailure !== undefined) {
        const failure = ratioFailure
        ratioFailure = undefined
        throw failure
      }
      if (scale === undefined) return 1
      renderRatios.push(scale)
      return harness.renderRatioApplies(scale)
    },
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
    setDeviceMetrics: async (
      size: { width: number, height: number, deviceScaleFactor: number } | undefined,
      tabId?: string,
    ): Promise<void> => {
      calls.push(`setDeviceMetrics(${String(tabId)})`)
      viewports.push({ size, tabId })
    },
    onUserScroll: (listener: () => void): (() => void) => {
      scrollListeners.add(listener)
      return () => { scrollListeners.delete(listener) }
    },
    captureFrame: async (request: FrameCaptureRequest, tabId?: string): Promise<string> => {
      calls.push(`captureFrame(${String(tabId)})`)
      captures.push({ request, tabId })
      if (captureFailure !== undefined) {
        const failure = captureFailure
        captureFailure = undefined
        throw failure
      }
      if (captureGate !== undefined) await captureGate
      return captureData
    },
  } as unknown as Driver

  const harness: BridgeHarness = {
    driver,
    started,
    encoderOptions,
    stopped,
    viewports,
    renderRatios,
    calls,
    setViewportFacts: (facts: PageViewportFacts) => { viewportFacts = facts },
    viewportMeasurements: () => measurements,
    onError,
    tabListings: () => listings,
    renderRatioApplies: requested => requested,
    failNextRenderRatio: (failure: Error) => { ratioFailure = failure },
    setTabs: (next: BrowserTabInfo[]) => { tabs = next },
    scroll: () => {
      for (const listener of [...scrollListeners]) listener()
    },
    captures,
    failNextCapture: (failure: Error) => { captureFailure = failure },
    setCaptureAnswer: (data: string) => { captureData = data },
    holdCaptures: (gate: Promise<void>) => { captureGate = gate },
    releaseCaptures: () => { captureGate = undefined },
    emit: (frame: ScriptedFrame, tabId = 'tab-1') => {
      const event: ScreencastFrameEvent = {
        data: frame.data,
        sessionId: 1,
        metadata: {
          ...(frame.deviceWidth === undefined ? {} : { deviceWidth: frame.deviceWidth }),
          ...(frame.deviceHeight === undefined ? {} : { deviceHeight: frame.deviceHeight }),
        },
      }
      for (const listener of [...listeners]) listener(event, tabId)
    },
  }
  return harness
}

/** One CDP command the fake browser answered, with the session it was addressed at. */
interface RecordedCommand {
  method: string
  params: Record<string, unknown> | undefined
  sessionId: string | undefined
}

/** A fake CDP client plus the log and the event fan-out of what it was asked. */
interface FakeCdp {
  client: unknown
  /** Every command, in order. */
  calls: RecordedCommand[]
  /** How many times one CDP event has a handler attached. */
  listenersOn: (method: string) => number
  /** Deliver a CDP event to whoever is subscribed. */
  emit: (method: string, params: Record<string, unknown>, sessionId?: string) => void
  /** Answers `Target.getTargets` with these pages. */
  setTargets: (targets: readonly { targetId: string, url: string, title: string }[]) => void
  /** Fail the first page command addressed at these sessions, as a lost renderer does. */
  killSession: (sessionId: string) => void
}

/**
 * Build a fake CDP client with a working command surface and event dispatch.
 * @returns the fake, its log, and the controls the tests drive it with.
 */
function makeFakeCdp(): FakeCdp {
  const calls: RecordedCommand[] = []
  const handlers = new Map<string, Set<(event: { method: string, params: Record<string, unknown>, sessionId?: string }) => void>>()
  const dead = new Set<string>()
  const failed = new Set<string>()
  let targets: readonly { targetId: string, url: string, title: string }[] = []

  const handle = async (method: string, params?: Record<string, unknown>, sessionId?: string): Promise<Record<string, unknown>> => {
    calls.push({ method, params, sessionId })
    if (method === 'Target.getTargets') return { targetInfos: targets.map(target => ({ ...target, type: 'page' })) }
    if (method === 'Target.attachToTarget') return { sessionId: `ATTACHED-${String(params?.targetId)}` }
    if (sessionId !== undefined && dead.has(sessionId) && !failed.has(sessionId)) {
      failed.add(sessionId)
      // The exact refusal a discarded renderer produces, so the driver's own
      // dead-session recognition is what decides whether this heals.
      throw new Error(`Page.captureScreenshot failed (-32001): Session with given id not found.`)
    }
    if (method === 'Runtime.evaluate') return { result: { objectId: `global-${sessionId ?? ''}` } }
    return {}
  }

  const client = {
    isOpen: true,
    send: async (method: string, params?: Record<string, unknown>, sessionId?: string): Promise<Record<string, unknown>> => await handle(method, params, sessionId),
    sendObject: async (method: string, params?: Record<string, unknown>, sessionId?: string): Promise<Record<string, unknown>> => await handle(method, params, sessionId),
    on: (method: string, handler: (event: { method: string, params: Record<string, unknown>, sessionId?: string }) => void): (() => void) => {
      const set = handlers.get(method) ?? new Set()
      set.add(handler)
      handlers.set(method, set)
      return () => { set.delete(handler) }
    },
    dispose: (): void => {},
  }

  return {
    client,
    calls,
    listenersOn: method => handlers.get(method)?.size ?? 0,
    emit: (method, params, sessionId) => {
      for (const handler of [...(handlers.get(method) ?? [])]) handler({ method, params, sessionId })
    },
    setTargets: next => { targets = next },
    killSession: sessionId => { dead.add(sessionId) },
  }
}

/** The private surface the driver-level cases reach into, as `session-healing.test.ts` does. */
interface DriverInternals {
  client: unknown
  tabs: Map<string, BrowserTabInfo>
  selectedTabId: string | undefined
  process: unknown
  deviceScaleFactor: number | undefined
}

/** A real driver wired to a fake browser, plus that fake. */
interface DriverHarness {
  driver: Driver
  cdp: FakeCdp
}

/**
 * Build a driver over a seeded tab model and a fake CDP connection.
 *
 * The seeds are inserted exactly as a live launch leaves them, so the tab
 * resolution and command construction under test are the shipped ones; the
 * executable path is impossible on purpose, so a test that ever reaches a launch
 * fails loudly instead of opening a browser on the maintainer's desktop.
 * @param options - the tabs to seed, and the page the fake browser still reports.
 * @returns the driver and its fake browser.
 */
function makeDriverHarness(options: { tabs?: BrowserTabInfo[], targets?: readonly { targetId: string, url: string, title: string }[] } = {}): DriverHarness {
  const tabs = options.tabs ?? [makeTab()]
  const cdp = makeFakeCdp()
  cdp.setTargets(options.targets ?? [{ targetId: 'TARGET-1', url: 'https://example.com/', title: 'Example Domain' }])
  const driver = new BrowserDriver({ executablePath: '/definitely/not/a/browser' })
  const internals = driver as unknown as DriverInternals
  internals.client = cdp.client
  for (const tab of tabs) internals.tabs.set(tab.id, tab)
  internals.selectedTabId = tabs[0]?.id
  return { driver, cdp }
}

/** Every driver built here, disposed exactly once after each case. */
const liveDrivers: Driver[] = []

/**
 * Temp profile directories this file created, removed after each case.
 *
 * The driver makes the profile directory before it spawns, and the spawn here is
 * mocked, so nothing else would ever clean it up. Kept as a list rather than a
 * fixed name so two cases in one run cannot collide.
 */
const tempDirs: string[] = []

/** Register a driver for teardown. */
function track(driver: Driver): Driver {
  liveDrivers.push(driver)
  return driver
}

beforeEach(() => {
  vi.useFakeTimers()
  launches.length = 0
})

afterEach(async () => {
  for (const driver of liveDrivers.splice(0)) await driver.dispose()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  vi.useRealTimers()
})

/**
 * Build a child process stand-in that behaves like the one a relaunch kills.
 *
 * It reports an `exit` when killed, so a restart does not sit out its whole wait
 * budget - and, for the same reason, a restart started without awaiting stays
 * genuinely in flight until something settles it.
 * @returns the fake child, shaped as the driver holds it.
 */
function makeFakeChild(): EventEmitter & { exitCode: number | null, kill: () => boolean } {
  const child = new EventEmitter() as EventEmitter & { exitCode: number | null, kill: () => boolean }
  child.exitCode = null
  child.kill = () => {
    child.exitCode = 0
    process.nextTick(() => { child.emit('exit', 0, Buffer.alloc(0)) })
    return true
  }
  return child
}

/**
 * Build a driver whose launch is guaranteed to reach `spawn` and then fail.
 *
 * `process.execPath` exists and is executable on every machine, so the driver's
 * own executable probe passes and execution reaches the (mocked) spawn — which
 * is the only way to read the command line the driver would have used.
 * @returns the driver, registered for teardown.
 */
function makeLaunchingDriver(): Driver {
  const userDataDir = mkdtempSync(join(tmpdir(), 'dsh-sidebrowser-scale-test-'))
  tempDirs.push(userDataDir)
  const driver = new BrowserDriver({
    executablePath: process.execPath,
    port: 65_000 + Math.floor(Math.random() * 2_000),
    // A real temp directory rather than a name built from the pid: the driver
    // creates the profile directory before spawning, so a hard-coded path left one
    // empty directory behind per run and per pid. Measured: 86 of them, and the
    // same leak in `launch.test.ts`. `tempDirs` removes it in `afterEach`.
    userDataDir,
  })
  return track(driver)
}

describe('starting the live view', () => {
  it('does not throw when no page is open yet', async () => {
    // The sidebar routinely connects before the browser does — it is a panel in
    // a conversation, not a button that launches a browser. A start that threw
    // here would leave the live view dead for the rest of the session, because
    // nothing would ever ask again.
    const harness = makeBridgeHarness({ tabs: [] })
    const bridge = new ScreencastBridge(harness.driver)
    await expect(bridge.start()).resolves.toBeUndefined()
    expect(bridge.running).toBe(true)
    expect(harness.started).toEqual([])
    bridge.stop()
  })

  it('starts a screencast on the selected tab, not the first one', async () => {
    // A frame of tab 1 in the live view while every control acts on tab 2 shows
    // the user the wrong page — the exact bug the poll path already guards.
    const harness = makeBridgeHarness({
      tabs: [makeTab({ id: 'tab-1', selected: false }), makeTab({ id: 'tab-2', sessionId: 'SESSION-2', selected: true })],
    })
    const bridge = new ScreencastBridge(harness.driver)
    await bridge.start()
    expect(harness.started).toEqual(['tab-2'])
    bridge.stop()
  })

  it('picks the screencast up once a tab appears', async () => {
    // The recovery half of the cold start: no throw is only useful if the
    // bridge then starts by itself once there is something to mirror.
    const harness = makeBridgeHarness({ tabs: [] })
    const bridge = new ScreencastBridge(harness.driver)
    await bridge.start()
    harness.setTabs([makeTab()])
    await vi.advanceTimersByTimeAsync(500)
    expect(harness.started).toEqual(['tab-1'])
    bridge.stop()
  })

  it('re-syncs instead of starting a second screencast when start is called again', async () => {
    // Two `Page.startScreencast` calls for one tab would restart Chrome's
    // encoder under a subscriber that already has the old one attached.
    const harness = makeBridgeHarness()
    const bridge = new ScreencastBridge(harness.driver)
    await bridge.start()
    await bridge.start()
    expect(harness.started).toEqual(['tab-1'])
    bridge.stop()
  })

  it('reports a refused screencast and tries again on the next tick', async () => {
    // A screencast that gave up after one failure would never come back, and
    // the user would be left staring at a frozen view with nothing in the log.
    const harness = makeBridgeHarness()
    let refuse = true
    const driver = {
      ...(harness.driver as unknown as Record<string, unknown>),
      startScreencast: async (_options: ScreencastOptions, tabId?: string): Promise<void> => {
        if (refuse) throw new BrowserError('no-tab', 'the page is not ready')
        if (tabId !== undefined) harness.started.push(tabId)
      },
    } as unknown as Driver
    const bridge = new ScreencastBridge(driver, { onError: harness.onError })
    await bridge.start()
    expect(harness.started).toEqual([])
    expect(harness.onError).toHaveBeenCalledTimes(1)
    refuse = false
    await vi.advanceTimersByTimeAsync(500)
    expect(harness.started).toEqual(['tab-1'])
    bridge.stop()
  })
})

describe('frames reaching listeners', () => {
  it('delivers each frame with its real pixel size', async () => {
    // The size is what lets the client scale the picture without decoding it, and
    // it must be Chrome's own device pixels - not the CSS viewport and not a
    // size the bridge invented.
    const harness = makeBridgeHarness()
    const bridge = new ScreencastBridge(harness.driver)
    const frames: ScreencastFrame[] = []
    bridge.onFrame(frame => frames.push(frame))
    await bridge.start()
    harness.emit({ data: 'AAAA', deviceWidth: 1280, deviceHeight: 720 })
    expect(frames).toMatchObject([{ data: 'AAAA', width: 1280, height: 720, tabId: 'tab-1' }])
    bridge.stop()
  })

  it('tags a frame with the tab it came from', async () => {
    // Without the tag a transport cannot tell a late frame of the previous page
    // from the current one, and the user sees the wrong tab's content.
    const harness = makeBridgeHarness()
    const bridge = new ScreencastBridge(harness.driver)
    const frames: ScreencastFrame[] = []
    bridge.onFrame(frame => frames.push(frame))
    await bridge.start()
    harness.emit({ data: 'BBBB', deviceWidth: 800, deviceHeight: 600 }, 'tab-2')
    expect(frames[0]?.tabId).toBe('tab-2')
    bridge.stop()
  })

  it('never re-encodes, resizes or otherwise touches the bytes', async () => {
    // Any processing here is exactly the cost the screencast exists to avoid;
    // the payload must reach the client byte-for-byte.
    const harness = makeBridgeHarness()
    const bridge = new ScreencastBridge(harness.driver)
    const frames: ScreencastFrame[] = []
    bridge.onFrame(frame => frames.push(frame))
    await bridge.start()
    const payload = 'data:image/jpeg;base64,AAAA'.repeat(64)
    harness.emit({ data: payload, deviceWidth: 640, deviceHeight: 480 })
    expect(frames[0]?.data).toBe(payload)
    bridge.stop()
  })

  it('falls back to the last known size when Chrome sends no metadata', async () => {
    // A frame with no size would be published as 0x0 and the client would scale
    // it to nothing. The previous frame of the same tab is the best available
    // truth and costs no round trip to Chrome.
    const harness = makeBridgeHarness()
    const bridge = new ScreencastBridge(harness.driver)
    const frames: ScreencastFrame[] = []
    bridge.onFrame(frame => frames.push(frame))
    await bridge.start()
    harness.emit({ data: 'AAAA', deviceWidth: 900, deviceHeight: 600 })
    harness.emit({ data: 'BBBB' })
    expect(frames[1]).toMatchObject({ data: 'BBBB', width: 900, height: 600 })
    bridge.stop()
  })

  it('stops delivering to a listener once its disposer runs', async () => {
    // Each WebSocket connection subscribes and unsubscribes on its own; a
    // disposer that leaked would keep every closed connection's pictures alive
    // in the Host.
    const harness = makeBridgeHarness()
    const bridge = new ScreencastBridge(harness.driver)
    const frames: ScreencastFrame[] = []
    const off = bridge.onFrame(frame => frames.push(frame))
    await bridge.start()
    harness.emit({ data: 'AAAA', deviceWidth: 100, deviceHeight: 100 })
    off()
    harness.emit({ data: 'BBBB', deviceWidth: 100, deviceHeight: 100 })
    expect(frames).toHaveLength(1)
    bridge.stop()
  })

  it('keeps delivering when one listener throws', async () => {
    // Listeners are third-party code here too: one transport failing to encode
    // must not blind the others, and must not stop the ack flow for the next
    // frame.
    const harness = makeBridgeHarness()
    const bridge = new ScreencastBridge(harness.driver)
    const frames: ScreencastFrame[] = []
    bridge.onFrame(() => { throw new Error('this transport is broken') })
    bridge.onFrame(frame => frames.push(frame))
    await bridge.start()
    harness.emit({ data: 'AAAA', deviceWidth: 100, deviceHeight: 100 })
    harness.emit({ data: 'BBBB', deviceWidth: 100, deviceHeight: 100 })
    expect(frames).toHaveLength(2)
    bridge.stop()
  })
})

describe('viewport', () => {
  it('forwards a clamped size for the live tab', async () => {
    // The size comes from a client message describing a panel mid-resize; an
    // unbounded one either renders an unusable page or is refused outright, and
    // the live view would lose every frame with no clue why. A ratio change
    // re-applies it (the browser restarted), so what is pinned is that EVERY
    // request Chrome sees is clamped, not how many of them there are.
    const harness = makeBridgeHarness()
    const bridge = new ScreencastBridge(harness.driver)
    await bridge.start()
    await bridge.setViewport({ width: 10, height: 99_999, deviceScaleFactor: 9 })
    expect(harness.viewports.length).toBeGreaterThan(0)
    for (const request of harness.viewports) {
      expect(request.size).toEqual({ width: 200, height: 4000, deviceScaleFactor: 3 })
      expect(request.tabId).toBe('tab-1')
    }
    bridge.stop()
  })

  it('clears the override when given nothing', async () => {
    // The client resizes its panel back to "follow the page"; without the clear
    // the mirrored page would stay stuck at the sidebar's tiny viewport forever.
    const harness = makeBridgeHarness()
    const bridge = new ScreencastBridge(harness.driver)
    await bridge.start()
    await bridge.setViewport({ width: 400, height: 300, deviceScaleFactor: 1 })
    await bridge.setViewport(undefined)
    expect(harness.viewports.at(-1)).toEqual({ size: undefined, tabId: 'tab-1' })
    bridge.stop()
  })

  it('re-applies the requested size to the next tab the user selects', async () => {
    // Otherwise the sidebar would mirror one page at panel size and the next at
    // its full desktop size, which reads as the view randomly jumping.
    const harness = makeBridgeHarness()
    const bridge = new ScreencastBridge(harness.driver)
    await bridge.start()
    await bridge.setViewport({ width: 420, height: 720, deviceScaleFactor: 2 })
    harness.setTabs([
      makeTab({ id: 'tab-1', selected: false }),
      makeTab({ id: 'tab-2', sessionId: 'SESSION-2', selected: true }),
    ])
    await vi.advanceTimersByTimeAsync(500)
    expect(harness.viewports.at(-1)).toEqual({ size: { width: 420, height: 720, deviceScaleFactor: 2 }, tabId: 'tab-2' })
    bridge.stop()
  })

  it('remembers a size requested before any tab exists', async () => {
    // The client sets its viewport as it opens, which is before the browser has
    // a page. The request must not be lost - and must not need a page to be
    // remembered.
    const harness = makeBridgeHarness({ tabs: [] })
    const bridge = new ScreencastBridge(harness.driver)
    await bridge.start()
    await expect(bridge.setViewport({ width: 360, height: 640, deviceScaleFactor: 1 })).resolves.toBeUndefined()
    harness.setTabs([makeTab()])
    await vi.advanceTimersByTimeAsync(500)
    expect(harness.viewports).toEqual([{ size: { width: 360, height: 640, deviceScaleFactor: 1 }, tabId: 'tab-1' }])
    bridge.stop()
  })

  it('propagates a refused override instead of absorbing it', async () => {
    // A caller that asked for a size deserves to learn it was refused. The
    // screencast survives either way: a refusal costs resolution, not frames.
    const harness = makeBridgeHarness()
    const driver = {
      ...(harness.driver as unknown as Record<string, unknown>),
      setDeviceMetrics: async (): Promise<void> => {
        throw new BrowserError('emulation-failed', 'Emulation.setDeviceMetricsOverride failed (-32000): not supported')
      },
    } as unknown as Driver
    const bridge = new ScreencastBridge(driver)
    await bridge.start()
    await expect(bridge.setViewport({ width: 400, height: 300, deviceScaleFactor: 1 })).rejects.toThrow('not supported')
    expect(bridge.running).toBe(true)
    bridge.stop()
  })
})

describe('following tab switches', () => {
  it('stops the old screencast, starts the new one, and says so', async () => {
    // The live view has exactly one screen, and the user chose which. Leaving
    // both running would keep paying for frames of a page nobody is looking at.
    const harness = makeBridgeHarness()
    const bridge = new ScreencastBridge(harness.driver)
    const changes: string[] = []
    bridge.onTabChange(tabId => changes.push(tabId))
    await bridge.start()
    harness.setTabs([makeTab({ id: 'tab-1', selected: false }), makeTab({ id: 'tab-2', sessionId: 'SESSION-2', selected: true })])
    await vi.advanceTimersByTimeAsync(500)
    expect(harness.stopped).toEqual(['tab-1'])
    expect(harness.started).toEqual(['tab-1', 'tab-2'])
    // The first start is a change too: a transport that only learns about tabs
    // through this hook must hear about the tab it is showing from the outset.
    expect(changes).toEqual(['tab-1', 'tab-2'])
    bridge.stop()
  })

  it('re-arms when the same tab comes back on a new session', async () => {
    // A renderer swap keeps the tab id and replaces the session id. Keying on
    // the tab alone would leave the screencast aimed at a session Chrome no
    // longer sends frames for: the live view would simply go quiet.
    const harness = makeBridgeHarness()
    const bridge = new ScreencastBridge(harness.driver)
    await bridge.start()
    harness.setTabs([makeTab({ id: 'tab-1', sessionId: 'SESSION-REPLACED' })])
    await vi.advanceTimersByTimeAsync(500)
    expect(harness.stopped).toEqual(['tab-1'])
    expect(harness.started).toEqual(['tab-1', 'tab-1'])
    bridge.stop()
  })

  it('does not restart while the selection is unchanged', async () => {
    // A poll that re-issued `Page.startScreencast` every 500 ms would restart
    // Chrome's encoder continuously and never deliver a stable stream.
    const harness = makeBridgeHarness()
    const bridge = new ScreencastBridge(harness.driver)
    await bridge.start()
    await vi.advanceTimersByTimeAsync(2500)
    expect(harness.started).toEqual(['tab-1'])
    expect(harness.stopped).toEqual([])
    bridge.stop()
  })
})

describe('teardown', () => {
  it('stops the Chrome screencast and the tab poll', async () => {
    // A bridge that kept polling after stop would restart the very screencast it
    // was told to end, and the client would keep paying for frames of a page it
    // has stopped showing.
    const harness = makeBridgeHarness()
    const bridge = new ScreencastBridge(harness.driver)
    await bridge.start()
    bridge.stop()
    // The Chrome-side stop is issued in the background (teardown cannot await),
    // so the tick that flushes it is also what proves it completed.
    await vi.advanceTimersByTimeAsync(1)
    expect(harness.stopped).toEqual(['tab-1'])
    const listings = harness.tabListings()
    await vi.advanceTimersByTimeAsync(5000)
    expect(harness.tabListings()).toBe(listings)
    expect(bridge.running).toBe(false)
  })

  it('releases listeners and the requested viewport', async () => {
    // Complete release is the point of stop: no frames, no viewport, and no
    // callbacks left holding a reference to a transport that is going away.
    const harness = makeBridgeHarness()
    const bridge = new ScreencastBridge(harness.driver)
    const frames: ScreencastFrame[] = []
    bridge.onFrame(frame => frames.push(frame))
    await bridge.start()
    await bridge.setViewport({ width: 400, height: 300, deviceScaleFactor: 1 })
    bridge.stop()
    harness.emit({ data: 'AAAA', deviceWidth: 100, deviceHeight: 100 })
    expect(frames).toEqual([])
    await bridge.start()
    harness.setTabs([makeTab({ id: 'tab-1', selected: false }), makeTab({ id: 'tab-2', sessionId: 'SESSION-2', selected: true })])
    await vi.advanceTimersByTimeAsync(500)
    // The viewport was released too, so the new tab is mirrored at its own size
    // rather than silently inheriting a size nobody asked for any more.
    expect(harness.viewports).toHaveLength(1)
    bridge.stop()
  })

  it('refuses to start again after dispose', async () => {
    // A disposed bridge has no transport behind it. Resurrecting one would
    // stream frames into a socket the Host has already closed; failing loudly
    // turns that into a bug report instead of a silent leak.
    const harness = makeBridgeHarness()
    const bridge = new ScreencastBridge(harness.driver)
    await bridge.start()
    bridge.dispose()
    await vi.advanceTimersByTimeAsync(1)
    expect(bridge.running).toBe(false)
    await expect(bridge.start()).rejects.toMatchObject({ code: 'disposed' })
    // Idempotent, and still no error the second time.
    expect(() => { bridge.dispose() }).not.toThrow()
  })
})

describe('driver screencast plumbing', () => {
  beforeEach(() => {
    // Real timers again: the driver deliberately sleeps 150 ms before releasing
    // Chrome's profile lock when it shuts down, and a faked timer would hang
    // every teardown waiting for a tick that never comes.
    vi.useRealTimers()
  })

  it('starts a JPEG screencast by default', async () => {
    // A pushed frame is a picture of a moving page, not a document: JPEG is a
    // fraction of the bytes at a quality no one can distinguish here.
    const { driver, cdp } = makeDriverHarness()
    track(driver)
    await driver.startScreencast()
    const start = cdp.calls.find(call => call.method === 'Page.startScreencast')
    expect(start?.params).toMatchObject({ format: 'jpeg' })
    expect(start?.sessionId).toBe('SESSION-1')
  })

  it('passes the caller\'s encoder bounds through and drops unusable ones', async () => {
    // One bad field would otherwise abort the whole command and leave the live
    // view with no frames at all, for a setting the user probably never touched.
    const { driver, cdp } = makeDriverHarness()
    track(driver)
    await driver.startScreencast({ format: 'png', quality: Number.NaN, maxWidth: 800, maxHeight: 600, everyNthFrame: 1 })
    expect(cdp.calls.find(call => call.method === 'Page.startScreencast')?.params).toEqual({
      format: 'png',
      maxWidth: 800,
      maxHeight: 600,
      everyNthFrame: 1,
    })
  })

  it('stops a running stream before starting another on the same tab', async () => {
    // Chrome answers `-32000 Screencast is already active` to a second stream, and
    // a caller that gets that rejection cannot tell it from "nothing is
    // streaming" - which is exactly how the live view came to retry the start on
    // every 500 ms tick, forever, disturbing the running encoder each time.
    //
    // Measured on cn.bing.com before this was fixed: 16 of 17 start attempts
    // rejected at 1.9 attempts a second, and the panel alternated between two
    // frame contents 36 times in 20 s with no input at all - one of them the
    // page's own background with its content missing, because every attempt made
    // Chrome emit a fresh frame of the instant it was made.
    const { driver, cdp } = makeDriverHarness()
    track(driver)
    await driver.startScreencast()
    await driver.startScreencast()
    expect(cdp.calls.map(call => call.method)).toEqual([
      'Page.startScreencast',
      'Page.stopScreencast',
      'Page.startScreencast',
    ])
  })

  it('leaves a stopped tab alone when it starts a screencast for another', async () => {
    // The stop is scoped to the tab being started, so a stream on a different tab
    // is not collateral: the panel switching back to it must find it still live.
    const { driver, cdp } = makeDriverHarness({
      tabs: [makeTab({ id: 'tab-1' }), makeTab({ id: 'tab-2', sessionId: 'SESSION-2', selected: false })],
    })
    track(driver)
    await driver.startScreencast({}, 'tab-1')
    cdp.calls.length = 0
    await driver.startScreencast({}, 'tab-2')
    expect(cdp.calls.filter(call => call.method === 'Page.stopScreencast')).toEqual([])
  })

  it('acknowledges each frame and hands it to the listener with its tab', async () => {
    // The ack is the whole protocol: Chrome sends nothing else until the Host
    // confirms the previous frame. Acking with the wrong id - Chrome's frame id
    // lives in `params`, the flat session id on the envelope - wedges the
    // encoder permanently.
    const { driver, cdp } = makeDriverHarness()
    track(driver)
    const seen: { data: string, sessionId: number, metadata: unknown, tabId: string }[] = []
    driver.onScreencastFrame((event, tabId) => seen.push({ data: event.data, sessionId: event.sessionId, metadata: event.metadata, tabId }))
    await driver.startScreencast()
    cdp.emit('Page.screencastFrame', { data: 'AAAA', sessionId: 7, metadata: { deviceWidth: 1280, deviceHeight: 720, pageScaleFactor: 1 } }, 'SESSION-1')
    expect(seen).toEqual([{ data: 'AAAA', sessionId: 7, metadata: { deviceWidth: 1280, deviceHeight: 720, pageScaleFactor: 1 }, tabId: 'tab-1' }])
    const ack = cdp.calls.find(call => call.method === 'Page.screencastFrameAck')
    expect(ack?.params).toEqual({ sessionId: 7 })
    expect(ack?.sessionId).toBe('SESSION-1')
  })

  it('acknowledges frames for a session it never started, and delivers them to nobody', async () => {
    // An unacknowledged frame leaves Chrome's encoder wedged, and answering a
    // stray frame costs nothing; delivering it would put a page the user has
    // moved on from into the live view.
    const { driver, cdp } = makeDriverHarness()
    track(driver)
    const seen: string[] = []
    driver.onScreencastFrame(event => seen.push(event.data))
    await driver.startScreencast()
    cdp.emit('Page.screencastFrame', { data: 'STRAY', sessionId: 3 }, 'SESSION-SOMEONE-ELSE')
    expect(seen).toEqual([])
    expect(cdp.calls.find(call => call.method === 'Page.screencastFrameAck')?.params).toEqual({ sessionId: 3 })
  })

  it('keeps one subscription however many times a screencast is started', async () => {
    // A second listener would deliver every frame twice, which is the exact
    // bandwidth doubling a restart is supposed to avoid.
    const { driver, cdp } = makeDriverHarness()
    track(driver)
    const seen: string[] = []
    driver.onScreencastFrame(event => seen.push(event.data))
    await driver.startScreencast()
    await driver.startScreencast({ quality: 60 })
    expect(cdp.listenersOn('Page.screencastFrame')).toBe(1)
    cdp.emit('Page.screencastFrame', { data: 'AAAA', sessionId: 1 }, 'SESSION-1')
    expect(seen).toEqual(['AAAA'])
  })

  it('stops delivering once the screencast is stopped, and releases the subscription', async () => {
    // A released subscriber is what lets the next tab re-arm cleanly; a
    // retained one would keep Chrome's encoder pushing into nothing.
    const { driver, cdp } = makeDriverHarness()
    track(driver)
    const seen: string[] = []
    driver.onScreencastFrame(event => seen.push(event.data))
    await driver.startScreencast()
    await driver.stopScreencast()
    cdp.emit('Page.screencastFrame', { data: 'LATE', sessionId: 2 }, 'SESSION-1')
    expect(seen).toEqual([])
    expect(cdp.listenersOn('Page.screencastFrame')).toBe(0)
  })

  it('reports no-tab for every screencast and input command when no page is open', async () => {
    // `no-tab` is the code the routes and tools branch on to tell the user to
    // open something; a raw protocol error would read as an internal fault.
    const { driver } = makeDriverHarness({ tabs: [] })
    track(driver)
    const expected = 'there is no page open; open one first'
    await expect(driver.startScreencast()).rejects.toMatchObject({ code: 'no-tab', message: expected })
    await expect(driver.stopScreencast()).rejects.toMatchObject({ code: 'no-tab' })
    await expect(driver.dispatchMouse({ type: 'mouseMoved', x: 1, y: 1 })).rejects.toMatchObject({ code: 'no-tab' })
    await expect(driver.dispatchKey({ type: 'keyDown', key: 'a' })).rejects.toMatchObject({ code: 'no-tab' })
    await expect(driver.setDeviceMetrics({ width: 400, height: 300 })).rejects.toMatchObject({ code: 'no-tab' })
  })

  it('clamps a viewport override and clears it on request', async () => {
    // The live view needs this to be one value: a panel mid-resize sends slivers
    // and fractions, and Chrome either renders an unusable page or refuses.
    const { driver, cdp } = makeDriverHarness()
    track(driver)
    await driver.setDeviceMetrics({ width: 5, height: 12_345, deviceScaleFactor: 0.25 })
    expect(cdp.calls.find(call => call.method === 'Emulation.setDeviceMetricsOverride')?.params).toEqual({
      width: 200,
      height: 4000,
      deviceScaleFactor: 1,
      mobile: false,
    })
    await driver.setDeviceMetrics({ width: Number.NaN, height: Number.POSITIVE_INFINITY, deviceScaleFactor: Number.NaN })
    expect(cdp.calls.filter(call => call.method === 'Emulation.setDeviceMetricsOverride').at(-1)?.params).toEqual({
      width: 1280,
      height: 800,
      deviceScaleFactor: 1,
      mobile: false,
    })
    await driver.setDeviceMetrics(undefined)
    expect(cdp.calls.some(call => call.method === 'Emulation.clearDeviceMetricsOverride')).toBe(true)
  })

  it('reports a refused override as a BrowserError rather than a raw protocol failure', async () => {
    // Routes map BrowserError onto a meaningful status; a bare CDP error would
    // become a generic 500 the user cannot act on.
    const { driver, cdp } = makeDriverHarness()
    track(driver)
    cdp.client = {
      ...(cdp.client as Record<string, unknown>),
      send: async (method: string, params?: Record<string, unknown>, sessionId?: string): Promise<Record<string, unknown>> => {
        if (method.startsWith('Emulation.')) throw new Error(`${method} failed (-32000): Method not supported`)
        return {}
      },
    }
    const internals = driver as unknown as DriverInternals
    internals.client = cdp.client
    await expect(driver.setDeviceMetrics({ width: 400, height: 300 })).rejects.toMatchObject({ code: 'emulation-failed' })
  })

  it('forwards a raw mouse gesture without inventing fields', async () => {
    // The live view needs what a hand does - hover, drag with buttons held,
    // wheel over a specific point - and each is one CDP event.
    const { driver, cdp } = makeDriverHarness()
    track(driver)
    await driver.dispatchMouse({ type: 'mouseWheel', x: 40, y: 60, deltaX: 0, deltaY: -120 })
    await driver.dispatchMouse({ type: 'mousePressed', x: 40, y: 60, button: 'right', clickCount: 1 })
    expect(cdp.calls.filter(call => call.method === 'Input.dispatchMouseEvent').map(call => call.params)).toEqual([
      { type: 'mouseWheel', x: 40, y: 60, deltaX: 0, deltaY: -120 },
      { type: 'mousePressed', x: 40, y: 60, button: 'right', clickCount: 1 },
    ])
  })

  it('puts the panel ratio on the Chrome command line', async () => {
    // The whole fix in one assertion: `Emulation.setDeviceMetricsOverride`'s
    // `deviceScaleFactor` does not enlarge a screencast frame (measured: a
    // 750x658 page emulated at dsf 3 still produces 750x658 pixels), and this
    // process-wide flag is what does. A ratio that only ever reaches the page
    // and not the process is a ratio the picture never gets.
    vi.useRealTimers()
    const driver = makeLaunchingDriver()
    // Reported before the launch it applies to: the panel states its ratio
    // before the first page opens, and a caller that sized its frame caps from
    // "1" here would then hold 1x caps on a browser about to render at 2x.
    expect(await driver.setDeviceScaleFactor(2)).toBe(2)
    const launch = (driver as unknown as { launch(): Promise<void> }).launch.bind(driver)
    await launch().catch(() => undefined)
    expect(launches).toHaveLength(1)
    expect(launches[0]).toContain('--force-device-scale-factor=2')
  })

  it('restarts Chrome at the new ratio, and says so when it cannot', async () => {
    // The flag cannot be set on a running browser, so a ratio change costs a
    // restart. The caller is told what the browser ended up at either way: a
    // bridge that trusted the request instead of the answer would publish
    // double-size frames for a browser still rendering at 1x.
    vi.useRealTimers()
    const driver = makeLaunchingDriver()
    const internals = driver as unknown as DriverInternals
    // A child that behaves like the one `shutdownBrowser` kills: it reports an
    // exit so the restart does not wait out its whole budget.
    const child = new EventEmitter() as EventEmitter & { exitCode: number | null, kill: () => boolean }
    child.exitCode = null
    child.kill = () => {
      child.exitCode = 0
      process.nextTick(() => { child.emit('exit', 0, Buffer.alloc(0)) })
      return true
    }
    internals.process = child
    // The launch fails on the mocked spawn, which is the point: the command line
    // it produced is what carries the flag.
    await expect(driver.setDeviceScaleFactor(2)).rejects.toThrow()
    expect(launches).toHaveLength(1)
    expect(launches[0]).toContain('--force-device-scale-factor=2')
  })

  it('clamps the render ratio and forgets it when it cannot be applied', async () => {
    const { driver } = makeDriverHarness()
    track(driver)
    // The browser this driver sees is not one it launched (no child process), so
    // a ratio it cannot enforce is reported as 1 — never as the request.
    expect(await driver.setDeviceScaleFactor(9)).toBe(1)
    const internals = driver as unknown as DriverInternals
    expect(internals.deviceScaleFactor).toBe(3)
    expect(await driver.setDeviceScaleFactor(3)).toBe(1)
    // 1 is Chrome's own default and is stored as "unset", so a panel on a 1x
    // display - the majority - asks for the ratio the browser already has and
    // pays nothing. Getting that wrong restarted a perfectly good browser.
    expect(await driver.setDeviceScaleFactor(Number.NaN)).toBe(1)
    expect(internals.deviceScaleFactor).toBeUndefined()
  })

  it('refuses a ratio change after dispose', async () => {
    // A disposed driver has no browser to reconfigure; relaunching one would
    // strand an invisible debug-enabled Chrome on the user's desktop.
    const { driver } = makeDriverHarness()
    await driver.dispose()
    await expect(driver.setDeviceScaleFactor(2)).rejects.toMatchObject({ code: 'disposed' })
  })

  it('publishes the restart, so the blank screen is never silent', async () => {
    // The promise to the user: a resolution change restarts Chrome (measured
    // 2594ms, and it discards a half-typed message), and the panel gets to say
    // so. Pinned here because both halves fail quietly - a flag that is set
    // after the restart, or cleared only on success, would leave the panel
    // either warning about nothing or warning about nothing again.
    vi.useRealTimers()
    const driver = makeLaunchingDriver()
    const internals = driver as unknown as DriverInternals
    internals.process = makeFakeChild()
    const seen: boolean[] = []
    driver.onRestartChange(restarting => seen.push(restarting))
    expect(driver.isRestarting()).toBe(false)
    // The launch fails on the mocked spawn; the flag must still settle.
    await expect(driver.setDeviceScaleFactor(1.5)).rejects.toThrow()
    expect(seen).toEqual([true, false])
    expect(driver.isRestarting()).toBe(false)
  })

  it('keeps publishing the restart level while it is in flight', async () => {
    // Transitions alone are not enough for a state route that polls: something
    // reading the level during the 2.6s has to see true, or the warning the
    // panel shows never appears in the first place.
    vi.useRealTimers()
    const driver = makeLaunchingDriver()
    const internals = driver as unknown as DriverInternals
    internals.process = makeFakeChild()
    const during: boolean[] = []
    const pending = driver.setDeviceScaleFactor(2).catch(() => undefined)
    // The restart is in flight from the call until it settles, so a read taken
    // here must see it - no timer, no awaiting, just the level.
    during.push(driver.isRestarting())
    await pending
    during.push(driver.isRestarting())
    expect(during).toEqual([true, false])
    expect(launches).toHaveLength(1)
    // The launch really happened: a "fix" that skipped the restart to be quick
    // would leave the flag contract intact while putting every frame back at CSS
    // size, which is the blur this whole path exists to remove.
    expect(launches[0]).toContain('--force-device-scale-factor=2')
  })

  it('stops telling restart consumers once the driver is disposed', async () => {
    // A retained callback would hold whatever the Host has watching it alive
    // past the browser it was describing.
    const { driver } = makeDriverHarness()
    track(driver)
    const listener = vi.fn()
    driver.onRestartChange(listener)
    await driver.dispose()
    expect(driver.isRestarting()).toBe(false)
    expect(listener).not.toHaveBeenCalled()
  })

  it('keeps a listener that throws from stranding the restart state', async () => {
    // A consumer is third-party code here too: its failure must not turn a
    // finished restart into a failed one, or leave the flag stuck on forever.
    vi.useRealTimers()
    const driver = makeLaunchingDriver()
    const internals = driver as unknown as DriverInternals
    internals.process = makeFakeChild()
    driver.onRestartChange(() => { throw new Error('this consumer is broken') })
    await driver.setDeviceScaleFactor(2).catch(() => undefined)
    expect(driver.isRestarting()).toBe(false)
  })

  it('publishes a restart for the window toggle too', async () => {
    // The window toggle restarts Chrome for the same reason and costs the same
    // blank screen; a flag that only covered the ratio would let that one pass
    // unannounced.
    vi.useRealTimers()
    const driver = makeLaunchingDriver()
    const internals = driver as unknown as DriverInternals
    internals.process = makeFakeChild()
    const seen: boolean[] = []
    driver.onRestartChange(restarting => seen.push(restarting))
    await driver.setWindowVisible(true).catch(() => undefined)
    expect(seen).toEqual([true, false])
  })

  it('reports no restart when the ratio does not change', async () => {
    // The common case must stay free: a 1x panel, or a panel that resizes without
    // changing its ratio, must not restart Chrome and blank the live view.
    vi.useRealTimers()
    const driver = makeLaunchingDriver()
    const internals = driver as unknown as DriverInternals
    internals.process = makeFakeChild()
    await driver.setDeviceScaleFactor(1.5).catch(() => undefined)
    launches.length = 0
    const seen: boolean[] = []
    driver.onRestartChange(restarting => seen.push(restarting))
    await driver.setDeviceScaleFactor(1.5).catch(() => undefined)
    await driver.setDeviceScaleFactor(1).catch(() => undefined)
    expect(seen).toEqual([])
    expect(launches).toHaveLength(0)
  })

  it('clears the restart state when the plugin is switched off mid-restart', async () => {
    // The exact hole a state route would get stuck in: the restart is still
    // waiting out its launch budget when the user disables the plugin, and its
    // `finally` has not run yet. Reporting "adjusting resolution" for a browser
    // that no longer exists would leave the status line promising a reload that
    // is never coming.
    vi.useRealTimers()
    const driver = makeLaunchingDriver()
    const internals = driver as unknown as DriverInternals
    internals.process = makeFakeChild()
    const seen: boolean[] = []
    driver.onRestartChange(restarting => seen.push(restarting))
    const pending = driver.setDeviceScaleFactor(2).catch(() => undefined)
    expect(driver.isRestarting()).toBe(true)
    await driver.dispose()
    expect(driver.isRestarting()).toBe(false)
    expect(seen).toEqual([true, false])
    await pending
    expect(driver.isRestarting()).toBe(false)
  })

  it('surfaces a fractional ratio the browser could not restart into', async () => {
    // The bridge is what the Host holds, so the state has to be readable there:
    // it is the DRIVER's state passed through, not a second copy, and the
    // subscription survives `stop()` because a restart belongs to the browser,
    // not to a frame stream.
    const harness = makeBridgeHarness()
    let restarting = false
    const restart = vi.fn()
    const driver = {
      ...(harness.driver as unknown as Record<string, unknown>),
      isRestarting: () => restarting,
      onRestartChange: (listener: (value: boolean) => void) => {
        restart.mockImplementation(listener)
        return () => { restart.mockReset() }
      },
    } as unknown as Driver
    const bridge = new ScreencastBridge(driver)
    const off = bridge.onRestartChange(() => undefined)
    expect(bridge.isRestarting()).toBe(false)
    restarting = true
    restart(true)
    expect(bridge.isRestarting()).toBe(true)
    // `stop` drops frame listeners but not this one: the browser is still
    // restarting whether or not anyone is watching frames.
    bridge.stop()
    expect(bridge.isRestarting()).toBe(true)
    restarting = false
    restart(false)
    expect(bridge.isRestarting()).toBe(false)
    off()
  })

  describe('source replacement', () => {
  it('keeps the replacement streaming after the outgoing source is stopped', async () => {
    // The bug this pins, modelled on the gateway's own `attach()`: it stops the
    // outgoing source, installs the replacement and starts it, awaiting NEITHER.
    // A stop that reaches the socket after the replacement's start does not fail
    // - it succeeds, on the same session, and cancels the stream the replacement
    // just opened. The live view then receives nothing at all, with no error
    // anywhere to explain it.
    const { driver, cdp } = makeDriverHarness()
    track(driver)
    const outgoing = new ScreencastBridge(driver)
    const replacement = new ScreencastBridge(driver)
    const frames: ScreencastFrame[] = []
    await outgoing.start()

    // attach(): releaseFrames(); source.stop(); source = next; startSource()
    outgoing.stop()
    replacement.onFrame(frame => frames.push(frame))
    await replacement.start()

    // The invariant, read off the wire: the outgoing stop is written BEFORE the
    // replacement's start, so Chrome cannot process them the other way round.
    const order = cdp.calls
      .filter(call => call.method === 'Page.startScreencast' || call.method === 'Page.stopScreencast')
      .map(call => call.method)
    expect(order).toEqual(['Page.startScreencast', 'Page.stopScreencast', 'Page.startScreencast'])

    // And the consequence: the replacement is the one the driver still considers
    // streaming, so its frames are delivered rather than dropped as a stray.
    const internals = driver as unknown as { screencastTabs: Map<string, string> }
    expect([...internals.screencastTabs.keys()]).toEqual(['tab-1'])
    cdp.emit('Page.screencastFrame', { data: 'AFTER-SWAP', sessionId: 4, metadata: { deviceWidth: 750, deviceHeight: 658 } }, 'SESSION-1')
    expect(frames).toEqual([expect.objectContaining({ data: 'AFTER-SWAP', tabId: 'tab-1' })])
  })

  it('dispatches the stop before the caller can start anything else', async () => {
    // Not an await question: the command is on the wire by the time `stop()`
    // returns, with no microtask in between. A test that only awaited the
    // returned promise would pass even with the ordering bug back.
    const { driver, cdp } = makeDriverHarness()
    track(driver)
    const bridge = new ScreencastBridge(driver)
    await bridge.start()
    cdp.calls.length = 0
    bridge.stop()
    // Read synchronously after `stop()`, with nothing awaited in between.
    expect(cdp.calls.map(call => call.method)).toEqual(['Page.stopScreencast'])
    await bridge.stop()
  })

  it('reports a stop that Chrome refuses, without throwing into the teardown', async () => {
    // Teardown runs from cleanup paths that cannot handle a rejection; a stop
    // that fails is reported, and the bridge is still fully detached.
    const harness = makeBridgeHarness()
    const bridge = new ScreencastBridge(harness.driver)
    await bridge.start()
    const driver = {
      ...(harness.driver as unknown as Record<string, unknown>),
      stopScreencast: async (): Promise<void> => { throw new Error('Page.stopScreencast failed (-32000): nope') },
    } as unknown as Driver
    const other = new ScreencastBridge(driver, { onError: harness.onError })
    await other.start()
    await expect(other.stop()).resolves.toBeUndefined()
    expect(other.running).toBe(false)
    expect(harness.onError).toHaveBeenCalled()
  })
})

  it('never lets a screencast cap fall below the emulated page device size', async () => {
    // The measured trap: a 750x658 page emulated for a 750x658 panel, Chrome
    // rendering at 2x, and `maxWidth: 750` produce a 750x658 JPEG. The cap looks
    // like a cost control and is silently a downsample, and the client then
    // enlarges the result — the reported blur, reproduced exactly.
    const { driver, cdp } = makeDriverHarness()
    track(driver)
    // The two facts only the driver holds: the page is emulated, and the browser
    // was launched at that ratio. Seeded rather than produced, because producing
    // the second one restarts Chrome for real.
    const internals = driver as unknown as DriverInternals
    internals.process = {}
    internals.deviceScaleFactor = 2
    await driver.setDeviceMetrics({ width: 750, height: 658, deviceScaleFactor: 2 })
    await driver.startScreencast({ maxWidth: 750, maxHeight: 658 })
    expect(cdp.calls.find(call => call.method === 'Page.startScreencast')?.params).toMatchObject({
      maxWidth: 1500,
      maxHeight: 1316,
    })
  })

  it('leaves the caps at a fractional ratio the browser does not scale by', async () => {
    // The floor is the DEVICE size, not the emulated `deviceScaleFactor`. A
    // browser running at 1x while the page is told it is at 1.5x still produces
    // CSS-sized frames, and raising the cap to 1.5x would be claiming detail
    // Chrome is not producing.
    const { driver, cdp } = makeDriverHarness()
    track(driver)
    const internals = driver as unknown as DriverInternals
    internals.process = {}
    internals.deviceScaleFactor = 1.5
    await driver.setDeviceMetrics({ width: 750, height: 658, deviceScaleFactor: 1.5 })
    await driver.startScreencast({ maxWidth: 400, maxHeight: 300 })
    expect(cdp.calls.find(call => call.method === 'Page.startScreencast')?.params).toMatchObject({
      maxWidth: 1125,
      maxHeight: 987,
    })
  })

  it('leaves the caps at the page size when Chrome renders it 1x', async () => {
    // The floor is the DEVICE size, not the emulated `deviceScaleFactor`: a
    // driver whose browser was never launched at a ratio produces CSS-sized
    // frames, and raising a cap to twice that would be claiming detail Chrome
    // is not producing.
    const { driver, cdp } = makeDriverHarness()
    track(driver)
    await driver.setDeviceMetrics({ width: 750, height: 658, deviceScaleFactor: 2 })
    await driver.startScreencast({ maxWidth: 400, maxHeight: 300 })
    expect(cdp.calls.find(call => call.method === 'Page.startScreencast')?.params).toMatchObject({
      maxWidth: 750,
      maxHeight: 658,
    })
  })

  it('leaves the caps alone when the page is not emulated', async () => {
    // With no viewport override there is no device size to raise them to, so a
    // configured cap is honoured exactly — it is what bounds a frame of the real
    // window before the panel has said how big it is.
    const { driver, cdp } = makeDriverHarness()
    track(driver)
    await driver.startScreencast({ maxWidth: 1280, maxHeight: 720 })
    expect(cdp.calls.find(call => call.method === 'Page.startScreencast')?.params).toMatchObject({
      maxWidth: 1280,
      maxHeight: 720,
    })
  })

  it('derives the virtual key code a page handler needs when the caller omits it', async () => {
    // Chrome ignores a key event without the numeric code, so a bare `key`
    // string would be delivered but never acted on.
    const { driver, cdp } = makeDriverHarness()
    track(driver)
    await driver.dispatchKey({ type: 'keyDown', key: 'Enter', text: '\r' })
    expect(cdp.calls.find(call => call.method === 'Input.dispatchKeyEvent')?.params).toMatchObject({
      type: 'keyDown',
      key: 'Enter',
      code: 'Enter',
      text: '\r',
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13,
    })
  })

  it('heals a dead session for a live gesture instead of swallowing it', async () => {
    // "The session is gone" is not a lost mouse move. Letting it pass as a
    // generic input failure would hide it from the healing path, and the user
    // would see a pointer that has stopped working on a tab they never touched.
    const { driver, cdp } = makeDriverHarness()
    track(driver)
    cdp.killSession('SESSION-1')
    await driver.dispatchMouse({ type: 'mouseMoved', x: 5, y: 5 })
    const moves = cdp.calls.filter(call => call.method === 'Input.dispatchMouseEvent')
    expect(moves.length).toBe(2)
    expect(moves.at(-1)?.sessionId).toBe('ATTACHED-TARGET-1')
  })
})

describe('what the page thinks its own size is', () => {
  it('carries the page geometry on every frame once measured', async () => {
    // The frame's own dimensions are `innerWidth` — they include the scrollbar —
    // so a client cannot map a click with them, and they say nothing about a page
    // that overflows horizontally. These numbers are what it can.
    const harness = makeBridgeHarness()
    const bridge = new ScreencastBridge(harness.driver)
    const frames: ScreencastFrame[] = []
    bridge.onFrame(frame => frames.push(frame))
    await bridge.start()
    harness.emit({ data: 'AAAA', deviceWidth: 542, deviceHeight: 816 })
    expect(frames.at(-1)?.viewport).toEqual({ layoutWidth: 526, layoutHeight: 816, clientWidth: 527, contentWidth: 960 })
    bridge.stop()
  })

  it('starts streaming BEFORE measuring, so a switch is not held up by metadata', async () => {
    // The measurement is metadata a click is mapped against; it is not what makes
    // the picture appear. Measuring first put a `Page.getLayoutMetrics` plus an
    // evaluation in front of every `startScreencast`, so every tab switch and
    // every first view paid two round trips before showing anything — which is
    // the reported slowness of switching pages. The frames that arrive before the
    // measurement lands simply carry no geometry, which the client handles.
    const harness = makeBridgeHarness()
    const bridge = new ScreencastBridge(harness.driver)
    await bridge.start()
    // Let the deferred measurement run; it is deliberately not awaited.
    await vi.advanceTimersByTimeAsync(0)
    const order = harness.calls.filter(call => call.startsWith('measureViewport') || call.startsWith('startScreencast'))
    expect(order).toEqual(['startScreencast(tab-1)', 'measureViewport(undefined)'])
    bridge.stop()
  })

  it('still measures, so the first frame after a start carries the page geometry', async () => {
    // The deferred measurement must actually happen: without it no frame would
    // ever carry the layout viewport, and every click would be mapped against the
    // frame's own width — which includes the scrollbar.
    const harness = makeBridgeHarness()
    const bridge = new ScreencastBridge(harness.driver)
    const frames: ScreencastFrame[] = []
    bridge.onFrame(frame => frames.push(frame))
    await bridge.start()
    await vi.advanceTimersByTimeAsync(0)
    harness.emit({ data: 'AAAA', deviceWidth: 542, deviceHeight: 816 })
    expect(frames.at(-1)?.viewport).toEqual({ layoutWidth: 526, layoutHeight: 816, clientWidth: 527, contentWidth: 960 })
    bridge.stop()
  })

  it('re-measures on the poll, but not on every tick', async () => {
    // Bounded on purpose: the answer only moves on a resize or a reflow, so a
    // still page must not pay an evaluate per tick.
    const harness = makeBridgeHarness()
    const bridge = new ScreencastBridge(harness.driver)
    await bridge.start()
    const afterStart = harness.viewportMeasurements()
    await vi.advanceTimersByTimeAsync(500)
    expect(harness.viewportMeasurements()).toBe(afterStart)
    await vi.advanceTimersByTimeAsync(1100)
    expect(harness.viewportMeasurements()).toBeGreaterThan(afterStart)
    bridge.stop()
  })

  it('picks up a page that changes its mind about how wide it wants to be', async () => {
    // A page that renders its full layout a moment in is exactly the case this
    // exists for, and it only shows up if the measurement is repeated.
    const harness = makeBridgeHarness()
    const bridge = new ScreencastBridge(harness.driver)
    const frames: ScreencastFrame[] = []
    bridge.onFrame(frame => frames.push(frame))
    await bridge.start()
    harness.setViewportFacts({ layoutWidth: 526, layoutHeight: 816, clientWidth: 527, contentWidth: 527 })
    await vi.advanceTimersByTimeAsync(1100)
    harness.emit({ data: 'BBBB', deviceWidth: 542, deviceHeight: 816 })
    expect(frames.at(-1)?.viewport?.contentWidth).toBe(527)
    bridge.stop()
  })

  it('keeps mirroring on a driver that cannot measure anything', async () => {
    // Optional on the driver: losing the geometry is a smaller failure than
    // losing the live view, which is what a hard call here would cause.
    const harness = makeBridgeHarness()
    const driver = { ...(harness.driver as unknown as Record<string, unknown>), measureViewport: undefined } as unknown as Driver
    const bridge = new ScreencastBridge(driver)
    const frames: ScreencastFrame[] = []
    bridge.onFrame(frame => frames.push(frame))
    await bridge.start()
    harness.emit({ data: 'AAAA', deviceWidth: 100, deviceHeight: 100 })
    expect(frames).toHaveLength(1)
    expect(frames[0]?.viewport).toBeUndefined()
    bridge.stop()
  })

  it('does not widen anything itself, whatever the page wants', async () => {
    // The Host reports the number and stops there. Two places deciding how wide
    // the sidebar should be is how a panel ends up fighting itself: the client
    // owns that decision and the Host only supplies the fact.
    const harness = makeBridgeHarness()
    const bridge = new ScreencastBridge(harness.driver)
    await bridge.start()
    await bridge.setViewport({ width: 750, height: 658, deviceScaleFactor: 2 })
    // The page wants 960 and the panel is 750; what the Host applies is still
    // exactly what the client asked for, nothing wider.
    expect(harness.viewports.at(-1)?.size).toMatchObject({ width: 750, height: 658 })
    bridge.stop()
  })
})

describe('frame sharpness', () => {
  it('publishes a frame at the panel size times the panel ratio', async () => {
    // The reported bug: a 750x658 panel on a 2x display was sent 750x658 pixels
    // and the client drew them across 1500x1316 device pixels. The invariant the
    // panel relies on is frame pixels / box CSS pixels === the ratio, so the
    // bridge has to publish the frame's TRUE size rather than Chrome's
    // device-independent one, which is what its metadata reports.
    const harness = makeBridgeHarness()
    const bridge = new ScreencastBridge(harness.driver)
    const frames: ScreencastFrame[] = []
    bridge.onFrame(frame => frames.push(frame))
    await bridge.start()
    await bridge.setViewport({ width: 750, height: 658, deviceScaleFactor: 2 })
    harness.emit({ data: 'AAAA', deviceWidth: 750, deviceHeight: 658 })
    expect(frames.at(-1)).toMatchObject({ width: 1500, height: 1316 })
    bridge.stop()
  })

  it('asks the driver to render Chrome at the panel ratio before using it', async () => {
    // The ratio is a launch property, so it has to be requested before the first
    // frame is trusted: a frame measured against a ratio Chrome is not rendering
    // at is a frame dimension the client will map clicks with.
    const harness = makeBridgeHarness()
    const bridge = new ScreencastBridge(harness.driver)
    await bridge.start()
    await bridge.setViewport({ width: 420, height: 900, deviceScaleFactor: 2 })
    expect(harness.renderRatios).toEqual([2])
    bridge.stop()
  })

  it('asks once per ratio, not once per resize', async () => {
    // Dragging a panel edge fires a resize per frame; asking each time would
    // either restart Chrome repeatedly or flood the driver for no new ratio.
    const harness = makeBridgeHarness()
    const bridge = new ScreencastBridge(harness.driver)
    await bridge.start()
    await bridge.setViewport({ width: 400, height: 700, deviceScaleFactor: 2 })
    await bridge.setViewport({ width: 401, height: 701, deviceScaleFactor: 2 })
    await bridge.setViewport({ width: 402, height: 702, deviceScaleFactor: 2 })
    expect(harness.renderRatios).toEqual([2])
    bridge.stop()
  })

  it('keeps publishing 1x frames when the driver could not apply the ratio', async () => {
    // A driver that may not restart an adopted browser answers 1. Claiming 2x
    // there would make the client lay the page out at half its real width and put
    // every click on the wrong half of the page — worse than a soft picture.
    const harness = makeBridgeHarness()
    harness.renderRatioApplies = () => 1
    const bridge = new ScreencastBridge(harness.driver)
    const frames: ScreencastFrame[] = []
    bridge.onFrame(frame => frames.push(frame))
    await bridge.start()
    await bridge.setViewport({ width: 750, height: 658, deviceScaleFactor: 2 })
    harness.emit({ data: 'AAAA', deviceWidth: 750, deviceHeight: 658 })
    expect(frames.at(-1)).toMatchObject({ width: 750, height: 658 })
    bridge.stop()
  })

  it('survives a ratio change that fails, and still mirrors the page', async () => {
    // A restart that cannot complete is a resolution problem, not a reason to
    // take the live view down: the page is still mirrored, just softer.
    const harness = makeBridgeHarness()
    harness.failNextRenderRatio(new BrowserError('launch-failed', 'chrome could not be restarted'))
    const bridge = new ScreencastBridge(harness.driver, { onError: harness.onError })
    await bridge.start()
    await bridge.setViewport({ width: 750, height: 658, deviceScaleFactor: 2 })
    expect(harness.onError).toHaveBeenCalledTimes(1)
    expect(harness.viewports.at(-1)).toMatchObject({ tabId: 'tab-1' })
    expect(bridge.running).toBe(true)
    bridge.stop()
  })

  it('sizes the page before the screencast starts, never after', async () => {
    // Chrome fixes a screencast's frame size when the stream is created, so the
    // emulation has to be in force first. Measured against real Chrome with a
    // 750x658 panel at dpr 2: emulating after `Page.startScreencast` streams
    // 750x658 frames forever, emulating before it streams 1500x1316. The
    // difference is the entire blur report, and it is invisible in the output —
    // only the order reveals it.
    const harness = makeBridgeHarness()
    const bridge = new ScreencastBridge(harness.driver)
    await bridge.setViewport({ width: 750, height: 658, deviceScaleFactor: 2 })
    await bridge.start()
    const order = harness.calls.filter(call => call.startsWith('setDeviceMetrics') || call.startsWith('startScreencast'))
    expect(order[0]).toBe('setDeviceMetrics(tab-1)')
    expect(order).toContain('startScreencast(tab-1)')
    bridge.stop()
  })

  it('keeps the cap at the device size even for a very wide panel', async () => {
    // The case a cost control gets wrong. Measured: a 2000x2500 CSS page at 2x
    // wants a 4000x5000 frame, and a cap of 4000 there produced 3200x4000 — a
    // frame smaller than the panel's own device size, which both softens the
    // picture and leaves the client unable to map clicks against it. Past this
    // point it is Chrome that runs out of surface (a 4000x4000 page at 3x yields
    // 6000x8000), which is the right place for a ceiling to be.
    const harness = makeBridgeHarness()
    const bridge = new ScreencastBridge(harness.driver)
    await bridge.start()
    await bridge.setViewport({ width: 2400, height: 1600, deviceScaleFactor: 2 })
    harness.setTabs([makeTab({ id: 'tab-2', sessionId: 'SESSION-2' })])
    await vi.advanceTimersByTimeAsync(500)
    expect(harness.encoderOptions.at(-1)).toMatchObject({ maxWidth: 4800, maxHeight: 3200 })
    bridge.stop()
  })

  it('publishes a fractional panel ratio honestly', async () => {
    // 1.5x is the common case on a Windows laptop at 150% scaling, and it is
    // where a rounding slip shows: 750 CSS px at 1.5 is 1125 device px, and a
    // frame of exactly that is what lets the client draw the picture 1:1 and map
    // a click onto the right CSS pixel.
    const harness = makeBridgeHarness()
    const bridge = new ScreencastBridge(harness.driver)
    const frames: ScreencastFrame[] = []
    bridge.onFrame(frame => frames.push(frame))
    await bridge.start()
    await bridge.setViewport({ width: 750, height: 658, deviceScaleFactor: 1.5 })
    harness.emit({ data: 'AAAA', deviceWidth: 750, deviceHeight: 658 })
    expect(frames.at(-1)).toMatchObject({ width: 1125, height: 987 })
    bridge.stop()
  })

  it('asks the driver for a fractional ratio rather than rounding it away', async () => {
    // Rounding 1.5 to 1 or 2 here would be a silent 1.5x error - either a soft
    // picture or a frame twice the size the panel needs - on the machine most
    // likely to be looking at this very panel.
    const harness = makeBridgeHarness()
    const bridge = new ScreencastBridge(harness.driver)
    await bridge.start()
    await bridge.setViewport({ width: 750, height: 658, deviceScaleFactor: 1.5 })
    expect(harness.renderRatios).toEqual([1.5])
    bridge.stop()
  })

  it('caps the frame at the mirrored page device size, never below it', async () => {
    // A cap below the device size is not a saving: Chrome downsamples to it and
    // the client enlarges again, which is the blur being fixed in the first
    // place. The caps track the viewport so they can only ever bound a page that
    // is somehow larger than the panel.
    const harness = makeBridgeHarness()
    const bridge = new ScreencastBridge(harness.driver)
    await bridge.start()
    await bridge.setViewport({ width: 750, height: 658, deviceScaleFactor: 2 })
    harness.setTabs([makeTab({ id: 'tab-2', sessionId: 'SESSION-2' })])
    await vi.advanceTimersByTimeAsync(500)
    expect(harness.encoderOptions.at(-1)).toMatchObject({ maxWidth: 1500, maxHeight: 1316 })
    bridge.stop()
  })

  it('raises a configured cap that is smaller than the device size', async () => {
    // An old configuration naming the CSS size is exactly the setting that
    // produced the blur; honouring it verbatim would keep the bug alive.
    const harness = makeBridgeHarness()
    const bridge = new ScreencastBridge(harness.driver, { maxWidth: 750, maxHeight: 658 })
    await bridge.start()
    await bridge.setViewport({ width: 750, height: 658, deviceScaleFactor: 2 })
    harness.setTabs([makeTab({ id: 'tab-2', sessionId: 'SESSION-2' })])
    await vi.advanceTimersByTimeAsync(500)
    expect(harness.encoderOptions.at(-1)).toMatchObject({ maxWidth: 1500, maxHeight: 1316 })
    bridge.stop()
  })

  it('keeps a configured cap that is larger than the device size', async () => {
    // A cap above the page size is the one thing a cap is FOR: it bounds a frame
    // when no viewport has been set yet and Chrome is streaming its window size.
    const harness = makeBridgeHarness()
    const bridge = new ScreencastBridge(harness.driver, { maxWidth: 1920, maxHeight: 1080 })
    await bridge.start()
    expect(harness.encoderOptions.at(-1)).toMatchObject({ maxWidth: 1920, maxHeight: 1080 })
    bridge.stop()
  })
})

describe('encoder quality', () => {
  it('defaults to the measured legible value rather than a round low number', async () => {
    // Measured on this plugin's Chrome at 1500x1316 over a text-heavy page:
    // q=60 averages 245kB a frame and visibly eats thin UI text; q=85 is 399kB
    // and the frame rate is unchanged, because quality buys bytes here, not
    // frames. The panel is the only consumer of those bytes.
    const harness = makeBridgeHarness()
    const bridge = new ScreencastBridge(harness.driver)
    await bridge.start()
    expect(harness.encoderOptions.at(-1)).toMatchObject({ quality: 85 })
    bridge.stop()
  })

  it('raises a configured quality below the legible band', async () => {
    // The shipped literal predates this measurement. Rather than shipping mush,
    // the effective value is the floor; the honest lever for a cheaper stream is
    // fewer pixels, which the cap options already provide.
    const harness = makeBridgeHarness()
    const bridge = new ScreencastBridge(harness.driver, { quality: 60 })
    await bridge.start()
    expect(harness.encoderOptions.at(-1)).toMatchObject({ quality: 85 })
    bridge.stop()
  })

  it('honours a higher quality and clamps an out-of-band one', async () => {
    const harness = makeBridgeHarness()
    const bridge = new ScreencastBridge(harness.driver, { quality: 95 })
    await bridge.start()
    expect(harness.encoderOptions.at(-1)).toMatchObject({ quality: 95 })
    bridge.stop()
    const other = makeBridgeHarness()
    const absurd = new ScreencastBridge(other.driver, { quality: 4000 })
    await absurd.start()
    expect(other.encoderOptions.at(-1)).toMatchObject({ quality: 100 })
    absurd.stop()
  })

  it('falls back to the default for an unusable quality', async () => {
    const harness = makeBridgeHarness()
    const bridge = new ScreencastBridge(harness.driver, { quality: Number.NaN })
    await bridge.start()
    expect(harness.encoderOptions.at(-1)).toMatchObject({ quality: 85 })
    bridge.stop()
  })

  it('clamps quality into the band whichever way it is asked for', () => {
    // The clamp is the shipped contract, so it is pinned directly rather than
    // only through a bridge: a future caller reading the exported helper must
    // get the same number the bridge would have used.
    expect(clampFrameQuality(undefined)).toBe(85)
    expect(clampFrameQuality(60)).toBe(85)
    expect(clampFrameQuality(Number.NaN)).toBe(85)
    expect(clampFrameQuality(Number.POSITIVE_INFINITY)).toBe(85)
    expect(clampFrameQuality(90)).toBe(90)
    expect(clampFrameQuality(4000)).toBe(100)
    expect(clampFrameQuality(85.6)).toBe(86)
  })
})

// ---------------------------------------------------------------------------
// The scroll fallback
// ---------------------------------------------------------------------------

describe('frames during a scroll gesture', () => {
  /** The gap the capture loop runs at, mirrored from the bridge. */
  const TICK_MS = 66

  /** The gap after the last wheel at which the screencast takes over again. */
  const SETTLE_MS = 250

  /**
   * Start a bridge with a tab, and collect the frames it publishes.
   *
   * The frames go through `onFrame`, which is the same seam the gateway
   * subscribes at — so what is asserted here is what a viewer would receive,
   * not an internal decision to send.
   */
  async function runningBridge(quality?: number): Promise<{
    harness: BridgeHarness
    bridge: InstanceType<typeof ScreencastBridge>
    frames: ScreencastFrame[]
  }> {
    const harness = makeBridgeHarness()
    const bridge = new ScreencastBridge(harness.driver, {
      onError: harness.onError,
      ...(quality === undefined ? {} : { quality }),
    })
    const frames: ScreencastFrame[] = []
    bridge.onFrame(frame => { frames.push(frame) })
    await bridge.start()
    return { harness, bridge, frames }
  }

  it('drops the screencast while it is running and publishes captures instead', async () => {
    // The screencast is exactly what cannot be trusted mid-scroll: it presents
    // whatever the compositor last presented, which can be a band of background
    // over the page. So its frames are dropped rather than forwarded, and the
    // captures — which make Chrome produce a frame — are what the client gets.
    const { harness, bridge, frames } = await runningBridge()
    harness.emit({ data: 'FROM-SCREENCAST', deviceWidth: 536, deviceHeight: 757 })
    expect(frames).toHaveLength(1)

    harness.scroll()
    harness.emit({ data: 'STILL-FROM-SCREENCAST', deviceWidth: 536, deviceHeight: 757 })
    await vi.advanceTimersByTimeAsync(TICK_MS)

    expect(frames).toHaveLength(2)
    expect(frames[1]?.data).toBe('CAPTURED-JPEG')
    expect(frames[1]?.source).toBe('capture')
    bridge.stop()
  })

  it('publishes a captured frame at the size of the frames around it', async () => {
    // The two paths were measured to agree exactly, so a gesture must not change
    // the picture's size: a client that receives a differently sized frame at the
    // moment a scroll starts draws it at a different scale, which reads as the
    // page jumping.
    const { harness, bridge, frames } = await runningBridge()
    harness.emit({ data: 'FROM-SCREENCAST', deviceWidth: 536, deviceHeight: 757 })
    harness.scroll()
    await vi.advanceTimersByTimeAsync(TICK_MS)
    expect(frames[1]?.width).toBe(frames[0]?.width)
    expect(frames[1]?.height).toBe(frames[0]?.height)
    bridge.stop()
  })

  it('encodes captures at the same legibility floor as the screencast', async () => {
    // One picture, one quality: a fallback that encoded more cheaply would look
    // different for the length of every gesture, which is a worse artefact than
    // the one it is fixing.
    const { harness, bridge } = await runningBridge(60)
    harness.scroll()
    await vi.advanceTimersByTimeAsync(TICK_MS)
    expect(harness.captures[0]?.request.quality).toBe(85)
    bridge.stop()
  })

  it('asks for a capture that does not disturb the page it is photographing', async () => {
    // The fallback fires on a 66 ms beat for the length of a gesture, so whatever
    // it asks for happens ~13 times a second and the page sees all of it. A clip
    // plus `captureBeyondViewport` makes Chrome re-lay-out the document at 1x1 to
    // build the requested rect: measured on one real gesture, the page's own JS saw
    // `innerWidth === 1` 1.04 times per capture, and a responsive page stayed
    // deformed for the whole scroll (its media-query markers fired 0 of 8 times
    // while script markers fired 8 of 8 - every frame looked right and the page was
    // wrong). Asking for neither the clip nor the beyond-viewport rect took it to
    // 0.00 per capture at the same picture and the same cost, so naming no region
    // is the shape this loop must use.
    const { harness, bridge } = await runningBridge()
    harness.scroll()
    await vi.advanceTimersByTimeAsync(TICK_MS)
    const request = harness.captures[0]?.request
    expect(request?.clip).toBeUndefined()
    expect(request?.captureBeyondViewport).toBeUndefined()
    bridge.stop()
  })

  it('hands the live view back to the screencast once the gesture stops', async () => {
    const { harness, bridge, frames } = await runningBridge()
    harness.scroll()
    await vi.advanceTimersByTimeAsync(SETTLE_MS)
    harness.emit({ data: 'BACK-FROM-SCREENCAST', deviceWidth: 536, deviceHeight: 757 })
    expect(frames.at(-1)?.data).toBe('BACK-FROM-SCREENCAST')
    expect(frames.at(-1)?.source).toBeUndefined()
    bridge.stop()
  })

  it('does not ask for a picture of a page that has not finished painting', async () => {
    // Measured on one real wheel: the band at the top of the frame is exactly as
    // tall as the wheel's delta (40px -> 8.0% of the frame, 160px -> 31.9%,
    // 400px -> 79.7%), and every wait of 60 ms or more after that wheel was clean
    // while the zero wait was not. So a tick that lands inside that window is
    // skipped rather than captured — a capture taken and then dropped would cost a
    // screenshot and would be a banded picture the driver had to produce.
    //
    // The loop beats every 66 ms and the window is 60, so which ticks this catches
    // depends on where the wheel falls between beats — which is exactly the real
    // case, since a gesture's wheels do not line up with it.
    const { harness, bridge, frames } = await runningBridge()
    harness.emit({ data: 'FROM-SCREENCAST', deviceWidth: 536, deviceHeight: 757 })
    harness.scroll()
    expect(frames).toHaveLength(1)

    // The first beat is 66 ms after the wheel, so it is already outside the window.
    await vi.advanceTimersByTimeAsync(TICK_MS)
    expect(harness.captures).toHaveLength(1)

    // A wheel 14 ms after that beat leaves the next one 52 ms later: inside.
    await vi.advanceTimersByTimeAsync(14)
    harness.scroll()
    await vi.advanceTimersByTimeAsync(52)
    expect(harness.captures).toHaveLength(1)
    expect(frames).toHaveLength(2)

    // The beat after it is 118 ms past the wheel, and the loop works again — so
    // this is a window rather than a loop that stopped.
    await vi.advanceTimersByTimeAsync(TICK_MS)
    expect(harness.captures).toHaveLength(2)
    expect(frames).toHaveLength(3)
    expect(frames.at(-1)?.source).toBe('capture')
    bridge.stop()
  })

  it('leaves the last word to a frame of the settled page', async () => {
    // The whole point of the closing frame: a still page makes the screencast push
    // nothing, so the final mid-gesture frame is the one the user keeps looking at.
    // If that frame is banded it stays banded forever, which is the reported fault.
    const { harness, bridge, frames } = await runningBridge()
    harness.scroll()
    await vi.advanceTimersByTimeAsync(TICK_MS)
    expect(frames.at(-1)?.data).toBe('CAPTURED-JPEG')

    // The page is now still, and the closing capture is what it looks like.
    harness.setCaptureAnswer('SETTLED-JPEG')
    await vi.advanceTimersByTimeAsync(SETTLE_MS)
    expect(frames.at(-1)?.data).toBe('SETTLED-JPEG')
    expect(frames.at(-1)?.source).toBe('capture')
    // Published at the size of the frames around it, so the picture does not change
    // shape at the moment the gesture ends.
    expect(frames.at(-1)?.width).toBe(frames[0]?.width)
    expect(frames.at(-1)?.height).toBe(frames[0]?.height)
    bridge.stop()
  })

  it('keeps the screencast suppressed while that closing frame is being taken', async () => {
    // The closing frame is taken asynchronously, so there is a window in which the
    // gesture is over but the last published picture is still the mid-gesture one.
    // A screencast frame arriving then is whatever the compositor last presented,
    // which is the thing this whole path exists not to show. It is held here so the
    // window stays open long enough to see.
    const { harness, bridge, frames } = await runningBridge()
    harness.scroll()
    await vi.advanceTimersByTimeAsync(TICK_MS)

    let release = (): void => undefined
    const held = new Promise<void>(resolve => { release = resolve })
    harness.holdCaptures(held)
    await vi.advanceTimersByTimeAsync(SETTLE_MS)
    // The closing capture is on the wire and unanswered.
    harness.emit({ data: 'MID-CLOSING', deviceWidth: 536, deviceHeight: 757 })
    expect(frames.at(-1)?.data).not.toBe('MID-CLOSING')
    expect(frames.at(-1)?.data).toBe('CAPTURED-JPEG')

    release()
    harness.releaseCaptures()
    await vi.advanceTimersByTimeAsync(0)
    harness.setCaptureAnswer('SETTLED-JPEG')
    // Once the closing capture resolves the fallback is gone, and the screencast
    // owns the view again.
    harness.emit({ data: 'AFTER-CLOSING', deviceWidth: 536, deviceHeight: 757 })
    expect(frames.at(-1)?.data).toBe('AFTER-CLOSING')
    bridge.stop()
  })

  it('stands down anyway when the closing frame cannot be taken', async () => {
    // Three failures in a row is what stands a fallback down, and the closing frame
    // is one more ask of the same browser. A refusal there must not throw, must not
    // put the fallback back, and must not leave the screencast suppressed — the
    // panel keeps its last picture, which is the best that can be done with a
    // browser that is not answering.
    const { harness, bridge, frames } = await runningBridge()
    harness.scroll()
    await vi.advanceTimersByTimeAsync(TICK_MS)
    // Let the mid-gesture ticks run, so the failure armed next belongs to the
    // closing capture alone rather than to one of them. Beats land at 66, 132 and
    // 198 ms, and the last of them is 52 ms before the settle.
    await vi.advanceTimersByTimeAsync(SETTLE_MS - TICK_MS - 10)
    expect(harness.captures).toHaveLength(3)

    harness.failNextCapture(new Error('the session is gone'))
    await vi.advanceTimersByTimeAsync(10)
    expect(harness.captures).toHaveLength(4)
    expect(harness.onError).toHaveBeenCalledTimes(1)

    harness.emit({ data: 'AFTER-FAILED-CLOSING', deviceWidth: 536, deviceHeight: 757 })
    expect(frames.at(-1)?.data).toBe('AFTER-FAILED-CLOSING')
    // The loop is gone, and nothing is left armed behind the ended gesture.
    expect(vi.getTimerCount()).toBe(1)
    bridge.stop()
  })

  it('treats a wheel during the closing wait as the gesture continuing', async () => {
    // A capture is not instant, so a wheel can land between the settle timer firing
    // and the closing frame arriving. That frame would then be a picture of a page
    // that has started moving again, and the loop it stood down has to be running
    // or the fallback goes on suppressing the screencast with nothing replacing it.
    const { harness, bridge, frames } = await runningBridge()
    harness.scroll()
    await vi.advanceTimersByTimeAsync(TICK_MS)
    const beforeClosing = harness.captures.length

    harness.setCaptureAnswer('SETTLED-JPEG')
    await vi.advanceTimersByTimeAsync(SETTLE_MS)
    expect(frames.at(-1)?.data).toBe('SETTLED-JPEG')

    // The gesture resumes: the loop runs again, and the screencast stays suppressed.
    harness.scroll()
    await vi.advanceTimersByTimeAsync(TICK_MS)
    expect(harness.captures.length).toBeGreaterThan(beforeClosing + 1)
    harness.emit({ data: 'MID-GESTURE', deviceWidth: 536, deviceHeight: 757 })
    expect(frames.at(-1)?.data).not.toBe('MID-GESTURE')
    bridge.stop()
  })

  it('does not close the gesture with a capture when the bridge is stopping', async () => {
    // `stop()` is tearing the live view down, not ending a gesture: it has already
    // emptied the listeners this would publish into, so a capture here would be one
    // more screenshot for a picture nobody is showing.
    const { harness, bridge } = await runningBridge()
    harness.scroll()
    await vi.advanceTimersByTimeAsync(TICK_MS)
    const before = harness.captures.length
    await bridge.stop()
    await vi.advanceTimersByTimeAsync(SETTLE_MS * 2)
    expect(harness.captures).toHaveLength(before)
  })

  it('stays in the fallback while the wheels keep coming', async () => {
    // The settle timer is re-armed by every wheel, so a long gesture is one
    // gesture: a fallback that timed out mid-scroll would hand the picture back
    // to the path that is wrong precisely while the user is still scrolling.
    const { harness, bridge, frames } = await runningBridge()
    for (let i = 0; i < 4; i += 1) {
      harness.scroll()
      await vi.advanceTimersByTimeAsync(200)
    }
    harness.emit({ data: 'FROM-SCREENCAST', deviceWidth: 536, deviceHeight: 757 })
    expect(frames.some(frame => frame.data === 'FROM-SCREENCAST')).toBe(false)

    await vi.advanceTimersByTimeAsync(SETTLE_MS)
    harness.emit({ data: 'AFTER', deviceWidth: 536, deviceHeight: 757 })
    expect(frames.at(-1)?.data).toBe('AFTER')
    bridge.stop()
  })

  it('never has two captures in flight at once', async () => {
    // Two captures in flight produce two frames of two moments, and the one that
    // resolves second is not necessarily the newer picture. So a capture that
    // outlives its tick makes that tick a no-op.
    const { harness, bridge } = await runningBridge()
    let release = (): void => undefined
    const held = new Promise<void>(resolve => { release = resolve })
    harness.holdCaptures(held)
    harness.scroll()
    await vi.advanceTimersByTimeAsync(TICK_MS)
    expect(harness.captures).toHaveLength(1)
    // Keep the gesture alive while the capture hangs, or the settle timer ends it
    // and the loop is torn down — which is correct behaviour and would make this
    // case pass for the wrong reason.
    for (let i = 0; i < 3; i += 1) {
      harness.scroll()
      await vi.advanceTimersByTimeAsync(200)
      expect(harness.captures).toHaveLength(1)
    }
    release()
    harness.releaseCaptures()
    harness.scroll()
    await vi.advanceTimersByTimeAsync(TICK_MS * 2)
    // Deliberately not an exact count: once the loop is free, every tick produces
    // one, and how many fit in the window is a timing detail rather than the
    // property under test. What matters is that it did NOT stay stuck at one.
    expect(harness.captures.length).toBeGreaterThan(1)
    bridge.stop()
  })

  it('stands down after repeated capture failures, and says so once', async () => {
    // A browser that has gone away fails every attempt, so the count is what
    // stops the asking; and the report is deduplicated because a per-attempt
    // error would be one line every 66 ms for one problem.
    const { harness, bridge, frames } = await runningBridge()
    harness.emit({ data: 'FROM-SCREENCAST', deviceWidth: 536, deviceHeight: 757 })
    harness.scroll()
    for (let i = 0; i < 3; i += 1) {
      harness.failNextCapture(new Error('the session is gone'))
      await vi.advanceTimersByTimeAsync(TICK_MS)
    }
    expect(harness.onError).toHaveBeenCalledTimes(1)

    // And the screencast is presenting frames again, which matters more than the
    // report: a failed fallback must not leave the live view with no source.
    harness.emit({ data: 'AFTER-FAILURE', deviceWidth: 536, deviceHeight: 757 })
    expect(frames.at(-1)?.data).toBe('AFTER-FAILURE')
    bridge.stop()
  })

  it('stops capturing when the bridge stops', async () => {
    // The teardown has to reach the loop as well as the listeners. Captures
    // themselves stop either way - `stop()` clears the target, so a tick finds no
    // tab and returns - so what is asserted is the timer: an interval left running
    // in the Host is a live view that is gone but still costs, and it is also what
    // holds the process open at shutdown.
    const { harness, bridge } = await runningBridge()
    harness.scroll()
    await vi.advanceTimersByTimeAsync(TICK_MS)
    const before = harness.captures.length
    bridge.stop()
    await vi.advanceTimersByTimeAsync(SETTLE_MS * 4)
    expect(harness.captures).toHaveLength(before)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('ignores a scroll gesture when it is not streaming anything', async () => {
    // A wheel with no screencast running is a gesture for whoever owns the live
    // view — or for nobody. Capturing here would be a second source racing the
    // real one.
    //
    // Asserted on the timers rather than on the captures, because the capture
    // itself would no-op for want of a tab either way: the thing that would
    // actually go wrong is an interval left running behind a gesture nobody asked
    // the bridge to serve.
    const harness = makeBridgeHarness({ tabs: [] })
    const bridge = new ScreencastBridge(harness.driver)
    bridge.onFrame(() => undefined)
    await bridge.start()
    const timers = vi.getTimerCount()
    harness.scroll()
    await vi.advanceTimersByTimeAsync(TICK_MS)
    expect(harness.captures).toEqual([])
    expect(vi.getTimerCount()).toBe(timers)
    bridge.stop()
  })
})


