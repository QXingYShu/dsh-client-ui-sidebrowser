// @vitest-environment jsdom
/**
 * The geometry the panel hands the Host, and the guard that decides when to hand
 * it over again.
 *
 * `layoutViewportFor` is the whole reason the picture is not stretched: the Host
 * lays the page out at the size it is told, and the frame is then drawn with
 * `object-fit: fill`. Any disagreement between the announced ratio and the box's
 * ratio is therefore visible as distortion — the defect the user reported most
 * loudly, and the one `docs/SESSION-HANDOFF.md` §6.1 traced to a widened width
 * paired with an un-scaled height.
 *
 * The second half of the file is the *other* way the same defect comes back
 * without anyone touching the arithmetic: the announce effect used to remember
 * only the width it had sent, so a box that grew taller at a constant width —
 * a vertically resized sidebar, a wrapped tab strip, a toggled diagnostics line,
 * an open composer — was never announced, and the Host kept the stale height.
 * The last two tests are that regression and the duplicate-suppression the guard
 * existed for in the first place.
 *
 * @module
 */

import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { layoutViewportFor, LiveSurface } from '../src/client/panel/live-surface.tsx'
import {
  LIVE_RESIZE_DEBOUNCE_MS,
  type LiveClientMessage,
  type LiveHello,
  type LiveSocketView,
} from '../src/client/panel/use-live-frame.ts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/** The ordinary sidebar column the defect was reported on, and the layout width a wide page asks for. */
const BOX = { width: 564, height: 900 } as const
/** What {@link BOX} is widened to when the page needs more room than the column has. */
const LAYOUT_WIDTH = 1_280
/** `900 * 1280 / 564 = 2042.55…`, so the ratio-preserving answer rounds up. */
const SCALED_HEIGHT = 2_043

describe('layoutViewportFor', () => {
  it('scales the height by the same factor as the width, so the ratio is preserved', () => {
    // The unit check for the defect itself. A widened width with an untouched
    // height is 1280 × 900 into a 564 × 900 box: 1.42:1 squeezed into 0.63:1.
    // Scaling both keeps the announced ratio equal to the box's, which is what
    // makes `object-fit: fill` undistorted rather than a stretch.
    expect(layoutViewportFor(BOX, LAYOUT_WIDTH)).toEqual({ width: 1280, height: SCALED_HEIGHT })
    expect(layoutViewportFor(BOX, LAYOUT_WIDTH).height).toBe(2_043)
  })

  it('returns the box itself, unscaled, when no layout width has been asked for', () => {
    // A layout width of zero means "not widened yet" — the page is the box, at
    // the box's own size. Scaling here would be the same defect in the other
    // direction.
    expect(layoutViewportFor(BOX, 0)).toEqual({ width: 564, height: 900 })
    expect(layoutViewportFor({ width: 360, height: 720 }, 0)).toEqual({ width: 360, height: 720 })
  })

  it('answers a degenerate box without dividing by zero', () => {
    // The panel mounts into a column that is still opening, so a zero box is a
    // real state rather than a hostile input. It must not produce NaN or
    // Infinity: `liveHello` clamps those to 1, and a 1×1 viewport handed to the
    // Host is a page re-laid-out to fit it and left there.
    const collapsed = layoutViewportFor({ width: 0, height: 0 }, LAYOUT_WIDTH)
    expect(Number.isFinite(collapsed.width)).toBe(true)
    expect(Number.isFinite(collapsed.height)).toBe(true)
    expect(collapsed).toEqual({ width: 1280, height: 0 })

    // And with nothing asked for either, the answer is still a pair of numbers.
    const nothing = layoutViewportFor({ width: 0, height: 0 }, 0)
    expect(Number.isFinite(nothing.width)).toBe(true)
    expect(Number.isFinite(nothing.height)).toBe(true)
    expect(nothing).toEqual({ width: 0, height: 0 })
  })
})

/** Every `hello` the surface sent, plus the controls a test needs to move its box. */
interface Harness {
  /** The hellos in send order. */
  hellos: LiveHello[]
  /** Move the box and let the observer and the resize debounce run. */
  resize: (next: { width: number, height: number }) => Promise<void>
  /** Re-render with a new `nudgeSignal`, the tab-refresh path that re-announces. */
  refresh: () => Promise<void>
  /** Unmount and detach. */
  dispose: () => void
  /** The socket view the surface was mounted against, so a test can mutate it. */
  view: LiveSocketView
  /** Re-render the surface, picking up whatever a test changed on {@link view}. */
  render: () => Promise<void>
  /**
   * Say whether a picture of the page is on screen, and re-render.
   *
   * The panel owns this fact — it is the union of a live frame and the polled
   * screenshot — and hands it to the surface, which can only see the first. A
   * test that cares about what the box does with the pointer sets it here.
   */
  setPicture: (next: boolean) => Promise<void>
}

