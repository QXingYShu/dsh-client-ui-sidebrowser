// @vitest-environment jsdom
/**
 * The keyboard sink: the only editing host the input method has, and the only
 * thing on screen it is allowed to be.
 *
 * ## The problem this file pins
 *
 * An operating-system input method composes into an *editing host*. The live
 * surface is a `div`, so with the surface itself holding focus there was nowhere
 * for a Chinese composition to start — the user's own report was that they had to
 * "输入一点英文才能召唤出上面的输入框", because the only editing host in the panel
 * was the typing strip and a printable key was the only thing that opened it. The
 * strip then covered the field they were typing into, which was the second half of
 * the complaint.
 *
 * The fix is a textarea that lives inside the surface and is genuinely an editing
 * host while being completely invisible: focused on every press, pinned to the last
 * click so the operating system draws its candidate window where the user is
 * looking, and with its composition events carried to the page over the existing
 * `ime` channel.
 *
 * ## What is asserted, and what deliberately is not
 *
 * A real IME cannot be driven from a test — the candidate list belongs to the
 * operating system and never enters this process. So this file pins the pieces that
 * DO exist in the DOM and are load-bearing, one per requirement:
 *
 * 1. **It exists, it is a real editing host, and a press puts the keyboard in it.**
 *    Without the focus, an input method composes into the surface's `div` and
 *    produces nothing.
 * 2. **Its composition events reach the Host, including the commit.** The padlock
 *    is: the SAME channel the strip uses (`setCompositionSender`), because a second
 *    channel is a second set of bugs and a second thing to keep in step.
 * 3. **A composed word produces NO keystrokes.** The composition does not
 *    synthesise the keys the user must have pressed, which would type the finished
 *    word twice.
 * 4. **It is pinned to the click.** An editing host parked at the origin draws the
 *    candidate window at the corner of the window, which looks like a second
 *    unrelated window until you work out what it is attached to. jsdom has no
 *    layout, so these assertions necessarily cover the inline position it derives
 *    from the pointer event, not the computed pixels that follow from it.
 *
 * ## The two things that made Chinese input unusable, and are pinned here
 *
 * The sink being a real editing host is necessary and was not sufficient.
 *
 * **The keyboard was taken off it again by the press itself.** `focusSink` runs in
 * the `pointerdown` handler, and the browser's focus-on-click is the default action
 * of `mousedown`, which runs after it. The surface carries `tabIndex={-1}`, so the
 * focus landed on a `div` and no composition could start — the user's "completely
 * unusable". jsdom does not implement focus-on-click, so the browser's rule is
 * modelled explicitly in {@link installFocusOnClick}; a test without it would pass
 * against the broken build and the fixed one alike.
 *
 * **The first letter of every pinyin word was typed twice.** Microsoft Pinyin's
 * first letter is an ordinary `keydown`, so the panel sent it as a character and
 * the input method composed the same letter again on top of it. The correction is
 * one Backspace, ordered before the preedit, and the ordering is asserted rather
 * than assumed — see the two `describe`s at the end.
 *
 * One safeguard against the obvious failure of a sink this small: it holds one
 * pixel, so a browser that writes into it can grow a scroll buffer nobody reads.
 * Whatever lands there is discarded — but only when no composition is open, since
 * emptying an editing host mid-composition tells the IME its own text vanished.
 *
 * @module
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { readFileSync } from 'node:fs'
import { LiveSurface, setInputChannel, setCompositionSender } from '../src/client/panel/live-surface.tsx'
import { SideBrowserPanel } from '../src/client/panel.tsx'
import type { SideBrowserApi } from '../src/client/api.ts'
import type {
  CompositionUpdate,
  LiveClientMessage,
  LiveInputEvent,
  LiveSocketView,
} from '../src/client/panel/use-live-frame.ts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/** One pointer press, with the fields a real one carries. */
function press(clientX: number, clientY: number): PointerEvent {
  const event = new MouseEvent('pointerdown', {
    bubbles: true,
    cancelable: true,
    clientX,
    clientY,
    button: 0,
  })
  Object.defineProperty(event, 'pointerId', { value: 1 })
  return event as PointerEvent
}

