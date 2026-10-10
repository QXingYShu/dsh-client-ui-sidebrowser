/**
 * Tests for live input the panel sends: IME composition and the page's cursor.
 *
 * Both exist because a mirrored window is not a real one. Composition is the
 * difference between typing Chinese and not typing at all, and the cursor is the
 * difference between a panel that feels like a browser window and one that
 * feels like a screenshot with buttons.
 *
 * The IME sequence in {@link BrowserDriver.setComposition} is the one measured
 * against real Chrome — compose, commit, cancel each producing the composition
 * events a page actually listens for — so what is pinned here is that the driver
 * still emits that exact sequence, not merely that it sends something.
 *
 * No Chrome, no network: a fake CDP client records the commands and answers the
 * one page expression the cursor query uses.
 *
 * @module
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { BrowserDriver, BrowserError } from '../src/browser/driver.ts'
import type { BrowserTabInfo } from '../src/browser/driver.ts'
import { applyCompositionMessage, dispatchInputEvent, LIVE_COMPOSITION_PATH, parseClientMessage, parseInputEvent } from '../src/host/live-gateway.ts'
import { makeTab } from './helpers.ts'

/** One CDP command the fake browser answered. */
interface RecordedCommand {
  method: string
  params: Record<string, unknown> | undefined
  sessionId: string | undefined
}

/** Options for the fake CDP client. */
interface FakeCdpOptions {
  /** What the page answers to a cursor query. */
  cursor?: string
  /** Answer a cursor query with a failure, as a page mid-navigation would. */
  cursorFails?: boolean
}

/** A fake CDP client, its log, and the private surface the driver keeps. */
interface Harness {
  driver: BrowserDriver
  calls: RecordedCommand[]
}

/**
 * Build a driver over a seeded tab and a fake CDP connection.
 *
 * @param options - what the fake page answers.
 * @returns the driver and the command log.
 */
function makeHarness(options: FakeCdpOptions = {}): Harness {
  const calls: RecordedCommand[] = []
  const handle = async (method: string, params?: Record<string, unknown>, sessionId?: string): Promise<Record<string, unknown>> => {
    calls.push({ method, params, sessionId })
    if (method === 'Runtime.callFunctionOn') {
      if (options.cursorFails === true) throw new Error('Execution context was destroyed')
      // Only the cursor helper is modelled; the driver's other page expressions
      // are not used here, and answering one of them as a cursor would hide a
      // mistake rather than surface it.
      const declaration = String((params as { functionDeclaration?: unknown } | undefined)?.functionDeclaration ?? '')
      if (!declaration.includes('elementFromPoint')) return { result: { value: undefined } }
      return { result: { value: options.cursor ?? 'pointer' } }
    }
    if (method === 'Runtime.evaluate') return { result: { objectId: 'global-SESSION-1' } }
    return {}
  }
  const client = {
    isOpen: true,
    send: async (method: string, params?: Record<string, unknown>, sessionId?: string): Promise<Record<string, unknown>> => await handle(method, params, sessionId),
    sendObject: async (method: string, params?: Record<string, unknown>, sessionId?: string): Promise<Record<string, unknown>> => await handle(method, params, sessionId),
    on: (): (() => void) => () => {},
    dispose: (): void => {},
  }
  const driver = new BrowserDriver({ executablePath: '/definitely/not/a/browser' })
  const internals = driver as unknown as { client: unknown, tabs: Map<string, BrowserTabInfo>, selectedTabId: string | undefined }
  internals.client = client
  const tab = makeTab()
  internals.tabs.set(tab.id, tab)
  internals.selectedTabId = tab.id
  return { driver, calls }
}

/** Every driver built here, disposed exactly once after each case. */
const live: BrowserDriver[] = []

afterEach(async () => {
  for (const driver of live.splice(0)) await driver.dispose()
})

/** Build a driver and register it for teardown. */
function track(harness: Harness): BrowserDriver {
  live.push(harness.driver)
  return harness.driver
}

/** The commands of one CDP method, in order. */
function of(harness: Harness, method: string): RecordedCommand[] {
  return harness.calls.filter(call => call.method === method)
}

