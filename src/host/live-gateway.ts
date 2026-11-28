/**
 * Host transport for the sidebar's interactive live view.
 *
 * The polled `/api/sidebrowser/frame` route is a photograph: change-detected,
 * full-resolution, and one request per tick. It cannot be clicked. This module
 * is the other half of the live view - a WebSocket that carries Chrome's own
 * screencast frames down to the panel as they are painted, and turns the panel's
 * pointer and keyboard events back into real CDP input.
 *
 * ## Why a socket at all
 *
 * Two properties only a live channel has:
 *
 * - **Input.** A photograph cannot receive a click. Driving the user's browser
 *   from the panel (scrolling, clicking a DeepSeek suggestion, typing) means
 *   synthesising input at the page's own coordinates.
 * - **Cost.** A poll asks "has anything changed?". A screencast is told what to
 *   paint. The first is a round trip per tick whether or not anything happened;
 *   the second costs nothing on an idle page.
 *
 * ## The shape of the thing
 *
 * One `WebSocketServer({ noServer: true })`, negotiated inside a Host
 * `registerUpgrade` handler, fanning out to every attached viewer. The screencast
 * source and the browser driver are both *structural* interfaces declared here
 * rather than imports from `browser/`. That is deliberate: the transport is
 * independently testable against fakes, and the two halves can land in either
 * order without breaking the build.
 *
 * ## Security posture
 *
 * This socket is a remote-control channel into a browser that holds the user's
 * DeepSeek session: whoever holds it can read every pixel and type into every
 * page. A drive-by page the user happens to have open can reach
 * `ws://127.0.0.1:<port>` from the browser, so an unfenced upgrade here would
 * hand any site on the internet the user's logged-in session. The upgrade
 * therefore runs the *same* trust fence as every HTTP route in
 * {@link module:dsh-sidebrowser/host/routes} - loopback socket, Host/origin
 * equality, and a browser same-origin marker - and refuses with a bare `401`
 * before WebSocket negotiation is even attempted.
 *
 * ## Two transports, one gateway
 *
 * This module is reachable two ways, and which one the panel uses is not a
 * choice the plugin makes.
 *
 * - **The WebSocket upgrade** above. Fastest, and the one an http(s) Web GUI
 *   gets automatically.
 * - **Three plain HTTP routes** (`/live/frame`, `/live/input`, `/live/viewport`).
 *   These exist because the DSH *desktop* application serves its UI from
 *   `dsh-app://app/`, where `window.location.protocol` is neither `http:` nor
 *   `https:` and a WebSocket therefore cannot even be constructed. Its upgrade
 *   would also carry `Origin: dsh-app://app`, which the fence below refuses by
 *   design. Long-polling over `fetch` is the only channel that shell has ever
 *   been shown to forward — every existing route (`/frame`, `/click`, `/text`)
 *   already goes that way.
 *
 * They are not two implementations. Both share one viewer count, one screencast
 * source, one frame record with one id sequence, one input dispatcher and one
 * viewport clamp, so a panel can mix them (a socket plus a stray poll) without
 * the two disagreeing about anything.
 *
 * ## The frame wire format
 *
 * Binary, nine header bytes then the JPEG:
 *
 * ```text
 * +--------+----------------+----------------+-------------------+
 * | 0x01   | width  (uint32) | height (uint32) | JPEG bytes        |
 * | 1 byte | 4 bytes, big    | 4 bytes, big    | the rest          |
 * +--------+----------------+----------------+-------------------+
 * ```
 *
 * Fixed-length big-endian rather than a length prefix or JSON header because the
 * client decodes it per frame and can slice the width and height straight out of
 * an `ArrayBuffer` with no allocation and no parse. The leading byte is a
 * discriminator, so a later message kind (a depth map, an audio track) can be
 * added without a version negotiation.
 *
 * The HTTP route sends those exact bytes as the response body, with the page's
 * identity in headers beside them. Re-encoding the picture for the second
 * transport would be the one thing that makes it expensive again.
 *
 * @module dsh-sidebrowser/host/live-gateway
 */

import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import type { WebRoute, WebUpgradeRoute } from '@deepseek-ai/dsh-host-webserver'
import { WebSocket, WebSocketServer } from 'ws'
import { SIDEBROWSER_API_PREFIX, isTrustedSidebrowserRequest } from './routes.ts'
// Declared structurally rather than imported as a value: this half of the plugin
// compiles and is testable without the CDP driver, and the two must not drift.
import type { CompositionAction, EditingCommand, PageViewportFacts } from '../browser/driver.ts'

/**
 * The upgrade path the live view connects to.
 *
 * Derived from the shared API prefix rather than spelled out, so the socket can
 * never drift away from the routes it sits beside.
 */
export const LIVE_SOCKET_PATH = `${SIDEBROWSER_API_PREFIX}/live`

/**
 * Long-poll path: the next screencast frame newer than `?since=`, as the same
 * binary packet the socket sends.
 */
export const LIVE_FRAME_PATH = `${LIVE_SOCKET_PATH}/frame`

/** Input path: one input event per request, the body the socket would carry. */
export const LIVE_INPUT_PATH = `${LIVE_SOCKET_PATH}/input`

/** Viewport path: an explicit panel resize, so a drag is not one poll behind. */
export const LIVE_VIEWPORT_PATH = `${LIVE_SOCKET_PATH}/viewport`

/**
 * Composition path: one input-method step, and on `end` the chosen text.
 *
 * A route of its own rather than another shape on `/live/input`, because the
 * client checks for this path before it will send a composition at all: a panel
 * that cannot find it says so plainly instead of accepting text that never
 * reaches the page. That check is the whole point of the seam, so the route has
 * to exist, not merely work.
 */
export const LIVE_COMPOSITION_PATH = `${LIVE_SOCKET_PATH}/composition`

/** Bytes in the fixed frame header: one discriminator, then width and height. */
const FRAME_HEADER_BYTES = 9

/** Discriminator byte leading every binary frame packet. */
const FRAME_MAGIC = 0x01

/**
 * Per-socket outbound queue ceiling, in bytes.
 *
 * A stalled browser tab - a backgrounded panel, a suspended laptop, a machine
 * under memory pressure - stops reading its socket. The frames keep coming
 * (Chrome repaints whenever it likes), and an unbounded queue turns that one
 * stalled reader into unbounded Host heap growth. Past this cap the viewer's
 * frames are dropped instead: it loses smoothness, which is recoverable, rather
 * than the Host losing its memory, which is not.
 */
const MAX_BUFFERED_BYTES = 4 * 1024 * 1024

/**
 * Largest accepted inbound message, in bytes.
 *
 * Everything the client sends is a small JSON control message (a metrics
 * hello, one input event, a ping). A megabyte inbound frame is never one of
 * those, so `ws` refuses it before this module sees it - the Host must not let a
 * connected peer decide how much memory it costs.
 */
const MAX_CLIENT_MESSAGE_BYTES = 64 * 1024

/** How often page metadata (title, url, phase) is refreshed for attached viewers. */
const META_INTERVAL_MS = 400

/** Smallest viewport the Host will emulate for the mirrored page. */
const MIN_VIEWPORT_CSS_PX = 200

/**
 * Largest viewport the Host will emulate.
 *
 * A 4000x4000 page at deviceScaleFactor 3 is 144 megapixels of screencast per
 * frame, which no sidebar panel can display and no laptop can encode. The clamp
 * exists so one client cannot turn the Host into a frame factory.
 */
const MAX_VIEWPORT_CSS_PX = 4000

/** Lower bound on the emulated device pixel ratio. */
const MIN_DEVICE_PIXEL_RATIO = 1

/** Upper bound on the emulated device pixel ratio; a 4x panel is not a thing. */
const MAX_DEVICE_PIXEL_RATIO = 3

/**
 * Largest image edge a decoded frame header may claim.
 *
 * The viewport clamps cap the emulated page at 4000 CSS pixels, so the widest
 * frame the Host can produce is 4000 x 3 = 12000 pixels. Anything beyond that
 * came from a corrupted or fabricated packet.
 */
const MAX_FRAME_EDGE_PX = 12_000

/** How many protocol complaints one socket may receive before it is left alone. */
const MAX_ERROR_REPLIES_PER_SOCKET = 5

/**
 * How long one poll may wait for the emulated viewport to be applied.
 *
 * Normally this costs one CDP round trip — measured at 0.26 ms — and the budget
 * is never reached. It exists for the one case where it matters: Chrome is
 * restarting, and applying a size to a browser that is on its way out blocks
 * until the process has been replaced. A sampled restart took 2.6 s; a busier
 * one takes longer, and how long a restart may take is not the Host's decision.
 *
 * So the wait is cut off and the answer goes out anyway. The client asks with
 * `wait`, and it abandons the request at `wait` plus a slack of its own; past
 * that point it cannot tell a slow answer from a broken one and backs off by
 * 1, 2, 4, 8, 10 s. Holding a request open for the driver's convenience therefore
 * costs the user a blank panel for many seconds, in exchange for nothing.
 */
const VIEWPORT_APPLY_BUDGET_MS = 250

/**
 * The metadata used when the driver could not be read at all.
 *
 * A poll answered during a restart, when `driver.snapshot()` is refused because
 * the browser is mid-replacement. The panel still gets a well-formed answer; it
 * just learns no new identity this once.
 */
const EMPTY_META: LiveMetaPayload = { t: 'meta', id: '', url: '', title: '', phase: 'detached' }

/**
 * Tell a socket which path produced the frames it is receiving or about to.
 *
 * A separate message rather than a field on every frame, because a binary packet
 * has nowhere to put it and the answer changes on a gesture rather than on a
 * repaint. The client treats an unheard-of `t` as noise, so an older panel that
 * predates this simply ignores it.
 * @param source - the path the most recent frame came from.
 * @returns the message to send.
 */
function frameSourceMessage(source: FrameSource): Record<string, unknown> {
  return { t: 'frame-source', source }
}

/**
 * Resolve after `ms`, without holding the event loop open.
 *
 * Used to bound a race, not to do work: the losing side is deliberately abandoned,
 * so the timer is unref'd and a still-pending one can never keep the Host alive.
 * @param ms - how long to wait.
 * @returns a promise that settles once the time has passed.
 */
function settledAfter(ms: number): Promise<void> {
  return new Promise<void>(resolve => {
    const timer = setTimeout(resolve, Math.max(0, ms))
    timer.unref?.()
  })
}

/** WebSocket close code for a plugin unload (1001, "going away"). */
const GOING_AWAY_CLOSE_CODE = 1001

/** Grace period before a socket that ignored the close handshake is terminated. */
const CLOSE_GRACE_MS = 250

/** Longest a `/live/frame` request will wait for a frame before answering 204. */
const MAX_POLL_WAIT_MS = 3000

/** What `/live/frame` waits when the panel does not say. */
const DEFAULT_POLL_WAIT_MS = 800

/**
 * How long the source keeps running after the last viewer stops asking.
 *
 * This is an IDLE timeout, not a grace period around a request, and the
 * distinction is the whole fix for a visible fault that looked like an innocent
 * optimisation.
 *
 * The obvious implementation is "stop when nobody is watching", and the obvious
 * way to stop the screencast restarting on every poll is a short linger to ride
 * out the gap between one answer and the next request. That is what this used to
 * be, at 250 ms — and it was a coincidence waiting to happen. The decision to
 * tear down a Chrome screencast was made by comparing the client's own request
 * cadence against a constant chosen here, and the client had no way to know that
 * constant existed. Any gap larger than it stopped and restarted the screencast.
 *
 * So cadence is removed from the decision entirely. The source is torn down only
 * after the viewer count has been zero for longer than any successful poll loop
 * can produce a gap: the client's own floor between two requests is 40 ms, and
 * one request may legitimately park for its whole wait, so 5 s is unreachable by
 * a working client. A client that has genuinely gone — socket closed, request
 * abandoned — never waits at all, because that is a fact rather than a timing
 * guess.
 *
 * This is the fix for the reported twitch, and it is the only one. Measured on a
 * real page before it: a 12-second window held 21 screencast stop/starts and 21
 * `clearDeviceMetricsOverride` calls, with the poll loop degenerating into a
 * 40 ms self-exciting spin. After it, 60 seconds on a static page held zero of
 * both and delivered two frames in total. Each restart re-applied the emulation
 * override, and on the panel's side every new picture revokes the previous blob
 * and swaps `src` — which is the flash the user saw.
 *
 * The cost of erring high is bounded and invisible: a closed panel leaves Chrome
 * screencasting, and the page at panel width, for up to 5 s. The cost of erring
 * low is the user watching the sidebar blink.
 */
const IDLE_STOP_MS = 5000

/** Largest accepted request body on the JSON routes: one input event. */
const BODY_LIMIT = 64 * 1024

/** Default response headers; every JSON answer is uncacheable live state. */
const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
} satisfies OutgoingHttpHeaders

// ---------------------------------------------------------------------------
// The browser half, declared structurally
// ---------------------------------------------------------------------------

/**
 * One screencast frame as Chrome delivered it.
 *
 * Structurally declared here rather than imported: the transport half of this
 * plugin must compile and be testable on its own, before (or without) the CDP
 * bridge that produces these values.
 */