/** What a mounted surface did, and the sink it hosts. */
interface SurfaceHarness {
  /** Every message the surface put on the wire. */
  sent: LiveClientMessage[]
  /** The editing host, once mounted. */
  sink: () => HTMLTextAreaElement
  /** The surface box itself, which is the other focusable element in it. */
  surface: () => Element
  /** The input events among {@link sent}. */
  inputs: () => LiveInputEvent[]
  dispatch: (event: Event) => void
  dispose: () => void
}

/** Mount the surface over a 400×600 box at the origin and hand back its sink. */
async function mount(): Promise<SurfaceHarness> {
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
  await act(async () => { root.render(createElement(LiveSurface, { socket: view, nudgeSignal: 0, hasPicture: true })) })

  return {
    sent,
    sink: () => {
      const node = container.querySelector<HTMLTextAreaElement>('[data-dsh-keyboard-sink]')
      if (node === null) throw new Error('the surface has no keyboard sink')
      return node
    },
    surface: () => {
      const node = container.querySelector('[data-dsh-live-surface]')
      if (node === null) throw new Error('the surface is not mounted')
      return node
    },
    inputs: () => sent.filter((message): message is Extract<LiveClientMessage, { t: 'in' }> => message.t === 'in').map(message => message.e),
    dispatch: (event: Event) => { act(() => { container.querySelector('[data-dsh-live-surface]')?.dispatchEvent(event) }) },
    dispose: () => {
      act(() => { root.unmount() })
      container.remove()
      vi.restoreAllMocks()
    },
  }
}

