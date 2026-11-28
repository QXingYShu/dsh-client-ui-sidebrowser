/**
 * The side-browser tab body: a control surface for the Host's Chrome window.
 *
 * ## What this panel is, and why it looks the way it does
 *
 * The user asked for a browser inside the DSH sidebar. A literal embedded
 * webview is impossible here — DeepSeek, Bing, Baidu and Youdao all refuse to
 * be framed cross-origin — so this tab drives a **real Chrome on the host**
 * over CDP and shows it here as a **live view** plus navigation controls.
 *
 * That browser now runs **headless by default**, so nothing pops up in front of
 * the conversation: the page is in this panel and nowhere else. The Host does
 * expose `POST /api/sidebrowser/window`, which brings the real window up for as
 * long as the user wants it — which is how a DeepSeek sign-in is completed by
 * hand — and puts it away again; the sign-in survives because it lives in the
 * profile directory, not in the window.
 *
 * ## Why the page text view exists
 *
 * A screenshot at sidebar width is unreadable for a dense page — a search
 * results list, a documentation page. `/text` returns the page's readable
 * text, which makes those pages usable from the sidebar. It is also the route
 * the agent's tools use, so what the user reads here and what the model reads
 * are guaranteed to be the same content.
 *
 * @module
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { SideBrowserApi } from './api.ts'
import css from './sidebrowser.module.css'
import { t } from './locales.ts'
import { clampPollMs, frameSrc, useLiveFrame, useLiveSocket, type CompositionUpdate } from './panel/use-live-frame.ts'
import { LiveSurface, frameTiming, setInputChannel, setCompositionSender } from './panel/live-surface.tsx'
import { useBrowserState, useTabs } from './panel/use-browser-state.ts'
// Only the type is imported: the built-in shortcut row is gone from the panel,
// but `surfaces.tsx` still passes the configured entries and the settings card
// still validates them, so the module and its types stay.
import type { ShortcutEntry } from './shortcuts.ts'
/**
 * Identifies this exact build in the diagnostics line.
 *
 * A stale cached bundle and a broken live one look identical on screen, so the
 * panel states which build it is rather than leaving that to be guessed. The
 * value is stamped in by the build (see the css-injection plugin in
 * `tsdown.config.ts`), which is the only place that knows the final bytes.
 */
const BUILD_STAMP = (globalThis as { __DSH_SIDEBROWSER_BUILD__?: string }).__DSH_SIDEBROWSER_BUILD__ ?? 'unstamped'

/**
 * What the strip can honestly say about the last send.
 *
 * Three outcomes rather than two, because there are three distinct facts and
 * collapsing any pair of them produces a lie the user reported directly:
 *
 * - `ok` — the page was read and the text is in it.
 * - `bad` — the transport refused the write. Nothing reached the page.
 * - `unknown` — the write was accepted but the page could not be read back.
 *
 * `unknown` is the one that matters. It used to be reported as `bad` — "已经发出去了，
 * 但页面里没有出现这段文字" — which is the reported "I sent it and it says I did not".
 * Not being able to *look* is not evidence about what happened, and a read that
 * failed (a stalled renderer, `eval-failed`, a timeout) is exactly when the send
 * was most likely to have worked.
 */
type ComposerNoteTone = 'ok' | 'bad' | 'unknown'

/**
 * How long the strip waits after the last keystroke before mirroring itself into
 * the page.
 *
 * Long enough that a fast typist sends one message per word rather than one per
 * character, short enough that the page still reads as following the keyboard.
 * Because the mirror is a preedit rather than an insertion, a skipped
 * intermediate state costs nothing: each one replaces the last instead of adding
 * to it.
 */
const COMPOSER_MIRROR_DEBOUNCE_MS = 220

/** Props the tab seat injects into the body. */
export interface SideBrowserPanelProps {
  /** Route client; shared across bodies so remounts do not restart polls. */
  api: SideBrowserApi
  /** Configured capture interval, in seconds. */
  pollIntervalSeconds: number
  /**
   * Extra shortcuts the user configured in the settings card.
   *
   * The panel no longer renders a shortcut row — the user asked for the bottom
   * of the panel to be left alone, and the address field already covers what the
   * row was for. The prop stays because `surfaces.tsx` still passes it and that
   * file is not ours to edit; drop both together next time it is touched. The
   * Host's `shortcuts` setting is untouched for the same reason the prop is: a
   * user who has already filled it in should not watch it disappear from their
   * settings page.
   */
  extraShortcuts: readonly ShortcutEntry[]
  /** Whether the column is currently showing this tab. */
  visible: boolean
  /**
   * The tab's lifetime signal. Aborted when the record disappears or the
   * plugin unloads — NOT on hide — so every long-lived subscription this panel
   * starts is hung on it rather than on visibility.
   */
  signal: AbortSignal
  /**
   * Offer this page's own refresh in the tab's actions menu.
   * @returns disposer.
   */
  bindCommands: (commands: { refresh?: () => void }) => () => void
}

/**
 * Turn a typed or pasted address into something the Host can navigate to.
 *
 * The bar accepts a bare query the way a browser's does: text with no scheme
 * becomes a search rather than a failed navigation, because that is what a user
 * typing "what is CDP" into this field means.
 * @param raw - the field's contents.
 * @returns the URL to navigate to.
 */
export function resolveAddress(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed === '') return ''
  // localhost BEFORE the scheme test: `localhost:3000` matches
  // `^[a-z][a-z0-9+.-]*:` and would otherwise be taken for a URL whose scheme
  // is "localhost", passed through untouched, and refused by the Host as a
  // non-http scheme. A dev server is what the user meant.
  if (/^localhost(:\d+)?(\/|$)/i.test(trimmed)) return `http://${trimmed}`
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) return trimmed
  // A dotted, space-free token that looks like a host:example.tld:port/path.
  if (/^[\w-]+(\.[\w-]+)+(:\d+)?(\/\S*)?$/.test(trimmed)) return `https://${trimmed}`
  return `https://www.bing.com/search?q=${encodeURIComponent(trimmed)}`
}