/**
 * The two ways a live frame can be produced.
 *
 * Named once because three places carry it — the frame, the cached frame behind
 * it, and the socket message that announces a change — and a literal repeated
 * three times is a literal that eventually disagrees with itself.
 */
export type FrameSource = 'screencast' | 'capture'

export interface ScreencastFrame {
  /** Base64 JPEG with no `data:` prefix; decoding it is the client's job. */
  data: string
  /**
   * True pixel width of the encoded image, which is the CSS width times the ratio.
   *
   * That CSS width is `window.innerWidth`, so it INCLUDES the scrollbar — measured:
   * an emulated 542px viewport with a scrollbar produced an 813x1224 frame, which
   * is 542x816 CSS, while `cssLayoutViewport.clientWidth` was 526. Use
   * {@link ScreencastFrame.viewport} to map a click, not this.
   */
  width: number
  /** True pixel height of the encoded image. */
  height: number
  /** The tab this frame came from; frames from other tabs are not forwarded. */
  tabId: string
  /**
   * What the page thinks its own geometry is, when it has been measured.
   *
   * Absent until the first measurement lands. Carried because the frame's own
   * dimensions answer neither question a client needs: the layout viewport to map
   * a click, and the content width to know the page wants more room than it has.
   */
  viewport?: PageViewportFacts
  /**
   * Which path produced this frame.
   *
   * The bridge is the only thing that sets it, and the two values are the two
   * sources it owns: a screencast, which presents whatever the compositor last
   * presented, and a capture, which makes Chrome produce a frame. Absent means
   * `screencast`, which is what every frame was before the scroll fallback
   * existed.
   *
   * Spelled out here rather than imported from the bridge on purpose: this
   * interface is structural and the gateway compiles and is testable without the
   * CDP half, which is a property worth more than one shared type alias.
   */
  source?: FrameSource
}

/** The viewport the Host is emulating for the mirrored page. */
export interface ScreencastViewport {
  /** CSS pixels. */
  width: number
  /** CSS pixels. */
  height: number
  /** Device pixel ratio the page is emulated at. */
  deviceScaleFactor: number
}

/**
 * The CDP screencast surface the gateway drives.
 *
 * The gateway owns the *lifetime* (start on the first viewer, stop on the last)
 * and the viewport, but knows nothing about how frames are produced. That split
 * is what lets the whole transport be tested against a fake.
 */
export interface ScreencastSource {
  /** Begin painting frames. Resolves once the screencast is attached. */
  start(): Promise<void>
  /** Stop painting. Must be safe to call when not started. */
  stop(): void
  /**
   * Subscribe to frames.
   * @param listener - called once per painted frame.
   * @returns the unsubscribe.
   */
  onFrame(listener: (frame: ScreencastFrame) => void): () => void
  /**
   * Aim the capture at a viewport, or release the override with `undefined`.
   *
   * Releasing matters: the override resizes the *real* page, so leaving it in
   * place after the last viewer goes would leave the user's Chrome stuck in a
   * narrow fake window.
   */
  setViewport(viewport: ScreencastViewport | undefined): Promise<void>
  /**
   * Subscribe to "the capture has moved to a different tab", optionally.
   *
   * Optional because the gateway must keep working against a source that cannot
   * report it — the old behaviour (learn about a switch from the first frame of
   * the new page) is correct, just slower and with one visible artefact.
   *
   * A source that CAN report it turns both problems into one fix: the panel
   * stops showing page A the instant the mirror moves, instead of holding a
   * picture of the wrong page until B's first frame arrives. Without this, a
   * parked poll answers "a frame newer than the id you hold" with A's last
   * picture — the gateway has no way to tell that the id belongs to a page the
   * user has already left.
   * @param listener - called with the tab the capture is now reading.
   * @returns the unsubscribe.
   */
  onTabChange?(listener: (tabId: string) => void): () => void
}

/** The tab fields the gateway reads out of a snapshot. */
export interface LiveTabInfo {
  /** Driver-assigned stable id. */
  id: string
  /** Current URL. */
  url: string
  /** Current title. */
  title: string
}

/**
 * The part of `PageSnapshot` the gateway reads.
 *
 * Declared structurally so `LiveInputDriver` is satisfied by the real
 * `BrowserDriver` without this module importing `browser/driver.ts`.
 */
export interface LiveSnapshot {
  /** The selected tab, when one is open. */
  tab?: LiveTabInfo
  /** Whether the browser is running and attached. */
  attached: boolean
  /** Whether the page is still loading. */
  loading: boolean
  /** Page title. */
  title: string
  /** Page url. */
  url: string
}

/** Pointer button names CDP uses. */
export type LiveMouseButton = 'none' | 'left' | 'middle' | 'right'

/** Mouse event names CDP uses. */
export type LiveMouseType = 'mouseMoved' | 'mousePressed' | 'mouseReleased' | 'mouseWheel'

/** Keyboard event names CDP uses. */
export type LiveKeyType = 'keyDown' | 'keyUp' | 'char'

/** Parameters forwarded to {@link LiveInputDriver.dispatchMouse}. */
export interface LiveMouseParams {
  /** Which CDP mouse event this is. */
  type: LiveMouseType
  /** X in CSS pixels within the page viewport. */
  x: number
  /** Y in CSS pixels within the page viewport. */
  y: number
  /** Button involved; CDP defaults to `none` when absent. */
  button?: LiveMouseButton
  /** Bitmask of currently held buttons. */
  buttons?: number
  /** Click count: 1 for a single click, 2 for a double. */
  clickCount?: number
  /** Horizontal wheel delta. */
  deltaX?: number
  /** Vertical wheel delta. */
  deltaY?: number
  /** CDP modifier bitmask (Alt/Ctrl/Meta/Shift). */
  modifiers?: number
}

/** Parameters forwarded to {@link LiveInputDriver.dispatchKey}. */
export interface LiveKeyParams {
  /** Which CDP key event this is. */
  type: LiveKeyType
  /** The `KeyboardEvent.key` value. */
  key: string
  /** The `KeyboardEvent.code` value. */
  code?: string
  /** Text a `char` event inserts. */
  text?: string
  /** Windows virtual key code, for keys whose `key` alone is ambiguous. */
  windowsVirtualKeyCode?: number
  /** Native virtual key code. */
  nativeVirtualKeyCode?: number
  /** CDP modifier bitmask. */
  modifiers?: number
  /**
   * Editing commands to perform with this key, as CDP names them.
   *
   * Measured working: `paste` raises a paste event in the page carrying the real
   * clipboard contents. It is the modifier-free route to an editing command, for
   * a client that cannot express a held Ctrl.
   */
  commands?: EditingCommand[]
}

/** One pointer event as the client sends it. */
export type LiveMouseEvent = LiveMouseParams & { k: 'm' }

/** One keyboard event as the client sends it. */
export type LiveKeyEvent = LiveKeyParams & { k: 'k' }

/**
 * One input-method event as the client sends it.
 *
 * A separate kind rather than an extension of `LiveKeyEvent`, because composition
 * is not a keystroke: it has no `key`, no key code and no keyUp, and a client
 * that tried to express it through `k: 'k'` would be guessing. `k: 'i'` keeps
 * the two apart on the wire, so an older client that has never heard of it is
 * unaffected and a newer one can send all three states.
 */
export interface LiveCompositionEvent {
  /** The discriminator: `i` for input-method composition. */
  k: 'i'
  /** Whether the user is mid-choice, has chosen, or abandoned it. */
  a: CompositionAction
  /** Text being composed (`update`) or chosen (`commit`); absent when cancelling. */
  text?: string
  /** Caret offset within the composed text; absent means the end of it. */
  selStart?: number
  /** Caret end offset; absent means the same as `selStart`. */
  selEnd?: number
}

/** One input event, tagged by kind so mouse, key and IME share one message type. */
export type LiveInputEvent = LiveMouseEvent | LiveKeyEvent | LiveCompositionEvent

/**
 * The driver capabilities the gateway needs.
 *
 * `BrowserDriver` satisfies this structurally, which is what lets the gateway be
 * constructed from a fake in tests and from the real driver in production
 * without either side importing the other.
 */
export interface LiveInputDriver {
  /**
   * Synthesise a mouse event in the selected tab's viewport.
   *
   * Resolves to the CSS cursor the page wants under the pointer, when the event
   * was a move worth asking about, so the panel can draw the page's own cursor
   * instead of its own arrow. Undefined means "no new answer": the move was
   * throttled, or the page could not be asked, and the client keeps what it has.
   */
  dispatchMouse(params: LiveMouseParams, tabId?: string): Promise<string | undefined>
  /** Synthesise a key event in the selected tab. */
  dispatchKey(params: LiveKeyParams, tabId?: string): Promise<void>
  /**
   * Drive the page's input-method composition, so an IME can type into it.
   *
   * Optional on purpose. Composition is a page-level input state rather than a
   * transport concern, and a driver that predates it still speaks `k: 'm'` and
   * `k: 'k'` perfectly well — so requiring this would turn "the driver cannot
   * type Chinese" into "the gateway cannot be constructed at all". A driver
   * without it drops composition events, which is exactly the state it was in
   * before they existed.
   */
  setComposition?(params: { action: CompositionAction, text?: string, selectionStart?: number, selectionEnd?: number }, tabId?: string): Promise<void>
  /**
   * Whether Chrome is restarting right now, for any reason.
   *
   * Optional, like composition: a driver predating it simply answers no, which is
   * the behaviour this had before anything could tell the difference.
   */
  isRestarting?(): boolean
  /**
   * Subscribe to restart transitions; fires with false when one settles.
   *
   * Optional for the same reason, and used to hold a viewer through a restart
   * rather than losing it to a client that stopped waiting.
   */
  onRestartChange?(listener: (restarting: boolean) => void): () => void
  /**
   * Emulate (or, with `undefined`, clear) a device viewport on the selected tab.
   *
   * The `undefined` form is load-bearing: it is how the mirrored page is handed
   * back its real size when the panel closes.
   */
  setDeviceMetrics(size: { width: number, height: number, deviceScaleFactor?: number } | undefined, tabId?: string): Promise<void>
  /** Read the current page state, for the metadata channel. */
  snapshot(tabId?: string): Promise<LiveSnapshot>
}

// ---------------------------------------------------------------------------
// Client messages
// ---------------------------------------------------------------------------

/** Panel metrics, clamped by {@link clampMetrics}. */
export interface LiveMetrics {
  /** Panel width in CSS pixels. */
  w: number
  /** Panel height in CSS pixels. */
  h: number
  /** The panel's device pixel ratio. */
  dpr: number
}

/**
 * One step of an input-method composition, as the client observes it.
 *
 * The client composes natively in its own editor and reports the state here, so
 * the text reaches the page through `Input.imeSetComposition` rather than as a
 * burst of keystrokes a remote page would have to reassemble.
 */
export interface LiveCompositionUpdate {
  /** Which step this is; `end` is the commit. */
  phase: 'start' | 'update' | 'end'
  /** Text being composed, or the text chosen on `end`. */
  data: string
  /** Caret offset within `data`; absent means the end of it. */
  selectionStart?: number
  /** Selection end within `data`; absent means the same as the start. */
  selectionEnd?: number
}

/**
 * A composition step as the client sends it.
 *
 * `enter` is deliberately separate from the text, because "put these characters
 * in" and "put them in and press Enter" are different intentions: the first is
 * for a search box the user means to keep editing, the second for a chat box
 * they are done with. The client cannot press Enter itself — only the Host can
 * address a key event at the page — so it asks for it here.
 */
export interface LiveCompositionMessage {
  /** The wire tag: `ime`. */
  t: 'ime'
  /** The step this is. */
  update: LiveCompositionUpdate
  /** Press Enter after committing; the "send" button, not the "insert" one. */
  enter?: boolean
}

/** A message the client may send. */
export type LiveClientMessage =
  /** Panel size, on connect and on every panel resize. */
  | { t: 'hello', w: number, h: number, dpr: number }
  /** One input event to replay into the page. */
  | { t: 'in', e: LiveInputEvent }
  /** One input-method composition step. */
  | LiveCompositionMessage
  /** Keep-alive probe. */
  | { t: 'ping' }

/** Result of parsing one client frame: a message, or why it was refused. */
export type LiveParseResult =
  | { ok: true, message: LiveClientMessage }
  | { ok: false, error: string }

/** Page metadata pushed to the panel so its chrome can name what is on screen. */
export interface LiveMetaPayload {
  /** Always `meta`. */
  t: 'meta'
  /** The tab the frames are coming from, empty when nothing is open. */
  id: string
  /** Current URL. */
  url: string
  /** Current title. */
  title: string
  /** Load state, derived from the snapshot. */
  phase: 'detached' | 'loading' | 'ready'
}

// ---------------------------------------------------------------------------
// Frame codec
// ---------------------------------------------------------------------------

/**
 * The newest frame, as both transports see it.
 *
 * One record behind both: the socket path sends {@link LatestFrame.packet}
 * verbatim and the poll path answers with the same buffer, so the two can never
 * disagree about a picture or about which id that picture has.
 */