describe('the keyboard sink is where the input method composes', () => {
  afterEach(() => { setCompositionSender(undefined); vi.restoreAllMocks() })

  it('is a real editing host, not a focusable div', async () => {
    // The whole point. An input method will not start a composition on a `div`,
    // however focusable, which is why the surface alone could never host one.
    const surface = await mount()
    const sink = surface.sink()
    expect(sink.tagName).toBe('TEXTAREA')
    expect(sink.getAttribute('aria-hidden')).toBe('true')
    // `-1` so it never enters the tab order: it is a conduit, not a control the
    // user should be able to reach with the keyboard.
    expect(sink.tabIndex).toBe(-1)
    surface.dispose()
  })

  it('takes the keyboard on a press, before the first keystroke', async () => {
    // Before, not after, is the entire timing argument: an input method has to have
    // an editing host focused when the first letter arrives, or that letter is
    // spent starting a composition that has nowhere to go.
    const surface = await mount()
    expect(document.activeElement).not.toBe(surface.sink())
    surface.dispatch(press(120, 240))
    expect(document.activeElement).toBe(surface.sink())
    surface.dispose()
  })

  it('is pinned to the point that was pressed', async () => {
    // The candidate window is drawn at the editing host's caret. Parked at the
    // origin it appears in the corner of the sidebar, which is the "输入法跑到别的
    // 地方去了" shape of the bug: the text goes in one place and the candidates in
    // another.
    const surface = await mount()
    surface.dispatch(press(120, 240))
    expect(surface.sink().style.left).toBe('120px')
    expect(surface.sink().style.top).toBe('240px')

    // A second press moves it: the user typing into a different field is exactly
    // the case where a sink left behind would put the candidates over the old one.
    surface.dispatch(press(30, 500))
    expect(surface.sink().style.left).toBe('30px')
    expect(surface.sink().style.top).toBe('500px')
    surface.dispose()
  })

  it('carries a composition and its commit to the Host over the strip own channel', async () => {
    // The commit is the assertion that matters: a composition that reaches the page
    // without its `end` leaves the page composing forever, and the user watches the
    // candidate window close with nothing in the field. The channel is the one
    // `setCompositionSender` installs — the same one the typing strip uses — because
    // a second route would be a second place for the two to disagree.
    const surface = await mount()
    const updates: CompositionUpdate[] = []
    setCompositionSender(update => { updates.push(update) })

    surface.dispatch(press(100, 100))
    surface.dispatch(new CompositionEvent('compositionstart', { bubbles: true, data: '' }))
    surface.dispatch(new CompositionEvent('compositionupdate', { bubbles: true, data: 'ni' }))
    surface.dispatch(new CompositionEvent('compositionend', { bubbles: true, data: '你好' }))

    expect(updates.map(update => update.phase)).toEqual(['start', 'update', 'end'])
    expect(updates.map(update => update.data)).toEqual(['', 'ni', '你好'])
    // The commit carries a caret at the end of the text, which is where the page
    // should leave it — a commit with a selection still in it replaces the next
    // word the user types.
    expect(updates[2]).toMatchObject({ selectionStart: 2, selectionEnd: 2 })
    surface.dispose()
  })

  it('forwards no keystroke for a word that was composed', async () => {
    // The double-type trap in its least obvious form. A composition is not a
    // sequence of keys the panel may replay: the text arrives through the
    // composition channel, so forwarding the presses as well would put "n", "i" and
    // "你好" all into the field.
    const surface = await mount()
    setCompositionSender(() => {})
    surface.dispatch(press(100, 100))
    surface.dispatch(new CompositionEvent('compositionstart', { bubbles: true, data: '' }))
    surface.dispatch(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'n', code: 'KeyN' }))
    surface.dispatch(new KeyboardEvent('keyup', { bubbles: true, cancelable: true, key: 'n', code: 'KeyN' }))
    surface.dispatch(new CompositionEvent('compositionupdate', { bubbles: true, data: 'ni' }))
    surface.dispatch(new CompositionEvent('compositionend', { bubbles: true, data: '你好' }))
    expect(surface.inputs().filter(event => event.k === 'k')).toEqual([])
    surface.dispose()
  })

  it('does not forward the release of a key the input method claimed', async () => {
    // The input method releases its key AFTER committing, so this press arrives when
    // no composition is open any more and `composingRef` has already gone back to
    // false. What identifies it is the event itself: an IME-owned release carries
    // the same 229 placeholder its press did. Forwarding it would hand a page a
    // keyUp whose keyDown it never received, which is how a page that tracks held
    // keys ends up believing the key is still down.
    const surface = await mount()
    setCompositionSender(() => {})
    surface.dispatch(press(100, 100))
    surface.dispatch(new CompositionEvent('compositionstart', { bubbles: true, data: '' }))
    surface.dispatch(new CompositionEvent('compositionend', { bubbles: true, data: '你好' }))
    const release = new KeyboardEvent('keyup', { bubbles: true, cancelable: true, key: 'n', code: 'KeyN' })
    Object.defineProperty(release, 'keyCode', { value: 229 })
    surface.dispatch(release)
    expect(surface.inputs().filter(event => event.k === 'k')).toEqual([])

    // And an ordinary release still goes: the rule is about who owns the key, not
    // about releases being noise.
    surface.dispatch(new KeyboardEvent('keyup', { bubbles: true, cancelable: true, key: 'n', code: 'KeyN' }))
    const keys = surface.inputs().filter(event => event.k === 'k')
    expect(keys.map(event => event.type)).toEqual(['keyUp'])
    expect((keys[0] as { text: string }).text).toBe('')
    surface.dispose()
  })

  it('discards what a browser writes into it, but not mid-composition', async () => {
    // One pixel of editing host is still an editing host: a browser or an input
    // method that commits text into it would otherwise grow a buffer nobody reads,
    // and a later composition would inherit it — the classic "the sink inserted the
    // previous word" bug. Emptying it WHILE composing is the opposite mistake:
    // telling the IME its own text vanished redraws the candidate list from nothing.
    const surface = await mount()
    const sink = surface.sink()
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
      setter?.call(sink, 'stray text')
      sink.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(sink.value).toBe('')

    await act(async () => {
      sink.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }))
    })
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
      setter?.call(sink, 'ni')
      sink.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(sink.value).toBe('ni')
    surface.dispose()
  })

  it('cannot be seen: nothing about it paints', () => {
    // jsdom applies no stylesheet, so this reads the rule the browser will apply.
    // It is a source assertion on purpose: "the user should see only their input
    // method" is a CSS contract, and a regression here is invisible to every
    // behavioural test in this suite while being the most visible thing on screen.
    //
    // Read from the project root rather than through `import.meta.url`: this file
    // runs in the jsdom environment, whose module URL is not a `file:` one, so a
    // relative URL cannot be resolved from it.
    const css = readFileSync('src/client/sidebrowser.module.css', 'utf8')
    const rule = /\.keyboardSink\s*\{([^}]*)\}/.exec(css)?.[1]
    if (rule === undefined) throw new Error('the .keyboardSink rule is gone from the stylesheet')
    const declarations = rule.replace(/\/\*[\s\S]*?\*\//g, '')
    for (const declaration of [
      'opacity: 0',
      'background: transparent',
      'background-color: transparent',
      'color: transparent',
      'caret-color: transparent',
      'border: 0',
      'outline: none',
      'overflow: hidden',
      'pointer-events: none',
    ]) {
      expect(declarations).toContain(declaration)
    }
    // A focused textarea draws a UA focus ring on some engines regardless of
    // `outline: none` being set on the element, and a ring at the click point is
    // exactly the artifact this rule exists to prevent.
    expect(css).toContain('.keyboardSink:focus-visible')
  })
})


