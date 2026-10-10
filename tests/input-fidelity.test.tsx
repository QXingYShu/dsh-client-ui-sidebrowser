// @vitest-environment jsdom
/**
 * What the live surface actually forwards, measured rather than assumed.
 *
 * Everything here dispatches a real event at the mounted surface and asserts
 * the exact messages that leave it. The audit it records came out of these
 * assertions rather than out of reading the handlers, which is the only way to
 * be sure a modifier bit or a button name really is on the wire.
 *
 * ## What the key section now says that it used not to
 *
 * A printable character pressed on the surface used to be held back from the page
 * and handed to the panel's typing strip, which is why a Chinese sentence had to
 * start with a throwaway English letter (that letter was the only thing that could
 * open a real editing host) and why a strip kept appearing over the field the user
 * was typing into. The host is now inside the surface — an invisible textarea
 * pinned to the last click, see `tests/keyboard-sink.test.tsx` — so a pressed
 * character travels to the page as an ordinary key event and the page's own focused
 * field receives it.
 *
 * The one thing that still does NOT travel is the input method's own press: the
 * 229 key code and `isComposing` are the DOM saying "the IME has this key", and
 * forwarding them is how a composition acquires a stray character.
 *
 * @module
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { LiveSurface } from '../src/client/panel/live-surface.tsx'
import type { LiveClientMessage, LiveInputEvent, LiveSocketView } from '../src/client/panel/use-live-frame.ts'
import { pagePoint, setCompositionSender } from '../src/client/panel/live-surface.tsx'
import {
  CONTENT_WIDTH_SLACK_PX,
  MAX_LAYOUT_WIDTH_PX,
  nextLayoutWidth,
  type ContentWidthState,
} from '../src/client/panel/live-surface.tsx'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/** Every message the surface sent, and the input events among them. */
interface Recorder {
  sent: LiveClientMessage[]
  inputs: () => Extract<LiveClientMessage, { t: 'in' }>['e'][]
}

/** Mount the surface over a box of a known size and record what it sends. */
async function mount(
  width = 400,
  height = 600,
  options: { accept?: () => boolean } = {},
): Promise<{ recorder: Recorder; dispatch: (event: Event) => boolean; dispose: () => void }> {
  const sent: LiveClientMessage[] = []
  const view = {
    transport: 'poll',
    state: 'live',
    connected: true,
    frame: undefined,
    meta: undefined,
    error: undefined,
    send: (message: LiveClientMessage): boolean => {
      // A transport that refuses is a real state - a socket mid-reconnect, or one
      // that has given up - and what the surface does with the refusal is the
      // difference between a gesture that lands and one that vanishes.
      if (options.accept !== undefined && !options.accept()) return false
      sent.push(message)
      return true
    },
    nudge: () => {},
  } as unknown as LiveSocketView

  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(() => ({
    x: 0, y: 0, top: 0, left: 0, right: width, bottom: height,
    width, height, toJSON: () => ({}),
  } as DOMRect))

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  await act(async () => { root.render(createElement(LiveSurface, { socket: view, nudgeSignal: 0, hasPicture: true })) })
  const surface = container.querySelector('[data-dsh-live-surface]')
  if (surface === null) throw new Error('the surface did not mount')

  const recorder: Recorder = {
    sent,
    inputs: () => sent.filter((m): m is Extract<LiveClientMessage, { t: 'in' }> => m.t === 'in').map(m => m.e),
  }
  return {
    recorder,
    // Returns whether the event's default survived, which is the whole question
    // for a wheel: `dispatchEvent` reports false when something cancelled it.
    dispatch: (event: Event) => {
      let survived = true
      act(() => { survived = surface.dispatchEvent(event) })
      return survived
    },
    dispose: () => {
      act(() => { root.unmount() })
      container.remove()
      vi.restoreAllMocks()
    },
  }
}