interface LatestFrame {
  /** Monotonic id, so a polling panel can ask for anything newer than this. */
  id: number
  /** The encoded binary packet. */
  packet: Buffer
  /** `"<w>x<h>@<dpr>"`: the viewport in force when the frame was encoded. */
  viewport: string
  /**
   * The tab this picture belongs to.
   *
   * Kept so a client that is being served an older picture can be told WHICH
   * page it is a picture of. The panel mirrors whichever tab is selected, so a
   * frame is only ever meaningful for the tab that produced it — and on a tab
   * switch the previously cached frame is a picture of a page the user has left.
   */
  tabId: string
  /**
   * The frame's own measured geometry, kept beside the packet so both transports
   * report the same facts about the same picture.
   */
  frame?: { width: number, height: number, viewport?: PageViewportFacts }
  /**
   * Which path produced the picture being served.
   *
   * Kept beside the packet for the same reason the geometry is: the response
   * headers describe the frame the client HOLDS, and a 204 still has to describe
   * it. Absent means `screencast`.
   */
  source?: FrameSource
}

/** How a parked poll ended. */
type PollResult =
  /** A frame newer than the one the caller asked for arrived. */
  | { outcome: 'frame', frame: LatestFrame }
  /** The wait budget ran out with nothing newer. */
  | { outcome: 'timeout' }
  /** The client went away before an answer could be written. */
  | { outcome: 'gone' }

/**
 * One parked `/live/frame` request.
 *
 * The request owns its own timer and its own answer; the gateway only needs a
 * way to hand it a result exactly once. `settle` is therefore idempotent, which
 * is what makes "a frame arrived and the timeout fired in the same tick" safe.
 */
interface PollWaiter {
  /** Deliver the result, at most once. */
  settle(result: PollResult): void
}

/** A decoded frame packet. */
export interface LiveFramePacket {
  /** True pixel width of the JPEG. */
  width: number
  /** True pixel height of the JPEG. */
  height: number
  /** The JPEG bytes themselves. */
  data: Buffer
}

/**
 * Encode one screencast frame as a binary packet.
 *
 * Nine fixed header bytes then the decoded JPEG. The base64 is decoded here
 * rather than shipped as text because the browser needs bytes anyway, and a
 * client that skipped the decode step would only move the cost to itself.
 * @param frame - the screencast frame to encode.
 * @returns the packet, ready to send.
 */
export function encodeFramePacket(frame: ScreencastFrame): Buffer {
  const jpeg = Buffer.from(frame.data, 'base64')
  const packet = Buffer.allocUnsafe(FRAME_HEADER_BYTES + jpeg.length)
  packet[0] = FRAME_MAGIC
  // Clamped to uint32 rather than trusted: `writeUInt32BE` throws on an
  // out-of-range value, and a frame header that throws inside the fan-out would
  // take down every other viewer with it.
  packet.writeUInt32BE(clampUint32(frame.width), 1)
  packet.writeUInt32BE(clampUint32(frame.height), 5)
  jpeg.copy(packet, FRAME_HEADER_BYTES)
  return packet
}

/**
 * Decode one binary frame packet.
 *
 * Exported so the tests can read back exactly what the encoder wrote instead of
 * re-implementing the layout a third time and agreeing with itself by accident.
 * @param packet - the bytes received.
 * @returns the decoded header and payload, or undefined when the packet is
 * short, carries an unknown discriminator, or claims an implausible size.
 */
export function decodeFramePacket(packet: Buffer): LiveFramePacket | undefined {
  if (packet.length < FRAME_HEADER_BYTES) return undefined
  if (packet[0] !== FRAME_MAGIC) return undefined
  const width = packet.readUInt32BE(1)
  const height = packet.readUInt32BE(5)
  // The header carries image dimensions, not a payload length, so there is no
  // cross-check to make against the JPEG: the payload is simply the remainder of
  // the message. What can be rejected is a header claiming a size no screencast
  // in this plugin could have produced, which is what a hostile or corrupt
  // packet looks like.
  if (width > MAX_FRAME_EDGE_PX || height > MAX_FRAME_EDGE_PX) return undefined
  return { width, height, data: Buffer.from(packet.subarray(FRAME_HEADER_BYTES)) }
}

/** Coerce a possibly nonsense dimension into a uint32 the encoder can write. */
function clampUint32(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(Math.max(Math.round(value), 0), 0xffffffff)
}

// ---------------------------------------------------------------------------
// Degenerate frames
// ---------------------------------------------------------------------------

/**
 * What the guard needs to know about one frame, and nothing more.
 *
 * `byteLength` is JPEG bytes — not the base64 text, and not the packet, which is
 * {@link FRAME_HEADER_BYTES} larger — so the ratio below is the same number
 * whichever transport is asking about it.
 */
export interface FrameFacts {
  width: number
  height: number
  byteLength: number
  /** The tab this picture is of; absent when the caller cannot say. */
  tabId?: string
}

/**
 * Encoded bytes per pixel below which a frame is not a picture of a page.
 *
 * Measured at 804x1136, on the machine and page where this was reported: a
 * degenerate frame is 2000-6484 bytes (0.002-0.007 B/px) and a real one is
 * 120000-197000 (0.13-0.22 B/px). The threshold sits an order of magnitude above
 * the first population and far below the second, because they are that far
 * apart. It is a RATIO rather than a byte count because the ratio is
 * scale-invariant: a narrow panel's healthy frame is a fraction of a wide one's
 * bytes while being every bit as much of a picture.
 */
export const DEGENERATE_BPP_THRESHOLD = 0.02

/**
 * How many degenerate frames may be held in a row before one is shown anyway.
 *
 * Without a cap a page that is genuinely a blank surface — a document that has
 * not painted yet, a print stylesheet, a deliberately empty page — would never be
 * shown, and the panel would sit on whatever it saw last. Three is long enough to
 * cover the band this exists for and short enough that a real blank page appears
 * within about a tenth of a second.
 */
const MAX_HELD_FRAMES = 3

/** How long degenerate frames may be held before one is shown anyway. */
const HELD_FRAME_TIMEOUT_MS = 1_000

/**
 * Is this frame too empty to be a picture of a page?
 *
 * Structural and pure, so the rule can be tested without a gateway. Every way it
 * declines to answer is deliberate:
 *
 * - **No previous frame means no answer.** Nothing is being held, so "hold this"
 *   would mean "show nothing", which is worse than showing a poor frame. This is
 *   also what keeps a session's first frame visible — and that frame is often
 *   `about:blank`.
 * - **A different tab is not a comparison.** A frame only means something against
 *   a frame of the same page; measuring the new page against the old page's
 *   picture is how a tab switch would show the previous tab for a second.
 * - **A different size is not a comparison either.** A resized panel legitimately
 *   produces a differently shaped frame, and the byte count moves with the area.
 * @param candidate - the frame about to be broadcast.
 * @param previous - the last frame that was broadcast, or undefined if none was.
 * @returns true when the frame should be held rather than broadcast.
 */
export function isDegenerateFrame(candidate: FrameFacts, previous?: FrameFacts): boolean {
  if (previous === undefined) return false
  if (candidate.tabId !== undefined && previous.tabId !== undefined && candidate.tabId !== previous.tabId) return false
  if (candidate.width !== previous.width || candidate.height !== previous.height) return false
  const area = candidate.width * candidate.height
  if (!Number.isFinite(area) || area <= 0) return false
  return candidate.byteLength / area < DEGENERATE_BPP_THRESHOLD
}

/** A guard's answer for one frame, plus the little state that answer needs. */
export interface FlatFrameGuard {
  /**
   * Should this frame be held instead of broadcast?
   * @param candidate - the frame about to be broadcast.
   * @param previous - the last frame that was broadcast, or undefined if none was.
   * @returns true to hold the frame, false to broadcast it.
   */
  shouldDrop(candidate: FrameFacts, previous?: FrameFacts): boolean
  /**
   * Forget the streak.
   *
   * For a caller whose question has changed underneath the guard: the source
   * stopped, the tab moved, someone else is about to produce frames. Without it
   * a streak from the previous page could suppress the first frames of the next.
   */
  reset(): void
}

/**
 * Build a guard that holds degenerate frames, but only for a bounded while.
 *
 * The streak lives here rather than at the call site so that the two halves of
 * "hold it, but not forever" cannot drift apart: the count and the clock are what
 * make the same decision, and a caller keeping one of them would be re-deriving
 * the other.
 * @param options - the two limits; both default to the measured values above.
 * @returns the guard.
 */
export function createFlatFrameGuard(options: { maxConsecutive?: number, maxHoldMs?: number } = {}): FlatFrameGuard {
  const maxConsecutive = options.maxConsecutive ?? MAX_HELD_FRAMES
  const maxHoldMs = options.maxHoldMs ?? HELD_FRAME_TIMEOUT_MS
  let held = 0
  let since: number | undefined
  return {
    shouldDrop(candidate, previous) {
      if (!isDegenerateFrame(candidate, previous)) {
        // A good frame ends the streak — and so does a comparison that could not
        // be made, which is the same thing from here: nothing to hold on to.
        held = 0
        since = undefined
        return false
      }
      // Out of patience: show the frame and start over. The client is better off
      // seeing an empty page than seeing a stale picture of a different one.
      if (held >= maxConsecutive || (since !== undefined && Date.now() - since >= maxHoldMs)) {
        held = 0
        since = undefined
        return false
      }
      if (held === 0) since = Date.now()
      held += 1
      return true
    },
    reset() {
      held = 0
      since = undefined
    },
  }
}

// ---------------------------------------------------------------------------
// Client message parsing
// ---------------------------------------------------------------------------

/** Narrow a value to a plain JSON object. */
function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