describe('input-method composition', () => {
  it('composes with one imeSetComposition, carrying the required selection', async () => {
    // The measured sequence: a single call produces compositionstart,
    // compositionupdate and input in the page, with the text visible in the
    // field. selectionStart/End are always sent because Chrome requires them —
    // omitting them is a parameter error, not a default.
    const harness = makeHarness()
    const driver = track(harness)
    await driver.setComposition({ action: 'update', text: 'nihao' })
    expect(of(harness, 'Input.imeSetComposition')).toHaveLength(1)
    expect(of(harness, 'Input.imeSetComposition')[0]?.params).toEqual({ text: 'nihao', selectionStart: 5, selectionEnd: 5 })
    // Composing must not commit: an insertText here would put text in the field
    // that the user has not chosen yet.
    expect(of(harness, 'Input.insertText')).toHaveLength(0)
  })

  it('commits by ending the composition and inserting the chosen text', async () => {
    // Also measured: this pair fires compositionend and then a final
    // non-composing input, and the field ends up holding the chosen text. The
    // other order (insert first, then end) leaves the page composing an empty
    // string after the text has landed.
    const harness = makeHarness()
    const driver = track(harness)
    await driver.setComposition({ action: 'commit', text: '你好' })
    expect(harness.calls.map(call => call.method)).toEqual([
      'Input.imeSetComposition',
      'Input.insertText',
    ])
    expect(of(harness, 'Input.imeSetComposition')[0]?.params).toEqual({ text: '', selectionStart: 0, selectionEnd: 0 })
    expect(of(harness, 'Input.insertText')[0]?.params).toEqual({ text: '你好' })
  })

  it('cancels with an empty composition and nothing after it', async () => {
    // Measured: compositionend fires and the composed text is discarded. Sending
    // anything after the empty composition would insert the text the user just
    // abandoned.
    const harness = makeHarness()
    const driver = track(harness)
    await driver.setComposition({ action: 'cancel' })
    expect(harness.calls.map(call => call.method)).toEqual(['Input.imeSetComposition'])
    expect(of(harness, 'Input.imeSetComposition')[0]?.params).toEqual({ text: '', selectionStart: 0, selectionEnd: 0 })
  })

  it('does not insert an empty string when nothing was chosen', async () => {
    // A commit with no text is "the user picked nothing", which is a normal IME
    // outcome. Inserting '' would still cost the page an input event and could
    // disturb an editor's undo stack for no reason.
    const harness = makeHarness()
    const driver = track(harness)
    await driver.setComposition({ action: 'commit' })
    expect(of(harness, 'Input.imeSetComposition')).toHaveLength(1)
    expect(of(harness, 'Input.insertText')).toHaveLength(0)
  })

  it('clamps a caret the client got wrong instead of failing the composition', async () => {
    // The caret arrives from a client message. Refusing it would drop the user's
    // characters; clamping keeps the composition and loses at most the caret.
    const harness = makeHarness()
    const driver = track(harness)
    await driver.setComposition({ action: 'update', text: 'abc', selectionStart: 99, selectionEnd: -5 })
    expect(of(harness, 'Input.imeSetComposition')[0]?.params).toEqual({ text: 'abc', selectionStart: 3, selectionEnd: 0 })
  })

  it('carries a real selection range when the client sends one', async () => {
    // An IME can compose into the middle of existing text (converting pinyin in
    // a half-typed word), so the selection is not always at the end.
    const harness = makeHarness()
    const driver = track(harness)
    await driver.setComposition({ action: 'update', text: 'ni', selectionStart: 1, selectionEnd: 2 })
    expect(of(harness, 'Input.imeSetComposition')[0]?.params).toMatchObject({ selectionStart: 1, selectionEnd: 2 })
  })

  it('reports no page rather than composing into nothing', async () => {
    // `no-tab` is the code the tools and routes branch on; a raw protocol error
    // would read as an internal fault the user cannot act on.
    const driver = new BrowserDriver({ executablePath: '/definitely/not/a/browser' })
    const internals = driver as unknown as { client: unknown }
    internals.client = { isOpen: true, send: async () => ({}), sendObject: async () => ({}), on: () => () => {}, dispose: () => {} }
    await expect(driver.setComposition({ action: 'update', text: 'a' })).rejects.toMatchObject({ code: 'no-tab' })
    await driver.dispose()
  })
})