/**
 * The browser's focus-on-click, as Chrome performs it.
 *
 * This is the whole reason these tests are shaped the way they are. jsdom does
 * not implement focus-on-click, so a test that only dispatched events would pass
 * against the broken build and the fixed one alike — which is exactly the
 * \"test that can never fail\" trap the previous two handoffs fell into.
 *
 * So the rule is modelled from a real measurement rather than assumed. Recorded
 * from Chrome, with the shipped DOM structure and one real
 * \`Input.dispatchMouseEvent\` press:
 *
 * \`\`\`text
 *   pointerdown -> the surface's handler focuses the sink
 *   mousedown   -> the browser's DEFAULT ACTION then moves focus to the nearest
 *                  focusable ancestor of what was pressed
 *   ...unless that mousedown's default was prevented
 * \`\`\`
 *
 * The surface carries \`tabIndex={-1}\` and is therefore a perfectly good focus
 * target, so without the cancellation the keyboard ends up on a \`div\` and the
 * input method has nowhere to compose. See \`keepKeyboardInSink\`.
 *
 * Installed for the duration of a test rather than globally: it stands in for a
 * browser behaviour, and leaving it on would change what every other focus
 * assertion in the suite means.
 * @param surface - the live surface element.
 * @returns a function that takes the listener off again.
 */
function installFocusOnClick(surface: Element): () => void {
  const onMouseDown = (event: Event): void => {
    // A prevented mousedown has no default action, so the keyboard stays where
    // the pointerdown handler put it.
    if (event.defaultPrevented) return
    const target = event.target
    // Chrome focuses the nearest focusable ancestor of what was pressed. The
    // surface is the only such element in the box, and the sink is
    // \`pointer-events: none\`, so it can never be the target of a real press.
    const focusable = target instanceof Element && target !== surface
      ? target.closest('[tabindex]') ?? surface
      : surface
    if (focusable instanceof HTMLElement) focusable.focus({ preventScroll: true })
  }
  // On the DOCUMENT, and that is load-bearing. The default action of a press
  // runs after every listener on the path has finished, so a listener registered
  // on the surface itself would read `defaultPrevented` before React's own had
  // run — React attaches at the root container, one level above the surface. The
  // model would then re-apply the very focus change the fix had already
  // cancelled, and a working build would look broken. Down here the bubble has
  // been all the way up.
  const doc = surface.ownerDocument
  doc.addEventListener('mousedown', onMouseDown)
  return () => { doc.removeEventListener('mousedown', onMouseDown) }
}

/** A press as the browser delivers one: pointerdown first, then mousedown. */
function pressLikeBrowser(surface: SurfaceHarness, clientX: number, clientY: number): void {
  surface.dispatch(press(clientX, clientY))
  surface.dispatch(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX, clientY, button: 0 }))
}

