// @vitest-environment jsdom
/**
 * The viewport handshake: what the panel tells the Host its box is.
 *
 * The Host lays the page out at exactly this size, so the *first* value the
 * panel reports decides the aspect ratio the user is looking at until the next
 * one. This file is the reproduction of the report that pressing 「AI解释」 with
 * auto-reveal on leaves the page at a stale ratio, and it was written to find
 * out whether the surface measures before it speaks rather than to confirm that
 * it does.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { LiveSurface } from '../src/client/panel/live-surface.tsx'
import {
  LIVE_RESIZE_DEBOUNCE_MS,
  type LiveClientMessage,
  type LiveHello,
  type LiveSocketView,
} from '../src/client/panel/use-live-frame.ts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/** Every `hello` the surface has sent, in order. */
interface Recorder {
  hellos: LiveHello[]
  view: LiveSocketView
}

/**
 * A box whose size a test controls, standing in for a sidebar column that is
 * still animating open when the panel mounts into it.
 */
function stubBox(initial: { width: number; height: number }): {
  set: (next: { width: number; height: number }) => void
} {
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
  return { set: next => { rect.width = next.width; rect.height = next.height } }
}

/**
 * A `ResizeObserver` a test drives by hand, because jsdom has none and the
 * timing here is the whole subject.
 */
function stubResizeObserver(): { fire: () => void; count: () => number } {
  const callbacks = new Set<() => void>()
  let made = 0
  class FakeResizeObserver {
    constructor(callback: () => void) { callbacks.add(callback); made += 1 }
    observe(): void {}
    unobserve(): void {}
    disconnect(): void { callbacks.delete(this.observe as unknown as () => void) }
  }
  vi.stubGlobal('ResizeObserver', FakeResizeObserver)
  return {
    fire: () => { for (const callback of [...callbacks]) callback() },
    count: () => made,
  }
}

/** A socket that records what the surface sends it. */
function recordingSocket(): { view: LiveSocketView; hellos: LiveHello[] } {
  const hellos: LiveHello[] = []
  const messages: LiveClientMessage[] = []
  const view = {
    transport: 'poll',
    state: 'connecting',
    connected: false,
    frame: undefined,
    meta: undefined,
    error: undefined,
    send: (message: LiveClientMessage): boolean => {
      messages.push(message)
      if (message.t === 'hello') hellos.push(message)
      return true
    },
    nudge: () => {},
  } as unknown as LiveSocketView
  return { view, hellos }
}

/** Mount the surface and settle every timer it uses. */
async function mountSurface(): Promise<{
  hellos: LiveHello[]
  /**
   * Model the transport coming back, which is what a reopen looks like.
   *
   * A reconnect is not a resize and not a remount: the box is the same size it was,
   * and the socket's own `connected` flag is the only evidence the panel gets that
   * the Host has handed the page its real window back. Re-rendering with that flag
   * up is exactly the transition under test.
   */
  reconnect: () => Promise<void>
  dispose: () => void
}> {
  const { view, hellos } = recordingSocket()
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  const render = async (connected: boolean): Promise<void> => {
    const next = { ...view, connected } as unknown as LiveSocketView
    await act(async () => { root.render(createElement(LiveSurface, { socket: next, nudgeSignal: 0, hasPicture: true })) })
  }
  await render(false)
  return {
    hellos,
    reconnect: async () => {
      await render(true)
      await act(async () => { await vi.advanceTimersByTimeAsync(LIVE_RESIZE_DEBOUNCE_MS + 10) })
    },
    dispose: () => {
      act(() => { root.unmount() })
      container.remove()
    },
  }
}

