// @vitest-environment jsdom
/**
 * The composer handoff, INVERTED: what the user types is theirs, not the panel's.
 *
 * ## What this file used to assert, and why that contract was wrong
 *
 * It pinned the opposite rule. A printable character pressed on the surface was
 * **handed to the panel** — it opened the typing strip with that character already
 * in it and the keyboard following — and was deliberately **not** forwarded to the
 * page. The reasoning was sound as far as it went: the surface is a `div`, an
 * input method cannot compose on a `div`, and the strip is a real textarea.
 *
 * The user then explained what that felt like, and it is the reason this file was
 * rewritten rather than adjusted:
 *
 * > 输入法问题可以说是完全没解决，不仅还是要输入一点英文才能召唤出上面的输入框，
 * > 而且还是有那个输入框
 *
 * — every Chinese sentence began with a throwaway English letter, because that
 * letter was the only thing that could open the host the *next* letter composed in;
 * and the strip then appeared on top of the field they were typing into. The old
 * rule also could not survive its own premise: the handoff took focus off the page,
 * so the character that triggered it never reached the page at all.
 *
 * The host moved to where the typing happens — a textarea inside the surface,
 * pinned to the last click, invisible (see `tests/keyboard-sink.test.tsx`) — and
 * the strip became a manual tool. So the contract pinned here is now:
 *
 * 1. A printable character goes to the **page**, as the key that was pressed and
 *    with its text, so the field the user clicked into receives it.
 * 2. A printable character **never opens the strip**. The strip is reachable from
 *    the toolbar button and from nowhere else, and it still works perfectly for
 *    deliberately inserting a long block of text.
 * 3. Everything that is not a printable character — Escape, Tab, the arrows,
 *    Backspace, a Ctrl/Alt/Meta shortcut — goes to the page exactly as it did. A
 *    fix that swallowed those to make typing work would trade one broken panel for
 *    another.
 * 4. The input method's own presses (`keyCode 229`, `isComposing`, `Process`) are
 *    forwarded nowhere, because they are the candidate process working rather than
 *    a key the user pressed.
 *
 * The double-type trap is the reason the stripping is asserted from both ends: a
 * `keyDown` carrying `text` makes the page insert that character, and the same
 * character mirrored into the strip as well would type it twice — once in the page
 * and once in a box the user is about to submit.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { LiveSurface, setCompositionSender } from '../src/client/panel/live-surface.tsx'
import type {
  CompositionUpdate,
  LiveClientMessage,
  LiveInputEvent,
  LiveSocketView,
} from '../src/client/panel/use-live-frame.ts'
import { SideBrowserPanel } from '../src/client/panel.tsx'
import type { HostBrowserFrame, SideBrowserApi } from '../src/client/api.ts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/** One `keydown`, with the fields a real keyboard event carries. */
function keydown(key: string, init: KeyboardEventInit = {}): KeyboardEvent {
  return new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key, ...init })
}

/**
 * The same, carrying a key code.
 *
 * `KeyboardEventInit` has no `keyCode` member — it is the deprecated property the
 * DOM keeps filling in for compatibility — so it has to be defined onto the event
 * afterwards. That matters here more than anywhere else in the suite: the whole
 * question is what the panel does with a press the input method has claimed
 * (`keyCode 229`) versus one it has not, and without a real key code the second
 * half of that pair cannot be expressed at all.
 */
function keydownWithCode(key: string, keyCode: number, init: KeyboardEventInit = {}): KeyboardEvent {
  const event = keydown(key, init)
  Object.defineProperty(event, 'keyCode', { value: keyCode })
  Object.defineProperty(event, 'which', { value: keyCode })
  return event
}

/** The key events among what was recorded, as the client's own union type. */
function keyEvents(events: readonly LiveInputEvent[]): Array<Extract<LiveInputEvent, { k: 'k' }>> {
  return events.filter((event): event is Extract<LiveInputEvent, { k: 'k' }> => event.k === 'k')
}

/* --- The surface's own half of the contract --------------------------------- */

/** What a mounted surface did with the events dispatched at it. */
interface SurfaceHarness {
  /** Every message the surface put on the wire. */
  sent: LiveClientMessage[]
  /** The input events among {@link sent}. */
  inputs: () => LiveInputEvent[]
  dispatch: (event: Event) => void
  dispose: () => void
}