describe('the keyboard stays in the sink across a press', () => {
  afterEach(() => { setCompositionSender(undefined); vi.restoreAllMocks() })

  it('leaves the sink focused after a press, which is the regression itself', async () => {
    // ## The bug this pins
    //
    // \`focusSink\` runs inside the surface's \`pointerdown\` handler, and
    // \`pointerdown\` is not \`mousedown\`: the browser's focus-on-click is the
    // default action of the press and is dispatched after that handler returns.
    // It moved the keyboard off the sink and onto the surface's own \`div\`.
    //
    // The element that ends up focused is the one thing an operating-system input
    // method cannot compose into, so from the press onwards no composition could
    // start and nothing was ever sent over the composition channel. The user
    // reported exactly that — Chinese input \"completely unusable\" — where the
    // build before it had only demanded one English letter first.
    //
    // Asserted on the FOCUS, never on whether something was cancelled: a test that
    // checked \`defaultPrevented\` would pass for any implementation that happened
    // to prevent something, and would say nothing about where the keystrokes go.
    const surface = await mount()
    const remove = installFocusOnClick(surface.surface())
    try {
      pressLikeBrowser(surface, 120, 240)
      expect(document.activeElement).toBe(surface.sink())
    } finally {
      remove()
      surface.dispose()
    }
  })

  it('still holds the sink on a second press somewhere else', async () => {
    // The first press is the one that used to be spent before an input method
    // would start, and a user who clicks field after field must not lose the
    // keyboard on any of them.
    const surface = await mount()
    const remove = installFocusOnClick(surface.surface())
    try {
      pressLikeBrowser(surface, 120, 240)
      pressLikeBrowser(surface, 300, 500)
      expect(document.activeElement).toBe(surface.sink())
      expect(surface.sink().style.left).toBe('300px')
    } finally {
      remove()
      surface.dispose()
    }
  })

  it('is the focus the input method needs before the first keystroke, not after it', async () => {
    // The ordering that makes composition possible at all. With the keyboard on
    // the sink from the press onwards, the first letter of a pinyin word arrives
    // at a real editing host; if it arrived at the surface's \`div\` instead, the
    // composition would have nowhere to start — which is what \"you have to type
    // an English letter first\" was, one build earlier.
    const surface = await mount()
    const remove = installFocusOnClick(surface.surface())
    try {
      pressLikeBrowser(surface, 120, 240)
      expect(document.activeElement).toBe(surface.sink())
      // A real editing host, against the \`div\` that cannot host a composition.
      expect(surface.sink().tagName).toBe('TEXTAREA')
      expect(surface.surface().tagName).toBe('DIV')
    } finally {
      remove()
      surface.dispose()
    }
  })
})