/** A pointer event with the fields a real one carries. */
function pointer(type: string, init: Partial<PointerEventInit> & { pointerId?: number } = {}): Event {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX: 100,
    clientY: 100,
    button: 0,
    ...init,
  })
  Object.defineProperty(event, 'pointerId', { value: init.pointerId ?? 1 })
  return event
}

/** A key event with the fields a real one carries. */
function key(type: string, init: KeyboardEventInit = {}): Event {
  return new KeyboardEvent(type, { bubbles: true, cancelable: true, key: 'a', code: 'KeyA', ...init })
}

describe('input fidelity', () => {
  afterEach(() => { setCompositionSender(undefined); vi.restoreAllMocks() })

  it('forwards every button, not just the left one', async () => {
    const surface = await mount()
    surface.dispatch(pointer('pointerdown', { button: 0, buttons: 1 }))
    surface.dispatch(pointer('pointerup', { button: 0, buttons: 0 }))
    surface.dispatch(pointer('pointerdown', { button: 1, buttons: 4 }))
    surface.dispatch(pointer('pointerup', { button: 1, buttons: 0 }))
    surface.dispatch(pointer('pointerdown', { button: 2, buttons: 2 }))
    surface.dispatch(pointer('pointerup', { button: 2, buttons: 0 }))
    const pressed = surface.recorder.inputs().filter(e => e.k === 'm' && (e.type === 'mousePressed' || e.type === 'mouseReleased'))
    expect(pressed.map(e => e.type === 'mousePressed' ? (e as { button: string }).button : null))
      .toEqual(['left', null, 'middle', null, 'right', null])
    surface.dispose()
  })

  it('carries the modifier mask on pointer events, so Ctrl+click opens a tab', async () => {
    // Without this, a ctrl-click arrives at the page as a plain click and
    // "open in new tab" silently stops working — a link that looks broken rather
    // than one that is obviously wrong.
    const surface = await mount()
    surface.dispatch(pointer('pointerdown', { button: 0, buttons: 1 }))
    surface.dispatch(pointer('pointerup', { button: 0, buttons: 0 }))
    surface.dispatch(pointer('pointerdown', { button: 0, buttons: 1, ctrlKey: true }))
    surface.dispatch(pointer('pointerup', { button: 0, buttons: 0, ctrlKey: true }))
    surface.dispatch(pointer('pointerdown', { button: 0, buttons: 1, shiftKey: true, altKey: true }))
    const presses = surface.recorder.inputs().filter(e => e.k === 'm' && e.type === 'mousePressed')
    // Plain, ctrl, and alt+shift — three presses, three masks.
    expect(presses.map(e => (e as { modifiers: number }).modifiers)).toEqual([0, 2, 1 | 8])
    surface.dispose()
  })

  it('does not turn a shortcut into typed text', async () => {
    // A key press carrying `text` makes the page *insert* that character. So
    // Ctrl+V forwarded as `key: 'v', text: 'v'` would type a literal "v" into the
    // page, and Ctrl+A would type an "a" — the two most ordinary browser
    // shortcuts, turned into stray keystrokes.
    const surface = await mount()
    surface.dispatch(key('keydown', { key: 'v', code: 'KeyV', ctrlKey: true }))
    surface.dispatch(key('keydown', { key: 'a', code: 'KeyA', ctrlKey: true }))
    surface.dispatch(key('keydown', { key: 'a', code: 'KeyA', metaKey: true }))
    surface.dispatch(key('keydown', { key: 'a', code: 'KeyA' }))
    surface.dispatch(key('keydown', { key: 'A', code: 'KeyA', shiftKey: true }))
    const downs = surface.recorder.inputs().filter(e => e.k === 'k' && e.type === 'keyDown')
    // A shortcut carries its modifiers and no text...
    expect(downs.map(e => (e as { text: string }).text)).toEqual(['', '', '', 'a', 'A'])
    // ...and every one still carries the modifier mask.
    expect(downs.map(e => (e as { modifiers: number }).modifiers)).toEqual([2, 2, 4, 0, 8])
    surface.dispose()
  })

  it('forwards a printable letter with its text, so the page types it', async () => {
    // The end of the line for a key pressed on the surface, and the reason the
    // first letter of a pinyin word is no longer spent on opening a strip. Text on
    // the keyDown is what makes Chrome insert the character in the page's focused
    // field; the matching keyUp carries none, or every character would be typed
    // twice.
    const surface = await mount()
    surface.dispatch(key('keydown', { key: 'n', code: 'KeyN' }))
    surface.dispatch(key('keyup', { key: 'n', code: 'KeyN' }))
    const keys = surface.recorder.inputs().filter(e => e.k === 'k')
    expect(keys.map(e => e.type)).toEqual(['keyDown', 'keyUp'])
    expect(keys.map(e => (e as { text: string }).text)).toEqual(['n', ''])
    expect((keys[0] as { windowsVirtualKeyCode: number }).windowsVirtualKeyCode).toBe(78)
    surface.dispose()
  })

  it('sends nothing for a press the input method has already claimed', async () => {
    // Windows' Microsoft Pinyin IME claims the presses it owns by putting 229 in
    // the key code — the DOM's placeholder for "this key belongs to the IME" — or,
    // on newer browsers, by setting `isComposing`. Those presses are the candidate
    // process working; the text reaches the page over the composition channel, and
    // a forwarded key on top of it is a stray character in the composition.
    const surface = await mount()
    const claimed = key('keydown', { key: 'n', code: 'KeyN' })
    Object.defineProperty(claimed, 'keyCode', { value: 229 })
    surface.dispatch(claimed)
    const composing = key('keydown', { key: 'n', code: 'KeyN' })
    Object.defineProperty(composing, 'isComposing', { value: true })
    surface.dispatch(composing)
    expect(surface.recorder.inputs().filter(e => e.k === 'k')).toEqual([])
    surface.dispose()
  })

  it('suppresses the shell context menu so a right click reaches the page', async () => {
    const surface = await mount()
    const menu = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
    surface.dispatch(menu)
    expect(menu.defaultPrevented).toBe(true)
    surface.dispose()
  })

  it('reports where a click landed, in the page own coordinates', async () => {
    // A box at (0,0) 400×600, so a click at 100,100 is 100,100 in the page.
    const surface = await mount()
    surface.dispatch(pointer('pointerdown', { button: 0, buttons: 1, clientX: 100, clientY: 100 }))
    const press = surface.recorder.inputs().find(e => e.k === 'm' && e.type === 'mousePressed')
    expect(press).toMatchObject({ x: 100, y: 100 })
    surface.dispose()
  })
})

