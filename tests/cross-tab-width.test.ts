// Does a widened layout follow the user to the next tab?
//
// `nextLayoutWidth` keeps a `required` latch that only ever grows, so that a page
// which once needed 1071px keeps its room instead of flickering narrower every
// time a frame disagrees. That is right within one page.
//
// Across pages it is not obviously right: the latch lives in component state, and
// `LiveSurface` is mounted without a `key`, so switching tabs does not reset it.
// A 1071px layout in a 481px box magnifies the next page by 2.2x. This file pins
// down what actually happens, because the defect it guards against is one the
// widened measurement makes reachable: before it, cn.bing.com reported 768 and the
// latch stopped there; now it reports 1015 and the latch stops at 1071.

// @vitest-environment jsdom

import { createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LiveSurface, nextLayoutWidth } from '../src/client/panel/live-surface.tsx'
import type { LiveClientMessage, LiveSocketView } from '../src/client/panel/use-live-frame.ts'

/** Every mount and unmount, so a test can tell a remount from a state change. */
let mounts = 0

describe('the widening latch across a tab switch', () => {
  beforeEach(() => { vi.useFakeTimers(); mounts = 0 })
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); document.body.innerHTML = '' })

  // DOCUMENTS A DEFECT, not a desired behaviour. Both cases below pass today by
  // asserting what the code currently does; if the latch learns to reset on a page
  // change, they should be inverted rather than deleted, so the regression that
  // reopening the bug would cause is still caught.
  it('keeps reporting the widened width after the socket announces another tab', async () => {
    // The mechanism, without React: the latch is monotonic, so a second page that
    // fits the box cannot talk the width back down. Asserted directly so a React
    // refactor cannot hide the answer.
    let state = { width: 0, seen: 0 }
    for (let i = 0; i < 6; i += 1) state = nextLayoutWidth(state, 1015, 481)
    expect(state.width).toBeGreaterThan(1000)
    // Now a page that fits perfectly reports its own 481.
    const afterSwitch = nextLayoutWidth(state, 481, 481)
    expect(afterSwitch.width, 'the latch does not shrink for a page that fits').toBe(state.width)
  })

  it('does not remount LiveSurface, so the latch survives the switch', async () => {
    // If the surface WERE keyed on the tab, the state would reset on its own and
    // the monotonic latch would be harmless across pages. It is not keyed, which
    // is what makes the previous test a real user-visible effect rather than a
    // property of a pure function nobody reaches.
    const rect = { width: 481, height: 302 }
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      return {
        x: 0, y: 0, top: 0, left: 0,
        right: rect.width, bottom: rect.height,
        width: rect.width, height: rect.height, toJSON: () => ({}),
      } as DOMRect
    })
    class FakeResizeObserver {
      constructor(_callback: () => void) { void _callback }
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    }
    vi.stubGlobal('ResizeObserver', FakeResizeObserver)

    const view: Record<string, unknown> = {
      transport: 'poll', state: 'live', connected: true,
      frame: { src: 'blob:a', contentWidth: 1015, width: 700, height: 302 },
      meta: { url: 'https://cn.bing.com/', title: 'bing', phase: '', viewport: '' },
      error: undefined,
      send: (message: LiveClientMessage): boolean => {
        hellos.push(message)
        return true
      },
      nudge: () => {},
    }
    const hellos: LiveClientMessage[] = []
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    const render = async (): Promise<void> => {
      await act(async () => {
        root.render(createElement(LiveSurface, {
          socket: view as unknown as LiveSocketView,
          nudgeSignal: 0,
          hasPicture: true,
        }))
      })
    }
    await render()
    // Three confirmations plus the quiet period, twice over.
    for (let i = 0; i < 6; i += 1) {
      view.frame = { src: `blob:b${String(i)}`, contentWidth: 1015, width: 700, height: 302 }
      await render()
      await act(async () => { await vi.advanceTimersByTimeAsync(1_100) })
    }
    // The socket now names a different page that fits its box.
    view.meta = { url: 'https://example.com/', title: 'fits', phase: '', viewport: '' }
    view.frame = { src: 'blob:c', contentWidth: 481, width: 481, height: 302 }
    for (let i = 0; i < 6; i += 1) {
      view.frame = { src: `blob:d${String(i)}`, contentWidth: 481, width: 481, height: 302 }
      await render()
      await act(async () => { await vi.advanceTimersByTimeAsync(1_100) })
    }
    // Read back what the surface last told the Host. The `hello` carries the
    // layout width it decided on, and the Host obeys that verbatim, so this is
    // the user-visible answer rather than an internal one.
    const announced = hellos.filter(message => message.t === 'hello').map(message => (message as { w?: number }).w)
    const last = announced[announced.length - 1]
    expect(announced.length, 'the surface announced a viewport at all').toBeGreaterThan(0)
    // 1015, not 1071: the latch stores the reported content width, and the panel
    // announces that rather than the extra room it takes for the box. The exact
    // number matters less than the property — it is still the BING page's width,
    // announced while the page on screen is one that fits its own box.
    expect(last, 'a page that fits is still laid out at the previous page\'s width').toBe(1015)
    act(() => { root.unmount() })
    container.remove()
  })
})