describe('the first letter of a pinyin word is typed once', () => {
  // The other half of the same complaint, and the half the previous build never
  // solved. Microsoft Pinyin's first letter arrives as an ordinary keydown, so the
  // panel types it and the input method then composes the same letter again. The
  // fix is a retraction — one Backspace, ordered before the preedit — and these
  // cases pin where it goes, what it must NOT fire on, and that it fires once.
  afterEach(() => { setCompositionSender(undefined); setInputChannel(undefined); vi.restoreAllMocks() })

  /** Attach a ledger for everything the surface asked the panel to do. */
  function recordChannel(): { steps: string[] } {
    const steps: string[] = []
    setInputChannel({
      deliver: (update, enter) => { steps.push(`ime:${update.phase}:${update.data}${enter ? ':enter' : ''}`) },
      // The press a retraction may have to undo, recorded on the same ledger: the
      // ORDER of a press against the Backspace that takes it back is the whole
      // point of it being on this channel rather than on the transport's own
      // input route.
      deliverKey: event => { steps.push(`key:${event.type}:${event.key}:${event.text}`) },
      backspace: key => { steps.push(`backspace:${key.key}:${key.windowsVirtualKeyCode}`) },
    })
    return { steps }
  }

  it('takes the stray letter back when the input method claims the very next event', async () => {
    // ## What the user actually saw
    //
    // Windows' Microsoft Pinyin sends the first letter of a pinyin word as an
    // ORDINARY keydown — key 'n', keyCode 78, isComposing false — and only starts
    // composing on a later event. A panel that forwards that press with its text
    // has typed a character the user never asked for, and the input method then
    // composes the same letter again on top of it. The pinyin appears twice, in
    // front of the word being chosen, and the word lands behind a trail of
    // half-typed letters.
    //
    // The correction is one Backspace, ordered before the preedit that follows it.
    // The ORDER is the assertion: a Backspace sent after the composition opened
    // would delete the preedit instead of the stray character, which is precisely
    // the failure this design was chosen to avoid.
    const surface = await mount()
    const channel = recordChannel()
    surface.dispatch(press(100, 100))
    surface.dispatch(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'n', code: 'KeyN' }))
    surface.dispatch(new CompositionEvent('compositionstart', { bubbles: true, data: '' }))
    surface.dispatch(new CompositionEvent('compositionupdate', { bubbles: true, data: 'n' }))
    surface.dispatch(new CompositionEvent('compositionend', { bubbles: true, data: '你好' }))
    expect(channel.steps).toEqual([
      // The press first: it is what the retraction below has to follow.
      'key:keyDown:n:n',
      // Then the preedit is closed, because an editing command applies to whatever
      // the page's field holds and an open preedit is what a Backspace would edit.
      'ime:end:',
      'backspace:Backspace:8',
      'ime:start:',
      'ime:update:n',
      'ime:end:你好',
    ])
    surface.dispose()
  })

  it('does not take anything back when the press was really a letter', async () => {
    // The ordinary case, and the one a fix must not break: a Latin 'n' typed into
    // a search box is a character, and a Backspace sent on the next event would
    // silently eat it. Nothing is retracted until a composition actually opens.
    const surface = await mount()
    const channel = recordChannel()
    surface.dispatch(press(100, 100))
    surface.dispatch(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'n', code: 'KeyN' }))
    surface.dispatch(new KeyboardEvent('keyup', { bubbles: true, cancelable: true, key: 'n', code: 'KeyN' }))
    surface.dispatch(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'i', code: 'KeyI' }))
    // Two ordinary presses, and nothing taken back: a Backspace here would eat a
    // character the user typed.
    expect(channel.steps).toEqual(['key:keyDown:n:n', 'key:keyUp:n:', 'key:keyDown:i:i'])
    surface.dispose()
  })

  it('retracts only once, however many composition steps follow the press', async () => {
    // A composition is many events, and a retraction is not one of them. Retracting
    // per event would delete the letters the user has already typed into the page.
    const surface = await mount()
    const channel = recordChannel()
    surface.dispatch(press(100, 100))
    surface.dispatch(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'n', code: 'KeyN' }))
    surface.dispatch(new CompositionEvent('compositionstart', { bubbles: true, data: '' }))
    for (const data of ['n', 'ni', 'nih', 'niha', 'nihao']) {
      surface.dispatch(new CompositionEvent('compositionupdate', { bubbles: true, data }))
    }
    surface.dispatch(new CompositionEvent('compositionend', { bubbles: true, data: '你好' }))
    expect(channel.steps.filter(step => step.startsWith('backspace:'))).toHaveLength(1)
    surface.dispose()
  })

  it('forgets a press the user already followed with another key', async () => {
    // Two letters typed in a row cannot be one pinyin word — the input method had
    // its chance on the first press and did not take it — so a composition opening
    // after the second letter must retract only that one. A stale reference would
    // send two Backspaces and eat a character the user typed.
    const surface = await mount()
    const channel = recordChannel()
    surface.dispatch(press(100, 100))
    surface.dispatch(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'n', code: 'KeyN' }))
    surface.dispatch(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'i', code: 'KeyI' }))
    surface.dispatch(new CompositionEvent('compositionstart', { bubbles: true, data: '' }))
    expect(channel.steps.filter(step => step.startsWith('backspace:'))).toHaveLength(1)
    surface.dispose()
  })

  it('still types the letter when no composition ever comes', async () => {
    // The character is never withheld, so there is nothing to restore and no
    // latency to pay: the press went to the page the moment the key was pressed,
    // exactly as it did before any of this existed.
    const surface = await mount()
    const channel = recordChannel()
    surface.dispatch(press(100, 100))
    surface.dispatch(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'n', code: 'KeyN' }))
    // Still exactly one press, still carrying its character — it simply went on the
    // ordered route so that a retraction could have followed it.
    expect(channel.steps).toEqual(['key:keyDown:n:n'])
    surface.dispose()
  })

  it('retracts nothing when no panel channel is installed', async () => {
    // A surface rendered without the panel — a harness, a future host — must still
    // compose rather than throwing on a missing channel.
    const surface = await mount()
    const updates: string[] = []
    setCompositionSender(update => { updates.push(`${update.phase}:${update.data}`) })
    surface.dispatch(press(100, 100))
    surface.dispatch(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'n', code: 'KeyN' }))
    surface.dispatch(new CompositionEvent('compositionstart', { bubbles: true, data: '' }))
    surface.dispatch(new CompositionEvent('compositionupdate', { bubbles: true, data: 'n' }))
    expect(updates).toEqual(['start:', 'update:n'])
    surface.dispose()
  })

  it('forgets a press the user moved on from with a key that types nothing', async () => {
    // The case the mutation check found. Two printable letters overwrite each
    // other, so forgetting on the next press looks unnecessary — but a key that
    // types nothing (Enter, Escape, an arrow) does not overwrite anything, and a
    // remembered press that survives it would be retracted by the next composition
    // the user starts, however much later. That Backspace deletes whatever the
    // field holds by then, which is a character the user typed and meant to keep.
    const surface = await mount()
    const channel = recordChannel()
    surface.dispatch(press(100, 100))
    surface.dispatch(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'n', code: 'KeyN' }))
    surface.dispatch(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Enter', code: 'Enter' }))
    // A composition of a LATER word, long after that press was dealt with.
    surface.dispatch(new CompositionEvent('compositionstart', { bubbles: true, data: '' }))
    expect(channel.steps.filter(step => step.startsWith('backspace:'))).toEqual([])
    surface.dispose()
  })

  it('forgets the press when the user clicks somewhere else', async () => {
    // A press moves the page's caret, so the character an earlier press typed is no
    // longer where a retraction would take one from. A remembered press that
    // survived a click would send its Backspace into whatever the user clicked next
    // to — deleting a character they can see and did not type over.
    const surface = await mount()
    const channel = recordChannel()
    surface.dispatch(press(100, 100))
    surface.dispatch(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'n', code: 'KeyN' }))
    // A second click, somewhere else in the page.
    surface.dispatch(press(300, 400))
    surface.dispatch(new CompositionEvent('compositionstart', { bubbles: true, data: '' }))
    expect(channel.steps.filter(step => step.startsWith('backspace:'))).toEqual([])
    surface.dispose()
  })
})