/**
 * A box whose size a test controls, measured through the same
 * `getBoundingClientRect` the surface reads.
 * @param initial - the size the box starts at.
 * @returns a setter for the measured rect.
 */
function stubBox(initial: { width: number, height: number }): (next: { width: number, height: number }) => void {
  const rect = { left: 0, top: 0, width: initial.width, height: initial.height }
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    return {
      x: rect.left,
      y: rect.top,
      top: rect.top,
      left: rect.left,
      right: rect.left + rect.width,
      bottom: rect.top + rect.height,
      width: rect.width,
      height: rect.height,
      toJSON: () => ({}),
    } as DOMRect
  })
  return next => { rect.width = next.width; rect.height = next.height }
}

/**
 * A `ResizeObserver` a test fires by hand: jsdom has none, and here the moment a
 * resize is noticed is the subject rather than an implementation detail.
 */
function stubResizeObserver(): () => void {
  const callbacks = new Set<() => void>()
  class FakeResizeObserver {
    constructor(callback: () => void) { callbacks.add(callback) }
    observe(): void {}
    unobserve(): void {}
    disconnect(): void { callbacks.clear() }
  }
  vi.stubGlobal('ResizeObserver', FakeResizeObserver)
  return () => { for (const callback of [...callbacks]) callback() }
}

/**
 * Mount the surface against a recording socket, over a box a test then moves.
 *
 * Deliberately does *not* advance the debounce at mount: a test that wants the
 * mount measurement to reach the Host asks for it with {@link Harness.refresh},
 * which is a different path from a resize and is asserted separately below.
 * @param initial - the box the surface mounts into.
 * @returns the harness.
 */
async function mountSurface(initial: { width: number, height: number }): Promise<Harness> {
  const hellos: LiveHello[] = []
  const view = {
    transport: 'poll',
    state: 'connecting',
    connected: false,
    frame: undefined,
    meta: undefined,
    error: undefined,
    send: (message: LiveClientMessage): boolean => {
      if (message.t === 'hello') hellos.push(message)
      return true
    },
    nudge: () => {},
  } as unknown as LiveSocketView

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  // The rect is installed before the first render, because the mount measurement
  // reads it: a surface that mounted against a stub box would report the stub.
  const setRect = stubBox(initial)
  const fire = stubResizeObserver()
  let nudgeSignal = 0
  // Whether a picture of the page is on screen. The panel owns this fact and
  // hands it down; the surface cannot see the polled <img>, which is the only
  // picture there ever is on a shell that derives no socket URL. False here,
  // because a test about geometry is not about whether anything is displayed.
  let hasPicture = false
  const render = async (): Promise<void> => {
    await act(async () => {
      root.render(createElement(LiveSurface, { socket: view, nudgeSignal, hasPicture }))
    })
  }
  await render()

  return {
    hellos,
    /** Say whether a picture is on screen, and re-render. */
    setPicture: async (next: boolean): Promise<void> => {
      hasPicture = next
      await render()
    },
    resize: async next => {
      setRect(next)
      fire()
      // The observer's change restarts the debounce; the settled size is what
      // reaches the Host, and only after the wait.
      await act(async () => { await vi.advanceTimersByTimeAsync(LIVE_RESIZE_DEBOUNCE_MS + 10) })
    },
    refresh: async () => {
      nudgeSignal += 1
      await render()
      await act(async () => { await vi.advanceTimersByTimeAsync(LIVE_RESIZE_DEBOUNCE_MS + 10) })
    },
    view,
    render,
    dispose: () => {
      act(() => { root.unmount() })
      container.remove()
    },
  }
}

describe('the announce guard', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers() })

  it('announces a box that grows taller while its width stands still', async () => {
    // The regression. The sidebar very often changes height and not width: the
    // column is dragged vertically, the tab strip wraps, the diagnostics line is
    // toggled, the composer opens. A guard that remembered only the width
    // dropped every one of those, the Host kept the old height, and the page was
    // laid out at a ratio that no longer matched the box — so `object-fit: fill`
    // stretched it again, with no arithmetic anywhere at fault.
    const surface = await mountSurface({ width: 564, height: 900 })
    await surface.refresh()

    // The first hello is the box as it stands.
    expect(surface.hellos).toEqual([{ t: 'hello', w: 564, h: 900, dpr: expect.any(Number) }])

    // Nothing but the height moves — the width is byte-for-byte unchanged, which
    // is the entire point of the case.
    await surface.resize({ width: 564, height: 1000 })

    expect(surface.hellos.map(hello => hello.w)).toEqual([564, 564])
    expect(surface.hellos[1]).toEqual({ t: 'hello', w: 564, h: 1000, dpr: expect.any(Number) })
    // Exactly one more, not a stream.
    expect(surface.hellos).toHaveLength(2)
    surface.dispose()
  })

  it('does not repeat a hello for a measurement it has already announced', async () => {
    // The reason the guard exists: the layout width starts unset and is filled
    // in by the first measurement, and the surface re-runs this effect on every
    // reconnect, resize and tab refresh. Without the guard it says the same size
    // twice on the way up — and each extra hello is another chance for the Host
    // to act on a stale one.
    const surface = await mountSurface({ width: 564, height: 900 })
    await surface.refresh()
    expect(surface.hellos).toHaveLength(1)

    // Two more announcements of a box that has not moved at all.
    await surface.refresh()
    await surface.refresh()
    expect(surface.hellos).toHaveLength(1)

    // A real height change is announced once, and then the new size is the one
    // that gets suppressed — the guard remembers the latest pair, not the first.
    await surface.resize({ width: 564, height: 1000 })
    expect(surface.hellos).toHaveLength(2)
    await surface.refresh()
    expect(surface.hellos).toHaveLength(2)
    expect(surface.hellos[1]?.h).toBe(1000)
    surface.dispose()
  })
})