/** Mount the surface over a box of a known size and record what it forwards. */
async function mountSurface(): Promise<SurfaceHarness> {
  const sent: LiveClientMessage[] = []
  const view = {
    transport: 'poll',
    state: 'live',
    connected: true,
    cursor: '',
    frame: undefined,
    meta: undefined,
    error: undefined,
    send: (message: LiveClientMessage): boolean => {
      sent.push(message)
      return true
    },
    nudge: () => {},
  } as unknown as LiveSocketView

  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(() => ({
    x: 0, y: 0, top: 0, left: 0, right: 400, bottom: 600,
    width: 400, height: 600, toJSON: () => ({}),
  } as DOMRect))

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  await act(async () => {
    root.render(createElement(LiveSurface, { socket: view, nudgeSignal: 0, hasPicture: true }))
  })
  const surface = container.querySelector('[data-dsh-live-surface]')
  if (surface === null) throw new Error('the surface did not mount')

  return {
    sent,
    inputs: () => sent.filter((message): message is Extract<LiveClientMessage, { t: 'in' }> => message.t === 'in').map(message => message.e),
    dispatch: (event: Event) => { act(() => { surface.dispatchEvent(event) }) },
    dispose: () => {
      act(() => { root.unmount() })
      container.remove()
      vi.restoreAllMocks()
    },
  }
}