describe('the viewport handshake', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers() })

  it('never reports a collapsed box as a viewport the Host could lay out', async () => {
    // The case the report describes: the column is expanding, so the panel
    // mounts while its box is still zero-height. A hello carrying that would be
    // clamped to 1x1 and handed to the Host, which locks the page to a degenerate
    // viewport — and the user sees a page whose ratio is not the one they chose.
    const box = stubBox({ width: 0, height: 0 })
    const observer = stubResizeObserver()
    const surface = await mountSurface()

    // The box gets its real size, as it does once the column finishes opening.
    box.set({ width: 360, height: 720 })
    await act(async () => { await vi.advanceTimersByTimeAsync(LIVE_RESIZE_DEBOUNCE_MS + 10) })
    observer.fire()
    await act(async () => { await vi.advanceTimersByTimeAsync(LIVE_RESIZE_DEBOUNCE_MS + 10) })

    // Nothing before the box had a size is worth telling the Host about.
    expect(surface.hellos.filter(hello => hello.w <= 1 || hello.h <= 1)).toEqual([])
    // And the size it does report is the real one.
    expect(surface.hellos.at(-1)).toEqual({ t: 'hello', w: 360, h: 720, dpr: expect.any(Number) })
    surface.dispose()
  })

  it('reports the settled size rather than a mid-animation one', async () => {
    // The column animates, so the box changes size repeatedly. Each change is
    // debounced, and only the settled size should reach the Host: a viewport
    // locked to an intermediate width is exactly the "wrong ratio that sticks"
    // the user reported.
    const box = stubBox({ width: 0, height: 0 })
    const observer = stubResizeObserver()
    const surface = await mountSurface()

    for (const width of [90, 180, 270, 360]) {
      box.set({ width, height: 720 })
      observer.fire()
      // Each intermediate frame restarts the debounce rather than reporting.
      await act(async () => { await vi.advanceTimersByTimeAsync(20) })
    }
    await act(async () => { await vi.advanceTimersByTimeAsync(LIVE_RESIZE_DEBOUNCE_MS + 10) })

    const widths = surface.hellos.map(hello => hello.w)
    expect(widths).not.toContain(90)
    expect(widths).not.toContain(180)
    expect(widths).not.toContain(270)
    expect(widths.at(-1)).toBe(360)
    surface.dispose()
  })

  it('reports the size it has, when it already has one at mount', async () => {
    // The ordinary case: the panel mounts into a column that is already open,
    // so there is nothing to wait for and the first measurement is real.
    stubBox({ width: 360, height: 720 })
    stubResizeObserver()
    const surface = await mountSurface()
    await act(async () => { await vi.advanceTimersByTimeAsync(LIVE_RESIZE_DEBOUNCE_MS + 10) })
    expect(surface.hellos).toEqual([{ t: 'hello', w: 360, h: 720, dpr: expect.any(Number) }])
    surface.dispose()
  })

  it('re-announces the SAME size when the transport comes back', async () => {
    // The reported bug: "when I reopen the sidebar, the ratio is wrong until I drag
    // it". Dragging worked because dragging changes the size, which defeated the
    // dedupe; nothing else did.
    //
    // ## Why the size is not the whole story
    //
    // The Host drops the emulated viewport when its last viewer leaves — a closed
    // sidebar, an idle poll and a dropped socket all release the override — and
    // hands the page back its real window size. The panel's own box does not change
    // by a pixel in any of those cases, so a guard that dedupes on geometry sees "I
    // already said this" and says nothing. The Host is then left with no viewport to
    // restore the ratio from, and the page stays at whatever the release left it at.
    //
    // A new connection is the only signal the panel has that the Host has forgotten,
    // so it has to defeat the dedupe on its own.
    stubBox({ width: 360, height: 720 })
    stubResizeObserver()
    const surface = await mountSurface()
    await act(async () => { await vi.advanceTimersByTimeAsync(LIVE_RESIZE_DEBOUNCE_MS + 10) })
    const first = surface.hellos.length
    expect(first).toBeGreaterThan(0)

    // Same box, no resize at all — only the transport returning.
    await surface.reconnect()

    const reAnnounced = surface.hellos.slice(first)
    expect(reAnnounced.length).toBeGreaterThan(0)
    expect(reAnnounced[0]).toMatchObject({ t: 'hello', w: 360, h: 720 })
    surface.dispose()
  })

  it('does not repeat itself while the transport stays up', async () => {
    // The control, and the reason the dedupe exists at all: a re-render with an
    // unchanged box on an unchanged connection must stay silent. Without it every
    // render would send a hello, and the Host would re-emulate the page on each one.
    stubBox({ width: 360, height: 720 })
    stubResizeObserver()
    const surface = await mountSurface()
    await act(async () => { await vi.advanceTimersByTimeAsync(LIVE_RESIZE_DEBOUNCE_MS + 10) })
    const settled = surface.hellos.length

    // A reconnect, then nothing: the second announcement is the only new one.
    await surface.reconnect()
    const afterReconnect = surface.hellos.length
    expect(afterReconnect).toBeGreaterThan(settled)

    // A further settle with no change must add nothing.
    await act(async () => { await vi.advanceTimersByTimeAsync(LIVE_RESIZE_DEBOUNCE_MS * 3) })
    expect(surface.hellos.length).toBe(afterReconnect)
    surface.dispose()
  })
})
