// @vitest-environment jsdom
/**
 * Moving the typing strip out of its own way.
 *
 * ## The failure this file pins
 *
 * The strip is a textarea rendered above the page it types into, and it covers
 * some of that page. Which part it covers depends entirely on what the user is
 * doing — a search box at the top of a page, a comment form at the bottom, a chat
 * input in the middle — so a strip pinned to one place is always in somebody's
 * way. The reported symptom was the typing experience being unusable not because
 * the text failed to arrive but because the user could not see the field they were
 * typing into.
 *
 * So the strip is dragged by its own handle. Three things have to hold, and each
 * one is a way this can be subtly wrong:
 *
 * 1. **The drag moves the strip**, by a delta from where the layout put it, so it
 *    follows a resize rather than being stranded at an absolute coordinate.
 * 2. **The drag cannot leave the panel.** An unclamped drag parks the strip over
 *    the conversation, which is the one surface the sidebar exists to keep visible.
 * 3. **The offset survives a keystroke.** The user moved the strip away from the
 *    field they are typing into; a strip that springs back on the next character
 *    would undo the choice every single time it was made.
 *
 * The reset control is asserted too, because a strip that can be moved and cannot
 * be put back is a trap: the default position is the right one most of the time,
 * and finding it again by eye is not something to ask of a user.
 *
 * @module
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { SideBrowserPanel } from '../src/client/panel.tsx'
import type { SideBrowserApi } from '../src/client/api.ts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/** A panel mounted over a container that can be queried and disposed. */
interface MountedPanel {
  container: HTMLElement
  dispose: () => void
}

/**
 * A route client that answers everything and drives nothing.
 *
 * Every route is listed rather than proxied, because the panel's own effects
 * branch on which of them exist: a proxy answering everything would hand the panel
 * a transport it cannot really use, and the mount would then fail somewhere far
 * from the cause.
 */
function makeApi(): SideBrowserApi {
  return {
    state: async () => ({ ok: true, value: { attached: true, url: 'https://example.com/', title: 'Example', loading: false } }),
    frame: async () => ({ ok: true, value: { changed: false, frameId: 1, capturedAt: '' } }),
    text: async () => ({ ok: true, value: { title: '', url: '', text: '', truncated: false } }),
    navigate: async () => ({ ok: true, value: null }),
    reload: async () => ({ ok: true, value: null }),
    back: async () => ({ ok: true, value: null }),
    forward: async () => ({ ok: true, value: null }),
    openTab: async () => ({ ok: true, value: {} }),
    closeTab: async () => ({ ok: true, value: null }),
    selectTab: async () => ({ ok: true, value: null }),
    tabs: async () => ({ ok: true, value: { tabs: [] } }),
    reportClient: async () => {},
    screenshot: async () => ({ ok: true, value: { id: 1, data: '', title: '', url: '', capturedAt: '' } }),
    liveSocketUrl: () => undefined,
    liveFrame: async () => ({ ok: false, error: 'no frames in this fake' }),
    liveInput: async () => ({ ok: true, value: null }),
    liveComposition: async () => ({ ok: true, value: null }),
  } as unknown as SideBrowserApi
}

/**
 * Mount the panel the way the tab seat does.
 *
 * The panel is what owns the strip's position, so the harness has to be the real
 * component rather than the strip alone: an extracted strip would not have the
 * state under test.
 */
async function mountPanel(): Promise<MountedPanel> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  await act(async () => {
    root.render(createElement(SideBrowserPanel, {
      api: makeApi(),
      pollIntervalSeconds: 1,
      extraShortcuts: [],
      visible: true,
      signal: new AbortController().signal,
      bindCommands: () => () => {},
    }))
  })
  return {
    container,
    dispose: () => { act(() => { root.unmount() }); container.remove() },
  }
}

/** Open the strip through its own toolbar control, which is how a user reaches it. */
async function openStrip(panel: MountedPanel): Promise<HTMLElement> {
  await act(async () => {
    panel.container.querySelector('[data-dsh-composer-toggle]')
      ?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })
  const strip = panel.container.querySelector<HTMLElement>('[data-dsh-composer]')
  if (strip === null) throw new Error('the typing strip did not open')
  return strip
}