describe('the surface stays interactive while the socket is not', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers() })

  it('keeps taking input while the socket is reconnecting', async () => {
    // The regression. `data-live` is what `pointer-events` hangs off, and it used
    // to be `socket.connected && socket.frame !== undefined`. A reconnecting
    // socket therefore set `pointer-events: none` on the whole surface: the wheel
    // and every click silently stopped working, with the page still perfectly
    // visible and no error shown anywhere. That is the reported "sometimes the
    // wheel works and sometimes it does not".
    //
    // The picture is the thing that matters, because an input event is addressed
    // to a point *in the picture* — and the picture is still on screen and still
    // correct while the transport is being re-established. So the box takes the
    // pointer whenever a picture is on screen, whatever the socket is doing.
    const surface = await mountSurface({ width: 564, height: 900 })
    const element = () => document.querySelector('[data-dsh-live-surface]')

    // Nothing at all: no picture, so the box must not swallow the pointer over
    // the polled fallback image underneath it.
    expect(element()?.getAttribute('data-live')).toBe('false')

    // A picture on screen, while the socket is still marked disconnected — the
    // exact overlap a reconnect produces.
    surface.view.connected = false
    await surface.setPicture(true)
    expect(element()?.getAttribute('data-live')).toBe('true')

    surface.dispose()
  })

  it('takes the pointer over the polled picture, which is the only picture some shells have', async () => {
    // The other half of the same regression, and the one the user hit.
    //
    // `data-live` used to ask the SOCKET whether a frame had arrived. The panel
    // has two ways to show the page — a live frame, and the polled screenshot
    // underneath it — and the second is not a fallback that only appears while
    // the socket wakes up: it is what the panel shows whenever the live view has
    // nothing, and on the Desktop shell it is the ONLY picture there ever is,
    // because that shell serves the GUI from `dsh-app://` and can derive no
    // socket URL at all. Asking the socket therefore answered "no picture" for
    // the whole session, over a page the user could plainly see, and left the
    // box at `pointer-events: none`: their press went straight through it, the
    // page's own field was never focused, and the OS still drew a candidate
    // window over a field that had received nothing. The report was "我的输入法
    // 调用成功了，但是页面里面的输入框却一点反应也没有".
    const surface = await mountSurface({ width: 564, height: 900 })
    const element = () => document.querySelector('[data-dsh-live-surface]')

    // The Desktop shell exactly: the live transport can never produce a frame,
    // and the panel is showing the polled picture instead.
    surface.view.transport = 'poll'
    surface.view.frame = undefined
    surface.view.state = 'failed'
    surface.view.connected = false
    await surface.setPicture(true)
    expect(element()?.getAttribute('data-live')).toBe('true')

    // And with no picture from either source the box still stands aside, so the
    // rule this attribute exists for is intact.
    await surface.setPicture(false)
    expect(element()?.getAttribute('data-live')).toBe('false')

    surface.dispose()
  })

  it('has the attribute and the rule that consumes it still wired to each other', () => {
    // jsdom applies no stylesheet, and it does not synthesise `pointer-events`
    // from one either — so a behavioural test in this environment can neither
    // pass nor fail on the CSS half of this contract, no matter how the box
    // behaves. The attribute is only ever *read* by that rule, so the two have to
    // be asserted as a pair: an attribute with no rule is inert, and a rule with
    // no attribute is unreachable.
    //
    // Read from the project root rather than through `import.meta.url`, because
    // this file runs in the jsdom environment where the module URL is not a
    // `file:` one. Same approach as the `.keyboardSink` contract in
    // `keyboard-sink.test.tsx`.
    const css = readFileSync('src/client/sidebrowser.module.css', 'utf8')
    const rule = /\.liveSurface\[data-live='false'\]\s*\{([^}]*)\}/.exec(css)?.[1]
    if (rule === undefined) throw new Error('the .liveSurface[data-live=false] rule is gone from the stylesheet')
    expect(rule.replace(/\/\*[\s\S]*?\*\//g, '')).toContain('pointer-events: none')
  })
})