describe('coordinate mapping against a device-pixel frame', () => {
  afterEach(() => { setCompositionSender(undefined); vi.restoreAllMocks() })

  /**
   * The case a unit bug hides behind: a page laid out wider than the panel, on a
   * display that is not 1:1. The frame is in **device** pixels, so believing it
   * without dividing puts every click 1.5× too far right.
   */
  it('measures the page in CSS pixels, not in the frame device pixels', () => {
    const box = { left: 0, top: 0, width: 564, height: 600 }
    // 960 CSS px of content captured at 1.5× is a 1440-wide frame.
    const frame = { width: 1440, height: 900 }
    // The left edge is the page's left edge.
    expect(pagePoint(0, 0, box, frame, 1.5)).toEqual({ x: 0, y: 0 })
    // The right edge is the page's right edge — 960, not 1440.
    expect(pagePoint(564, 600, box, frame, 1.5)).toEqual({ x: 960, y: 600 })
    // Dead centre maps to dead centre of the page.
    expect(pagePoint(282, 300, box, frame, 1.5)).toEqual({ x: 480, y: 300 })
    // And a click past the picture is clamped to the page, not beyond it.
    expect(pagePoint(9_000, 9_000, box, frame, 1.5)).toEqual({ x: 960, y: 600 })
  })

  it('treats a frame that matches the box as the page it is', () => {
    // The ordinary locked case: the frame is exactly `box × dpr` and both
    // readings agree, so the box this panel measured is the one used.
    const box = { left: 10, top: 20, width: 400, height: 700 }
    expect(pagePoint(110, 120, box, { width: 600, height: 1050 }, 1.5)).toEqual({ x: 100, y: 100 })
    // At 1× the same shape, so a standard display is unaffected by any of this.
    expect(pagePoint(110, 120, box, { width: 400, height: 700 }, 1)).toEqual({ x: 100, y: 100 })
  })

  it('falls back to the box before there is a frame, and to 1 when the ratio is nonsense', () => {
    const box = { left: 0, top: 0, width: 400, height: 700 }
    expect(pagePoint(200, 350, box, undefined, 1.5)).toEqual({ x: 200, y: 350 })
    // A ratio of 0 is read as 1, which makes the frame agree with the box.
    expect(pagePoint(200, 350, box, { width: 400, height: 700 }, 0)).toEqual({ x: 200, y: 350 })
    // With an unusable ratio and a frame that disagrees with the box, the frame is
    // the only evidence there is — guessed at 1:1 rather than ignored.
    expect(pagePoint(200, 350, box, { width: 800, height: 1400 }, Number.NaN)).toEqual({ x: 400, y: 700 })
  })

  it('never trusts a widened frame without dividing the device pixels out', () => {
    // The case this feature creates: the Host has been told to lay the page out
    // at 960 CSS px in a 564 px box, so the frame arrives at 1440 device px. The
    // mapping must still address the page in CSS pixels, or every click in the
    // narrowed picture would land 1.5× too far right.
    const box = { left: 0, top: 0, width: 564, height: 600 }
    const frame = { width: 1440, height: 900 }
    for (const ratio of [1, 1.5, 2]) {
      const right = pagePoint(564, 0, box, frame, ratio)
      // Whatever the ratio, the right edge of the picture is the right edge of
      // the page's content.
      expect(right.x).toBe(1440 / ratio)
      expect(pagePoint(564 / 2, 0, box, frame, ratio).x).toBe(720 / ratio)
    }
  })

  it('prefers the Host layout viewport over the frame, which carries the scrollbar', () => {
    // The measured numbers from a real Chrome on a 1.5× display: the frame is
    // `innerWidth` and therefore includes the scrollbar strip, while the page is
    // laid out in the layout viewport, which does not. Deriving the page's width
    // from the frame makes the box's last ~16px address the scrollbar — the
    // clicks nearest the right edge, where "clicked the wrong thing" is least
    // noticeable and most annoying.
    const box = { left: 0, top: 0, width: 527, height: 800 }
    const frame = { width: 813, height: 1224, layoutWidth: 527, layoutHeight: 800 }
    // With the header, the right edge of the box is the right edge of the page.
    expect(pagePoint(527, 400, box, frame, 1.5)).toEqual({ x: 527, y: 400 })
    expect(pagePoint(527 / 2, 400, box, frame, 1.5)).toEqual({ x: 264, y: 400 })    // Without it, the fallback maps the same 527 box onto `innerWidth` and the
    // click at its right edge lands at 542 — 15px past the page, inside the
    // scrollbar. That is the behaviour from before the header existed, kept on
    // purpose: a Host that sends nothing must not move where clicks land.
    expect(pagePoint(527, 400, box, { width: 813, height: 1224 }, 1.5))
      .toEqual({ x: 542, y: 408 })
  })

  it('walks the whole chain: widen to the content width, then map into it', () => {
    // Box 564 at 1.5×, a page whose content wants 1200, and a Host that never
    // widens on its own. Three consistent readings widen the layout to 1200; the
    // picture then arrives at 1200 × 1.5 = 1800 device px and is drawn into the
    // 564 box. The number that matters is the click: the middle of the box must
    // land at 600 in the page's CSS pixels, not 900.
    const box = 564
    const dpr = 1.5
    let layout = nextLayoutWidth({ width: 0, seen: 0 }, 1200, box)
    layout = nextLayoutWidth(layout, 1200, box)
    expect(layout.width).toBe(box)
    layout = nextLayoutWidth(layout, 1200, box)
    expect(layout.width).toBe(1200)

    const rect = { left: 0, top: 0, width: box, height: 900 }
    const frame = { width: 1200 * dpr, height: 1350, layoutWidth: 1200, layoutHeight: 900 }
    // Centre of the box → centre of the page.
    expect(pagePoint(box / 2, 450, rect, frame, dpr)).toEqual({ x: 600, y: 450 })
    // Right edge → right edge, and no further.
    expect(pagePoint(box, 900, rect, frame, dpr)).toEqual({ x: 1200, y: 900 })
  })
})