/** The strip's current horizontal and vertical translation, read off its style. */
function offsetOf(strip: HTMLElement): { x: number, y: number } {
  const match = /translate\((-?\d+)px,\s*(-?\d+)px\)/.exec(strip.style.transform)
  if (match === null) return { x: 0, y: 0 }
  return { x: Number(match[1]), y: Number(match[2]) }
}

/**
 * Dispatch one pointer event with the fields a real drag carries.
 *
 * jsdom has no `PointerEvent`, so the event is built as a `MouseEvent` and the
 * pointer fields are attached afterwards. React reads them off the native event,
 * so a plain `MouseEvent` without them would arrive as a pointer drag with
 * `undefined` coordinates.
 */
function pointer(type: string, init: { clientX: number, clientY: number, pointerId?: number }): Event {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX: init.clientX,
    clientY: init.clientY,
    button: 0,
  })
  Object.defineProperty(event, 'pointerId', { value: init.pointerId ?? 1 })
  return event
}

/**
 * Give the strip and its panel a real box.
 *
 * jsdom lays every element out at zero, and the clamp is expressed in the panel's
 * coordinates — so without this every drag would clamp to the same point and the
 * test would pass for the wrong reason. The numbers model the real case: a 400px
 * sidebar column with a 200px strip resting 300px down it.
 */
function layOut(strip: HTMLElement): void {
  const panel = strip.parentElement as HTMLElement
  panel.getBoundingClientRect = () => ({
    x: 0, y: 0, left: 0, top: 0, right: 400, bottom: 700,
    width: 400, height: 700, toJSON: () => ({}),
  } as DOMRect)
  // The strip's box MOVES with its own translation, which is what a browser does
  // and what the drag's clamp depends on: a static box would make the second drag
  // measure its resting place from a position the strip has already left, and the
  // clamp would then be computed against the wrong origin.
  const REST = { left: 0, top: 300, width: 200, height: 80 }
  strip.getBoundingClientRect = () => {
    const match = /translate\((-?\d+)px,\s*(-?\d+)px\)/.exec(strip.style.transform)
    const dx = match === null ? 0 : Number(match[1])
    const dy = match === null ? 0 : Number(match[2])
    const left = REST.left + dx
    const top = REST.top + dy
    return {
      x: left, y: top, left, top,
      right: left + REST.width, bottom: top + REST.height,
      width: REST.width, height: REST.height, toJSON: () => ({}),
    } as DOMRect
  }
}