describe('a printable character goes to the page and never to the strip', () => {
  afterEach(() => { setCompositionSender(undefined); vi.restoreAllMocks() })

  it('forwards the letter with its text, which is what makes the page insert it', async () => {
    // The P0 case, in its new form. The user clicks a search box in the page and
    // types "n": the page's own focused field has to receive an "n". Nothing about
    // that character belongs to the panel — a strip holding it would be a second
    // copy of the user's own text, in a box they did not ask for.
    const surface = await mountSurface()
    surface.dispatch(keydown('n', { code: 'KeyN' }))
    const downs = keyEvents(surface.inputs()).filter(event => event.type === 'keyDown')
    expect(downs).toHaveLength(1)
    expect(downs[0]).toMatchObject({
      k: 'k',
      type: 'keyDown',
      key: 'n',
      code: 'KeyN',
      text: 'n',
      windowsVirtualKeyCode: 78,
    })
    surface.dispose()
  })

  it('treats a shifted letter as the character it is', async () => {
    // Shift is not a shortcut: Shift+1 really is "!". A rule that excluded it would
    // make every capital letter and every punctuation mark unreachable.
    const surface = await mountSurface()
    surface.dispatch(keydown('A', { code: 'KeyA', shiftKey: true }))
    surface.dispatch(keydown('!', { code: 'Digit1', shiftKey: true }))
    const downs = keyEvents(surface.inputs()).filter(event => event.type === 'keyDown')
    expect(downs.map(event => event.text)).toEqual(['A', '!'])
    expect(downs.map(event => event.modifiers)).toEqual([8, 8])
    surface.dispose()
  })

  it('forwards a bare keyUp for the same letter and types nothing twice', async () => {
    // Text rides on the keyDown and never on the keyUp: `Input.dispatchKeyEvent`
    // inserts the character from a keyDown that carries one, so a keyUp carrying
    // text as well would put a second copy of every character into the page.
    const surface = await mountSurface()
    surface.dispatch(keydown('n', { code: 'KeyN' }))
    surface.dispatch(new KeyboardEvent('keyup', { bubbles: true, cancelable: true, key: 'n', code: 'KeyN' }))
    const keys = keyEvents(surface.inputs())
    expect(keys.map(event => event.type)).toEqual(['keyDown', 'keyUp'])
    expect(keys.map(event => event.text)).toEqual(['n', ''])
    surface.dispose()
  })

  it('still forwards Escape, ArrowDown, Tab and Backspace, which are not text', async () => {
    // None of these can be typed as a character, and each of them is something a
    // page acts on: Escape closes a menu, Tab moves focus inside a form, Backspace
    // edits the field the user is in.
    const surface = await mountSurface()
    for (const code of ['Escape', 'ArrowDown', 'Tab', 'Backspace']) {
      surface.dispatch(keydown(code, { code }))
    }
    const forwarded = keyEvents(surface.inputs()).filter(event => event.type === 'keyDown')
    expect(forwarded.map(event => event.key)).toEqual(['Escape', 'ArrowDown', 'Tab', 'Backspace'])
    // And none of them carries text: a named key forwarded with text is how a
    // page ends up with the literal word "Escape" in its search box.
    expect(forwarded.map(event => event.text)).toEqual(['', '', '', ''])
    surface.dispose()
  })

  it('forwards Ctrl, Alt and Meta combinations as shortcuts, with no text', async () => {
    // Ctrl+A is "select all", not the letter a. Forwarding it as text-bearing would
    // type an "a" into the page and lose the selection the user asked for.
    const surface = await mountSurface()
    surface.dispatch(keydown('a', { code: 'KeyA', ctrlKey: true }))
    surface.dispatch(keydown('a', { code: 'KeyA', metaKey: true }))
    surface.dispatch(keydown('a', { code: 'KeyA', altKey: true }))
    const forwarded = keyEvents(surface.inputs()).filter(event => event.type === 'keyDown')
    expect(forwarded.map(event => event.text)).toEqual(['', '', ''])
    expect(forwarded.map(event => event.modifiers)).toEqual([2, 4, 1])
    surface.dispose()
  })

  it('forwards the first letter of a pinyin word, which is an ordinary key press', async () => {
    // The exact event Windows' Microsoft Pinyin IME produces for the "n" of 你好:
    // key 'n', keyCode 78, isComposing false. It is NOT part of a composition as
    // far as the DOM is concerned — the composition starts on a later event — so a
    // rule that treated "looks like a letter" as "the input method has this" is what
    // made the user type an English letter before Chinese would start. It must be
    // forwarded, and it must not be consumed.
    const surface = await mountSurface()
    const press = keydownWithCode('n', 78, { code: 'KeyN' })
    surface.dispatch(press)
    expect(press.defaultPrevented).toBe(true)
    const downs = keyEvents(surface.inputs()).filter(event => event.type === 'keyDown')
    expect(downs.map(event => event.text)).toEqual(['n'])
    surface.dispose()
  })

  it('does not forward a key while an IME owns the keyboard', async () => {
    // Keys that arrive mid-composition are the candidate process working, not the
    // user typing a character: the composition channel carries the text instead,
    // and a forwarded press on top of it types a stray character over the word.
    const surface = await mountSurface()
    surface.dispatch(new CompositionEvent('compositionstart', { bubbles: true, data: '' }))
    surface.dispatch(keydown('n', { code: 'KeyN' }))
    expect(keyEvents(surface.inputs())).toEqual([])
    surface.dispose()
  })

  it('does not forward a press the input method has already claimed', async () => {
    // The other two spellings of "the IME has this key", seen without a preceding
    // `compositionstart`: the 229 placeholder code, and `isComposing` on a browser
    // that reports it before the underlying key has a name.
    const surface = await mountSurface()
    const placeholder = keydownWithCode('n', 229, { code: 'KeyN' })
    surface.dispatch(placeholder)
    // Not even prevented: nothing here is the panel's to cancel, and cancelling a
    // press the input method owns is how a composition loses its own keystroke.
    expect(placeholder.defaultPrevented).toBe(false)

    const composing = keydown('n', { code: 'KeyN' })
    Object.defineProperty(composing, 'isComposing', { value: true })
    surface.dispatch(composing)
    surface.dispatch(keydown('Process', { code: 'Unidentified' }))
    expect(keyEvents(surface.inputs())).toEqual([])
    surface.dispose()
  })
})

/* --- The panel's half: the strip is manual, and the page gets the keys ------- */

/** A route client that answers everything, plus the two paths under test. */
interface PanelApi {
  /** The client handed to the panel. */
  api: SideBrowserApi
  /** Every committed composition the panel asked the Host to insert. */
  composed: Array<{ update: CompositionUpdate, enter: boolean }>
  /** Every input event the panel sent to the Host. */
  inputs: LiveInputEvent[]
}