/** Read a finite number field, or undefined. */
function readNumber(source: Record<string, unknown>, key: string): number | undefined {
  const value = source[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** Read a string field, or undefined. */
function readString(source: Record<string, unknown>, key: string): string | undefined {
  const value = source[key]
  return typeof value === 'string' ? value : undefined
}

/** Read a boolean field, or undefined. */
function readBoolean(source: Record<string, unknown>, key: string): boolean | undefined {
  const value = source[key]
  return typeof value === 'boolean' ? value : undefined
}

/** The mouse event names this gateway accepts. */
const MOUSE_TYPES: readonly LiveMouseType[] = ['mouseMoved', 'mousePressed', 'mouseReleased', 'mouseWheel']

/** The keyboard event names this gateway accepts. */
const KEY_TYPES: readonly LiveKeyType[] = ['keyDown', 'keyUp', 'char']

/** Input-method actions this gateway speaks; see {@link CompositionAction}. */
const COMPOSITION_ACTIONS: readonly CompositionAction[] = ['update', 'commit', 'cancel']

/** Editing commands this gateway forwards; see {@link EditingCommand}. */
const EDITING_COMMANDS: readonly EditingCommand[] = ['selectAll', 'copy', 'paste', 'cut', 'undo', 'redo']

/** The pointer button names this gateway accepts. */
const MOUSE_BUTTONS: readonly LiveMouseButton[] = ['none', 'left', 'middle', 'right']

/**
 * Clamp panel metrics into a viewport the Host is willing to emulate.
 *
 * The client is the browser, and a browser tab can be 1x1, can be a maximised
 * 8K window, and can carry a fractional ratio from a zoom level. Applying that
 * verbatim would resize the user's real page to whatever the panel happens to
 * be. Anything that is not a finite number is refused outright rather than
 * defaulted, because a `hello` that cannot be understood is a client bug worth
 * surfacing instead of papering over with a guessed size.
 * @param raw - the client's `hello` payload.
 * @returns the clamped metrics, or undefined when the payload is unusable.
 */
export function clampMetrics(raw: unknown): LiveMetrics | undefined {
  const record = asRecord(raw)
  if (record === undefined) return undefined
  const w = readNumber(record, 'w')
  const h = readNumber(record, 'h')
  const dpr = readNumber(record, 'dpr')
  if (w === undefined || h === undefined || dpr === undefined) return undefined
  return {
    w: Math.min(Math.max(Math.round(w), MIN_VIEWPORT_CSS_PX), MAX_VIEWPORT_CSS_PX),
    h: Math.min(Math.max(Math.round(h), MIN_VIEWPORT_CSS_PX), MAX_VIEWPORT_CSS_PX),
    dpr: Math.min(Math.max(dpr, MIN_DEVICE_PIXEL_RATIO), MAX_DEVICE_PIXEL_RATIO),
  }
}

/**
 * Validate one input event payload.
 *
 * Every field is checked rather than cast: these values go straight to CDP, and
 * CDP's own error for a bad enum is a round trip per event and a dead socket in
 * the worst case. An unrecognised event is simply not forwarded.
 * @param value - the `e` member of an `in` message.
 * @returns the validated event, or undefined when it is not one this gateway speaks.
 */
export function parseInputEvent(value: unknown): LiveInputEvent | undefined {
  const record = asRecord(value)
  if (record === undefined) return undefined
  const x = readNumber(record, 'x')
  const y = readNumber(record, 'y')
  const type = readString(record, 'type')
  if (record['k'] === 'm') {
    if (type === undefined || !MOUSE_TYPES.includes(type as LiveMouseType)) return undefined
    // A pointer event with no coordinates is not a pointer event; `mouseWheel`
    // legitimately carries a delta and no button, but always an anchor point.
    if (x === undefined || y === undefined) return undefined
    const button = readString(record, 'button')
    return {
      k: 'm',
      type: type as LiveMouseType,
      x,
      y,
      ...(button !== undefined && MOUSE_BUTTONS.includes(button as LiveMouseButton) ? { button: button as LiveMouseButton } : {}),
      ...optional('buttons', readNumber(record, 'buttons')),
      ...optional('clickCount', readNumber(record, 'clickCount')),
      ...optional('deltaX', readNumber(record, 'deltaX')),
      ...optional('deltaY', readNumber(record, 'deltaY')),
      ...optional('modifiers', readNumber(record, 'modifiers')),
    }
  }
  if (record['k'] === 'k') {
    if (type === undefined || !KEY_TYPES.includes(type as LiveKeyType)) return undefined
    const key = readString(record, 'key')
    // `key` is mandatory even for `char`, where `text` carries the payload:
    // CDP matches a character event against the key's virtual code first, and an
    // event without it lands nowhere in the page.
    if (key === undefined) return undefined
    const code = readString(record, 'code')
    const text = readString(record, 'text')
    return {
      k: 'k',
      type: type as LiveKeyType,
      key,
      ...optional('code', code),
      ...optional('text', text),
      ...optional('windowsVirtualKeyCode', readNumber(record, 'windowsVirtualKeyCode')),
      ...optional('nativeVirtualKeyCode', readNumber(record, 'nativeVirtualKeyCode')),
      ...optional('modifiers', readNumber(record, 'modifiers')),
      // Filtered rather than passed through: these go straight to CDP, where an
      // unknown name is a rejected command - so one typo from a client would cost
      // a round trip on every keystroke rather than being dropped once.
      ...(Array.isArray(record['commands']) ? { commands: record['commands'].filter((c): c is EditingCommand => typeof c === 'string' && EDITING_COMMANDS.includes(c as EditingCommand)) } : {}),
    }
  }
  if (record['k'] === 'i') {
    const action = readString(record, 'a')
    // The action is the whole message: an unrecognised one is not forwarded,
    // because guessing between "commit" and "cancel" loses or duplicates the
    // user's characters, which is worse than dropping the event.
    if (action === undefined || !COMPOSITION_ACTIONS.includes(action as CompositionAction)) return undefined
    const text = readString(record, 'text')
    // A commit with no text is a user who chose nothing, which the driver
    // handles by ending the composition without inserting anything; it is NOT a
    // malformed message, so it survives validation.
    if (action === 'update' && text === undefined) return undefined
    return {
      k: 'i',
      a: action as CompositionAction,
      ...optional('text', text),
      ...optional('selStart', readNumber(record, 'selStart')),
      ...optional('selEnd', readNumber(record, 'selEnd')),
    }
  }
  return undefined
}

/**
 * Apply one composition step to the page, and press Enter if the client asked.
 *
 * The composition is driven through the driver's own measured sequence rather
 * than anything invented here: `Input.imeSetComposition` while composing, and
 * on `end` an empty composition followed by `Input.insertText`. That pair was
 * the one verified against a page recording its composition and input events.
 *
 * The Enter is separate on purpose and lands AFTER the text, because the two are
 * different intentions: a search box the user wants to keep editing gets the
 * text only, and a chat box gets the text and the submit key. A page that binds
 * Enter on keydown sees the caret already holding the text.
 * @param driver - the driver the page is driven through.
 * @param message - the validated composition step.
 * @returns void; failures are swallowed, as with every other input event.
 */
export async function applyCompositionMessage(driver: LiveInputDriver, message: LiveCompositionMessage): Promise<void> {
  if (typeof driver.setComposition !== 'function') return
  const { update, enter } = message
  try {
    await driver.setComposition({
      action: update.phase === 'end' ? 'commit' : 'update',
      text: update.data,
      ...(update.selectionStart === undefined ? {} : { selectionStart: update.selectionStart }),
      ...(update.selectionEnd === undefined ? {} : { selectionEnd: update.selectionEnd }),
    })
    if (update.phase !== 'end' || enter !== true) return
    await driver.dispatchKey({ type: 'keyDown', key: 'Enter', code: 'Enter' })
    await driver.dispatchKey({ type: 'keyUp', key: 'Enter', code: 'Enter' })
  } catch {
    // Intentionally ignored, as with every other input event: a dead session
    // must cost one lost keystroke, not the gateway.
  }
}

/** Spread-guard for an optional field: absent stays absent, never `undefined`. */
function optional<K extends string, V>(key: K, value: V | undefined): Record<K, V> | Record<string, never> {
  return value === undefined ? {} : { [key]: value } as Record<K, V>
}

/**
 * Parse one text frame from the client.
 *
 * Returns a reason rather than throwing, because the caller's contract is that
 * a malformed frame is ignored and the socket stays open: a client that sends
 * one bad message has a bug, not a reason to lose its live view mid-edit.
 * @param raw - the frame's text.
 * @returns the parsed message, or why it could not be used.
 */
export function parseClientMessage(raw: string): LiveParseResult {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { ok: false, error: 'that frame is not JSON' }
  }
  const record = asRecord(parsed)
  if (record === undefined) return { ok: false, error: 'a client message must be a JSON object' }
  const t = readString(record, 't')
  if (t === 'ping') return { ok: true, message: { t: 'ping' } }
  if (t === 'hello') {
    const metrics = clampMetrics(record)
    if (metrics === undefined) return { ok: false, error: 'hello needs finite w, h and dpr' }
    return { ok: true, message: { t: 'hello', ...metrics } }
  }
  if (t === 'in') {
    const event = parseInputEvent(record['e'])
    if (event === undefined) return { ok: false, error: 'that input event is not one this gateway speaks' }
    return { ok: true, message: { t: 'in', e: event } }
  }
  if (t === 'ime') {
    const message = parseCompositionMessage(record)
    if (message === undefined) return { ok: false, error: 'that composition step is not one this gateway speaks' }
    return { ok: true, message }
  }
  return { ok: false, error: 'unknown message type' }
}

/**
 * Validate one composition step from the client.
 *
 * `data` is mandatory on every phase including `end`, because an empty commit is
 * a message with nothing to do — not a message meaning "commit nothing", which
 * would leave the page composing forever.
 * @param record - the whole message record.
 * @returns the validated message, or undefined when it is not one this gateway speaks.
 */
export function parseCompositionMessage(record: Record<string, unknown>): LiveCompositionMessage | undefined {
  const update = asRecord(record['update'])
  if (update === undefined) return undefined
  const phase = readString(update, 'phase')
  const data = readString(update, 'data')
  if (phase === undefined || data === undefined) return undefined
  if (phase !== 'start' && phase !== 'update' && phase !== 'end') return undefined
  return {
    t: 'ime',
    update: {
      phase,
      data,
      ...optional('selectionStart', readNumber(update, 'selectionStart')),
      ...optional('selectionEnd', readNumber(update, 'selectionEnd')),
    },
    ...optional('enter', readBoolean(record, 'enter')),
  }
}

/**
 * Replay one validated input event into the page.
 *
 * `tabId` is deliberately omitted so the event lands on whichever tab is
 * selected - the panel mirrors the user's current view, so "the tab in front of
 * me" is always the right target and the panel never has to track tab ids.
 *
 * Failures are swallowed. A dead CDP session (the tab was closed, Chrome
 * crashed, the browser is still launching) must cost one lost click, not the
 * gateway and every other viewer with it.
 * @param driver - the driver that issues the CDP input event.
 * @param event - the validated event.
 * @returns a promise that always resolves, even when the driver rejects.
 */
/**
 * Replay one validated input event into the page.
 *
 * `tabId` is deliberately omitted so the event lands on whichever tab is
 * selected - the panel mirrors the user's current view, so "the tab in front of
 * me" is always the right target and the panel never has to track tab ids.
 *
 * Failures are swallowed. A dead CDP session (the tab was closed, Chrome
 * crashed, the browser is still launching) must cost one lost click, not the
 * gateway and every other viewer with it. The same is true of the cursor
 * answer: a panel that cannot learn the page's cursor keeps the one it has.
 * @param driver - the driver that issues the CDP input event.
 * @param event - the validated event.
 * @returns the page's cursor under the pointer, when this event produced one;
 * undefined for every other event, and for a move that was throttled.
 */
export async function dispatchInputEvent(driver: LiveInputDriver, event: LiveInputEvent): Promise<string | undefined> {
  try {
    if (event.k === 'm') {
      const { k: _kind, ...params } = event
      return await driver.dispatchMouse(params)
    }
    if (event.k === 'i') {
      // A driver without composition support drops the event, exactly as it
      // behaved before this message kind existed; it is not an error the client
      // can act on, and refusing it would turn an old Host into a dead keyboard.
      if (typeof driver.setComposition !== 'function') return undefined
      await driver.setComposition({
        action: event.a,
        ...(event.text === undefined ? {} : { text: event.text }),
        ...(event.selStart === undefined ? {} : { selectionStart: event.selStart }),
        ...(event.selEnd === undefined ? {} : { selectionEnd: event.selEnd }),
      })
      return undefined
    }
    const { k: _kind, ...params } = event
    await driver.dispatchKey(params)
    return undefined
  } catch {
    // Intentionally ignored; see the doc comment.
    return undefined
  }
}

// ---------------------------------------------------------------------------
// Gateway
// ---------------------------------------------------------------------------

/** Construction options for {@link createLiveGateway}. */
export interface LiveGatewayOptions {
  /** The browser driver input is dispatched to and metadata is read from. */
  driver: LiveInputDriver
  /** Override the upgrade path; the default is {@link LIVE_SOCKET_PATH}. */
  path?: string
  /** Override the metadata refresh interval, in milliseconds. */
  metaIntervalMs?: number
  /** Override the per-socket outbound queue ceiling, in bytes. */
  maxBufferedBytes?: number
  /** Override {@link IDLE_STOP_MS}: how long nobody may be watching before the source is stopped. */
  idleStopMs?: number
}

/** The constructed gateway. */
export interface LiveGateway {
  /** The upgrade route to hand to `ctx.webServer.registerUpgrade`. */
  readonly route: WebUpgradeRoute
  /**
   * The fetch transport, for `ctx.webServer.register`.
   *
   * Separate from {@link LiveGateway.route} because the Host registers upgrades
   * and ordinary routes through different calls, and because a shell whose page
   * origin is not http(s) cannot use the upgrade at all.
   */
  readonly httpRoutes: WebRoute[]
  /**
   * Install (or replace) the screencast source.
   *
   * Safe to call before any viewer connects and safe to call again later: the
   * bridge can attach a replacement, or `undefined` to detach, and the running
   * source follows the viewer's presence either way.
   */
  attach(source: ScreencastSource | undefined): void
  /**
   * Viewers attached across BOTH transports.
   *
   * A socket and an in-flight poll are counted the same way, because they hold
   * the same thing: an open request for a screencast that would otherwise not
   * be running.
   */
  readonly viewerCount: number
  /** Close everything and stop the source. Idempotent. */
  dispose(): void
}

/**
 * The source installed by {@link setLiveScreencastSource}.
 *
 * Held at module scope so the bridge can be attached after the gateway exists
 * (or before it exists), which is the whole point: `src/index.ts` mounts the
 * gateway while `browser/` is still being wired up, and neither half should have
 * to know which of them lands first.
 */
let pendingSource: ScreencastSource | undefined

/** The gateway currently mounted, if any, so a late `attach` reaches it. */
let activeGateway: LiveGateway | undefined

/**
 * Install the screencast source the live gateway should paint from.
 *
 * Called by the loader entry once `browser/screencast-bridge.ts` exists, and a
 * no-op before then. Keeping it a module-level hook rather than a constructor
 * argument is what lets the two halves be written and tested independently.
 * @param source - the bridge's source, or undefined to detach.
 */
export function setLiveScreencastSource(source: ScreencastSource | undefined): void {
  pendingSource = source
  activeGateway?.attach(source)
}

/**
 * Build the live-view WebSocket gateway.
 *
 * Nothing is listened on and no browser is touched here: the gateway is inert
 * until the Host registers {@link LiveGateway.route} and a viewer connects.
 * @param options - the driver plus optional transport tuning.
 * @returns the gateway.
 */
export function createLiveGateway(options: LiveGatewayOptions): LiveGateway {
  const { driver } = options
  const path = options.path ?? LIVE_SOCKET_PATH
  const metaIntervalMs = options.metaIntervalMs ?? META_INTERVAL_MS
  const maxBufferedBytes = options.maxBufferedBytes ?? MAX_BUFFERED_BYTES
  const idleStopMs = options.idleStopMs ?? IDLE_STOP_MS

  const wss = new WebSocketServer({
    noServer: true,
    // Frames are already JPEG. Compressing them burns Host CPU to save bytes
    // that the panel's connection has plenty of.
    perMessageDeflate: false,
    maxPayload: MAX_CLIENT_MESSAGE_BYTES,
  })

  /** WebSocket viewers. */
  const wsViewers = new Set<WebSocket>()

  /** How many complaints each socket has already been sent. */
  const errorCounters = new Map<WebSocket, number>()

  /**
   * Viewers across both transports.
   *
   * One counter, not two: a socket and an in-flight poll are the same thing to
   * the screencast, and a panel that has both open must not be able to make the
   * source stop under the other.
   */
  let holds = 0

  /**
   * Pending stop for a viewer that left by answering rather than departing.
   *
   * Cancelled by the next {@link acquire}, which is what turns steady-state
   * polling into one long-running source instead of one per frame.
   */
  let idleTimer: NodeJS.Timeout | undefined

  /**
   * The newest encoded frame, shared by both transports.
   *
   * One record, not one per transport: a panel that fell back from the socket to
   * polling must be able to carry its last id straight across and ask only for
   * what is newer.
   */
  let latest: LatestFrame | undefined

  /** Monotonic frame id, shared by both transports. */
  let nextFrameId = 1

  /** Holds degenerate frames so a band of background is never painted over the page. */
  const flatFrameGuard = createFlatFrameGuard()

  /** How many frames this session has held; the diagnostics line reports it. */
  let heldFrames = 0

  /**
   * The source of the most recent frame, so a change in it is announced once.
   *
   * A socket has no headers, and the source is host-wide rather than per-viewer
   * — every viewer is looking at the same page through the same source — so one
   * message broadcast on a change, plus one on attach, is the whole protocol.
   * Sending it per frame would be a JSON message beside every picture.
   */
  let broadcastSource: FrameSource = 'screencast'

  /**
   * The guard's view of the frame about to be broadcast.
   *
   * The byte count comes from `Buffer.byteLength(..., 'base64')`, which answers
   * the decoded length without materialising the buffer. That was checked
   * against `Buffer.from(...).length` on empty, padded and unpadded input before
   * being relied on, because the guard's whole decision is a ratio and a
   * systematically wrong numerator would be invisible.
   */
  function candidateFacts(frame: ScreencastFrame): FrameFacts {
    return {
      width: frame.width,
      height: frame.height,
      byteLength: Buffer.byteLength(frame.data, 'base64'),
      tabId: frame.tabId,
    }
  }

  /**
   * The guard's view of the last frame that was broadcast, if it can be compared.
   *
   * Undefined when the cached frame carries no geometry, which makes the guard
   * decline to answer rather than guess: a comparison needs both sizes, and a
   * wrong "degenerate" verdict would hold a frame that is the only picture the
   * client has.
   */
  function previousFrameFacts(): FrameFacts | undefined {
    if (latest?.frame === undefined) return undefined
    return {
      width: latest.frame.width,
      height: latest.frame.height,
      byteLength: latest.packet.length - FRAME_HEADER_BYTES,
      tabId: latest.tabId,
    }
  }

  /** Polls currently parked in {@link waitForFrame}. */
  const pollWaiters = new Set<PollWaiter>()

  /** The metrics in force, cleared with the emulation override. */
  let appliedMetrics: LiveMetrics | undefined

  /**
   * Each attached viewer's own viewport claim, newest wins.
   *
   * A viewport belongs to the page but it is *asked for* by a viewer, and every
   * viewer that asks has one while only one of them can be in force. Recording
   * the claim per viewer is what gives a departure somewhere to go: when the
   * viewer that happened to ask last leaves, the page returns to the size of the
   * one still watching, instead of being stranded at the size of a probe that has
   * already gone.
   */
  const viewportClaims = new Map<object, { metrics: LiveMetrics, seq: number }>()

  /** Monotonic claim order; the highest sequence is the claim in force. */
  let viewportClaimSeq = 0

  /**
   * The long-poll transport's current viewer session.
   *
   * A poll is stateless by construction — every request is a new one — so the
   * session is the run of requests that follow each other inside
   * {@link IDLE_STOP_MS}, which is the same continuity the idle rule already uses
   * to keep one screencast rather than one per frame. Held as an object identity
   * so the claim can be keyed by it without the transport having to send an id.
   */
  let pollSession: object | undefined

  /** Pending expiry of {@link pollSession}'s claim. */
  let pollClaimTimer: NodeJS.Timeout | undefined

  /**
   * The claim made through the explicit `POST /live/viewport` route.
   *
   * A caller of that route has named a size deliberately rather than reported
   * one, and it does not identify itself, so it gets a claim of its own. It is
   * released with the last viewer like every other claim: a size nobody is
   * watching must not outlive the watching.
   */
  const explicitClaim = {}

  /** Pending expiry of {@link explicitClaim} while no viewer is present. */
  let explicitClaimTimer: NodeJS.Timeout | undefined

  /** The installed source, or undefined until a bridge attaches one. */
  let source: ScreencastSource | undefined

  /** Whether {@link source} is currently started. */
  let sourceRunning = false

  /** Cancels the frame subscription held for the current start of {@link source}. */
  let unsubscribeFrames: (() => void) | undefined

  /** Cancels the tab-change subscription held alongside {@link unsubscribeFrames}. */
  let unsubscribeTabChange: (() => void) | undefined

  /** The metadata refresh timer, alive only while a viewer is attached. */
  let metaTimer: NodeJS.Timeout | undefined

  /** The last metadata broadcast, so an unchanged page is not re-announced. */
  let lastMeta: string | undefined

  /** The newest metadata, served to both transports without a second snapshot. */
  let lastMetaPayload: LiveMetaPayload | undefined

  /** When {@link lastMetaPayload} was read, so staleness is measurable. */
  let lastMetaAt = 0

  /**
   * Serialises input dispatch.
   *
   * Two `mouseMoved` events sent a millisecond apart must reach the page a
   * millisecond apart. Dispatching them concurrently would let a slow CDP reply
   * reorder them, and the page would see the pointer jump backwards.
   */
  let inputChain: Promise<void> = Promise.resolve()

  /** Set by {@link LiveGateway.dispose}; after it, nothing is admitted. */
  let disposed = false

  /**
   * Send a JSON text frame, ignoring a socket that is not open.
   *
   * A viewer that navigated away mid-broadcast is the normal case here, not an
   * error worth propagating into the frame fan-out.
   */
  function sendText(socket: WebSocket, payload: unknown): void {
    if (socket.readyState !== WebSocket.OPEN) return
    try {
      socket.send(JSON.stringify(payload))
    } catch {
      // The socket died between the readiness check and the write.
    }
  }

  /** Send one payload to every attached WebSocket viewer. */
  function broadcastText(payload: unknown): void {
    for (const socket of wsViewers) sendText(socket, payload)
  }

  /**
   * Whether a viewer is keeping up.
   *
   * A frame is worth sending only to a socket that has drained what it was
   * already given. The answer is the whole back-pressure policy, so it is a pure
   * predicate over the two numbers that decide it and is unit-tested directly.
   */
  function withinBackPressure(socket: WebSocket, cap: number): boolean {
    return socket.readyState === WebSocket.OPEN && socket.bufferedAmount <= cap
  }

  /** The viewport label the fetch transport reports beside a frame. */
  function viewportLabel(): string {
    return appliedMetrics === undefined ? '' : `${appliedMetrics.w}x${appliedMetrics.h}@${appliedMetrics.dpr}`
  }

  /**
   * The page's geometry as the socket carries it, beside the binary frame.
   *
   * Same numbers and same rule as the poll path's headers, in one message rather
   * than three: `contentWidth` is present only when the page overflows by more
   * than {@link CONTENT_OVERFLOW_REPORT_PX}, so a client is never asked to
   * re-plan the sidebar over a pixel of rounding.
   * @param facts - the measured geometry.
   * @returns the message to send.
   */
  function viewportMessage(facts: PageViewportFacts): Record<string, unknown> {
    const overflow = facts.contentWidth - facts.clientWidth
    return {
      t: 'viewport',
      layoutWidth: facts.layoutWidth,
      layoutHeight: facts.layoutHeight,
      ...(overflow > CONTENT_OVERFLOW_REPORT_PX ? { contentWidth: facts.contentWidth } : {}),
    }
  }

  /**
   * Take one painted frame: record it for the fetch transport, then fan it out.
   *
   * The id is assigned first and unconditionally, whether or not anyone is
   * watching, so a panel that reconnects can ask for "anything after the last id
   * I saw" and get the truth rather than a gap that depends on who happened to
   * be connected.
   */
  function broadcastFrame(frame: ScreencastFrame): void {
    // A degenerate frame is held, not broadcast — and holding it costs nothing,
    // because both transports are "the newest frame wins": a socket viewer is
    // sent nothing and its `<img>` keeps the picture it has, and a parked poll is
    // answered 204 and the panel keeps the frame it holds. So "keep showing the
    // last good frame" is the absence of a send, and the Host does not have to
    // re-transmit anything.
    //
    // Deliberately BEFORE the id is assigned: an id that does not advance is what
    // tells a polling client nothing new happened, and advancing it for a picture
    // nobody will see would claim a change that did not occur.
    if (flatFrameGuard.shouldDrop(candidateFacts(frame), previousFrameFacts())) {
      heldFrames += 1
      return
    }
    const id = nextFrameId++
    let packet: Buffer | undefined
    // Announced only once the frame is real: if the encode fails there is no
    // picture to describe, and a source message that arrives alone would tell a
    // client the picture it is holding came from somewhere it did not.
    let announceSource = false
    const source: FrameSource = frame.source ?? 'screencast'
    try {
      // Encoded once and shared: the packet is immutable, and decoding the
      // base64 per viewer would be the single most expensive thing here.
      packet = encodeFramePacket(frame)
      latest = {
        id,
        packet,
        tabId: frame.tabId,
        // The page's identity is deliberately NOT recorded here. It changes on a
        // history push with no repaint, so a copy frozen at encode time is
        // exactly the value that goes stale; the response reads it from the
        // metadata cache instead, which is refreshed on its own clock.
        viewport: viewportLabel(),
        // The page's own geometry IS frozen here, deliberately: it describes the
        // picture being sent, so it belongs to that picture and not to a later
        // poll. A frame arriving with no measurement simply omits the headers.
        frame: { width: frame.width, height: frame.height, ...(frame.viewport === undefined ? {} : { viewport: frame.viewport }) },
        // Which path made this picture, so a response can say whether the frame
        // the client holds came from the screencast or from the scroll fallback.
        ...(frame.source === undefined ? {} : { source: frame.source }),
      }
      announceSource = source !== broadcastSource
      broadcastSource = source
    } catch {
      // `encodeFramePacket` cannot throw (it clamps), but `onFrame` is called
      // from the bridge's own emit loop and a throw here would propagate into it
      // and stop the screencast for every viewer.
    }
    // Sockets first, then polls: a poll answers with the same buffer, so this
    // ordering is only about who learns first, never about what they learn.
    try {
      for (const socket of wsViewers) {
        if (packet === undefined) break
        if (!withinBackPressure(socket, maxBufferedBytes)) continue
        try {
          // Before the picture it describes, so a client that reads the message
          // and then the frame has one consistent answer rather than a frame
          // arriving first and being attributed to the previous source.
          if (announceSource) sendText(socket, frameSourceMessage(source))
          socket.send(packet)
          // The page's geometry as a small JSON message beside the picture, for
          // the same reason the poll path carries it in headers: a binary frame
          // has no headers, and a client still needs the layout viewport to map a
          // click and the content width to know the page wants more room.
          if (frame.viewport !== undefined) sendText(socket, viewportMessage(frame.viewport))
        } catch {
          // One dead viewer must not stop the others from seeing this frame.
        }
      }
    } catch {
      // Never let the fan-out throw into the bridge's emit loop.
    }
    for (const waiter of [...pollWaiters]) {
      waiter.settle(packet === undefined ? { outcome: 'timeout' } : { outcome: 'frame', frame: latest as LatestFrame })
    }
  }

  /** Derive the panel's load-state word from a snapshot. */
  function phaseOf(snapshot: LiveSnapshot | undefined): LiveMetaPayload['phase'] {
    if (snapshot === undefined || snapshot.attached !== true) return 'detached'
    return snapshot.loading ? 'loading' : 'ready'
  }

  /** Read the page's identity once, from the driver. */
  async function readMeta(): Promise<LiveMetaPayload> {
    const snapshot = await driver.snapshot().catch(() => undefined)
    return {
      t: 'meta',
      id: snapshot?.tab?.id ?? '',
      url: snapshot?.url ?? '',
      title: snapshot?.title ?? '',
      phase: phaseOf(snapshot),
    }
  }

  /**
   * Refresh page metadata for the panel's address bar and tab title.
   *
   * Driven by a timer rather than by frames, because the title changes on a
   * history push or a slow XHR with no repaint to piggyback on. Suppressed when
   * nothing changed, so a page sitting still costs one snapshot per interval and
   * no traffic at all.
   * @param force - broadcast even when the payload is identical to the last one.
   */
  async function refreshMeta(force = false): Promise<void> {
    if (disposed || holds === 0) return
    const payload = await readMeta()
    lastMetaPayload = payload
    lastMetaAt = Date.now()
    const serialized = JSON.stringify(payload)
    if (!force && serialized === lastMeta) return
    lastMeta = serialized
    broadcastText(payload)
  }

  /**
   * The newest metadata, reading it only when it has actually gone stale.
   *
   * The fetch transport needs the same identity the socket broadcasts, and must
   * not wait out the interval for it — but it must not add a CDP round trip per
   * poll either, so both ends read from one cache.
   */
  async function ensureMeta(): Promise<LiveMetaPayload> {
    if (lastMetaPayload !== undefined && Date.now() - lastMetaAt < metaIntervalMs) return lastMetaPayload
    lastMetaPayload = await readMeta()
    lastMetaAt = Date.now()
    return lastMetaPayload
  }

  /** Start the periodic metadata refresh. */
  function startMetaTimer(): void {
    if (metaTimer !== undefined || disposed) return
    metaTimer = setInterval(() => { void refreshMeta() }, metaIntervalMs)
    // The gateway must never by itself hold the Host process open.
    metaTimer.unref?.()
  }

  /** Stop the periodic metadata refresh. */
  function stopMetaTimer(): void {
    if (metaTimer === undefined) return
    clearInterval(metaTimer)
    metaTimer = undefined
  }

  /**
   * Start the screencast source, if one is installed and not already running.
   *
   * The frame subscription is taken HERE rather than once at `attach` time, and
   * that is not a stylistic choice: the source's own `stop()` is specified to
   * release everything it held, including its listeners, so a gateway that
   * subscribed once would go permanently deaf the first time the last viewer
   * closed the panel - the live view would come back as a blank panel that never
   * repainted. Subscribing per start is the contract, not a workaround.
   */
  function startSource(): void {
    if (source === undefined || sourceRunning || disposed) return
    sourceRunning = true
    const running = source
    unsubscribeFrames = running.onFrame(frame => { broadcastFrame(frame) })
    // The mirror moving to another page invalidates the picture, and this is the
    // only moment that fact exists. Without it the stale frame stays in `latest`
    // with a perfectly valid id, so a parked poll answers with a picture of the
    // page the user just left — and it looks like the tab switch did nothing.
    unsubscribeTabChange = running.onTabChange?.(() => { dropStaleFrame() })
    void running.start().catch(() => {
      // A source that cannot start (no tab yet, browser still launching) is the
      // cold-start case, not a fault. The subscription stays in place so the
      // first frames arrive as soon as the source does manage to paint.
    })
  }

  /**
   * Forget the cached picture because the page it showed is no longer mirrored.
   *
   * Deliberately NOT "clear it and hope": the frame id is reset to zero as well,
   * so a polling panel's watermark — which is a claim about a page that no longer
   * exists — cannot be used to ask for "anything newer", and the next poll
   * therefore asks from scratch and gets the new page's first frame. Keeping the
   * id would make the very request that should deliver the new picture skip it.
   *
   * Nothing is pushed here. The panel learns from the `meta` message that the
   * page changed, and the next frame — which arrives as soon as Chrome paints the
   * newly mirrored tab — is the first picture of it.
   */
  function dropStaleFrame(): void {
    latest = undefined
    // The streak goes with the frame: it describes frames of a page the client
    // has just left, and carrying it over would let the previous page's held
    // frames suppress the first real ones of the page now being shown.
    flatFrameGuard.reset()
    // The meta cache is invalidated with it so the next poll re-reads the page's
    // identity instead of serving the previous tab's title and url for up to a
    // whole meta interval.
    lastMetaPayload = undefined
    lastMetaAt = 0
    lastMeta = undefined
    void refreshMeta(true)
  }

  /** Release the frame subscription held for the current start. */
  function releaseFrames(): void {
    unsubscribeFrames?.()
    unsubscribeFrames = undefined
    unsubscribeTabChange?.()
    unsubscribeTabChange = undefined
    // A stopped source starts its next streak from nothing. The guard is about
    // one run of frames, and this ends the run.
    flatFrameGuard.reset()
  }

  /**
   * Hand the page its real viewport back.
   *
   * Both halves are cleared, not just the source's: the source knows the
   * viewport it should capture, and the driver owns the emulation override that
   * actually resized the page. Clearing only one of them leaves the user's
   * Chrome stuck at panel width.
   *
   * Every claim goes with it, and that is the point of clearing them here rather
   * than at each caller: this is the "nobody is watching any more" path, and a
   * size that outlives the watching is exactly the pollution this model exists to
   * prevent.
   */
  function releaseViewport(): void {
    if (pollClaimTimer !== undefined) {
      clearTimeout(pollClaimTimer)
      pollClaimTimer = undefined
    }
    if (explicitClaimTimer !== undefined) {
      clearTimeout(explicitClaimTimer)
      explicitClaimTimer = undefined
    }
    pollSession = undefined
    viewportClaims.clear()
    if (source !== undefined) void source.setViewport(undefined).catch(() => undefined)
    void driver.setDeviceMetrics(undefined).catch(() => undefined)
    appliedMetrics = undefined
  }

  /** Record one viewer's viewport claim; the newest claim is the one in force. */
  function claimViewport(key: object, metrics: LiveMetrics): void {
    viewportClaimSeq += 1
    viewportClaims.set(key, { metrics, seq: viewportClaimSeq })
  }

  /** The newest claim, or undefined when no viewer has asked for a size. */
  function newestClaim(): LiveMetrics | undefined {
    let newest: { metrics: LiveMetrics, seq: number } | undefined
    for (const claim of viewportClaims.values()) {
      if (newest === undefined || claim.seq > newest.seq) newest = claim
    }
    return newest?.metrics
  }

  /**
   * Hand the page back to whichever viewer still has a claim.
   *
   * This is the restore path a departure needs. Without it the page keeps the
   * size of whichever viewer asked last — including a viewer that has already
   * gone — and with a single one-off request that is forever: measured, a probe
   * at `900x1200` on a page with no source attached left `setDeviceMetrics` at
   * `900x1200` indefinitely, because the only release path was reached through
   * the source teardown and no source had ever started.
   */
  function restoreClaimedViewport(): void {
    const metrics = newestClaim()
    if (metrics === undefined) {
      releaseViewport()
      return
    }
    void applyViewport(metrics).catch(() => undefined)
  }

  /** Drop one viewer's claim; the page moves to the next-newest claim, or to none. */
  function dropClaim(key: object): void {
    if (!viewportClaims.delete(key)) return
    restoreClaimedViewport()
  }

  /** The claim key for the long-poll transport's current run of requests. */
  function pollClaimKey(): object {
    pollSession ??= {}
    return pollSession
  }

  /**
   * End the long-poll viewer's session, and with it its claim.
   *
   * A poll is stateless — every request is a new one — so its session is the run
   * of requests that follow each other inside {@link IDLE_STOP_MS}, the same
   * continuity the idle rule already uses to keep one screencast rather than one
   * per frame. Keying the claim on that session is what lets a probe's size be
   * given up on its own, without waiting for a socket or the source to go.
   */
  function endPollSession(): void {
    if (pollClaimTimer !== undefined) {
      clearTimeout(pollClaimTimer)
      pollClaimTimer = undefined
    }
    const session = pollSession
    pollSession = undefined
    if (session !== undefined) dropClaim(session)
  }

  /** Give the long-poll session {@link IDLE_STOP_MS} to be followed by another request. */
  function armPollClaimExpiry(): void {
    if (pollClaimTimer !== undefined) clearTimeout(pollClaimTimer)
    pollClaimTimer = setTimeout(() => { endPollSession() }, idleStopMs)
    pollClaimTimer.unref?.()
  }

  /**
   * Give an explicit resize {@link IDLE_STOP_MS} to be renewed by another one.
   *
   * The explicit route takes no identity and acquires no viewer, so it is the one
   * claim with no departure of its own. Without an expiry it was stranded in both
   * directions: measured, `POST /live/viewport {w:900,h:1200,dpr:1}` against an
   * attached source with zero viewers left `setDeviceMetrics` at 900x1200 for good
   * — no viewer would ever leave to release it — and with a viewer present it was
   * worse, because `claimViewport` stamps a new sequence number on every request
   * and `newestClaim` therefore returned the probe's size for as long as the panel
   * stayed. Measured: the panel watched at 750x658, a probe posted 900x1200, and
   * after four idle windows the page was still 900x1200 while `viewerCount` was 1.
   *
   * So the expiry is armed unconditionally, viewer or not. An explicit resize is a
   * request, not a lock: it holds the page for one idle window and is then dropped,
   * which replays the next-newest claim — the watching panel's own size — or
   * releases the override when no claim is left. A caller that wants the size to
   * last simply asks again inside that window.
   */
  function armExplicitClaimExpiry(): void {
    if (explicitClaimTimer !== undefined) {
      clearTimeout(explicitClaimTimer)
      explicitClaimTimer = undefined
    }
    explicitClaimTimer = setTimeout(() => {
      explicitClaimTimer = undefined
      dropClaim(explicitClaim)
    }, idleStopMs)
    explicitClaimTimer.unref?.()
  }

  /**
   * Stop the source and release the viewport once the last viewer has gone.
   *
   * The release is unconditional, and it has to be: the source is not always
   * running when the last viewer leaves. A viewer can attach, announce a size and
   * go before any source was ever installed, and an early return on `!sourceRunning`
   * skipped the release in exactly that case — leaving the user's Chrome at a size
   * nothing was watching and nothing would ever clear.
   */
  function stopSourceIfIdle(): void {
    stopMetaTimer()
    const running = sourceRunning ? source : undefined
    if (sourceRunning) {
      sourceRunning = false
      // Unsubscribed BEFORE `stop()`, because the source is allowed to clear its
      // own listeners and a frame delivered during that teardown would be encoded
      // and sent for a viewer that has already gone.
      releaseFrames()
    }
    if (running !== undefined) {
      try {
        running.stop()
      } catch {
        // A source that throws on stop is already broken; teardown continues.
      }
    }
    releaseViewport()
  }

  /**
   * Apply clamped panel metrics to the page, if they are not already in force.
   *
   * Re-sending a size the page is already at is skipped. The value of that is
   * real but small, and deliberately not overstated here: a redundant
   * `setDeviceMetricsOverride` costs one CDP round trip (measured at 0.26 ms),
   * and twenty consecutive ones on a static page produced no reflow, no new
   * frame and no resize event at all. So this is a cheap guard against needless
   * traffic — not a fix for anything the user could see.
   *
   * It is in particular NOT the fix for the sidebar's reported twitch, which is
   * the easy thing to conclude from this code sitting next to the live view. The
   * twitch was the stop decision below: tearing Chrome's screencast down and
   * starting it again re-applied the emulation override, and that restart fired
   * whenever the client's own request cadence crossed a grace period chosen on
   * this side of the wire — where the client cannot see it, and so cannot design
   * around it. {@link IDLE_STOP_MS} is that half, and it is the one that held up
   * under measurement.
   *
   * Both the driver and the source are told, because the emulation override is
   * what actually resizes the page and the source needs the same numbers to aim
   * its capture at; whichever one the bridge implements internally, the page
   * ends up the size the panel is.
   *
   * Skipping is invisible to the client by construction: `appliedMetrics` is what
   * `x-dsh-viewport` reports, so the header always names the size in force rather
   * than the one that was asked for.
   */
  async function applyViewport(metrics: LiveMetrics): Promise<void> {
    const inForce = appliedMetrics
    if (inForce !== undefined && inForce.w === metrics.w && inForce.h === metrics.h && inForce.dpr === metrics.dpr) return
    const viewport: ScreencastViewport = { width: metrics.w, height: metrics.h, deviceScaleFactor: metrics.dpr }
    await driver.setDeviceMetrics({ width: metrics.w, height: metrics.h, deviceScaleFactor: metrics.dpr }).catch(() => undefined)
    if (source !== undefined) await source.setViewport(viewport).catch(() => undefined)
    appliedMetrics = metrics
  }

  // -------------------------------------------------------------------------
  // Viewer accounting, shared by both transports
  // -------------------------------------------------------------------------

  /** Record one attached viewer, starting the source if this is the first. */
  function acquire(): void {
    if (idleTimer !== undefined) {
      // The panel re-requested before the idle window expired: it never left.
      clearTimeout(idleTimer)
      idleTimer = undefined
    }
    holds += 1
    if (holds !== 1) return
    // First viewer: the page only starts painting when somebody is looking.
    startSource()
    startMetaTimer()
  }

  /**
   * Drop one attached viewer.
   *
   * `departed` says whether this viewer is a fact or a guess. A closed socket or
   * an abandoned request has definitively gone, so the source is released at
   * once. A poll that simply answered has told us nothing — its successor is
   * already on its way — so the stop is deferred by {@link IDLE_STOP_MS} and
   * cancelled by the next {@link acquire}. Cadence therefore never enters the
   * decision, which is what stops the screencast restarting under a working
   * panel and making the page jump.
   * @param departed - true when the viewer is known to be gone, not merely idle.
   */
  function release(departed: boolean): void {
    holds = Math.max(0, holds - 1)
    if (holds > 0 || disposed) return
    if (departed) {
      stopSourceIfIdle()
      return
    }
    idleTimer = setTimeout(() => {
      idleTimer = undefined
      if (holds === 0) stopSourceIfIdle()
    }, idleStopMs)
    idleTimer.unref?.()
  }

  /**
   * Park until a frame newer than `since` arrives, `waitMs` passes, or the
   * client goes away.
   *
   * One waiter per in-flight request rather than a timer that pushes frames: the
   * panel decides how often it wants a picture, and an unanswered request is
   * exactly that decision expressed. It is also why the wait can be generous —
   * nothing is queued while nobody is asking.
   * @param since - the newest frame id the caller already holds, if any.
   * @param waitMs - the wait budget, already clamped.
   * @param res - the response, watched for a client that vanished.
   * @returns how the wait ended.
   */
  function waitForFrame(since: number | undefined, waitMs: number, res: ServerResponse): Promise<PollResult> {
    // The client can vanish between the request arriving and the waiter being
    // registered — an aborted fetch, a dropped connection. Waiting for a `close`
    // that has already fired would park this request for its whole budget and
    // hold the source open the whole time.
    if (res.destroyed || res.writableEnded) return Promise.resolve({ outcome: 'gone' })
    if (latest !== undefined && (since === undefined || latest.id > since)) {
      return Promise.resolve({ outcome: 'frame', frame: latest })
    }
    // A zero (or negative, after clamping) budget means "take whatever is on
    // hand". Parking with no timer would wait for a frame that may never come,
    // which is how a `?wait=0` panel would hang until its own timeout.
    if (waitMs <= 0) return Promise.resolve({ outcome: 'timeout' })
    return new Promise<PollResult>(resolve => {
      let done = false
      const waiter: PollWaiter = {
        settle(result) {
          if (done) return
          done = true
          pollWaiters.delete(waiter)
          cleanup()
          resolve(result)
        },
      }
      const timer = setTimeout(() => { waiter.settle({ outcome: 'timeout' }) }, waitMs)
      // `close` on the response is the one signal that means "the client is
      // not there any more". It also fires after a normal `end()`, so the
      // finished flag is what distinguishes a completed answer from an
      // abandoned one. The *request* object cannot be used for this: it emits
      // `close` as soon as a bodyless GET has been received.
      const onClose = (): void => {
        if (!res.writableFinished) waiter.settle({ outcome: 'gone' })
      }
      function cleanup(): void {
        clearTimeout(timer)
        res.off('close', onClose)
      }
      res.on('close', onClose)
      pollWaiters.add(waiter)
    })
  }

  /** Queue one input event behind the ones already in flight. */
  function enqueueInput(event: LiveInputEvent): Promise<string | undefined> {
    // Serialised, because input order is meaning: a click that arrives before
    // the keypress before it would be reordered into nonsense by the page. The
    // cursor answer is carried out of the chain by hand so the chain itself can
    // stay one uniform type.
    let cursor: string | undefined
    inputChain = inputChain
      .then(async () => { cursor = await dispatchInputEvent(driver, event) })
      .catch(() => undefined)
    return inputChain.then(() => cursor)
  }

  /** Queue one composition step behind the input events already in flight. */
  function enqueueComposition(message: LiveCompositionMessage): Promise<void> {
    inputChain = inputChain
      .then(() => applyCompositionMessage(driver, message))
      .catch(() => undefined)
    return inputChain
  }

  /**
   * Handle one client text frame.
   *
   * Every branch is total: an unusable message produces at most a complaint and
   * never an exception, so one bad frame cannot take down the socket, the
   * viewer count, or the Host.
   * @param socket - the viewer that sent it.
   * @param raw - the frame's text.
   */
  function handleClientText(socket: WebSocket, raw: string): void {
    const parsed = parseClientMessage(raw)
    if (!parsed.ok) {
      complain(socket, parsed.error)
      return
    }
    const message = parsed.message
    if (message.t === 'ping') {
      sendText(socket, { t: 'pong' })
      return
    }
    if (message.t === 'in') {
      void enqueueInput(message.e).then(cursor => {
        // Only when there is something new to say: a socket that answered every
        // move, including the throttled ones, would turn the input stream into a
        // reply stream for no gain.
        if (cursor === undefined) return
        sendText(socket, { t: 'cursor', cursor })
      })
      return
    }
    if (message.t === 'ime') {
      void enqueueComposition(message).then(() => {
        // Acked so the composer can stop waiting; it carries no detail, because
        // "did the page accept this" is a question only a read-back can answer.
        sendText(socket, { t: 'ime-ok' })
      })
      return
    }
    claimViewport(socket, message)
    void applyViewport(message)
      .catch(() => undefined)
      .then(() => {
        // Echoed after clamping, and only once the Host has applied it: the
        // panel needs to know the size the page is *actually* at, because a
        // rejected or clamped hello leaves the two out of step otherwise.
        sendText(socket, { t: 'hello-ok', w: message.w, h: message.h, dpr: message.dpr })
      })
  }

  /**
   * Answer a malformed frame, briefly.
   *
   * Capped per socket: a client in a bad loop would otherwise turn every one of
   * its frames into a reply and turn a client bug into a Host-side amplifier.
   */
  function complain(socket: WebSocket, error: string): void {
    const counted = errorCounters.get(socket) ?? 0
    if (counted >= MAX_ERROR_REPLIES_PER_SOCKET) return
    errorCounters.set(socket, counted + 1)
    sendText(socket, { t: 'error', error })
  }

  /** Admit one upgraded socket as a viewer. */
  function admit(socket: WebSocket): void {
    wsViewers.add(socket)
    socket.on('message', (data) => {
      if (socket.readyState !== WebSocket.OPEN) return
      handleClientText(socket, messageText(data))
    })
    // `error` fires for a socket that breaks without a close frame (a network
    // drop, a process kill). `ws` emits `close` afterwards, but the close path
    // is the one that releases resources, so it is the only one that matters.
    socket.on('error', () => undefined)
    socket.on('close', () => { releaseSocket(socket) })

    // A viewer that attaches mid-gesture needs the current source before the
    // first frame it receives, for the same reason it needs the page identity:
    // it has nothing to compare it against, and `screencast` would be a guess.
    sendText(socket, frameSourceMessage(broadcastSource))
    acquire()
    // A viewer that attaches mid-stream still needs to know what it is looking
    // at, and it has no frames yet, so meta is forced rather than deduplicated.
    void refreshMeta(true)
  }

  /** Drop one socket viewer. */
  function releaseSocket(socket: WebSocket): void {
    if (!wsViewers.delete(socket)) return
    errorCounters.delete(socket)
    // This viewer's own claim goes with it, and the page moves to whichever
    // claim is now newest — another viewer's size, or none at all. Without this
    // a probe that announced a size and closed left the page at it.
    dropClaim(socket)
    // A closed socket is a departure, never a request finishing.
    release(true)
  }

  // -------------------------------------------------------------------------
  // The fetch transport
  // -------------------------------------------------------------------------

  /** Apply the trust fence, answering 403 itself when a request is untrusted. */
  function guard(req: IncomingMessage, res: ServerResponse): boolean {
    if (isTrustedSidebrowserRequest(req)) return true
    writeJson(res, 403, { ok: false, code: 'forbidden', error: 'this request did not come from the local web UI' })
    return false
  }

  /** Write one JSON answer with the family's headers. */
  function writeJson(res: ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, JSON_HEADERS)
    res.end(JSON.stringify(body))
  }

  /** Read one finite numeric query parameter. */
  function queryNumber(req: IncomingMessage, key: string): number | undefined {
    const raw = req.url
    if (typeof raw !== 'string') return undefined
    const query = raw.indexOf('?')
    if (query < 0) return undefined
    const value = new URLSearchParams(raw.slice(query + 1)).get(key)
    if (value === null) return undefined
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : undefined
  }

  /**
   * Read and parse a bounded JSON body.
   *
   * A body past the cap is refused rather than drained: these are control
   * messages, and a multi-megabyte "click" is never legitimate.
   */
  async function readJsonBody(req: IncomingMessage): Promise<{ text: string } | { error: string }> {
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of req as AsyncIterable<Buffer>) {
      size += chunk.length
      if (size > BODY_LIMIT) {
        // Stop reading but let the socket drain; abandoning a half-read request
        // leaves the connection unusable.
        req.destroy()
        return { error: 'that request body is too large' }
      }
      chunks.push(chunk)
    }
    return { text: Buffer.concat(chunks).toString('utf8') }
  }

  /**
 * How much a page must overflow its layout viewport before it is reported as
 * wanting to be wider.
 *
 * A page is routinely a pixel or two wider than the space it is given — a
 * rounded corner, a `100vw` element beside a scrollbar — and that is not something
 * a client should rearrange the sidebar over. 24 CSS px is past the noise of any
 * real layout, and still small enough that a page which genuinely needs more room
 * says so immediately rather than after the user has scrolled sideways.
 */
