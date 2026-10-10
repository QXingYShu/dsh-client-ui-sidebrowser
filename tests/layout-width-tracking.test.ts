// The user's stated workflow, as a test: "I change the sidebar's proportions
// often, and the ratio has to keep up."
//
// `nextLayoutWidth` is the pure decision behind the live view's layout width.
// The facts that matter for a resizing user:
//
//  * the layout width may never be NARROWER than the panel box. If it is, the
//    page is laid out smaller than the box and the frame is then upscaled into
//    it, which is blurry text for no reason — and the page had the room already.
//  * the widening exists to stop a page that is TOO WIDE for the box from
//    overflowing, so it is capped; the box itself is not capped.
//  * the anti-flicker rules (never narrower than what the page asked for, three
//    confirmations, a quiet period) all stay exactly as they were.

// @vitest-environment jsdom
/**
 * The user's workflow, as tests: "I change the sidebar's proportions often, and
 * the ratio has to keep up."
 *
 * Two separate bugs made that false, and they are tested in the two halves of
 * this file because they live in two different places.
 *
 * **The decision.** `nextLayoutWidth` latched one number and treated it as both
 * "what the page needs" and "how wide to lay it out". Those are different things.
 * The first must never shrink — that is the anti-flicker rule — but the second
 * must follow the panel box, or dragging the sidebar wider leaves the page laid
 * out at the older, narrower width and the capture is then magnified up to the
 * panel: blur, for no gain, with the room already available.
 *
 * **The effect.** Even with the decision correct, the effect that calls it did
 * not depend on the box size, so a drag that changed *only* the box never re-ran
 * it. A decision nobody asks for again is a decision that never changes.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { MAX_LAYOUT_WIDTH_PX, LiveSurface, nextLayoutWidth } from '../src/client/panel/live-surface.tsx'
import { LIVE_RESIZE_DEBOUNCE_MS, type LiveClientMessage, type LiveHello, type LiveSocketView } from '../src/client/panel/use-live-frame.ts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/** A fresh decision state, as the component holds it on first render. */
const fresh = { width: 0, seen: 0 }

/** Run a candidate through the three confirmation rounds the component requires. */
function confirm(state: ReturnType<typeof nextLayoutWidth>, reported: number, boxWidth: number) {
  let next = state
  for (let i = 0; i < 3; i++) next = nextLayoutWidth(next, reported, boxWidth)
  return next
}

describe('the layout width follows the box', () => {
  it('is never narrower than the box, so a widened page is not upscaled', () => {
    // A page that needed 960 in a 564 box, and the user then drags the sidebar
    // out to 1400. Keeping the latched 960 lays the page out at 960 and stretches
    // the capture up to 1400 — 1.46x of blur. The page had 1400 available.
    const widened = confirm({ width: 564, seen: 0 }, 960, 564).width
    expect(widened).toBe(960)

    const grown = nextLayoutWidth({ width: widened, seen: 0 }, widened, 1400)
    expect(grown.width).toBe(1400)
  })

  it('lets the box exceed the widening cap', () => {
    // `MAX_LAYOUT_WIDTH_PX` caps how far a NARROW panel will widen a page. It is
    // not a cap on the box: a user with a 1600-wide sidebar must get a page laid
    // out at 1600, not one laid out at 1280 and magnified.
    const wide = confirm(fresh, 4000, 1600).width
    expect(wide).toBe(1600)
    expect(wide).toBeGreaterThan(MAX_LAYOUT_WIDTH_PX)
  })

  it('keeps the anti-flicker latch: a later, narrower report does not shrink it', () => {
    // The rule that must survive. Once a page has been given room, a report that
    // wobbles lower is not allowed to take it away, or the panel oscillates and
    // each pass reflows the page.
    const settled = confirm({ width: 564, seen: 0 }, 960, 564)
    expect(settled.width).toBe(960)
    expect(nextLayoutWidth(settled, 600, 564).width).toBe(960)
  })

  it('does not move for a page that fits', () => {
    // Nothing wider than box + slack is reported: the box is the layout, which
    // gives the largest text.
    expect(nextLayoutWidth(fresh, 564, 564).width).toBe(564)
    expect(nextLayoutWidth(fresh, 580, 564).width).toBe(564)
    expect(nextLayoutWidth(fresh, undefined, 564).width).toBe(564)
  })

  it('tracks the box at every size through a drag, never below it', () => {
    // A drag in one direction, then the other, is the actual user gesture.
    let state = { width: 0, seen: 0 }
    for (const box of [400, 564, 750, 900, 1200, 1000, 800, 560, 320]) {
      state = nextLayoutWidth(state, 564, box)
      expect(state.width).toBeGreaterThanOrEqual(box)
    }
  })

  it('keeps the ratio equal to the box at every point of a drag', () => {
    // The property the user actually feels. `layoutViewportFor` scales the height
    // by the same factor as the width, so the announced ratio equals the box's
    // ratio by construction — provided the layout width itself is never narrower
    // than the box, which is the invariant asserted here across a drag that
    // turns around mid-way.
    let state = { width: 0, seen: 0 }
    for (const box of [320, 420, 564, 750, 900, 1100, 1280, 1600, 1200, 900, 564, 400]) {
      state = nextLayoutWidth(state, 564, box)
      // A layout narrower than the box would be magnified to fill it; a layout
      // equal to or wider than the box is drawn at the box's ratio.
      expect(state.width).toBeGreaterThanOrEqual(box)
      // And never unbounded: the page's own need is capped when a narrow panel
      // widens it, so a 320 box cannot ask for a 4000-wide layout.
      expect(state.width === box || state.width <= MAX_LAYOUT_WIDTH_PX).toBe(true)
    }
  })
})