/**
 * Build the fake route client, recording the two paths an input can take.
 * @param hooks - optional overrides for the states a test needs to create.
 * @param hooks.polled - a frame for the panel's OWN picture loop to deliver.
 *   Giving one puts the panel in the state the Desktop shell is always in: no
 *   live transport, and a screenshot arriving on the polled route. The panel
 *   renders that screenshot, and the surface has to be told it is there.
 * @returns the client and the two recordings.
 */
function makePanelApi(hooks: { polled?: HostBrowserFrame } = {}): PanelApi {
  const composed: PanelApi['composed'] = []
  const inputs: LiveInputEvent[] = []
  const api = {
    state: async () => ({ ok: true, value: { attached: true, url: 'https://example.com/', title: 'Example', loading: false } }),
    // The panel's own picture route. It answers "unchanged" unless a test asks
    // for a page to actually be on screen with `polled`.
    frame: async () => (
      hooks.polled === undefined
        ? { ok: true, value: { changed: false, frameId: 1, capturedAt: '' } }
        : { ok: true, value: { changed: true, frame: hooks.polled } }
    ),
    text: async () => ({ ok: true, value: { title: '', url: '', text: 'a', truncated: false } }),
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
    // No socket URL: the panel falls back to the long poll, which is the
    // transport whose input and composition routes this file drives.
    liveSocketUrl: () => undefined,
    // A failure rather than an idle answer on purpose: the retry ladder parks for
    // a second, so a mounted panel does not re-render under the test's feet.
    //
    // No connection to a live transport at all, which is exactly the Desktop
    // shell's situation and the state the pointer test below needs.
    liveFrame: async () => ({ ok: false, error: 'no frames in this fake' }),
    liveInput: async (event: LiveInputEvent) => { inputs.push(event); return { ok: true, value: null } },
    liveComposition: async (update: CompositionUpdate, enter: boolean) => {
      composed.push({ update, enter })
      return { ok: true, value: null }
    },
  } as unknown as SideBrowserApi
  return { api, composed, inputs }
}

/** A mounted panel, with the surface the user types on and its toolbar button. */
interface PanelHarness {
  container: HTMLElement
  surface: Element
  toggle: Element | null
  composer: () => HTMLTextAreaElement | null
  dispose: () => void
}

/** Mount the panel for real, so its effects, its transport and its strip run. */
async function mountPanel(api: SideBrowserApi): Promise<PanelHarness> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  await act(async () => {
    root.render(createElement(SideBrowserPanel, {
      api,
      pollIntervalSeconds: 1,
      extraShortcuts: [],
      visible: true,
      signal: new AbortController().signal,
      bindCommands: () => () => {},
    }))
  })
  const surface = container.querySelector('[data-dsh-live-surface]')
  if (surface === null) throw new Error('the surface did not mount')
  return {
    container,
    surface,
    toggle: container.querySelector('[data-dsh-composer-toggle]'),
    composer: () => container.querySelector('[data-dsh-composer] textarea'),
    dispose: () => {
      act(() => { root.unmount() })
      container.remove()
    },
  }
}

/** Click the toolbar control that opens the strip. */
async function openStrip(panel: PanelHarness): Promise<void> {
  await act(async () => {
    panel.toggle?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })
}

