/**
 * The surface must never be left without a picture of the page.
 *
 * ## The bug this pins
 *
 * The user reported a flat rectangle over the page that appeared as the wheel was
 * turned, sometimes covering everything, and sometimes alternating with a normal
 * view. Decoded pixel by pixel from their screenshots, it was **exactly one colour**
 * across 100% of sampled pixels — no detail at all, with a hard edge.
 *
 * A region with no detail is not a picture of anything. It is what the surface shows
 * when there is nothing to show, and there were two windows where that was true:
 *
 * 1. The image was mounted on \`key={layout.width}\`, so any width change unmounted it
 *    and mounted a fresh one — and a freshly-mounted \`<img>\` paints nothing until its
 *    source has decoded. A page being scrolled changes its layout width often, so
 *    this was not rare.
 * 2. Every delivered frame is a new blob URL, likewise undecoded when first assigned.
 *
 * ## What is asserted
 *
 * The fix is to stop remounting. Left unkeyed, React reuses the element and only its
 * \`src\` changes — and a browser keeps showing an \`<img>\`'s previous picture until the new
 * source is ready. That continuity is native, and the key was destroying it.
 *
 * These tests are structural: "does any render replace the image element" and "is the
 * picture ever taken away while a frame still exists". A test of a helper could not
 * see either, which is why the assertions are made against the rendered tree.
 *
 * @module
 */
// @vitest-environment jsdom

import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LiveSurface } from '../src/client/panel/live-surface.tsx'
import type { LiveClientMessage, LiveSocketFrame, LiveSocketView } from '../src/client/panel/use-live-frame.ts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/** Build a frame value of the shape the transport delivers. */
function frame(seq: number, src: string, layoutWidth = 564): LiveSocketFrame {
  return { src, width: 846, height: 1200, seq, layoutWidth, layoutHeight: 900 }
}

/** Mount the surface over a view whose frame can be changed. */
function mount(): {
  show: (f: LiveSocketFrame | undefined) => Promise<void>
  node: () => HTMLImageElement | null
  src: () => string | undefined
  dispose: () => void
} {
  let current: LiveSocketFrame | undefined
  const view = {
    transport: 'poll',
    state: 'live',
    connected: true,
    cursor: '',
    meta: undefined,
    error: undefined,
    send: (_message: LiveClientMessage) => true,
    nudge: () => {},
    get frame() { return current },
  } as unknown as LiveSocketView & { frame: LiveSocketFrame | undefined }

  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(() => ({
    x: 0, y: 0, top: 0, left: 0, right: 564, bottom: 600,
    width: 564, height: 600, toJSON: () => ({}),
  } as DOMRect))

  const container = document.createElement('div')
  document.body.append(container)
  const root: Root = createRoot(container)
  act(() => { root.render(createElement(LiveSurface, { socket: view, nudgeSignal: 0, hasPicture: true })) })

  return {
    show: async (f) => {
      current = f
      await act(async () => { root.render(createElement(LiveSurface, { socket: view, nudgeSignal: 0, hasPicture: true })) })
    },
    node: () => container.querySelector<HTMLImageElement>('img[data-dsh-frame]'),
    src: () => container.querySelector('img[data-dsh-frame]')?.getAttribute('src') ?? undefined,
    dispose: () => { act(() => { root.unmount() }); container.remove() },
  }
}

describe('the live surface is never left without a picture', () => {
  afterEach(() => { vi.restoreAllMocks() })

  it('shows a frame once one arrives', async () => {
    const surface = mount()
    try {
      await surface.show(frame(1, 'blob:first'))
      expect(surface.src()).toBe('blob:first')
    } finally { surface.dispose() }
  })

  it('REUSES the image element when the frame changes', async () => {
    // The heart of the fix. A replaced element paints nothing until its source is
    // ready, so if React mounts a new one per frame there is a blank window per
    // frame — and at the frame rate a scrolling page produces, that blank window is
    // what the user sees. Kept as one element, the browser holds the previous
    // picture on screen until the next is decoded, which is the continuity the bug
    // was missing.
    const surface = mount()
    try {
      await surface.show(frame(1, 'blob:first'))
      const before = surface.node()
      expect(before).not.toBeNull()

      await surface.show(frame(2, 'blob:second'))
      const after = surface.node()
      expect(after).toBe(before)
      expect(surface.src()).toBe('blob:second')
    } finally { surface.dispose() }
  })

  it('survives a layout-width change without replacing the image element', async () => {
    // The specific trigger. The element used to be keyed on the layout width, so a
    // widening — which this panel does on its own when the Host reports a wider
    // page — remounted it. That is why the blanking correlated with scrolling
    // rather than with anything the user did to the panel.
    const surface = mount()
    try {
      await surface.show(frame(1, 'blob:a', 564))
      const before = surface.node()

      await surface.show(frame(2, 'blob:b', 960))
      expect(surface.node()).toBe(before)
      expect(surface.src()).toBe('blob:b')

      // And back again, because a narrowing must not remount either.
      const wide = surface.node()
      await surface.show(frame(3, 'blob:c', 564))
      expect(surface.node()).toBe(wide)
      expect(surface.src()).toBe('blob:c')
    } finally { surface.dispose() }
  })

  it('keeps the same element across many frames, not just one swap', async () => {
    // A single swap could pass by luck. Twenty in a row cannot: any keyed remount
    // anywhere in the path shows up as a new element here.
    const surface = mount()
    try {
      await surface.show(frame(1, 'blob:0'))
      const first = surface.node()
      for (let seq = 2; seq <= 20; seq += 1) {
        await surface.show(frame(seq, 'blob:' + seq, seq % 2 === 0 ? 564 : 960))
        expect(surface.node()).toBe(first)
        expect(surface.src()).toBe('blob:' + seq)
      }
    } finally { surface.dispose() }
  })

  it('takes the picture away when the stream stops, leaving the polled view', async () => {
    // The one case where the image MUST go: with no live frame the panel falls back
    // to the polled screenshot, and a stale live picture left on top would be a view
    // of the past presented as the present.
    const surface = mount()
    try {
      await surface.show(frame(1, 'blob:a'))
      expect(surface.node()).not.toBeNull()
      await surface.show(undefined)
      expect(surface.node()).toBeNull()
    } finally { surface.dispose() }
  })
})
