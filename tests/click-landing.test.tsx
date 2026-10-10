// @vitest-environment jsdom
/**
 * Where a click actually lands, measured through the one path that decides it.
 *
 * A grep of `src/client` shows every pointer, wheel and drag handler funnels
 * through `pagePoint`, and all five call sites pass the whole frame — so the
 * layout viewport, when the Host reports one, reaches the mapping on every path.
 * These tests measure what that produces in the three states where the frame's
 * pixel size and the page's layout width disagree, because "the click landed
 * somewhere else" is what a user describes as lag.
 *
 * @module
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { LiveSurface, pagePoint } from '../src/client/panel/live-surface.tsx'
import type { LiveClientMessage, LiveSocketFrame, LiveSocketView } from '../src/client/panel/use-live-frame.tsx'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/** A box in GUI viewport coordinates, with its origin at (0,0) for clarity. */
function box(width: number, height: number): { left: number; top: number; width: number; height: number } {
  return { left: 0, top: 0, width, height }
}

describe('click landing through a ratio change', () => {
  afterEach(() => { vi.restoreAllMocks() })

  it('1 — dpr switching does not move a click when the Host reports the layout viewport', () => {
    // The suspected cause: the first frames after a scale change still carry the
    // old ratio, and a mapping built from the frame's pixel size would shift for
    // as many frames as the Host takes to catch up.
    //
    // Before the switch: 1× display, a 527 px layout viewport, a 527 px frame.
    const before = { width: 527, height: 800, layoutWidth: 527, layoutHeight: 800 }
    // After: the same page on a 1.5× display — 790 device px for the same 527
    // CSS px. A frame-derived mapping would now be 1.5× too far out.
    const after = { width: 790, height: 1200, layoutWidth: 527, layoutHeight: 800 }
    for (const ratio of [1, 1.5, 2]) {
      expect(pagePoint(527, 400, box(527, 800), before, ratio)).toEqual({ x: 527, y: 400 })
      expect(pagePoint(527, 400, box(527, 800), after, ratio)).toEqual({ x: 527, y: 400 })
      expect(pagePoint(527 / 2, 400, box(527, 800), after, ratio)).toEqual({ x: 264, y: 400 })
    }
  })

  it('2 — the widening transition maps by the layout width of whichever frame is on screen', () => {
    // The frame that triggered the widening was captured at the old width; the
    // next one arrives at the new one. Neither is "wrong" — each is correct for
    // the moment it was captured, and the mapping has to follow the geometry the
    // Host reported with *that* frame rather than the box, which no longer
    // describes the page.
    const oldFrame = { width: 846, height: 1200, layoutWidth: 564, layoutHeight: 800 }
    const newFrame = { width: 1800, height: 1350, layoutWidth: 1200, layoutHeight: 900 }
    const panel = box(564, 800)
    // Mid-transition, on the old frame: the right edge is the page's 564.
    expect(pagePoint(564, 400, panel, oldFrame, 1.5)).toEqual({ x: 564, y: 400 })
    // After it lands: the same click, on the new frame, is 1200 into the page.
    // The height moves too — 900 layout into an 800 box — and moves with the
    // geometry rather than with the picture.
    expect(pagePoint(564, 400, panel, newFrame, 1.5)).toEqual({ x: 1200, y: 450 })
    // And the centre stays the centre of whichever page is showing, rather than
    // sliding to a fixed pixel as the scale changes under it.
    expect(pagePoint(282, 400, panel, oldFrame, 1.5).x).toBe(282)
    expect(pagePoint(282, 400, panel, newFrame, 1.5).x).toBe(600)
  })

  it('3 — with no geometry reported, the fallback is off by the scrollbar, and only there', () => {
    // The 250 ms window and every older Host: no layout viewport, so the frame
    // has to stand in. Quantified rather than asserted as acceptable.
    const frame = { width: 813, height: 1224 }
    const panel = box(527, 800)
    // The left and centre are near-exact; the error grows towards the right edge.
    expect(pagePoint(0, 0, panel, frame, 1.5)).toEqual({ x: 0, y: 0 })
    expect(pagePoint(263, 400, panel, frame, 1.5).x).toBe(270)
    // The worst case, at the right edge, is the scrollbar's width — about 15px
    // of a 527 px panel, i.e. under 3% of the width, on a strip the user cannot
    // aim at anyway.
    expect(pagePoint(527, 400, panel, frame, 1.5).x).toBe(542)
  })

  it('4 — with a layout viewport, the frame size and the ratio are irrelevant', () => {
    // The general claim: once the Host has said how wide the page is, nothing
    // about the picture can move a click. Swept rather than sampled, because a
    // sample would only show it holds for the values someone thought to pick.
    const panel = box(564, 600)
    for (const width of [1, 1.25, 1.5, 2, 3]) {
      for (const frameWidth of [564, 846, 1200, 1800, 3600]) {
        const frame = { width: frameWidth, height: 900, layoutWidth: 1200, layoutHeight: 600 }
        expect(pagePoint(564, 600, panel, frame, width)).toEqual({ x: 1200, y: 600 })
        expect(pagePoint(0, 0, panel, frame, width)).toEqual({ x: 0, y: 0 })
      }
    }
  })
})

describe('click landing, through a real pointer event', () => {
  afterEach(() => { vi.restoreAllMocks() })

  /** Mount the surface over a frame and report where a click lands. */
  async function land(frame: LiveSocketFrame | undefined, at: { x: number; y: number }): Promise<{ x: number; y: number }> {
    const sent: LiveClientMessage[] = []
    const view = {
      transport: 'poll',
      state: 'live',
      connected: true,
      cursor: '',
      frame,
      meta: undefined,
      error: undefined,
      send: (message: LiveClientMessage) => { sent.push(message); return true },
      nudge: () => {},
    } as unknown as LiveSocketView
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(() => ({
      x: 0, y: 0, top: 0, left: 0, right: 564, bottom: 600,
      width: 564, height: 600, toJSON: () => ({}),
    } as DOMRect))
    const container = document.createElement('div')
    const root = createRoot(container)
    await act(async () => { root.render(createElement(LiveSurface, { socket: view, nudgeSignal: 0, hasPicture: true })) })
    const surface = container.querySelector('[data-dsh-live-surface]')
    await act(async () => {
      surface?.dispatchEvent(new MouseEvent('pointerdown', {
        bubbles: true, cancelable: true, clientX: at.x, clientY: at.y, button: 0, buttons: 1,
      }))
    })
    const press = sent.find(m => m.t === 'in' && m.e.type === 'mousePressed')
    act(() => { root.unmount() })
    container.remove()
    if (press === undefined || press.t !== 'in') throw new Error('no press was forwarded')
    const event = press.e
    return { x: (event as { x: number }).x, y: (event as { y: number }).y }
  }

  it('lands inside the Host-reported layout viewport, not the frame size', async () => {
    // The end-to-end version of case 4, through a real pointer event rather than
    // the pure function — because the thing being verified is the wiring, and a
    // pure-function test cannot see a call site that forgot to pass the frame.
    const widened = {
      src: 'blob:x', width: 1800, height: 1350, seq: 1, layoutWidth: 1200, layoutHeight: 600,
    }
    expect(await land(widened, { x: 282, y: 300 })).toEqual({ x: 600, y: 300 })
    expect(await land(widened, { x: 564, y: 600 })).toEqual({ x: 1200, y: 600 })
  })
})