const CONTENT_OVERFLOW_REPORT_PX = 24

/**
 * The identity headers carried beside a frame, on both 200 and 204.
 *
 * The page's own geometry rides along here because a frame's dimensions cannot
 * answer two questions a client asks of it. The frame is `innerWidth` × ratio —
   * it includes the scrollbar — so it is the wrong number to map a click with,
 * * which is what `x-dsh-layout-*` reports; and a page can be wider than it is
   * being shown without that being visible anywhere in the frame's size, which is
 * what `x-dsh-content-width` reports.
 *
 * `x-dsh-content-width` is sent only when the overflow exceeds
 * {@link CONTENT_OVERFLOW_REPORT_PX}: a sub-pixel overflow is not a report, and
 * sending one every frame would have the client re-planning the sidebar for
 * nothing. Nothing here widens anything — that decision is the client's, and a
 * Host that made it too would leave two authorities arguing.
 *
 * @param frame - the newest frame, for the id header; none right after a restart.
 * @param meta - the page's identity, which the panel still wants on an empty answer.
 * @param viewport - the emulated viewport string, for when a frame has none.
 * @returns the headers beside a frame answer.
 */
function frameHeaders(frame: LatestFrame | undefined, meta: LiveMetaPayload, viewport: string): OutgoingHttpHeaders {
  const facts = frame?.frame?.viewport
  return {
    'x-dsh-frame-id': String(frame?.id ?? 0),
    // Percent-encoded because a page title is arbitrary text and a newline in
    // a header value would truncate the response.
    'x-dsh-url': encodeURIComponent(meta.url),
    'x-dsh-title': encodeURIComponent(meta.title),
    // The frame's own viewport, because that is the size the picture was
    // actually captured at rather than the size in force when it was served.
    'x-dsh-viewport': frame?.viewport ?? viewport,
    // Which path produced the frame being served, and it is sent on the 204 as
    // well as the 200: the value describes the picture the client HOLDS, in the
    // same way `x-dsh-frame-id` does, so a client that reads it only from a 200
    // would see it disappear every time the page held still.
    'x-dsh-frame-source': frame?.source ?? 'screencast',
    // Absent until the first measurement lands; before that the emulated viewport
    // above is the best honest answer, and a guessed layout width would be worse
    // than none.
    ...(facts === undefined ? {} : {
      'x-dsh-layout-width': String(facts.layoutWidth),
      'x-dsh-layout-height': String(facts.layoutHeight),
      ...(facts.contentWidth - facts.clientWidth > CONTENT_OVERFLOW_REPORT_PX ? { 'x-dsh-content-width': String(facts.contentWidth) } : {}),
    }),
  }
}

  /**
   * `GET /live/frame` — one frame newer than `?since=`, or nothing.
   *
   * The panel keeps exactly one of these in flight, so an idle page costs one
   * parked request rather than a poll per frame: the answer arrives when there
   * is something to show, and a `204` after the budget is the only "nothing
   * changed" signal the transport needs.
   */
  async function handleFramePoll(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!guard(req, res)) return
    const since = queryNumber(req, 'since')
    const waitMs = Math.min(Math.max(queryNumber(req, 'wait') ?? DEFAULT_POLL_WAIT_MS, 0), MAX_POLL_WAIT_MS)
    // The answer is due by the time the client asked for, NOT one wait from
    // whenever the driver happens to finish. Chrome restarting is what makes this
    // matter: `setDeviceMetrics` blocks for as long as the restart takes, so a
    // poll that answered at apply-time-plus-wait blew past the client's own
    // abandon deadline. Measured here, with a 2.6 s restart: the answer landed at
    // 5.6 s against the client's 8 s, so it survived by under three seconds of
    // margin; with a 6 s restart it landed at 9.0 s, the client had already given
    // up, and the 1→10 s backoff that followed is the "blank for ten seconds,
    // then a frame appears" the user reported.
    const due = Date.now() + waitMs

    // A panel that reports its size on every poll gets the same treatment a socket
    // `hello` gets. Merging against the metrics already in force means a request
    // carrying only `dpr` (a zoom change) resizes nothing else by accident — but
    // with nothing in force yet, a partial request is refused rather than
    // completed from a zero base, which would clamp the real page to the
    // 200x200 floor of a panel that never asked to be resized at all.
    const base = appliedMetrics
    const requested = base === undefined
      ? clampMetrics({ w: queryNumber(req, 'w'), h: queryNumber(req, 'h'), dpr: queryNumber(req, 'dpr') })
      : clampMetrics({
        w: queryNumber(req, 'w') ?? base.w,
        h: queryNumber(req, 'h') ?? base.h,
        dpr: queryNumber(req, 'dpr') ?? base.dpr,
      })
    if (requested !== undefined) {
      // Recorded as this viewer's claim BEFORE the apply, so the page has
      // somewhere to return to if this viewer is the one that goes. The apply
      // itself is unchanged: the claim is a record of who asked for what, not a
      // second path to the driver.
      claimViewport(pollClaimKey(), requested)
      // Started, then bounded. The apply keeps running in the background if it
      // outlasts the budget, so the page still reaches the size the panel asked
      // for; what is given up is only the right to hold the answer hostage. Cut
      // off, `appliedMetrics` still names the size actually in force, so
      // `x-dsh-viewport` stays truthful and the next poll retries the apply.
      await Promise.race([
        applyViewport(requested).catch(() => undefined),
        settledAfter(VIEWPORT_APPLY_BUDGET_MS),
      ])
    }

    acquire()
    // One more request means the session continues; a session nothing follows
    // gives up its claim after the same window that ends an idle source, so a
    // probe's size dies with the probe rather than with the page.
    armPollClaimExpiry()
    let result: PollResult
    try {
      result = await waitForFrame(since, Math.max(0, due - Date.now()), res)
    } catch {
      // Unreachable in practice — `waitForFrame` settles rather than rejects —
      // but if it ever did, the answer still must not be an error status. On this
      // route a non-2xx does not mean "no new frame", it means "the transport is
      // broken", and the client's response to that is a multi-second backoff
      // instead of asking again in a few milliseconds.
      release(true)
      writeNoFrame(res, latest)
      return
    }
    if (result.outcome === 'gone') {
      // The client is not there to answer.
      //
      // Whether that is a departure or a timeout decides what happens next, and
      // during a restart it is definitely not a departure: the panel's own abandon
      // deadline (wait plus slack, 8s) is shorter than the restart the panel is
      // waiting for, so a dpr change makes the panel give up on the very request
      // that announced it. Treating that as "the user closed the sidebar" releases
      // the viewer, stops the source, and leaves the panel to wait out its whole
      // backoff ladder before anything re-arms it — a two-second restart measured
      // as ten seconds of blank panel.
      //
      // So the hold survives until the restart ends, and then falls to the
      // ordinary idle rule: still no worse than a panel that simply stopped
      // asking, but a panel whose successor request is a second away finds the
      // source warm and the new frame already painted.
      if (driver.isRestarting?.() === true) {
        let settled = false
        const ended = driver.onRestartChange?.((restarting) => {
          if (restarting || settled) return
          settled = true
          release(false)
        })
        // A driver that cannot say when the restart ended must not hold a viewer
        // for ever, so it falls back to the idle rule immediately.
        if (ended === undefined) release(false)
        return
      }
      release(true)
      return
    }
    const meta = await ensureMeta().catch(() => undefined)
    if (result.outcome === 'frame') {
      const frame = result.frame
      res.writeHead(200, {
        ...frameHeaders(frame, meta ?? EMPTY_META, viewportLabel()),
        'content-type': 'application/octet-stream',
        'content-length': String(frame.packet.length),
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
      })
      res.end(frame.packet)
    } else {
      writeNoFrame(res, latest, meta ?? EMPTY_META)
    }
    // The answer is out; the panel's successor is already on its way, so this is
    // the one release that must NOT be treated as a departure.
    release(false)
  }

  /**
   * Answer `204`: this request brought nothing new, and that is not a failure.
   *
   * 204 rather than 200-with-an-empty-body, because a poll that succeeded has to
   * be distinguishable from one that failed, and only the status line says so.
   * @param res - the response to answer.
   * @param frame - the newest frame, for the id header; none right after a restart.
   * @param meta - the page's identity, which the panel still wants on an empty answer.
   */
  function writeNoFrame(res: ServerResponse, frame: LatestFrame | undefined, meta: LiveMetaPayload = EMPTY_META): void {
    res.writeHead(204, {
      ...frameHeaders(frame, meta, viewportLabel()),
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
    })
    res.end()
  }

  /**
   * `POST /live/input` — one input event, the body the socket would carry.
   *
   * Parsed by the same functions the socket uses, so a panel cannot reach a
   * different validation by switching transports. Always `200`: a body this
   * route could not understand is a client bug, and a 4xx would send the panel
   * into transport-level retry for something retrying cannot fix.
   */
  async function handleInput(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!guard(req, res)) return
    if (req.method !== 'POST') {
      writeJson(res, 405, { ok: false, error: 'use POST' })
      return
    }
    const body = await readJsonBody(req).catch((error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }))
    if ('error' in body) {
      writeJson(res, 200, { ok: false, error: body.error })
      return
    }
    const parsed = parseClientMessage(body.text === '' ? '{}' : body.text)
    if (parsed.ok) {
      if (parsed.message.t !== 'in') {
        writeJson(res, 200, { ok: false, error: 'that route takes an input event, not another message' })
        return
      }
      const cursor = await enqueueInput(parsed.message.e)
      // The cursor rides back on the event that asked for it rather than on the
      // frame: it is a property of the pointer's position, so tying it to frames
      // would make the shape follow the frame rate — and on a still page that is
      // seconds per update.
      writeJson(res, 200, cursor === undefined ? { ok: true } : { ok: true, cursor })
      return
    }
    // A bare event object is the other obvious thing to POST here, and it goes
    // through the very same validator, so accepting it costs one branch and
    // cannot introduce a second parser.
    const bare = parseBareInput(body.text)
    if (bare !== undefined) {
      const cursor = await enqueueInput(bare)
      writeJson(res, 200, cursor === undefined ? { ok: true } : { ok: true, cursor })
      return
    }
    writeJson(res, 200, { ok: false, error: parsed.error })
  }

  /**
   * `POST /live/composition` — one input-method step.
   *
   * The seam the panel's composer looks for before it will send anything: a
   * client that finds no route here says so to the user rather than accepting
   * text that never reaches the page. Always `200`, like `/live/input`, because
   * a body this route cannot understand is a client bug and a 4xx would send
   * the composer into retries that cannot fix it.
   */
  async function handleComposition(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!guard(req, res)) return
    if (req.method !== 'POST') {
      writeJson(res, 405, { ok: false, error: 'use POST' })
      return
    }
    const body = await readJsonBody(req).catch((error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }))
    if ('error' in body) {
      writeJson(res, 200, { ok: false, error: body.error })
      return
    }
    const parsed = parseClientMessage(body.text === '' ? '{}' : body.text)
    if (!parsed.ok) {
      writeJson(res, 200, { ok: false, error: parsed.error })
      return
    }
    if (parsed.message.t !== 'ime') {
      writeJson(res, 200, { ok: false, error: 'that route takes a composition step, not another message' })
      return
    }
    await enqueueComposition(parsed.message)
    writeJson(res, 200, { ok: true })
  }

  /**
   * `POST /live/viewport` — an explicit resize.
   *
   * Dragging the sidebar produces a continuous stream of new sizes; without
   * this the page would only follow along at the next poll, which looks like
   * the sidebar dragging behind the user's cursor.
   */
  async function handleViewport(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!guard(req, res)) return
    if (req.method !== 'POST') {
      writeJson(res, 405, { ok: false, error: 'use POST' })
      return
    }
    const body = await readJsonBody(req).catch((error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }))
    if ('error' in body) {
      writeJson(res, 200, { ok: false, error: body.error })
      return
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(body.text === '' ? '{}' : body.text)
    } catch {
      writeJson(res, 200, { ok: false, error: 'that request body is not JSON' })
      return
    }
    const metrics = clampMetrics(parsed)
    if (metrics === undefined) {
      writeJson(res, 200, { ok: false, error: 'a viewport needs finite w, h and dpr' })
      return
    }
    // Named as a claim like every other size, so the page can be handed back to
    // the watchers when this caller is through with it. It is not attached to any
    // viewer — the route takes no identity — so it is the one claim with no
    // departure of its own, and it is released with the last real viewer.
    claimViewport(explicitClaim, metrics)
    armExplicitClaimExpiry()
    await applyViewport(metrics).catch(() => undefined)
    // The clamped size, not the one asked for: the page is now at this one, and
    // a panel that thinks otherwise will keep sending the rejected size.
    writeJson(res, 200, { ok: true, w: metrics.w, h: metrics.h, dpr: metrics.dpr })
  }

  /**
   * Refuse an upgrade that did not pass the trust fence.
   *
   * The socket is answered with a bare `401` and closed rather than upgraded, so
   * the request never reaches WebSocket negotiation: a drive-by page learns only
   * that the path exists, and - the part that matters - never receives a
   * remote-control channel into the user's logged-in browser.
   */
  function refuseUpgrade(socket: Duplex): void {
    try {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
    } catch {
      // The peer hung up mid-handshake; there is nothing left to answer.
      socket.destroy()
    }
  }

  const route: WebUpgradeRoute = {
    path,
    handler: (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      if (disposed) {
        socket.destroy()
        return
      }
      // Same fence as every HTTP route. A browser sends `Origin` on a WebSocket
      // handshake, so the real panel passes; a page on the internet cannot.
      if (!isTrustedSidebrowserRequest(req)) {
        refuseUpgrade(socket)
        return
      }
      wss.handleUpgrade(req, socket, head, client => { admit(client) })
    },
  }

  const httpRoutes: WebRoute[] = [
    { kind: 'exact', path: LIVE_FRAME_PATH, handler: (req, res) => { void handleFramePoll(req, res) } },
    { kind: 'exact', path: LIVE_INPUT_PATH, handler: (req, res) => { void handleInput(req, res) } },
    { kind: 'exact', path: LIVE_VIEWPORT_PATH, handler: (req, res) => { void handleViewport(req, res) } },
    { kind: 'exact', path: LIVE_COMPOSITION_PATH, handler: (req, res) => { void handleComposition(req, res) } },
  ]

  const gateway: LiveGateway = {
    route,
    httpRoutes,
    attach(next) {
      if (disposed) return
      if (next === source) return
      const wasRunning = sourceRunning
      // Detach the outgoing source first, whatever happens next: leaving its
      // frame listener attached to a closed source would keep encoding pictures
      // nobody is listening to.
      releaseFrames()
      if (wasRunning) {
        sourceRunning = false
        try {
          source?.stop()
        } catch {
          // Reported already; a replacement must still be installed.
        }
      }
      source = next
      if (next === undefined) {
        // Detaching a RUNNING source hands the page back here rather than leaving
        // it to the last viewer: nothing is streaming any more, so waiting would
        // mean the user's own Chrome sits at panel width with no screencast to
        // explain why — and if a poll viewer is still attached the viewer count
        // never reaches zero, so it would sit there indefinitely.
        //
        // Handed back to whoever still claims it, not wiped outright. Clearing
        // every claim here released an override a watching panel was still using:
        // measured, a panel watching at 750x658 had the source detached underneath
        // it and the driver was told `undefined` while `viewerCount` was still 1 —
        // the panel lost its layout until its next poll re-claimed. Releasing
        // everything is the right answer only when no claim holder is left.
        if (wasRunning) restoreClaimedViewport()
        return
      }
      // A source installed while a viewer is already attached has to come up
      // running, or the panel sits on a blank view until the user reloads it.
      if (!wasRunning && holds === 0) return
      startSource()
      // Hand the incoming source the size already in force. `applyViewport` skips
      // an unchanged size, so without this the replacement would never be told:
      // it starts knowing nothing, and on its own tab switch it would mirror the
      // next page at full desktop size. Told directly rather than through
      // `applyViewport`, because the driver's override is already correct and
      // re-sending it is exactly the churn the skip exists to avoid.
      const inForce = appliedMetrics
      if (inForce !== undefined) {
        void next.setViewport({ width: inForce.w, height: inForce.h, deviceScaleFactor: inForce.dpr }).catch(() => undefined)
      }
    },
    get viewerCount() {
      return holds
    },
    dispose() {
      if (disposed) return
      disposed = true
      stopMetaTimer()
      if (idleTimer !== undefined) {
        clearTimeout(idleTimer)
        idleTimer = undefined
      }
      // Parked polls are settled rather than left waiting: their promise holds a
      // reference to the source and the response, and the response is about to
      // be a socket nobody is on.
      for (const waiter of [...pollWaiters]) waiter.settle({ outcome: 'gone' })
      releaseFrames()
      for (const socket of wsViewers) {
        try {
          socket.close(GOING_AWAY_CLOSE_CODE, 'the side browser plugin was unloaded')
          // A client that never answers the close handshake must not pin its
          // socket (and this gateway) for the life of the process.
          const killer = setTimeout(() => { socket.terminate() }, CLOSE_GRACE_MS)
          killer.unref?.()
        } catch {
          // Already gone.
        }
      }
      wsViewers.clear()
      errorCounters.clear()
      holds = 0
      latest = undefined
      lastMeta = undefined
      lastMetaPayload = undefined
      appliedMetrics = undefined
      if (sourceRunning && source !== undefined) {
        sourceRunning = false
        try {
          source.stop()
        } catch {
          // Teardown continues regardless.
        }
      }
      releaseViewport()
      wss.close()
      if (activeGateway === gateway) activeGateway = undefined
    },
  }

  activeGateway = gateway
  if (pendingSource !== undefined) gateway.attach(pendingSource)
  return gateway
}

/**
 * The payload `ws` hands a `message` listener.
 *
 * Declared structurally rather than imported: `ws` models it inside the
 * `WebSocket` namespace, which is not re-exported as a top-level type in every
 * `@types/ws` release, and this shape has been stable across the versions the
 * plugin supports.
 */
type RawMessage = Buffer | ArrayBuffer | Buffer[]

/** Flatten whatever `ws` delivered into the frame's text. */
function messageText(data: RawMessage): string {
  if (typeof data === 'string') return data
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8')
  if (Buffer.isBuffer(data)) return data.toString('utf8')
  return Buffer.from(data).toString('utf8')
}

/**
 * Parse a bare input event body, for the fetch input route.
 *
 * A convenience over {@link parseInputEvent}, not a second validator: the route
 * accepts either the socket's `{ "t": "in", "e": … }` envelope or the event on
 * its own, and both end up in exactly the same checked value.
 * @param text - the request body.
 * @returns the validated event, or undefined when it is not one.
 */
function parseBareInput(text: string): LiveInputEvent | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }
  return parseInputEvent(parsed)
}