/** Format an ISO capture timestamp as a local wall-clock time. */
function formatClock(iso: string): string {
  if (iso === '') return ''
  const parsed = new Date(iso)
  if (Number.isNaN(parsed.getTime())) return ''
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${pad(parsed.getHours())}:${pad(parsed.getMinutes())}:${pad(parsed.getSeconds())}`
}

/**
 * The side-browser tab body.
 *
 * @param props - the injected face and the tab lifetime signal.
 * @returns the panel.
 */
export function SideBrowserPanel(props: SideBrowserPanelProps): React.ReactElement {
  const { api, signal, bindCommands, visible } = props
  const pollMs = clampPollMs(props.pollIntervalSeconds)
  const browser = useBrowserState(api, visible)
  const tabStrip = useTabs(api, visible)
  // Polling only while the column shows this tab is what makes a closed sidebar
  // free: the Host's `/frame` route is a pull, so nobody asks, nobody captures.
  const live = useLiveFrame(api, pollMs, visible)

  const [urlDraft, setUrlDraft] = useState('')
  const [commandError, setCommandError] = useState<string | undefined>(undefined)
  const [textOpen, setTextOpen] = useState(false)
  const [pageText, setPageText] = useState<string | undefined>(undefined)
  const [textTruncated, setTextTruncated] = useState(false)
  const [textLoading, setTextLoading] = useState(false)
  const [textError, setTextError] = useState<string | undefined>(undefined)
  const [liveNudge, setLiveNudge] = useState(0)
  // Whether the last self-report landed. Held so it can be both reported *in*
  // the next report and shown on the diagnostics line: a panel whose own
  // reporting is broken must be the loudest thing in the room.
  const [reportProblem, setReportProblem] = useState<string | undefined>(undefined)
  // The diagnostics line stays exactly as informative as it was — it is the
  // only thing that says which transport a panel is on, and it is what proved
  // the transport choice was right — but it is off by default. It was added to
  // answer "is the panel receiving anything at all", and the user has since told
  // us plainly that a line of build hashes is not worth that screen space once
  // the question has been answered.
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false)

  // The typing strip: a real, editable, focusable input in the DSH window.
  //
  // ## What this is NOT
  //
  // It is not the input method's host any more, and it must never open on its
  // own. It used to: the first printable key pressed on the surface was handed
  // to this strip, which is why every Chinese sentence began with a throwaway
  // English letter and why a strip kept appearing over the field the user was
  // typing into. That host now lives in the live surface itself — a textarea
  // pinned to the last click and invisible, see `focusSink` — so the composition
  // happens where the user is looking and this strip is not involved.
  //
  // ## Why it still exists
  //
  // Deliberately inserting a long block of text is a different job from typing a
  // character, and it is the one this strip is good at: type or paste here without
  // the page's own keystroke handlers reacting, then insert the whole thing in one
  // action. It is reachable only from the toolbar button, on purpose.
  //
  // ## Why the composition is not forwarded
  //
  // The strip is a real DOM input, so the browser handles the composition
  // natively and the user sees their own candidates and pre-edit in the place
  // they are typing. Nothing has to be mirrored while they compose; only the
  // committed text is sent, through the Host path that was measured against real
  // Chrome. That is one message on an explicit action instead of a stream of
  // composition traffic, and it is the difference between a feature that works
  // and one that is merely busy.
  const [composerOpen, setComposerOpen] = useState(false)
  const [composerText, setComposerText] = useState('')
  const [composerNote, setComposerNote] = useState<{ tone: ComposerNoteTone; text: string } | undefined>(undefined)
  const composerTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const composerRef = useRef<HTMLTextAreaElement | null>(null)
  const [composerFocusTick, setComposerFocusTick] = useState(0)

  /**
   * Where the strip sits, as an offset from its default place, and whether the
   * user has dragged it at all.
   *
   * ## Why it is movable
   *
   * The strip covers the page it types into, and WHICH part of the page it covers
   * depends on what the user is doing: a search box at the top, a comment form at
   * the bottom, a chat input in the middle. Pinning it to one corner meant it was
   * always in the way of somebody — the user asked for it to be adjustable for
   * exactly that reason.
   *
   * The offset is stored as a DELTA from wherever the layout puts it, not as an
   * absolute position, so the strip still follows the panel when the sidebar is
   * resized or the window moves. An absolute position would leave it stranded
   * off the edge the moment anything moved, which is a worse bug than the one this
   * fixes.
   *
   * `undefined` means "never dragged": the strip sits where the stylesheet puts it
   * and renders identically to before. The distinction matters because a delta of
   * zero and no delta at all look the same in the data but not to a user who
   * expects the default position back after reopening.
   */
  const [composerOffset, setComposerOffset] = useState<{ x: number, y: number } | undefined>(undefined)

  /**
   * Put the strip back where it started.
   *
   * Exposed as its own action rather than folded into close, because the two are
   * different wishes: closing is "I am done", resetting is "I want it out of the
   * way but still here". A user who drags it somewhere useless and reopens it
   * would otherwise have to drag it back pixel by pixel.
   */
  const resetComposerPosition = useCallback((): void => { setComposerOffset(undefined) }, [])

  /**
   * The pointer state of a drag in progress on the strip's handle.
   *
   * Held in a ref rather than in state because a drag produces a pointer event per
   * frame and every one of them would otherwise re-render the whole panel — which
   * includes the live surface and its frame. Only the offset itself is state.
   */
  const composerDragRef = useRef<{
    id: number
    x: number
    y: number
    /** The offset already applied when the drag began. */
    originX: number
    originY: number
    /**
     * Where the strip sits with NO offset applied, in viewport coordinates.
     *
     * Captured at drag start rather than derived during the move, because it is the
     * one thing that cannot be recovered once the strip has moved: the clamp needs
     * to know the resting position to compute how far the strip may travel, and
     * reading it back from the moved element would compound every frame's error.
     */
    baseLeft: number
    baseTop: number
    /** The box the strip must stay inside, in viewport coordinates. */
    bounds: { left: number, top: number, right: number, bottom: number }
  } | undefined>(undefined)

  const onComposerHandleDown = useCallback((event: React.PointerEvent<HTMLElement>): void => {
    // Left button only. A right-click here is a context menu, and a middle-click
    // is an autoscroll the browser owns.
    if (event.button !== 0) return
    const strip = event.currentTarget.closest<HTMLElement>('[data-dsh-composer]')
    if (strip === null) return
    const rect = strip.getBoundingClientRect()
    const applied = { x: composerOffset?.x ?? 0, y: composerOffset?.y ?? 0 }
    // The panel, not the window: the sidebar is a column inside the window, and a
    // strip parked over the conversation would cover the very text the reveal
    // exists to show.
    const panel = strip.parentElement
    const panelRect = (panel ?? strip).getBoundingClientRect()
    event.preventDefault()
    try {
      event.currentTarget.setPointerCapture(event.pointerId)
    } catch {
      // Not captured: the drag still works while the pointer stays inside, which
      // is the common case for a strip this size.
    }
    composerDragRef.current = {
      id: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      originX: applied.x,
      originY: applied.y,
      baseLeft: rect.left - applied.x,
      baseTop: rect.top - applied.y,
      bounds: { left: panelRect.left, top: panelRect.top, right: panelRect.right, bottom: panelRect.bottom },
    }
  }, [composerOffset])

  const onComposerHandleMove = useCallback((event: React.PointerEvent<HTMLElement>): void => {
    const drag = composerDragRef.current
    if (drag === undefined || drag.id !== event.pointerId) return
    const strip = event.currentTarget.closest<HTMLElement>('[data-dsh-composer]')
    const size = strip?.getBoundingClientRect() ?? { width: 0, height: 0 }
    // The travel allowed on each axis: how far the strip can move before an edge
    // would leave the panel. Computed per move because the strip can rewrap (the
    // buttons stack on a narrow panel), and a bound cached at drag start would
    // then be wrong for the shape the strip has now.
    const minX = drag.bounds.left - drag.baseLeft
    const maxX = drag.bounds.right - size.width - drag.baseLeft
    const minY = drag.bounds.top - drag.baseTop
    const maxY = drag.bounds.bottom - size.height - drag.baseTop
    const rawX = drag.originX + (event.clientX - drag.x)
    const rawY = drag.originY + (event.clientY - drag.y)
    setComposerOffset({
      // `Math.min`/`Math.max` around the pair, not the pair in order: a strip wider
      // than the panel has `minX > maxX`, and the honest answer there is the left
      // edge rather than a midpoint that puts it half off both sides.
      x: Math.round(Math.min(Math.max(rawX, Math.min(minX, maxX)), Math.max(minX, maxX))),
      y: Math.round(Math.min(Math.max(rawY, Math.min(minY, maxY)), Math.max(minY, maxY))),
    })
  }, [])

  const endComposerDrag = useCallback((event: React.PointerEvent<HTMLElement>): void => {
    const drag = composerDragRef.current
    if (drag === undefined || drag.id !== event.pointerId) return
    composerDragRef.current = undefined
    try {
      event.currentTarget.releasePointerCapture?.(event.pointerId)
    } catch {
      // Not captured; nothing to release.
    }
  }, [])

  /**
   * Open or close the strip from the toolbar button, and from nothing else.
   *
   * This is the ONLY thing that opens it. The strip must never open by itself: the
   * version of it that opened on the first printable key is what the user reported
   * as "还是要输入一点英文才能召唤出上面的输入框" — the keystroke was spent
   * summoning a control, and the control then covered the field they were typing
   * into. A user who presses the button means it, so the keyboard follows the
   * field they just opened.
   *
   * The position is deliberately NOT cleared: a user who moved the strip out of the
   * way of the field they are typing into moved it for a reason, and having it
   * spring back on the next open would undo that choice every time.
   */
  const toggleComposer = useCallback((): void => {
    setComposerNote(undefined)
    setComposerOpen(current => {
      // Focus on the way IN as well as on the way out. Opening by the toolbar
      // button left the caret in the page rather than in the field, so the panel
      // showed an input that did nothing when the user typed — the reported
      // "输入框有时候无效": the box was not broken, it had simply never been given
      // the focus. The tick only fires when the strip is being opened, so closing
      // it never yanks the caret back.
      if (!current) setComposerFocusTick(tick => tick + 1)
      return !current
    })
  }, [])

  /**
   * How long the strip waits after the last keystroke before it mirrors what it
   * holds into the page.
   *
   * Long enough that a fast typist sends one message per word rather than one per
   * character, short enough that the page still feels like it is following the
   * keyboard. The mirror is a *preedit*, so a missed intermediate state costs
   * nothing: each one replaces the last.
   */
  const composerMirrorTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  // What the page was last told to show. Kept so a re-render with unchanged text
  // is free, and so the commit path can tell whether a preedit is still standing.
  const composerMirrorRef = useRef('')
  // True while the user's own input method is composing *in this textarea*. The
  // intermediate text of a composition is not committed text, and mirroring it
  // would put half-converted characters into the page.
  const composerComposingRef = useRef(false)

  // The mirror itself lives further down, below `socket`: it sends over the live
  // transport, and a hook cannot read a value that has not been declared yet.

  // A closed strip holds nothing in the page: the preedit goes with it.
  useEffect(() => {
    if (composerOpen) return
    composerMirrorRef.current = ''
    composerComposingRef.current = false
  }, [composerOpen])

  // Focus follows the tick rather than the open flag, so pressing the toolbar
  // button while the strip is already open puts the keyboard back in the field
  // instead of being a no-op on a strip that lost focus in the meantime.
  useEffect(() => {
    if (composerFocusTick === 0) return
    const field = composerRef.current
    if (field === null) return
    field.focus()
    const end = field.value.length
    field.setSelectionRange(end, end)
  }, [composerFocusTick])

  // The live view is the panel's real view: frames at the rate Chrome produces
  // them, the user's own input going back up, and the Host laying the page out
  // at the sidebar's exact size. It rides a WebSocket where one can be derived
  // and a long poll where one cannot — the Desktop app serves its pages from
  // `dsh-app://app/`, which yields no socket URL at all — and the polled hook
  // above is what the panel falls back to only when both transports fail, so a
  // Host without `/live` degrades to today's behaviour instead of blanking.
  //
  // Read structurally because the route client is injected by the shell, and a
  // surface that went blank because an older client build answered without these
  // methods would be a worse outcome than falling back to polling.
  const socketUrl = useMemo(
    () => (typeof api.liveSocketUrl === 'function' ? api.liveSocketUrl() : undefined),
    [api],
  )
  const socket = useLiveSocket(api, socketUrl, visible && !textOpen)

  // Carry the live surface's own composition events to the Host, over the
  // message the transport defines for it. The surface has the events and the
  // panel has the socket, and neither should have to know the other exists.
  //
  // This is now the MAIN path rather than a fallback: the surface's invisible
  // textarea is a real editing host, so the user's own input method composes there
  // and these are the events it produces. Nothing is rewritten on the way through
  // — the composition phases the browser emits are the phases the Host's
  // `Input.imeSetComposition` sequence expects — and the commit rides the same
  // channel, so there is exactly one route from a candidate list to the page.
  useEffect(() => setCompositionSender((update, enter) => {
    socket.send({ t: 'ime', enter, update })
  }), [socket.send])

  /**
   * The one route a keystroke and a composition take to the page.
   *
   * ## Why this is a queue and not four `socket.send` calls
   *
   * Correcting the first letter of a pinyin word means sending four messages that
   * have to arrive in the order they are made: the press, then (once the input
   * method claims it) close the preedit, Backspace the stray character, and open
   * the composition. The Host keeps that order for anything that reaches it in
   * order — every input event and every composition step share one queue there, so
   * one message is applied before the next is even read.
   *
   * What the Host cannot do is un-reorder a message that arrived out of order, and
   * the panel's two transports differ exactly there. A socket is a stream, so order
   * is free. The long poll is **one HTTP request per message**, and it issues input
   * events and composition steps as independent requests: two issued back to back
   * are two connections the server may answer in either order. On that path a
   * Backspace that overtakes the press it is retracting deletes a character the
   * user typed — silent, occasional, and impossible to reproduce.
   *
   * So the queue: nothing reaches the transport until the previous message has been
   * answered. The same route carries the typing strip's own composition steps, so
   * there is still exactly one way a preedit reaches the page.
   */
  const inputChainRef = useRef<Promise<void>>(Promise.resolve())
  /**
   * Run `send` behind everything already queued on the keyboard's route.
   *
   * The API answers rather than throws, so the catch here is for a transport that
   * failed below it: one lost keystroke must not block every keystroke after it.
   * @param send - the call to make when its turn comes.
   */
  const sendInOrder = useCallback((send: () => Promise<unknown>): void => {
    inputChainRef.current = inputChainRef.current.then(async () => {
      await send().catch(() => undefined)
    })
  }, [])

  useEffect(() => setInputChannel({
    deliver: (update, enter) => { sendInOrder(() => api.liveComposition(update, enter)) },
    deliverKey: event => { sendInOrder(() => api.liveInput(event)) },
    /**
     * Send the page one Backspace, behind everything already queued.
     *
     * The press and the release go in one turn of the chain, so a second retraction
     * can never interleave between them and leave the page holding a key down.
     */
    backspace: key => {
      sendInOrder(async () => {
        const press = { k: 'k' as const, type: 'keyDown' as const, text: '', nativeVirtualKeyCode: key.windowsVirtualKeyCode, ...key }
        await api.liveInput(press).catch(() => undefined)
        await api.liveInput({ ...press, type: 'keyUp' }).catch(() => undefined)
      })
    },
  }), [api, sendInOrder])

  // Taken down with the panel, so a surface remounted against a different
  // transport cannot keep posting into the old one.
  useEffect(() => () => { setInputChannel(undefined) }, [])

  /**
   * Mirror the strip into the page as the user types.
   *
   * This is the "insert as it changes" the panel was asked for, and it is built on
   * the composition preedit rather than on repeated insertion. That distinction is
   * the whole reason it can be safe: `Input.imeSetComposition` *replaces* the text
   * being composed at the page's own caret, so the tenth keystroke does not append
   * to what the first nine left behind, and switching from typing to pressing 插入
   * cannot insert the sentence twice. Repeated `insertText` would do both, which is
   * why this is not that.
   *
   * The caret is the page's, not the panel's: the text lands wherever the page's
   * focused field has its caret, which is what "insert at the current input
   * position" means, and is why the strip can drive a page whose boxes the panel
   * never learned the coordinates of. It is also why the input method's candidate
   * window appears in the right place: the textarea is a real editing host in the
   * DSH window, so the IME draws at the caret the user is actually typing at,
   * rather than being faked over a picture of another machine's page.
   *
   * A page with nothing focused has nowhere to put a preedit and simply ignores
   * it; the explicit 插入 / 发送 buttons remain the path that works there, and the
   * note under the strip still reports what became of the send.
   */
  useEffect(() => {
    if (!composerOpen) return
    if (composerComposingRef.current) return
    const text = composerText
    if (text === composerMirrorRef.current) return
    // The returned cleanup is the debounce: every further keystroke cancels this
    // timer and sets a new one, so only the pause at the end of a burst sends.
    const timer = setTimeout(() => {
      composerMirrorTimerRef.current = undefined
      if (composerMirrorRef.current === text) return
      // Re-checked here and not only where the timer was set: a composition can
      // begin during the debounce, and the text this timer holds is then pre-edit
      // text that must not reach the page.
      if (composerComposingRef.current) return
      const accepted = socket.send({
        t: 'ime',
        enter: false,
        // An empty strip clears the page's preedit instead of committing
        // anything, which is what makes deleting in the strip delete in the page.
        // It is sent as an empty `update` and not as a cancel: the wire speaks
        // `start`/`update`/`end`, and an empty `update` reaches
        // `Input.imeSetComposition` with empty text — the same cleared preedit the
        // driver's own cancel action produces.
        update: {
          phase: 'update',
          data: text,
          selectionStart: text.length,
          selectionEnd: text.length,
        },
      })
      if (accepted) composerMirrorRef.current = text
    }, COMPOSER_MIRROR_DEBOUNCE_MS)
    composerMirrorTimerRef.current = timer
    return () => {
      clearTimeout(timer)
      if (composerMirrorTimerRef.current === timer) composerMirrorTimerRef.current = undefined
    }
  }, [composerOpen, composerText, socket.send])

  // The URL field follows the page, but only while the user is not editing it:
  // overwriting the field mid-keystroke is the classic way to make an address
  // bar feel broken.
  const editingRef = useRef(false)
  useEffect(() => {
    if (!editingRef.current) setUrlDraft(browser.state?.url ?? '')
  }, [browser.state?.url])

  const loadPageText = useCallback(async (): Promise<void> => {
    setTextLoading(true)
    setTextError(undefined)
    const result = await api.text({ maxChars: 20_000 })
    setTextLoading(false)
    if (result.ok) {
      setPageText(result.value.text)
      setTextTruncated(result.value.truncated)
    } else {
      setPageText(undefined)
      setTextTruncated(false)
      setTextError(result.error)
    }
  }, [api])

  // The tab's own refresh action re-reads the snapshot and forces a new frame.
  useEffect(() => bindCommands({
    refresh: () => {
      browser.refresh()
      tabStrip.refresh()
      live.refresh()
      // Re-announcing the viewport is what makes the Host re-emit a frame for
      // it; a panel whose socket is asleep needs the nudge as much as the
      // polled view needs its forced poll.
      setLiveNudge(count => count + 1)
      void loadPageText()
    },
  }), [bindCommands, browser.refresh, tabStrip.refresh, live.refresh, loadPageText])

  // The tab's lifetime ends when the record disappears; nothing to clean up here
  // beyond clearing the error state, but the subscription keeps this panel's
  // contract with the shell explicit and gives a future async holder a place to
  // hang its teardown.
  useEffect(() => {
    const onAbort = (): void => { setCommandError(undefined) }
    signal.addEventListener('abort', onAbort, { once: true })
    return () => { signal.removeEventListener('abort', onAbort) }
  }, [signal])

  // The typing strip's own lifetime: its note fades, and its timer goes with it.
  useEffect(() => () => {
    if (composerTimerRef.current !== undefined) clearTimeout(composerTimerRef.current)
  }, [])

  /**
   * Put a note under the strip for a few seconds.
   * @param tone - what was actually established about the send.
   * @param text - the sentence to show.
   */
  const noteComposer = useCallback((tone: ComposerNoteTone, text: string): void => {
    if (composerTimerRef.current !== undefined) clearTimeout(composerTimerRef.current)
    setComposerNote({ tone, text })
    composerTimerRef.current = setTimeout(() => {
      composerTimerRef.current = undefined
      setComposerNote(undefined)
    }, 6_000)
  }, [])

  /**
   * Whether the page still holds the text that was just inserted.
   *
   * A controlled input whose state never moved snaps its value back, and the
   * user is left believing they typed into the page. The only way to tell is to
   * look: `/text` is already a route this panel calls, it reads the rendered
   * page rather than the DOM's model, and the cost is one call on an explicit
   * user action. It is a best-effort check — the text may sit past the 20k the
   * route returns — so a "not found" is reported as *not found*, never as a
   * claim that the insert failed.
   *
   * @param text - what was inserted.
   * @returns what was established: found, absent, or not readable.
   */
  const verifyInserted = useCallback(async (text: string): Promise<ComposerNoteTone> => {
    const needle = text.trim()
    if (needle === '') return 'ok'
    // Polled, not sampled once. A single read raced the page's own submit: the
    // characters land in the strip's field, Enter posts them, and only *then*
    // does the transcript render them — so a check issued the instant the insert
    // was handed to the Host looks at a page that has not drawn the message yet,
    // and reports a send that demonstrably worked as "not in the page". The
    // window is the observed worst case for a chat page to echo its own message,
    // and the loop ends on the first sighting, so a fast page pays one call.
    //
    // A read that FAILS is not evidence either way, and is retried rather than
    // believed. Only a read that succeeded and did not contain the text is
    // allowed to become "absent" — and even then only after the whole window has
    // been spent, because a slow page is the common case, not the odd one.
    let readAnything = false
    for (let attempt = 0; attempt < 6; attempt++) {
      if (attempt > 0) await new Promise(resolve => setTimeout(resolve, 400))
      // `fromEnd` because the message just sent is the NEWEST content: on a long
      // conversation the transcript is far past the cap, so reading the head
      // would answer about the greeting at the top and never see the text.
      const result = await api.text({ maxChars: 20_000, fromEnd: true }).catch(() => undefined)
      // An unanswered read can never be reported as a confirmed send, and it can
      // never be reported as a failed one either: it is simply not a reading.
      if (result === undefined || !result.ok) continue
      readAnything = true
      if (result.value.text.includes(needle)) return 'ok'
    }
    // Absent, but only if something was actually read. A send whose page could
    // never be looked at is `unknown`, and saying "the page does not show this"
    // about a page nobody managed to read is the false failure being fixed here.
    return readAnything ? 'bad' : 'unknown'
  }, [api])

  /**
   * Send the strip's contents to the remote page.
   *
   * Insert and submit are one request with a flag, not two. The Host inserts the
   * text and only *then* sends Enter itself, because the page submits on Enter's
   * keydown and needs the characters already in the field. Sending an Enter of our
   * own over the input channel could get the two the wrong way round, and the
   * symptom would be a submit with an empty box — which reads as the page's bug
   * and is not.
   *
   * Shift+Enter never reaches here — it is a newline in the strip, which is the
   * convention every chat composer uses.
   *
   * @param enter - whether the page should also receive Enter.
   */
  const sendComposerText = useCallback((enter: boolean): void => {
    const text = composerText
    if (text.trim() === '') return
    setComposerNote(undefined)
    // Any mirror still in flight is cancelled first, and the record of what the
    // page was last told is cleared with it.
    //
    // This is the one way the live mirror could have doubled the text. The mirror
    // leaves a preedit standing in the page's field; a commit that arrives while
    // a debounced mirror is still pending would insert the sentence AND then let
    // the stale preedit land on top of it. Cancelling the timer here means the
    // commit is always the last word, and clearing the ref means the effect
    // cannot decide a mirror it never sent is still outstanding.
    if (composerMirrorTimerRef.current !== undefined) {
      clearTimeout(composerMirrorTimerRef.current)
      composerMirrorTimerRef.current = undefined
    }
    composerMirrorRef.current = ''
    const handed = socket.send({ t: 'ime', enter, update: {
      phase: 'end',
      data: text,
      selectionStart: text.length,
      selectionEnd: text.length,
    } })
    if (!handed) {
      // The transport itself refused the write, which is the ONLY case that can
      // honestly be reported as "not sent".
      //
      // And the text stays in the strip. It used to be cleared before the verdict,
      // so a refused send — a socket mid-reconnect, or one that had already given
      // up — threw away what the user had typed while telling them it had not been
      // sent. Losing the text and reporting the loss is two failures for one
      // cause, and the second is the one the user cannot undo.
      noteComposer('bad', t('panel.composer.notSent'))
      return
    }
    setComposerText('')
    void verifyInserted(text).then(tone => {
      noteComposer(tone, t(tone === 'ok'
        ? 'panel.composer.inserted'
        : tone === 'bad' ? 'panel.composer.notFound' : 'panel.composer.unknown'))
    })
  }, [composerText, noteComposer, socket.send, verifyInserted])

  /**
   * Run one Host command, then re-read the state so the URL bar and tab strip
   * agree with what the Host actually did.
   * @param command - the route call to issue.
   */
  const run = useCallback(async (
    command: Promise<{ ok: boolean; error?: string }>,
  ): Promise<void> => {
    const result = await command
    setCommandError(result.ok ? undefined : result.error)
    browser.refresh()
    tabStrip.refresh()
    live.refresh()
  }, [browser.refresh, tabStrip.refresh, live.refresh])

  /**
   * The tab this panel is currently showing, readable from a callback that was
   * created before the render that knows it.
   *
   * `navigate` needs the id of the tab on screen, but the tab list is read
   * further down this component. A ref keeps the callback's identity stable
   * across renders — with `selectedTab?.id` in the dependency array the address
   * bar's handler was rebuilt every time the strip refreshed, which is once a
   * second — while still addressing whatever is in front at the moment the user
   * presses Enter.
   */
  const activeTabIdRef = useRef<string | undefined>(undefined)
  const selectedNow = tabStrip.tabs.find(tab => tab.selected)
  activeTabIdRef.current = selectedNow?.id

  const navigate = useCallback((value: string): void => {
    const address = resolveAddress(value)
    if (address === '') return
    setUrlDraft(address)
    // Addressed at the tab this panel is actually showing. Without the id the
    // Host falls back to its single `selectedTabId`, which is shared by every
    // panel and moved by any other one — so typing a URL here could navigate a
    // tab the user was not looking at, and two panels open at once would fight
    // over the same target. With the id, "this address bar belongs to this tab"
    // is true by construction rather than by luck.
    void run(api.navigate(address, activeTabIdRef.current))
  }, [api, run])

  const phase = browser.state?.phase ?? 'starting'
  const ready = phase === 'ready' || phase === 'starting'
  const phaseText = phase === 'ready'
    ? t('panel.connection.ready')
    : phase === 'starting'
      ? t('panel.connection.connecting')
      : t('panel.connection.unavailable')
  const shownError = commandError ?? tabStrip.error ?? live.error
  // A relaunch outranks every other line here: the panel is genuinely blank for
  // a couple of seconds, and "正在重启浏览器" is the difference between a user
  // who waits and a user who thinks the plugin broke. It is not an error, so it
  // takes the neutral tone and the amber dot rather than the red one.
  const restarting = browser.state?.restarting === true
  const statusText = restarting ? t('panel.connection.restarting') : (shownError ?? phaseText)
  const statusTone = restarting ? 'busy' : (shownError !== undefined ? 'error' : undefined)
  const selectedTab = selectedNow
  // Either transport counts: the socket is a push and the poll is a held
  // request, but both produce frames the user can click, and the polled
  // screenshot is a last resort for a Host that serves neither.
  //
  // ## Why this latches
  //
  // It was `socket.state === 'live' && socket.frame !== undefined`, and that
  // flapped. The polled `<img>` is `object-fit: contain` and the live surface is
  // painted 1:1 (`fill`), and the polled image sits *underneath* the live one —
  // so every moment the socket was momentarily not `live` (a retry, a reconnect,
  // a frame in flight) the differently-scaled copy showed through and then
  // vanished again. The page appeared to jump by a few pixels and its scrollbars
  // came and went, because a `contain`-fitted copy of the same page is exactly
  // that much smaller. The two Baidu screenshots that prompted this differ by
  // 6x11px and nothing else, which is the size of that difference.
  //
  // The socket having produced a frame is a fact about the session, not about
  // this instant, so it is remembered rather than re-derived. Once it is true the
  // polled image is out of the way for good and a blip cannot put it back.
  const socketEverLiveRef = useRef(false)
  if (socket.state === 'live' && socket.frame !== undefined) socketEverLiveRef.current = true
  const socketLive = socketEverLiveRef.current && socket.frame !== undefined

  // Report to the Host what this panel actually holds AND what its <img> says.
  // A frame in hand with an image that never painted is a different failure from
  // a frame that never arrived, and only the browser can tell them apart - so the
  // browser is asked, rather than inferred from the outside.
  //
  // ## Why this is not only change-driven
  //
  // It was, and that is how it was lost. The effect fired on mount and then only
  // when one of the fields below changed — but the Host keeps the last report in
  // memory, so a Host restart wipes it, and a panel that *recovers* across that
  // restart changes almost none of these fields. The report window went to
  // `null` while the live view was visibly working, which is the worst possible
  // combination: a healthy panel with no evidence of being healthy. So the
  // report is now also sent unconditionally on a timer, and `reportProblem`
  // surfaces the outcome in the diagnostics line when reporting itself fails.
  const frameStatsRef = useRef<{ last: number; samples: number[] }>({ last: 0, samples: [] })

  // Frame arrival intervals, kept as a short ring. The mean says whether the
  // view is smooth at all; p95 says whether it stutters, which a mean hides
  // completely — a stream averaging 16ms with one 400ms gap reads as healthy.
  const recordFrameArrival = useCallback((seq: number | undefined): void => {
    if (seq === undefined) return
    const now = Date.now()
    const stats = frameStatsRef.current
    if (stats.last > 0) {
      stats.samples.push(now - stats.last)
      if (stats.samples.length > 32) stats.samples.shift()
    }
    stats.last = now
  }, [])

  const intervalTiming = useMemo(() => {
    const samples = frameStatsRef.current.samples
    if (samples.length === 0) return { meanMs: null, p95Ms: null, count: 0 }
    const sorted = [...samples].sort((a, b) => a - b)
    const mean = samples.reduce((sum, value) => sum + value, 0) / samples.length
    const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] ?? 0
    return { meanMs: Math.round(mean * 10) / 10, p95Ms: Math.round(p95 * 10) / 10, count: samples.length }
  }, [socket.frame?.seq])

  useEffect(() => { recordFrameArrival(socket.frame?.seq) }, [recordFrameArrival, socket.frame?.seq])

  const sendReport = useCallback((): void => {
    const paintTiming = frameTiming()
    const image = document.querySelector<HTMLImageElement>('[data-dsh-sidebrowser-panel] img[data-dsh-frame]')
    const surface = document.querySelector<HTMLElement>('[data-dsh-live-surface]')
    const box = surface?.getBoundingClientRect()
    void api.reportClient({
      build: BUILD_STAMP,
      phase,
      href: typeof window === 'undefined' ? '' : window.location.href,
      frameId: live.frame?.id ?? null,
      frameBytes: live.frame?.data.length ?? 0,
      polling: live.polling,
      error: shownError ?? null,
      imgPresent: image !== null,
      imgComplete: image?.complete ?? null,
      imgNaturalWidth: image?.naturalWidth ?? null,
      imgClientWidth: image?.clientWidth ?? null,
      imgClientHeight: image?.clientHeight ?? null,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      // Which transport is actually carrying the view, and in what state.
      liveTransport: socket.transport,
      liveState: socket.state,
      liveFrameCount: socket.frame?.seq ?? 0,
      liveSocketUrl: socketUrl ?? null,
      // The frame's real pixel size, and the picture element's own CSS box.
      // These two together are what "the ratio is wrong" has to be explained
      // against: a mismatch between them is a rendering problem, and agreement
      // between them with a wrong page is a *page* problem.
      liveFrameWidth: socket.frame?.width ?? null,
      liveFrameHeight: socket.frame?.height ?? null,
      viewportBoxWidth: box === undefined ? null : Math.round(box.width),
      viewportBoxHeight: box === undefined ? null : Math.round(box.height),
      dpr: typeof window === 'undefined' ? null : window.devicePixelRatio,
      // How fast frames are arriving, and how badly. Latency work has had no
      // numbers at all until now.
      frameIntervalMeanMs: intervalTiming.meanMs,
      frameIntervalP95Ms: intervalTiming.p95Ms,
      frameIntervalSamples: intervalTiming.count,
      liveError: socket.error ?? null,
      // The client's own timeline, against one origin, so a stall can be
      // attributed rather than guessed at: a parked request running its budget
      // shows as a long `answered - issued`, the retry ladder as a rising
      // `backoff.step`, and a request still missing its `answered` as the one
      // that is in flight right now.
      pollTimeline: socket.timeline.timeline,
      pollBackoff: socket.timeline.backoff,
      // Frame arrival -> actually painted, measured in *this* renderer. Nothing
      // outside this process can see it, which is the point: a harness renders
      // in a different process with a different amount of work around it.
      framePaint: paintTiming,
      frameFps: paintTiming?.fps ?? null,
      // Whether the window was even allowed to draw.
      docVisibility: document.visibilityState,
      docHasFocus: document.hasFocus(),
      // Occlusion is not exposed to the page; absence of a value is the honest
      // answer rather than a guess.
      windowOccluded: null,
      // Whether the *previous* report landed, so a window that has gone quiet
      // says so rather than leaving a null with nothing to interpret it.
      lastReportOk: reportProblem === undefined ? null : false,
    }).then(ok => {
      setReportProblem(ok ? undefined : 'report refused')
    }).catch((error: unknown) => {
      setReportProblem(error instanceof Error ? error.message : String(error))
    })
  }, [
    api, live.frame?.data.length, live.frame?.id, live.polling, phase, reportProblem,
    shownError, socket.cursor, socket.error, socket.state, socket.transport, socket.frame?.seq,
    socket.frame?.height, socket.frame?.width, socketUrl, intervalTiming, socket.timeline,
  ])

  // Unconditional, on a timer. Cheap — a few kilobytes — and the difference
  // between "the panel is alive and holding this" and "nothing", which is the
  // question the report exists to answer.
  //
  // Held through a ref, because an interval armed once with a `useCallback`
  // dependency list would otherwise call the *mount-time* closure forever and
  // report the panel's state as it was when the tab opened — which is exactly
  // the staleness that made the report useless in the first place.
  const sendReportRef = useRef(sendReport)
  sendReportRef.current = sendReport
  useEffect(() => {
    // Armed before the first call, deliberately. A throw inside `sendReport`
    // used to skip the `setInterval` line entirely — the effect died before it
    // armed anything — so one bad field silently cost us every future report,
    // and "no report" became indistinguishable from "nothing is happening".
    const handle = setInterval(() => { sendReportRef.current() }, 12_000)
    try {
      sendReportRef.current()
    } catch (error: unknown) {
      setReportProblem(error instanceof Error ? error.message : String(error))
    }
    return () => { clearInterval(handle) }
  }, [])
  // A plain, always-visible report of what the panel is actually receiving.
  // Blank panels have been hard to diagnose from the outside: the Host can be
  // serving frames perfectly while the client never receives them, and the two
  // look identical on screen. One screenshot of this line separates them.
  //
  // The `live` segment names the **transport** as well as the state and the
  // frame count, because "the new view is not working" has turned out to have
  // at least two completely different causes — a broken live view, and a live
  // view that was never reached for at all — and only this line said which.
  // The paint timing, on the line the user can copy and send. It is the only
  // measurement of "did the frame reach the screen" taken where the frame is
  // drawn, so it has to be readable off-screen: a number buried in a route
  // response is a number nobody will ever send us.
  const paint = frameTiming()
  const paintSummary = paint === undefined
    ? ''
    : ` · paint ${String(paint.paintMeanMs)}/${String(paint.paintP95Ms)}ms dec ${String(paint.decodeMeanMs)} ${String(paint.fps)}fps`
  const diagnostics = `build ${BUILD_STAMP} · phase ${phase} · frame ${live.frame === undefined ? 'none' : `#${live.frame.id} ${live.frame.data.length}b`} · poll ${live.polling ? 'busy' : 'idle'} · live ${socket.transport}/${socket.state}${socket.frame === undefined ? ' no frames' : ` ${socket.frame.seq} frames ${socket.frame.width}×${socket.frame.height}`}${socket.meta === undefined ? '' : ` · src ${socket.meta.source}`}${shownError === undefined ? '' : ` · error ${shownError}`}${reportProblem === undefined ? '' : ` · REPORT ${reportProblem}`}${paintSummary} · ${document.visibilityState}${document.hasFocus() ? '' : ' unfocused'}`
  // The short form of the same fact, for a tooltip. This is what replaced the
  // always-on hint line: the user can ask "is it still working" and hover, and
  // nothing is given up to answer a question they did not ask.
  const liveSummary = socket.frame === undefined
    ? t('panel.live.summary.idle', { transport: socket.transport })
    : t('panel.live.summary.count', { transport: socket.transport, count: String(socket.frame.seq) })

  return (
    <div className={css.root} data-dsh-sidebrowser-panel="">
      <div className={css.topBar}>
        <button
          type="button"
          className={css.iconButton}
          title={t('panel.nav.back')}
          aria-label={t('panel.nav.back')}
          disabled={!ready || selectedTab === undefined}
          onClick={() => { void run(api.back()) }}
        >
          {'←'}
        </button>
        <button
          type="button"
          className={css.iconButton}
          title={t('panel.nav.forward')}
          aria-label={t('panel.nav.forward')}
          disabled={!ready || selectedTab === undefined}
          onClick={() => { void run(api.forward()) }}
        >
          {'→'}
        </button>
        <button
          type="button"
          className={css.iconButton}
          title={t('panel.nav.reload')}
          aria-label={t('panel.nav.reload')}
          disabled={!ready}
          onClick={() => { void run(api.reload(undefined, true)) }}
        >
          {'⟳'}
        </button>
        <input
          className={css.urlBar}
          value={urlDraft}
          placeholder={t('panel.url.placeholder')}
          aria-label={t('panel.url.placeholder')}
          spellCheck={false}
          onFocus={() => { editingRef.current = true }}
          onChange={event => { setUrlDraft(event.target.value) }}
          onBlur={() => { editingRef.current = false }}
          onKeyDown={event => {
            if (event.key !== 'Enter') return
            event.preventDefault()
            editingRef.current = false
            navigate(urlDraft)
          }}
        />
        {/* The text view lives up here rather than at the foot of the panel. It
            used to sit below the tab strip next to an address field, which meant
            two rows of controls for one panel and a bottom edge busy enough to
            read as clutter; the toolbar already carries navigation, so this is
            where a panel control belongs. */}
        <button
          type="button"
          className={css.iconButton}
          title={`${t(browser.state?.windowVisible === true ? 'panel.window.hide' : 'panel.window.show')}\n${t('panel.window.restartHint')}`}
          aria-label={t(browser.state?.windowVisible === true ? 'panel.window.hide' : 'panel.window.show')}
          disabled={restarting}
          data-active={browser.state?.windowVisible === true ? 'true' : undefined}
          onClick={() => { void run(api.setWindowVisible(browser.state?.windowVisible !== true)) }}
        >
          {'▣'}
        </button>
        {/* The typing strip's toggle. It lives with the other panel controls and
            opens a real input, because the bottom of the panel was just cleared
            on purpose and a permanent field down there would refill it. */}
        <button
          type="button"
          className={css.iconButton}
          title={composerOpen ? t('panel.composer.close') : t('panel.composer.open')}
          aria-label={composerOpen ? t('panel.composer.close') : t('panel.composer.open')}
          aria-expanded={composerOpen}
          data-active={composerOpen ? 'true' : undefined}
          data-dsh-composer-toggle=""
          onClick={toggleComposer}
        >
          {'⌨'}
        </button>
        <button
          type="button"
          className={css.iconButton}
          title={textOpen ? t('panel.text.hide') : t('panel.text.show')}
          aria-label={textOpen ? t('panel.text.hide') : t('panel.text.show')}
          aria-expanded={textOpen}
          data-active={textOpen ? 'true' : undefined}
          data-dsh-text-toggle=""
          onClick={() => {
            if (textOpen) {
              setTextOpen(false)
              return
            }
            setTextOpen(true)
            void loadPageText()
          }}
        >
          {'T'}
        </button>
        <button
          type="button"
          className={css.iconButton}
          title={diagnosticsOpen ? t('panel.diagnostics.hide') : t('panel.diagnostics.show')}
          aria-label={diagnosticsOpen ? t('panel.diagnostics.hide') : t('panel.diagnostics.show')}
          aria-expanded={diagnosticsOpen}
          data-dsh-diagnostics-toggle=""
          onClick={() => { setDiagnosticsOpen(current => !current) }}
        >
          {'i'}
        </button>
      </div>

      {/* The browser's tabs, directly under the address bar.
          They used to live at the very bottom of the panel, and that placement is
          most of why they read as pointless: every browser puts its tab strip
          *above* the page it is showing, so a row of chips below the picture looks
          like a status line or a leftover, not like the thing that switches pages.
          The user's own question — "这个底侧栏有什么用？" — is the answer: nothing
          about it announced itself as tabs. Under the address bar it is the same
          control in the place it is already understood, and the foot of the panel
          is left quiet. */}
      <div className={css.tabStrip} role="tablist" aria-label={t('panel.tabs.title')}>
        {tabStrip.tabs.map(tab => {
          // The chip shows the tab's **name**, not the page title. A title is
          // whatever the page happens to call itself — two Bing searches are two
          // identically labelled chips, and a page that never sets one leaves an
          // empty chip — while the name is the Host's stable handle, the same
          // string a tool call uses. Everything the name cannot carry (the page's
          // own title, who owns the tab, the address) goes in the hover text, one
          // fact per line, with the blank ones dropped rather than left as gaps.
          const chipLines = [
            tab.name,
            tab.title,
            tab.owner === undefined ? '' : t('panel.tabs.owned', { owner: tab.owner }),
            tab.url,
          ].filter(line => line !== '')
          return (
            <span
              key={tab.id}
              className={css.tabChip}
              data-active={tab.selected ? 'true' : 'false'}
              role="tab"
              aria-selected={tab.selected}
              title={chipLines.join('\n')}
            >
              <button
                type="button"
                className={css.tabChipLabel}
                onClick={() => { void run(api.selectTab(tab.id)) }}
              >
                {/* `name` is non-empty by contract (api.ts falls back to the id),
                    but the title is the more readable of the two if a Host ever
                    ships a tab without one. */}
                {tab.name === '' ? (tab.title === '' ? tab.url : tab.title) : tab.name}
              </button>
              {tab.shared === true && (
                // Reuses the hint style rather than adding a class: the shared
                // marker is tertiary-coloured small text, which is exactly what
                // that class is, and a new class would need a CSS file this
                // change is not allowed to touch.
                <span
                  className={css.hint}
                  title={t('panel.tabs.shared')}
                  aria-label={t('panel.tabs.shared')}
                >
                  {t('panel.tabs.shared')}
                </span>
              )}
              <button
                type="button"
                className={css.tabClose}
                aria-label={t('panel.tabs.close', { title: tab.name === '' ? (tab.title || tab.url) : tab.name })}
                onClick={() => { void run(api.closeTab(tab.id)) }}
              >
                {'×'}
              </button>
            </span>
          )
        })}
        <button
          type="button"
          className={css.textButton}
          disabled={!ready}
          onClick={() => { void run(api.openTab('about:blank')) }}
        >
          + {t('panel.tabs.new')}
        </button>
      </div>

      {/* The typing strip. A real, editable input in the DSH window: an input
          method composes into the editing host, and the live surface is a
          focusable `div` that cannot host a composition at all. Keeping it here
          rather than at the foot of the panel is deliberate — the bottom was just
          cleared on the user's request, and this is a control that is *usually*
          closed, not one more permanent row. */}
      {composerOpen && (
        <div
          className={css.composer}
          data-dsh-composer=""
          data-dragged={composerOffset === undefined ? undefined : 'true'}
          style={composerOffset === undefined
            ? undefined
            : { transform: `translate(${composerOffset.x}px, ${composerOffset.y}px)` }}
        >
          {/*
            The handle, and the reason the strip is movable at all.

            The strip covers the page it types into, and which part of the page it
            covers depends on what the user is doing — a search box at the top, a
            comment form at the bottom, a chat input in the middle. A fixed strip is
            always in somebody's way, so it is dragged by this bar and stays where
            it is put.

            `touch-action: none` in CSS is load-bearing here: without it the browser
            claims a touch drag for scrolling and the strip never moves on a tablet.
          */}
          <div
            className={css.composerHandle}
            data-dsh-composer-handle=""
            role="presentation"
            title={t('panel.composer.dragHint')}
            onPointerDown={onComposerHandleDown}
            onPointerMove={onComposerHandleMove}
            onPointerUp={endComposerDrag}
            onPointerCancel={endComposerDrag}
          >
            <span className={css.composerGrip} aria-hidden="true" />
            {/*
              Rendered only once the strip has actually been moved.

              Not `hidden`: an attribute is still a button in the accessible tree
              and still matched by a query, so it would read as a third control the
              strip does not have — and a control that does nothing when pressed is
              worse than no control. There is nothing to reset until the strip has
              left its resting place, so nothing is rendered until then.
            */}
            {composerOffset !== undefined && (
              <button
                type="button"
                className={css.composerHandleButton}
                title={t('panel.composer.reset')}
                aria-label={t('panel.composer.reset')}
                // The button sits INSIDE the handle, so a press that reached the
                // handle would begin a drag and the click would never land. Stopping
                // it here is what keeps the one control on the bar usable.
                onPointerDown={event => { event.stopPropagation() }}
                onClick={resetComposerPosition}
              >
                {t('panel.composer.resetShort')}
              </button>
            )}
          </div>
          <textarea
            ref={composerRef}
            className={css.composerInput}
            value={composerText}
            rows={2}
            placeholder={t('panel.composer.placeholder')}
            aria-label={t('panel.composer.placeholder')}
            title={t('panel.composer.note')}
            onChange={event => { setComposerText(event.target.value) }}
            // While the user's own input method is composing *here*, the textarea
            // holds half-converted characters, and mirroring those would type
            // them into the page before the user picked a candidate. The mirror
            // resumes on `compositionend`, which is where the real characters
            // arrive — so a Chinese sentence still lands in full, just once.
            onCompositionStart={() => { composerComposingRef.current = true }}
            onCompositionEnd={event => {
              composerComposingRef.current = false
              setComposerText(event.currentTarget.value)
            }}
            onKeyDown={event => {
              // Enter commits, Shift+Enter is a newline: the convention every
              // chat composer uses, and the one that makes the two separable
              // without anyone reading the buttons.
              if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
              // Shift is tested *before* the default is prevented, and the order
              // is the whole difference: `preventDefault` on an Enter keydown is
              // what stops the textarea inserting a newline, so preventing it
              // unconditionally made Shift+Enter a dead key — neither a commit
              // nor the newline this line claims to leave alone.
              if (event.shiftKey) return
              event.preventDefault()
              sendComposerText(true)
            }}
          />
          <div className={css.composerActions}>
            <button
              type="button"
              className={css.textButton}
              disabled={composerText.trim() === ''}
              onClick={() => { sendComposerText(false) }}
            >
              {t('panel.composer.insert')}
            </button>
            <button
              type="button"
              className={`${css.textButton} ${css.popupPrimary}`}
              disabled={composerText.trim() === ''}
              onClick={() => { sendComposerText(true) }}
            >
              {t('panel.composer.send')}
            </button>
          </div>
          {/* No standing explanation here. The candidate window is drawn by the
              OS in this window while the caret is in the mirrored page, and
              saying so costs a paragraph the user has already read and asked us
              not to put back on screen. It lives on the input's tooltip and in
              the README, and appears when it is asked for. The one thing that
              does show is whether the last send worked — silence there would be
              the bug, not the fix. */}
          {composerNote !== undefined && (
            <span className={css.composerNote} data-tone={composerNote.tone} data-dsh-composer-note>
              {composerNote.text}
            </span>
          )}
        </div>
      )}

      <div className={css.statusLine} data-tone={statusTone}>
        {/* The dot carries the live view's own state as a tooltip, so "is it
            still working" is answerable without a whole line of screen. */}
        <span
          className={css.statusDot}
          data-phase={restarting ? 'busy' : phase}
          title={liveSummary}
          aria-label={liveSummary}
        />
        <span className={css.statusText}>{statusText}</span>
      </div>

      {diagnosticsOpen && <p className={css.diagnostics}>{diagnostics}</p>}

      {textOpen ? (
        <>
          {/* The re-read control belongs with the text it re-reads. It used to sit
              in a form at the bottom of the panel, which is why the panel had a
              second row of controls that had nothing to do with the tabs. */}
          <div className={css.textBar}>
            <button
              type="button"
              className={css.textButton}
              disabled={textLoading}
              onClick={() => { void loadPageText() }}
            >
              {t('panel.text.refresh')}
            </button>
          </div>
          <pre className={css.textView}>
            {textLoading
              ? t('panel.text.loading')
              : textError !== undefined
                ? t('panel.text.failed', { error: textError })
                : pageText === undefined || pageText.trim() === ''
                  ? t('panel.text.empty')
                  : textTruncated ? `${pageText}\n\n…` : pageText}
          </pre>
        </>
      ) : (
        <div className={css.viewport}>
          {/* The live surface is mounted either way, because the transport has
              to be running for it to exist; it only takes over once it actually
              has a frame. Until then the polled `<img>` stays underneath it,
              and it stays even after, because a frame that fails to decode then
              degrades to the polled view instead of to an empty box. A Host
              that serves no live transport at all degrades rather than blanks. */}
          {socketLive && live.frame !== undefined
            ? null
            : live.frame === undefined
              ? <p className={css.viewportPlaceholder}>{phaseText}</p>
              : <img className={css.frame} data-dsh-frame="" src={frameSrc(live.frame)} alt={t('panel.screenshot.alt')} />}
          {/*
            Whether a picture of the page is on screen, from either source, as a
            name rather than a repeated expression.

            This is the union of the two ways the panel can show the page - a
            live frame, or the polled <img> just above (which is also what the
            `socketLive` branch on the line above suppresses once the live view
            has taken over frame by frame). The surface cannot see the second
            source; it owns only the socket. Without being told, it has to guess
            from the socket alone, and on the Desktop shell - where no socket URL
            can be derived at all - that guess is "no picture" for the entire
            session. The box it paints sits above a page the user can plainly
            see, and is `pointer-events: none`, so every press goes through it
            and nothing on the page ever happens.

            Read it as "the host is showing a page right now", not "the socket
            is up": `frame` is the same value the render decision above already
            uses, so this adds no state and cannot disagree with what is drawn.
          */}
          <LiveSurface
            socket={socket}
            nudgeSignal={liveNudge}
            hasPicture={socket.frame !== undefined || live.frame !== undefined}
          />
        </div>
      )}

      {/* The line that used to sit here explained why there is no separate browser
          window — "this is the live view, the page is here". That was true when
          the browser could still be raised, and it has been true ever since,
          which is exactly why it stopped being information: it spent a whole row
          re-explaining a fact the user had long since accepted. The status dot
          above now answers the useful part of the same question on hover. */}

      {ready && tabStrip.tabs.length === 0 && <span className={css.hint}>{t('panel.tabs.empty')}</span>}

      {browser.loading && phase === 'starting' && (
        <span className={css.hint}>{t('panel.connection.connecting')}</span>
      )}
    </div>
  )
}