/* --- The effect: a drag that changes only the box must re-decide ------------- */

/** The controls a resize test needs, over a recording socket. */
interface Harness {
  /** The hellos in send order, which is what the Host is told. */
  hellos: LiveHello[]
  /** Move the box and let the observer's debounce run. */
  resize: (next: { width: number, height: number }) => Promise<void>
  /** Hand the surface a frame reporting `contentWidth`, as the Host would. */
  deliver: (frame: { contentWidth: number }) => Promise<void>
  /** Unmount and detach. */
  dispose: () => void
}

/**
 * Mount the surface over a box a test controls, and let it receive frames.
 *
 * The frame is injected through the socket view's `frame` field, which is how the
 * real transport surfaces one; the surface reads `contentWidth` from it to decide
 * whether the page needs more room.
 * @param initial - the box the surface mounts into.
 * @returns the harness.
 */
async function mountTrackingSurface(initial: { width: number, height: number }): Promise<Harness> {
  const hellos: LiveHello[] = []
  const rect = { left: 0, top: 0, width: initial.width, height: initial.height }
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    return {
      x: rect.left, y: rect.top, top: rect.top, left: rect.left,
      right: rect.left + rect.width, bottom: rect.top + rect.height,
      width: rect.width, height: rect.height, toJSON: () => ({}),
    } as DOMRect
  })
  const callbacks = new Set<() => void>()
  class FakeResizeObserver {
    constructor(callback: () => void) { callbacks.add(callback) }
    observe(): void {}
    unobserve(): void {}
    disconnect(): void { callbacks.clear() }
  }
  vi.stubGlobal('ResizeObserver', FakeResizeObserver)

  const view: Record<string, unknown> = {
    transport: 'poll',
    state: 'live',
    connected: true,
    // A frame that reports the page wants 960 CSS pixels, the Youdao case: wider
    // than the box, so the panel has a reason to widen at all.
    frame: { src: 'blob:fake', contentWidth: 960, width: 564, height: 900 },
    meta: undefined,
    error: undefined,
    send: (message: LiveClientMessage): boolean => {
      if (message.t === 'hello') hellos.push(message)
      return true
    },
    nudge: () => {},
  }

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  const render = async (): Promise<void> => {
    await act(async () => { root.render(createElement(LiveSurface, { socket: view as unknown as LiveSocketView, nudgeSignal: 0, hasPicture: true })) })
  }
  await render()

  return {
    hellos,
    resize: async next => {
      rect.width = next.width
      rect.height = next.height
      for (const callback of [...callbacks]) callback()
      await act(async () => { await vi.advanceTimersByTimeAsync(LIVE_RESIZE_DEBOUNCE_MS + 10) })
    },
    deliver: async frame => {
      // A real page delivers the same `contentWidth` frame after frame — that
      // repetition is exactly what the three-confirmation guard counts, so the
      // harness has to reproduce it. The quiet period after each decision is
      // advanced too, since a decision makes the panel quiet for a second.
      for (let i = 0; i < 4; i++) {
        view.frame = { src: `blob:${String(frame.contentWidth)}-${String(i)}`, contentWidth: frame.contentWidth, width: 564, height: 900 }
        await render()
        await act(async () => { await vi.advanceTimersByTimeAsync(1_100) })
      }
    },
    dispose: () => {
      act(() => { root.unmount() })
      container.remove()
    },
  }
}

describe('the widening effect re-decides when the box moves', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers() })

  it('lays the page out wider after the sidebar is dragged wider', async () => {
    // The user's report, at the level they experience it. The page wants 960; the
    // box is 564, so the panel widens to 960 and the picture is scaled down into
    // the box. The user then drags the sidebar out to 1200, which is wider than
    // what the page needs — and the page must now be laid out at 1200, not kept
    // at 960 and magnified by 1.25x.
    const surface = await mountTrackingSurface({ width: 564, height: 900 })
    await surface.deliver({ contentWidth: 960 })

    // Three confirmations plus the initial report: the widening lands.
    expect(surface.hellos.at(-1)?.w).toBe(960)

    await surface.resize({ width: 1200, height: 900 })

    // The box is now the layout, so the ratio equals the box's own.
    const last = surface.hellos.at(-1) as LiveHello
    expect(last.w).toBe(1200)
    expect(last.h).toBe(900)
    surface.dispose()
  })

  it('does not magnify the page when the sidebar is dragged narrower', async () => {
    // The same gesture the other way. A 564 box holding a page that fits goes to
    // 360: the page must be laid out at 360, so its text is rendered for the room
    // it has rather than captured at 564 and squashed into 360.
    const surface = await mountTrackingSurface({ width: 564, height: 900 })
    await surface.deliver({ contentWidth: 564 })

    await surface.resize({ width: 360, height: 900 })

    const last = surface.hellos.at(-1) as LiveHello
    expect(last.w).toBe(360)
    expect(last.h).toBe(900)
    surface.dispose()
  })

  it('keeps the page\'s room when the box is dragged narrower than the need', async () => {
    // The anti-flicker rule, from the user's side: a page that genuinely needs
    // 960 does not lose that because the sidebar was dragged in to 400. It keeps
    // its 960-wide layout — scaled down into a narrower box — instead of
    // reflowing to 400 and oscillating.
    const surface = await mountTrackingSurface({ width: 564, height: 900 })
    await surface.deliver({ contentWidth: 960 })
    expect(surface.hellos.at(-1)?.w).toBe(960)

    await surface.resize({ width: 400, height: 900 })

    expect((surface.hellos.at(-1) as LiveHello).w).toBe(960)
    surface.dispose()
  })
})