describe('the layout width', () => {
  const box = 564
  const at = (state: ContentWidthState): number => state.width

  it('lays out at the box width until the page proves it needs more', () => {
    // Nothing reported: the box is the layout width, which gives the biggest
    // text there is.
    let state = nextLayoutWidth({ width: 0, seen: 0 }, undefined, box)
    expect(at(state)).toBe(box)
    // A page that overflows by less than the slack is a scrollbar's worth of
    // rounding, and resizing for it would be reacting to nothing.
    state = nextLayoutWidth(state, box + CONTENT_WIDTH_SLACK_PX, box)
    expect(at(state)).toBe(box)
  })

  it('refuses a width until it has been reported three times running', () => {
    let state = nextLayoutWidth({ width: 0, seen: 0 }, 960, box)
    // One sample is a measurement, not a finding.
    expect(at(state)).toBe(box)
    state = nextLayoutWidth(state, 960, box)
    expect(at(state)).toBe(box)
    state = nextLayoutWidth(state, 960, box)
    expect(at(state)).toBe(960)
  })

  it('throws the candidate away when the next reading disagrees', () => {
    let state = nextLayoutWidth({ width: 0, seen: 0 }, 960, box)
    state = nextLayoutWidth(state, 960, box)
    // A page that reflows mid-measurement reports something else, and the two
    // agreeing readings meant nothing. The new number starts from scratch — and
    // is itself capped, so a second report of 1400 becomes 1280.
    state = nextLayoutWidth(state, 1400, box)
    expect(at(state)).toBe(box)
    expect(state.candidate).toBe(MAX_LAYOUT_WIDTH_PX)
  })

  it('never narrows, which is what stops the oscillation', () => {
    // Widened once. `required` is the room the page has been *proven* to need and
    // it is the field that carries the latch; `width` is the layout width in use,
    // which follows the box and is never narrower than the box. The two are
    // deliberately separate: the requirement must not shrink, while the layout
    // width must still track a panel the user widens.
    let state: ContentWidthState = { width: 960, required: 960, seen: 0 }
    // ...a page that suddenly "fits" must not pull it back, because narrowing
    // reflows the page, which can make it want room again — the flicker loop.
    state = nextLayoutWidth(state, box, box)
    expect(at(state)).toBe(960)
    // Nor may a smaller confirmed width pull it back.
    state = nextLayoutWidth(state, 700, box)
    state = nextLayoutWidth(state, 700, box)
    expect(at(state)).toBe(960)
  })

  it('still follows a box that is widened past what the page needs', () => {
    // The other half of the same rule, and the user's own workflow: they resize
    // the sidebar often. A page that needed 960 in a 564 box must be laid out at
    // 1200 once the panel is 1200 wide — keeping the latched 960 would lay the
    // page out narrower than the panel and then magnify the capture up to it.
    // The requirement stays latched at 960 so a drag back in does not oscillate.
    let state: ContentWidthState = { width: 960, required: 960, seen: 0 }
    state = nextLayoutWidth(state, 960, 1200)
    expect(at(state)).toBe(1200)
    expect(state.required).toBe(960)
    state = nextLayoutWidth(state, 960, box)
    expect(at(state)).toBe(960)
  })

  it('caps at 1280 however wide the page claims to be', () => {
    let state = nextLayoutWidth({ width: 0, seen: 0 }, 4000, box)
    state = nextLayoutWidth(state, 4000, box)
    state = nextLayoutWidth(state, 4000, box)
    // Past the cap every further pixel only makes the text smaller, because the
    // picture is scaled down into the box to get there.
    expect(at(state)).toBe(MAX_LAYOUT_WIDTH_PX)
  })

  it('does not sit permanently one confirmation below the cap', () => {
    // A page asking for more than the cap is *still* asking for more once it has
    // been capped, so it keeps being confirmed rather than nagging.
    let state = nextLayoutWidth({ width: 0, seen: 0 }, 2000, box)
    state = nextLayoutWidth(state, 2000, box)
    state = nextLayoutWidth(state, 2000, box)
    expect(at(state)).toBe(MAX_LAYOUT_WIDTH_PX)
    state = nextLayoutWidth(state, 2000, box)
    // Still asking, so it keeps confirming — rather than the panel sitting on a
    // candidate it never resolved and nagging about it.
    expect(state.candidate).toBe(MAX_LAYOUT_WIDTH_PX)
  })

  it('reads "no widening needed" as an answer, not as missing data', () => {
    // The Host sends `contentWidth` only when the page overflows by more than the
    // slack. Its absence means the page fits — which is exactly what the panel
    // should keep doing — and not "the measurement never arrived".
    let state = nextLayoutWidth({ width: 0, seen: 0 }, undefined, box)
    expect(state.width).toBe(box)
    // Repeated absences never accumulate into a candidate either.
    state = nextLayoutWidth(state, undefined, box)
    expect(state.candidate).toBeUndefined()
    expect(state.width).toBe(box)
    // And an absent value alongside a real one takes the real one, without
    // disturbing it.
    state = nextLayoutWidth(state, 1200, box)
    expect(state.candidate).toBe(1200)
  })
})