/** Type into the strip's field, the way a browser reports it. */
function typeIntoStrip(input: HTMLTextAreaElement, text: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
  setter?.call(input, text)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

describe('the typing strip is a manual tool and no longer intercepts typing', () => {
  afterEach(() => { setCompositionSender(undefined); vi.restoreAllMocks() })

  it('does not open when a character is typed into the page', async () => {
    // The user's second complaint, pinned directly: 而且还是有那个输入框. The strip
    // appearing while they typed into the page was the single most visible thing
    // about the old handoff, and it must not happen for any key — printable,
    // shifted, or otherwise.
    const harness = makePanelApi()
    const panel = await mountPanel(harness.api)
    await act(async () => { panel.surface.dispatchEvent(keydown('n', { code: 'KeyN' })) })
    await act(async () => { panel.surface.dispatchEvent(keydown('A', { code: 'KeyA', shiftKey: true })) })
    await act(async () => { panel.surface.dispatchEvent(keydown('好', { code: 'KeyA' })) })
    expect(panel.composer()).toBeNull()
    // And the characters went to the page, not nowhere.
    const downs = keyEvents(harness.inputs).filter(event => event.type === 'keyDown')
    expect(downs.map(event => event.text)).toEqual(['n', 'A', '好'])
    panel.dispose()
  })

  it('opens from the toolbar button, with the keyboard in the field', async () => {
    // The only way in, and the reason the strip still exists: inserting a long
    // block of text deliberately is a different job from typing a character. The
    // focus is load-bearing — an input nobody has focused is indistinguishable
    // from a dead one, which is the reported 输入框有时候无效.
    const harness = makePanelApi()
    const panel = await mountPanel(harness.api)
    expect(panel.composer()).toBeNull()
    await openStrip(panel)
    const input = panel.composer()
    expect(input).not.toBeNull()
    expect(document.activeElement).toBe(input)
    panel.dispose()
  })

  it('sends whatever is typed in it to the page through the Host composition route', async () => {
    // The strip's own path, unchanged and still working: the composition is
    // delivered over the existing `ime` channel, which is also the channel the
    // surface's invisible editing host uses. One route, not two.
    const harness = makePanelApi()
    const panel = await mountPanel(harness.api)
    await openStrip(panel)
    const input = panel.composer()
    if (input === null) throw new Error('the strip did not open')
    await act(async () => { typeIntoStrip(input, '一段很长的文字') })
    await act(async () => { input.dispatchEvent(keydown('Enter')) })

    expect(harness.composed).toEqual([{
      update: { phase: 'end', data: '一段很长的文字', selectionStart: 7, selectionEnd: 7 },
      enter: true,
    }])
    // No Enter on the input channel: the page submits on Enter's keydown and the
    // characters have to be in the field before that key arrives. A client-sent
    // Enter could land first, and the symptom would be a submit with an empty box.
    expect(keyEvents(harness.inputs)).toEqual([])
    // The strip empties itself, so a second Enter cannot send the text twice.
    expect(panel.composer()?.value).toBe('')
    panel.dispose()
  })

  it('leaves Shift+Enter to the textarea instead of committing', async () => {
    // Shift+Enter never commits — it is the newline the textarea would insert
    // anyway, and the convention every chat composer uses. Leaving the default
    // alone is what puts that newline there; preventing it makes the key do
    // nothing at all.
    const harness = makePanelApi()
    const panel = await mountPanel(harness.api)
    await openStrip(panel)
    const input = panel.composer()
    if (input === null) throw new Error('the strip did not open')
    await act(async () => { typeIntoStrip(input, 'x') })
    const shiftEnter = keydown('Enter', { shiftKey: true })
    await act(async () => { input.dispatchEvent(shiftEnter) })

    expect(harness.composed).toEqual([])
    expect(shiftEnter.defaultPrevented).toBe(false)
    expect(panel.composer()?.value).toBe('x')

    // And the plain Enter still commits, so the two are separable in both
    // directions rather than by one of them being dead.
    await act(async () => { input.dispatchEvent(keydown('Enter')) })
    expect(harness.composed).toHaveLength(1)
    panel.dispose()
  })

  it('stays closed after a composition the input method ran in the surface', async () => {
    // The end-to-end shape of the fix: a Chinese word composed in the surface's
    // invisible editing host produces composition messages and NOTHING else. No
    // strip, no key events — the composition channel carried the text, exactly as
    // it does for the strip, and the panel never inserted itself into the flow.
    const harness = makePanelApi()
    const panel = await mountPanel(harness.api)
    await act(async () => {
      panel.surface.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }))
    })
    await act(async () => {
      panel.surface.dispatchEvent(new CompositionEvent('compositionupdate', { bubbles: true, data: 'ni' }))
    })
    await act(async () => { panel.surface.dispatchEvent(keydown('Process', { code: 'Unidentified' })) })
    await act(async () => {
      panel.surface.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '你好' }))
    })
    expect(harness.composed.map(entry => entry.update.data)).toEqual(['', 'ni', '你好'])
    expect(panel.composer()).toBeNull()
    expect(keyEvents(harness.inputs)).toEqual([])
    panel.dispose()
  })

  it('sends Escape, ArrowDown, Tab and Backspace to the Host from the surface', async () => {
    // Measured through the panel rather than through the surface's own handler,
    // because the requirement is that the key arrives at the Host's input route
    // while the strip stays shut.
    const harness = makePanelApi()
    const panel = await mountPanel(harness.api)
    for (const code of ['Escape', 'ArrowDown', 'Tab', 'Backspace']) {
      await act(async () => { panel.surface.dispatchEvent(keydown(code, { code })) })
    }
    expect(panel.composer()).toBeNull()
    const forwarded = keyEvents(harness.inputs).filter(event => event.type === 'keyDown')
    expect(forwarded.map(event => event.key)).toEqual(['Escape', 'ArrowDown', 'Tab', 'Backspace'])
    expect(forwarded.map(event => event.text)).toEqual(['', '', '', ''])
    panel.dispose()
  })

  it('forwards Ctrl+A rather than opening a strip holding an "a"', async () => {
    const harness = makePanelApi()
    const panel = await mountPanel(harness.api)
    await act(async () => { panel.surface.dispatchEvent(keydown('a', { code: 'KeyA', ctrlKey: true })) })
    expect(panel.composer()).toBeNull()
    const forwarded = keyEvents(harness.inputs).filter(event => event.type === 'keyDown')
    expect(forwarded).toHaveLength(1)
    expect(forwarded[0]).toMatchObject({ key: 'a', text: '', modifiers: 2 })
    panel.dispose()
  })
})