describe('the client message that asks for it', () => {
  it('accepts the three composition states and refuses a fourth', async () => {
    // The action is the whole message: an unrecognised one must not be
    // forwarded, because guessing between commit and cancel either duplicates or
    // loses the characters the user just chose.
    const update = parseInputEvent({ k: 'i', a: 'update', text: 'nihao' })
    expect(update).toEqual({ k: 'i', a: 'update', text: 'nihao' })
    expect(parseInputEvent({ k: 'i', a: 'commit', text: '你好' })).toMatchObject({ k: 'i', a: 'commit', text: '你好' })
    expect(parseInputEvent({ k: 'i', a: 'cancel' })).toEqual({ k: 'i', a: 'cancel' })
    expect(parseInputEvent({ k: 'i', a: 'select', text: 'x' })).toBeUndefined()
  })

  it('refuses an update with no text but allows a commit with none', async () => {
    // An update with nothing to compose is a malformed message. A commit with
    // nothing chosen is a normal IME outcome — the user picked nothing — and
    // dropping it would leave the page composing forever.
    expect(parseInputEvent({ k: 'i', a: 'update' })).toBeUndefined()
    expect(parseInputEvent({ k: 'i', a: 'commit' })).toEqual({ k: 'i', a: 'commit' })
  })

  it('carries the selection offsets the client measured', async () => {
    const event = parseInputEvent({ k: 'i', a: 'update', text: 'ni', selStart: 1, selEnd: 2 })
    expect(event).toEqual({ k: 'i', a: 'update', text: 'ni', selStart: 1, selEnd: 2 })
  })

  it('drops an editing command it does not know rather than passing it on', async () => {
    // These go straight to CDP, where an unknown name is a rejected command; a
    // client typo must cost one dropped name, not a failed keystroke.
    const event = parseInputEvent({ k: 'k', type: 'keyDown', key: 'v', code: 'KeyV', commands: ['paste', 'explode'] })
    expect(event).toMatchObject({ commands: ['paste'] })
  })

  it('lets an older driver simply not have composition, without breaking anything', async () => {
    // A driver predating this message kind still handles mouse and key events
    // perfectly well; making the member required would turn "cannot type
    // Chinese" into "cannot construct the gateway".
    const withoutComposition = {
      dispatchMouse: async () => 'pointer',
      dispatchKey: async () => undefined,
      setDeviceMetrics: async () => undefined,
      snapshot: async () => ({ attached: true, url: '', title: '', loading: false }),
    }
    await expect(dispatchInputEvent(withoutComposition, { k: 'i', a: 'update', text: 'a' })).resolves.toBeUndefined()
    await expect(dispatchInputEvent(withoutComposition, { k: 'm', type: 'mouseMoved', x: 1, y: 1 })).resolves.toBe('pointer')
  })

  it('hands the pointer cursor straight back from a move', async () => {
    // The cursor travels with the event that asked for it, so the client applies
    // it the moment the move lands rather than waiting for a frame that on a
    // still page may never come.
    const driver = {
      dispatchMouse: async () => 'pointer',
      dispatchKey: async () => undefined,
      setDeviceMetrics: async () => undefined,
      snapshot: async () => ({ attached: true, url: '', title: '', loading: false }),
    }
    await expect(dispatchInputEvent(driver, { k: 'm', type: 'mouseMoved', x: 4, y: 4 })).resolves.toBe('pointer')
    // A key event never carries one: there is no pointer under it to describe.
    await expect(dispatchInputEvent(driver, { k: 'k', type: 'keyDown', key: 'a' })).resolves.toBeUndefined()
  })
})
  describe('the composer submit the client sends', () => {
  it('accepts the three phases and refuses anything else', () => {
    // The client sends this only from a real IME, so the shape is already
    // narrow; refusing an unknown phase matters because `end` is the one that
    // inserts text, and a mis-read phase would put it in at the wrong moment.
    expect(parseClientMessage(JSON.stringify({ t: 'ime', update: { phase: 'start', data: 'n' } }))).toMatchObject({ ok: true })
    expect(parseClientMessage(JSON.stringify({ t: 'ime', update: { phase: 'update', data: 'ni' } }))).toMatchObject({ ok: true })
    expect(parseClientMessage(JSON.stringify({ t: 'ime', update: { phase: 'end', data: '你好' } }))).toMatchObject({ ok: true })
    expect(parseClientMessage(JSON.stringify({ t: 'ime', update: { phase: 'finish', data: 'x' } }))).toMatchObject({ ok: false })
  })

  it('refuses a step with no text, whatever the phase', () => {
    // There is nothing to compose and nothing to commit; an empty `end` would
    // otherwise end a composition the page never started.
    expect(parseClientMessage(JSON.stringify({ t: 'ime', update: { phase: 'end' } }))).toMatchObject({ ok: false })
    expect(parseClientMessage(JSON.stringify({ t: 'ime' }))).toMatchObject({ ok: false })
  })

  it('carries the Enter request the send button makes and the insert button does not', async () => {
    // "Put these characters in" and "put them in and press Enter" are different
    // intentions, so the request is explicit rather than implied by the phase.
    const calls: string[] = []
    const driver = {
      dispatchMouse: async () => undefined,
      dispatchKey: async (params: { type: string, key: string }): Promise<void> => { calls.push(`key:${params.type}:${params.key}`) },
      setComposition: async (params: { action: string, text?: string }): Promise<void> => { calls.push(`ime:${params.action}:${String(params.text)}`) },
      setDeviceMetrics: async () => undefined,
      snapshot: async () => ({ attached: true, url: '', title: '', loading: false }),
    }
    await applyCompositionMessage(driver, { t: 'ime', update: { phase: 'update', data: 'nih' } })
    await applyCompositionMessage(driver, { t: 'ime', update: { phase: 'end', data: '你好' }, enter: false })
    expect(calls).toEqual(['ime:update:nih', 'ime:commit:你好'])
    calls.length = 0
    await applyCompositionMessage(driver, { t: 'ime', update: { phase: 'end', data: '你好' }, enter: true })
    // The Enter comes AFTER the text, so a page that submits on Enter sees the
    // caret already holding what the user typed.
    expect(calls).toEqual(['ime:commit:你好', 'key:keyDown:Enter', 'key:keyUp:Enter'])
  })

  it('does nothing at all on a driver that cannot compose', async () => {
    // An old Host must not turn "cannot type Chinese" into a thrown error on a
    // composer keystroke; the client checks for the route and says so instead.
    const driver = {
      dispatchMouse: async () => undefined,
      dispatchKey: async () => undefined,
      setDeviceMetrics: async () => undefined,
      snapshot: async () => ({ attached: true, url: '', title: '', loading: false }),
    }
    await expect(applyCompositionMessage(driver, { t: 'ime', update: { phase: 'end', data: '你好' }, enter: true })).resolves.toBeUndefined()
  })

  it('exposes the route the client looks for before it sends anything', () => {
    // The panel checks this path exists and tells the user plainly when it does
    // not, so the route is part of the contract rather than an implementation
    // detail: the composer is dead without it.
    expect(LIVE_COMPOSITION_PATH.endsWith('/live/composition')).toBe(true)
  })
})