describe('the page cursor', () => {
  afterEach(() => { setCompositionSender(undefined); vi.restoreAllMocks() })

  /** Mount the surface with a given reported cursor. */
  async function mountWithCursor(cursor: string): Promise<{ style: () => string; dispose: () => void }> {
    const view = {
      transport: 'poll',
      state: 'live',
      connected: true,
      cursor,
      frame: undefined,
      meta: undefined,
      error: undefined,
      send: () => true,
      nudge: () => {},
    } as unknown as LiveSocketView
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(() => ({
      x: 0, y: 0, top: 0, left: 0, right: 400, bottom: 600,
      width: 400, height: 600, toJSON: () => ({}),
    } as DOMRect))
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    await act(async () => { root.render(createElement(LiveSurface, { socket: view, nudgeSignal: 0, hasPicture: true })) })
    const surface = container.querySelector('[data-dsh-live-surface]')
    return {
      style: () => surface?.getAttribute('style') ?? '',
      dispose: () => {
        act(() => { root.unmount() })
        container.remove()
      },
    }
  }

  it('applies the cursor the Host reported, verbatim', async () => {
    // The Host samples it on real pointer movement and rides it back on that
    // input's result, so adopting it costs nothing extra. Used as given: no
    // second mapping here, because remapping `auto` on this side would throw
    // away what the page asked for.
    const pointer = await mountWithCursor('pointer')
    expect(pointer.style()).toContain('cursor: pointer')
    pointer.dispose()
    const text = await mountWithCursor('text')
    expect(text.style()).toContain('cursor: text')
    text.dispose()
  })

  it('leaves the stylesheet in charge when the Host has not said', async () => {
    // No inline style at all, so `.liveSurface`'s own `cursor: default` stands
    // rather than being overridden by an empty string.
    const none = await mountWithCursor('')
    expect(none.style()).not.toContain('cursor')
    none.dispose()
  })
})