/* --- The wire between the panel and its surface ----------------------------- */

describe('the panel tells the surface whether a picture is on screen', () => {
  // The panel's picture loop is an interval, so it only runs when time is driven.
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers() })

  /**
   * The union the panel is responsible for, read off the surface it rendered.
   *
   * `data-live` is what the stylesheet turns into `pointer-events`, and it is
   * the only thing the surface exposes about this decision — so it is the honest
   * observable, rather than a prop read off a React tree.
   * @param panel - the mounted panel.
   * @returns the attribute, as the browser would apply it.
   */
  const pointerState = (panel: PanelHarness): string | null =>
    panel.surface.getAttribute('data-live')

  it('arms the pointer over the polled picture on a shell with no socket at all', async () => {
    // The user's exact deployment, and the whole bug.
    //
    // The Desktop shell serves the GUI from `dsh-app://`, so `liveSocketUrl`
    // returns undefined and the long poll is the transport. That transport can
    // legitimately produce NO live frame for a whole session, while the panel's
    // own `/frame` poll keeps delivering screenshots — which is the picture the
    // user is looking at. When the surface asked only the socket, the box sat at
    // `pointer-events: none` over that picture: their press went through it, the
    // page's own field was never focused, and the OS still drew a candidate
    // window over a field that had received nothing.
    //
    // `data-live` must therefore be driven by "is a picture on screen", from
    // EITHER source, and this is the case where only the second one exists.
    const harness = makePanelApi({
      polled: { id: 1, data: 'iVBORw0KGgo=', title: 'Example', url: 'https://example.com/', capturedAt: '' },
    })
    const panel = await mountPanel(harness.api)

    // Let the picture loop deliver the screenshot the user is looking at.
    await act(async () => { await vi.advanceTimersByTimeAsync(1_100) })

    // The live transport has produced nothing — its frame route fails on every
    // attempt — so there is no live frame anywhere in this panel. The polled
    // screenshot is the picture. The surface must not be left inert over it.
    expect(pointerState(panel)).toBe('true')

    panel.dispose()
  })

  it('stands aside while there is no picture at all, so a blank box cannot eat a click', async () => {
    // The other half, and the reason this attribute exists. With neither source
    // delivering a picture the box is an empty transparent rectangle, and a box
    // that swallowed the pointer there would take clicks meant for the shell
    // behind it — the shell's own controls, and in the Desktop shell the whole
    // conversation column. The rule this attribute drives is `pointer-events:
    // none` for exactly that reason, so "no picture" has to be reported too:
    // an implementation that simply always swallowed would pass the test above
    // and reintroduce this one.
    const harness = makePanelApi()
    const panel = await mountPanel(harness.api)
    await act(async () => { await vi.advanceTimersByTimeAsync(1_100) })

    // The polled route answers "unchanged" and the live transport fails on every
    // attempt, so nothing has ever been drawn.
    expect(pointerState(panel)).toBe('false')

    panel.dispose()
  })
})