describe('the typing strip can be moved', () => {
  afterEach(() => { vi.restoreAllMocks() })

  it('moves by the drag distance, and stays where it was put', async () => {
    const panel = await mountPanel()
    const strip = await openStrip(panel)
    layOut(strip)
    const handle = strip.querySelector<HTMLElement>('[data-dsh-composer-handle]')
    if (handle === null) throw new Error('the strip has no drag handle')

    await act(async () => {
      handle.dispatchEvent(pointer('pointerdown', { clientX: 100, clientY: 300 }))
    })
    await act(async () => {
      handle.dispatchEvent(pointer('pointermove', { clientX: 160, clientY: 340 }))
    })
    expect(offsetOf(strip)).toEqual({ x: 60, y: 40 })

    await act(async () => {
      handle.dispatchEvent(pointer('pointerup', { clientX: 160, clientY: 340 }))
    })
    // And a move that arrives after the release does nothing: the drag is over,
    // and a late event must not drag the strip a second time.
    await act(async () => {
      handle.dispatchEvent(pointer('pointermove', { clientX: 900, clientY: 900 }))
    })
    expect(offsetOf(strip)).toEqual({ x: 60, y: 40 })
    panel.dispose()
  })

  it('cannot be dragged off the panel, on any edge', async () => {
    // The panel is the surface the user can see. A strip parked over the
    // conversation is covering the very text the sidebar was opened to show, which
    // makes an unclamped drag worse than no drag at all.
    const panel = await mountPanel()
    const strip = await openStrip(panel)
    layOut(strip)
    const handle = strip.querySelector<HTMLElement>('[data-dsh-composer-handle]')
    if (handle === null) throw new Error('the strip has no drag handle')

    const drag = async (fromX: number, fromY: number, toX: number, toY: number): Promise<void> => {
      await act(async () => {
        handle.dispatchEvent(pointer('pointerdown', { clientX: fromX, clientY: fromY }))
      })
      await act(async () => {
        handle.dispatchEvent(pointer('pointermove', { clientX: toX, clientY: toY }))
      })
      await act(async () => {
        handle.dispatchEvent(pointer('pointerup', { clientX: toX, clientY: toY }))
      })
    }

    // Hard left and hard up. The strip rests with its left edge on the panel's, so
    // there is no room to travel left at all.
    await drag(100, 300, -500, -500)
    expect(offsetOf(strip)).toEqual({ x: 0, y: -300 })

    // Hard right and hard down: 400px of panel less the strip's own 200px, and
    // 700px of panel less its 80px height, less the 300px it already sits down.
    await drag(100, 300, 5_000, 5_000)
    expect(offsetOf(strip)).toEqual({ x: 200, y: 320 })
    panel.dispose()
  })

  it('keeps its position across a keystroke, because the move was deliberate', async () => {
    // The strip was moved to stop covering the field the user is typing into.
    // Springing back on the next character would undo that choice every time.
    const panel = await mountPanel()
    const strip = await openStrip(panel)
    layOut(strip)
    const handle = strip.querySelector<HTMLElement>('[data-dsh-composer-handle]')
    if (handle === null) throw new Error('the strip has no drag handle')

    await act(async () => {
      handle.dispatchEvent(pointer('pointerdown', { clientX: 100, clientY: 300 }))
    })
    await act(async () => {
      handle.dispatchEvent(pointer('pointermove', { clientX: 140, clientY: 320 }))
    })
    await act(async () => {
      handle.dispatchEvent(pointer('pointerup', { clientX: 140, clientY: 320 }))
    })
    const moved = offsetOf(strip)

    // A printable key reaches the panel's own composer, which is what a user
    // typing a Chinese sentence produces first.
    await act(async () => {
      strip.querySelector('textarea')?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'a', bubbles: true, cancelable: true }),
      )
    })
    expect(offsetOf(strip)).toEqual(moved)
    panel.dispose()
  })

  it('offers a way back only once it has actually been moved', async () => {
    // A control that does nothing when pressed is worse than no control, and there
    // is nothing to reset until the strip has left its resting place.
    const panel = await mountPanel()
    const strip = await openStrip(panel)
    layOut(strip)
    expect(strip.querySelector('[data-dsh-composer-handle] button')).toBeNull()

    const handle = strip.querySelector<HTMLElement>('[data-dsh-composer-handle]')
    if (handle === null) throw new Error('the strip has no drag handle')
    await act(async () => {
      handle.dispatchEvent(pointer('pointerdown', { clientX: 100, clientY: 300 }))
    })
    await act(async () => {
      handle.dispatchEvent(pointer('pointermove', { clientX: 150, clientY: 300 }))
    })
    await act(async () => {
      handle.dispatchEvent(pointer('pointerup', { clientX: 150, clientY: 300 }))
    })
    const reset = strip.querySelector<HTMLElement>('[data-dsh-composer-handle] button')
    expect(reset).not.toBeNull()

    await act(async () => {
      reset?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    // Back to the stylesheet's position, which is no transform at all rather than a
    // transform of zero — the two look the same and mean different things.
    expect(strip.style.transform).toBe('')
    expect(strip.style.transform).not.toBe('translate(0px, 0px)')
    panel.dispose()
  })

  it('does not drag on a right-click, which is a context menu', async () => {
    const panel = await mountPanel()
    const strip = await openStrip(panel)
    layOut(strip)
    const handle = strip.querySelector<HTMLElement>('[data-dsh-composer-handle]')
    if (handle === null) throw new Error('the strip has no drag handle')

    const right = new MouseEvent('pointerdown', { bubbles: true, cancelable: true, clientX: 100, clientY: 300, button: 2 })
    Object.defineProperty(right, 'pointerId', { value: 1 })
    await act(async () => { handle.dispatchEvent(right) })
    await act(async () => {
      handle.dispatchEvent(pointer('pointermove', { clientX: 200, clientY: 300 }))
    })
    expect(offsetOf(strip)).toEqual({ x: 0, y: 0 })
    panel.dispose()
  })
})