describe('IME composition', () => {
  afterEach(() => { setCompositionSender(undefined); vi.restoreAllMocks() })

  it('tracks a composition and never double-types the committed text', async () => {
    const surface = await mount()
    const updates: string[] = []
    setCompositionSender(update => { updates.push(update.data) })

    // An IME never uses keydown for the text it is composing: the candidate
    // process produces composition events, and the only keydown that appears
    // carries keyCode 229 and means "I am composing", not "a key was pressed".
    // Forwarding those as text-bearing key presses is what types junk.
    surface.dispatch(pointer('pointerdown', { button: 0, buttons: 1 }))
    surface.dispatch(new CompositionEvent('compositionstart', { bubbles: true, data: '' }))
    surface.dispatch(key('keydown', { key: 'Process', code: 'Unidentified', keyCode: 229 }))
    surface.dispatch(new CompositionEvent('compositionupdate', { bubbles: true, data: 'ni' }))
    surface.dispatch(key('keydown', { key: 'Process', code: 'Unidentified', keyCode: 229 }))
    surface.dispatch(new CompositionEvent('compositionend', { bubbles: true, data: '你好' }))
    // Nothing typed while composing, and nothing typed after it either: the
    // committed text arrives with the composition, not as a second key press.
    const keys = surface.recorder.inputs().filter(e => e.k === 'k')
    expect(keys).toEqual([])
    // The start is reported too: the Host has to be told a composition opened
    // before it can place the first candidate, not only when text appears.
    expect(updates).toEqual(['', 'ni', '你好'])
    surface.dispose()
  })

  it('keeps typing normally once the composition has ended', async () => {
    const surface = await mount()
    surface.dispatch(new CompositionEvent('compositionstart', { bubbles: true, data: '' }))
    surface.dispatch(new CompositionEvent('compositionend', { bubbles: true, data: '你好' }))
    surface.dispatch(key('keydown', { key: 'a', code: 'KeyA' }))
    surface.dispatch(key('keyup', { key: 'a', code: 'KeyA' }))
    const keys = surface.recorder.inputs().filter(e => e.k === 'k')
    expect(keys.map(e => e.type)).toEqual(['keyDown', 'keyUp'])
    expect((keys[0] as { text: string }).text).toBe('a')
    surface.dispose()
  })
})