describe('a composition and its retraction reach the Host in one order', () => {
  afterEach(() => { setCompositionSender(undefined); vi.restoreAllMocks() })

  /**
   * A panel api whose input routes hang until the test releases them BY NAME.
   *
   * The hang is the test. Ordering is only observable while a message is still in
   * flight, so the double answers nothing until it is told to. Naming the waiter
   * rather than queueing them keeps the test honest about which message is the one
   * being held — a FIFO would let a client that issued everything at once look
   * sequential by accident.
   */
  function gatedApi(): { api: SideBrowserApi, sent: string[], held: () => string[], release: (label: string) => Promise<void> } {
    const sent: string[] = []
    const waiting = new Map<string, () => void>()
    const hold = (label: string): Promise<unknown> => new Promise(resolve => {
      sent.push(label)
      waiting.set(label, () => { waiting.delete(label); resolve({ ok: true, value: null }) })
    })
    const api = {
      state: async () => ({ ok: true, value: { attached: true, url: 'https://example.com/', title: 'Example', loading: false } }),
      frame: async () => ({ ok: false, error: 'no frames in this fake' }),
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
      liveSocketUrl: () => undefined,
      liveFrame: async () => ({ ok: false, error: 'no frames in this fake' }),
      liveInput: (event: { type: string, key?: string }) => hold(`key:${event.type}:${event.key ?? ''}`),
      liveComposition: (update: { phase: string, data: string }) => hold(`ime:${update.phase}:${update.data}`),
    } as unknown as SideBrowserApi
    return {
      api,
      sent,
      held: () => [...waiting.keys()],
      release: async (label: string) => {
        waiting.get(label)?.()
        // Several turns: the queue resumes through a promise chain, and a single
        // microtask is not enough for the next message to be issued.
        for (let i = 0; i < 8; i += 1) await Promise.resolve()
      },
    }
  }

  it('holds each message until the one before it has been answered', async () => {
    // ## Why the client owns this order
    //
    // The retraction only works if the Backspace reaches the Host after the press,
    // and the preedit after the Backspace. The Host keeps that order for anything
    // that arrives in order — every input event and every composition step share a
    // single queue there, so one message is applied before the next is even read.
    // What it cannot do is un-reorder a message that arrived out of order, and the
    // long-poll transport is one HTTP request per message: two requests issued at
    // once are two connections the server may answer in either order. On a socket
    // it would not matter. On the poll it is a Backspace that occasionally deletes
    // the wrong character — never reproducible, and always blamed on the IME.
    const double = gatedApi()
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    try {
      await act(async () => {
        root.render(createElement(SideBrowserPanel, {
          api: double.api,
          pollIntervalSeconds: 1,
          extraShortcuts: [],
          visible: true,
          signal: new AbortController().signal,
          bindCommands: () => () => {},
        }))
      })
      const surface = container.querySelector('[data-dsh-live-surface]')
      if (surface === null) throw new Error('the surface did not mount')

      // The press the input method is about to claim: an ordinary letter, typed
      // into the page the moment the key goes down, with its text — and its release,
      // which has to stay behind it. Nothing is in flight until the first answer, so
      // exactly one message has been handed over however many the user produced.
      await act(async () => {
        surface.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'n', code: 'KeyN' }))
        surface.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true, cancelable: true, key: 'n', code: 'KeyN' }))
      })
      expect(double.sent).toEqual(['key:keyDown:n'])
      expect(double.held()).toEqual(['key:keyDown:n'])

      // The input method claims it. The preedit is closed first, and the three
      // messages the retraction and the composition make are queued behind the
      // press — not raced against it. Four entries here would mean the queue is not
      // a queue.
      await act(async () => {
        surface.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }))
      })
      expect(double.sent).toEqual(['key:keyDown:n'])
      expect(double.held()).toEqual(['key:keyDown:n'])

      await double.release('key:keyDown:n')
      expect(double.sent).toEqual(['key:keyDown:n', 'key:keyUp:n'])
      await double.release('key:keyUp:n')
      expect(double.sent).toEqual(['key:keyDown:n', 'key:keyUp:n', 'ime:end:'])
      await double.release('ime:end:')
      // The Backspace, and only now — never before the press it is undoing.
      expect(double.sent).toEqual([
        'key:keyDown:n', 'key:keyUp:n', 'ime:end:',
        'key:keyDown:Backspace',
      ])
      await double.release('key:keyDown:Backspace')
      expect(double.sent).toEqual([
        'key:keyDown:n', 'key:keyUp:n', 'ime:end:',
        'key:keyDown:Backspace', 'key:keyUp:Backspace',
      ])
      await double.release('key:keyUp:Backspace')
      // And the preedit that replaces the letter the page no longer holds.
      expect(double.sent).toEqual([
        'key:keyDown:n', 'key:keyUp:n', 'ime:end:',
        'key:keyDown:Backspace', 'key:keyUp:Backspace', 'ime:start:',
      ])
    } finally {
      act(() => { root.unmount() })
      container.remove()
    }
  })
})