describe('the page cursor under the pointer', () => {
  it('answers a real move with the page own cursor', async () => {
    // The reason this exists at all: the panel draws a picture, so the pointer
    // over it is the panel's and cannot be the page's. A link that says "this is
    // a link" is what makes a mirrored window feel like a window.
    const harness = makeHarness({ cursor: 'pointer' })
    const driver = track(harness)
    await expect(driver.dispatchMouse({ type: 'mouseMoved', x: 120, y: 80 })).resolves.toBe('pointer')
  })

  it('normalises auto to default', async () => {
    // `auto` means "the browser decides per element". Handed to CSS on the panel
    // it would mean "the panel decides", and the panel's arrow would win over
    // the page's — exactly what this query exists to prevent.
    const harness = makeHarness({ cursor: 'auto' })
    const driver = track(harness)
    await expect(driver.dispatchMouse({ type: 'mouseMoved', x: 10, y: 10 })).resolves.toBe('default')
  })

  it('keeps a concrete shape as the page wrote it', async () => {
    const harness = makeHarness({ cursor: 'crosshair' })
    const driver = track(harness)
    await expect(driver.dispatchMouse({ type: 'mouseMoved', x: 10, y: 10 })).resolves.toBe('crosshair')
  })

  it('does not ask twice for the same spot inside the trust window', async () => {
    // A pointer resting on a boundary jitters by a pixel; without this the query
    // would run for as long as the user hovers there.
    const harness = makeHarness()
    const driver = track(harness)
    await driver.dispatchMouse({ type: 'mouseMoved', x: 50, y: 50 })
    await expect(driver.dispatchMouse({ type: 'mouseMoved', x: 50, y: 50 })).resolves.toBeUndefined()
    expect(of(harness, 'Runtime.callFunctionOn')).toHaveLength(1)
  })

  it('asks again once the same spot is trusted no longer', async () => {
    const harness = makeHarness()
    const driver = track(harness)
    vi.useFakeTimers()
    try {
      vi.setSystemTime(1_000_000)
      await driver.dispatchMouse({ type: 'mouseMoved', x: 50, y: 50 })
      vi.setSystemTime(1_000_060)
      await driver.dispatchMouse({ type: 'mouseMoved', x: 50, y: 50 })
      expect(of(harness, 'Runtime.callFunctionOn')).toHaveLength(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('rate-limits a fast sweep so a screen of text is not 60 queries a second', async () => {
    // Measured on an animating page: 30 queries a second left it at 240.1fps, so
    // the cap exists to bound round trips, not to protect the page. A sweep that
    // ignored it would spend a round trip per pixel of pointer travel.
    const harness = makeHarness()
    const driver = track(harness)
    vi.useFakeTimers()
    try {
      vi.setSystemTime(2_000_000)
      for (let x = 0; x < 10; x += 1) await driver.dispatchMouse({ type: 'mouseMoved', x: 10 + x * 3, y: 40 })
      const queriesInsideOneWindow = of(harness, 'Runtime.callFunctionOn').length
      expect(queriesInsideOneWindow).toBe(1)
      vi.setSystemTime(2_000_200)
      await driver.dispatchMouse({ type: 'mouseMoved', x: 400, y: 40 })
      expect(of(harness, 'Runtime.callFunctionOn').length).toBe(queriesInsideOneWindow + 1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('never asks the page for a click, a wheel or a key', async () => {
    // Only a move can change the answer, and a query on a click would put a
    // round trip in front of the thing the user actually asked for.
    const harness = makeHarness()
    const driver = track(harness)
    await expect(driver.dispatchMouse({ type: 'mousePressed', x: 10, y: 10, button: 'left', clickCount: 1 })).resolves.toBeUndefined()
    await expect(driver.dispatchMouse({ type: 'mouseWheel', x: 10, y: 10, deltaX: 0, deltaY: 120 })).resolves.toBeUndefined()
    expect(of(harness, 'Runtime.callFunctionOn')).toHaveLength(0)
  })

  it('still moves the mouse when the page cannot be asked', async () => {
    // The input is the thing the user wanted; the cursor is decoration on top of
    // it. A page mid-navigation must cost the pointer its shape, not its motion.
    const harness = makeHarness({ cursorFails: true })
    const driver = track(harness)
    await expect(driver.dispatchMouse({ type: 'mouseMoved', x: 10, y: 10 })).resolves.toBeUndefined()
    // Exactly one dispatch: the evaluation retries happen after it, and must not
    // make the pointer arrive twice.
    expect(of(harness, 'Input.dispatchMouseEvent')).toHaveLength(1)
  })

  it('reports no page rather than moving a pointer into nothing', async () => {
    const driver = new BrowserDriver({ executablePath: '/definitely/not/a/browser' })
    const internals = driver as unknown as { client: unknown }
    internals.client = { isOpen: true, send: async () => ({}), sendObject: async () => ({}), on: () => () => {}, dispose: () => {} }
    await expect(driver.dispatchMouse({ type: 'mouseMoved', x: 1, y: 1 })).rejects.toMatchObject({ code: 'no-tab' })
    await expect(driver.dispatchMouse({ type: 'mouseMoved', x: 1, y: 1 })).rejects.toBeInstanceOf(BrowserError)
    await driver.dispose()
  })
})