describe('a wheel the page cannot receive', () => {
  afterEach(() => { vi.restoreAllMocks() })

  /** A wheel event a real mouse would produce over the surface. */
  const wheel = (deltaY = 120): Event => new WheelEvent('wheel', {
    bubbles: true, cancelable: true, deltaY, deltaMode: 0, clientX: 100, clientY: 100,
  })

  it('is never handed to the enclosing column, even while the transport refuses', async () => {
    // ## What this replaced, and why the old rule was worse than it looked
    //
    // The listener used to prevent the default ONLY when the send succeeded, on
    // the reasoning that a control which swallows what it cannot deliver gives the
    // user nothing. That reasoning has one hole, and the user found it: the live
    // surface is a fixed, `overflow: hidden` box, so a wheel's default action does
    // not scroll the surface (it cannot) — it scrolls the nearest scrollable
    // ANCESTOR, which is the shell's conversation column. The panel rides inside
    // that column, so the whole live view slid up out of sight and the column's
    // dark background came down over it: "scroll and a black curtain descends from
    // the top and gradually covers the page".
    //
    // So the gesture belongs to the surface unconditionally, and not losing it is
    // the transport's problem rather than the user's: a refused delta is held and
    // replayed the moment the transport is back.
    let accepting = false
    const surface = await mount(400, 600, { accept: () => accepting })

    const refused = surface.dispatch(wheel())
    expect(refused).toBe(false) // consumed: the column must never receive it
    expect(surface.recorder.inputs()).toEqual([])

    // The refused distance is not lost: the next wheel that the transport accepts
    // carries it. Two notches refused plus one accepted is three notches of scroll.
    accepting = true
    const taken = surface.dispatch(wheel(60))
    expect(taken).toBe(false)
    const wheels = surface.recorder.inputs().filter((e): e is Extract<LiveInputEvent, { k: 'm' }> => e.k === 'm' && e.type === 'mouseWheel')
    expect(wheels).toHaveLength(1)
    expect(wheels[0]?.deltaY).toBe(180)
    surface.dispose()
  })
})
