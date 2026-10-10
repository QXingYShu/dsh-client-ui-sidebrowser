/**
 * The panel's two ways of seeing the host page: the polled frame, and the live
 * socket.
 *
 * The panel cannot embed the host page — DeepSeek, Bing, Baidu and Youdao all
 * refuse to be framed cross-origin — so the panel shows a **live view** of the
 * Host's Chrome window instead.
 *
 * ## The polled frame (`useLiveFrame`)
 *
 * Two properties of `GET /frame` shape that hook:
 *
 * - **It is change detected.** The Host compares the encoded PNG bytes and, for
 *   an unchanged page, answers `changed: false` with **no payload**. So the
 *   hook must paint only on `changed: true` and otherwise keep the frame it
 *   already has. Repainting on every poll would decode the same megabyte of
 *   PNG twice a second for no visible difference.
 * - **It captures on demand.** Polling is a pull, so a closed sidebar costs the
 *   Host nothing. That is why this hook does not run when the tab is hidden,
 *   and why a visible tab is the only thing that pays for a frame.
 *
 * On top of that the hook enforces two disciplines any polling loop needs: one
 * request in flight at a time (a capture that takes longer than the interval
 * must skip its tick rather than queue), and no state commits after unmount.
 *
 * ## The live socket (`useLiveSocket`)
 *
 * A 2 Hz screenshot of an 800×600 page letterboxed into a narrow sidebar is
 * what the polled path can offer, and it is not a browser: it is a picture of
 * one. The live view carries CDP screencast frames at the rate Chrome produces
 * them and the user's pointer, wheel and key input back up, and the panel
 * announces its own pixel size so the Host can lay the page out at exactly
 * that size. The result is a 1:1 view with no letterboxing that the user can
 * also click.
 *
 * It runs over **two** transports, and nothing above this module knows which:
 *
 * - **A WebSocket**, when a `ws:`/`wss:` URL can be derived from the page. This
 *   is the Web GUI, and it is the original implementation, unchanged.
 * - **A long poll** over `GET /live/frame`, when one cannot. That is the DSH
 *   Desktop app: its pages are served from `dsh-app://app/`, no socket URL can
 *   be built from that origin, and an upgrade it did forward would arrive with
 *   an origin the Host's fence refuses. `fetch` is the one channel demonstrably
 *   working there — every other route in this plugin is already a fetch — so
 *   the live view uses it, and answers with the same binary frames.
 *
 * Either transport reporting a frame makes the panel show the interactive
 * view; only both failing falls back to the polled screenshot. Which one is in
 * use is on screen, because a view that is silently on the slow path is the
 * failure mode this rework exists to prevent.
 *
 * The two also hand over in one direction. A socket URL being derivable is no
 * evidence that a socket *can* be opened — a proxy that drops upgrades, or one
 * that answers the handshake itself, produces a URL that looks right and never
 * connects — so once the socket has spent its retries the view moves to the
 * long poll, which works against any Host that serves `/live/frame`. Never the
 * other way: the poll is the more compatible transport, so there is never a
 * reason to give up a working one for it.
 *
 * The polled path is deliberately **kept** and never gated on either
 * transport: a Host that does not mount `/live` at all must degrade to today's
 * behaviour rather than to a blank panel.
 *
 * ## The wire protocol
 *
 * Client → Host, as JSON text: `hello` (the viewport this surface wants,
 * `w`/`h`/`dpr`), `in` (one input event, `m` for pointer and wheel, `k` for
 * keys) and `ping`. Host → client: `hello-ok` once the viewport is applied,
 * `meta` when the page changes, and **binary** frames whose 9-byte header is
 * `[0x01][uint32 BE width][uint32 BE height]` followed by JPEG bytes. The frame
 * is binary and not a base64 `data:` URL because at 60 frames a second the
 * encode/decode round trip costs more than the rest of the pipeline put
 * together, and it inflates every frame by a third on the wire.
 *
 * @module
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  HostBrowserFrame,
  LiveFrameResponse,
  LiveFrameSource,
  SideBrowserApi,
  SideBrowserResult,
} from '../api.ts'

/** What the panel needs to render the live view. */
export interface FrameView {
  /** The newest frame, or undefined before the first one arrives. */
  frame: HostBrowserFrame | undefined
  /** Whether a poll is in flight right now. */
  polling: boolean
  /** The last failure, cleared by the next successful poll. */
  error: string | undefined
  /** Force a poll on the next tick instead of waiting out the interval. */
  refresh: () => void
}

/** Interval bounds, matching the settings field that drives them. */
export const MIN_POLL_MS = 1_000
export const MAX_POLL_MS = 10_000

/**
 * Clamp a configured interval into the band the Host's capture loop tolerates.
 * @param seconds - the configured interval in seconds.
 * @returns the interval in milliseconds, clamped.
 */
export function clampPollMs(seconds: number): number {
  const ms = Number.isFinite(seconds) ? seconds * 1_000 : 2_000
  return Math.min(MAX_POLL_MS, Math.max(MIN_POLL_MS, Math.round(ms)))
}

/**
 * Turn a base64 PNG payload into an `img` source.
 *
 * The Host deliberately sends bare base64 with no `data:` prefix, because the
 * prefix is constant and would inflate every frame over the wire.
 * @param frame - the frame to render.
 * @returns a `data:` URL.
 */
export function frameSrc(frame: HostBrowserFrame): string {
  return `data:image/png;base64,${frame.data}`
}

/**
 * Poll the Host for live frames and expose the newest one.
 *
 * Inert when `api` is undefined or the view is hidden, so a component can mount
 * before the Host routes exist, and a collapsed sidebar costs nothing.
 * @param api - the route client, or undefined.
 * @param pollMs - poll interval in milliseconds.
 * @param active - whether polling should run.
 * @returns the newest frame and the poll's state.
 */
export function useLiveFrame(
  api: SideBrowserApi | undefined,
  pollMs: number,
  active: boolean,
): FrameView {
  const [frame, setFrame] = useState<HostBrowserFrame | undefined>(undefined)
  const [polling, setPolling] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const inFlight = useRef(false)
  const frameIdRef = useRef(0)
  const aliveRef = useRef(true)
  // The live poll, handed out through a ref so `refresh` can trigger it without
  // the interval being torn down and rebuilt (which would drop the cadence the
  // user configured) and without `refresh` changing identity every render.
  const pollNowRef = useRef<() => void>(() => {})

  // A forced refresh is a one-shot immediate poll, not a cadence change.
  const refresh = useCallback(() => {
    pollNowRef.current()
  }, [])

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])

  useEffect(() => {
    if (api === undefined || !active) return
    let cancelled = false

    const poll = async (): Promise<void> => {
      if (inFlight.current) return
      inFlight.current = true
      setPolling(true)
      try {
        // Tell the Host which frame this client already holds. Without it a
        // client that mounts after the Host's first capture is told "unchanged"
        // about a frame it has never seen, and the panel stays blank until the
        // page changes for some other reason.
        const result = await api.frame(frameIdRef.current)
        if (cancelled || !aliveRef.current) return
        if (!result.ok) {
          setError(result.error)
          return
        }
        setError(undefined)
        if (result.value.changed) {
          // Only a genuinely new frame replaces what is on screen; the frame id
          // guards against a Host that re-sends a frame the client already has.
          if (result.value.frame.id !== frameIdRef.current) {
            frameIdRef.current = result.value.frame.id
            setFrame(result.value.frame)
          }
        }
        // `changed: false` carries no payload and nothing changed: keeping the
        // previous frame is the correct and only answer.
      } finally {
        inFlight.current = false
        if (!cancelled && aliveRef.current) setPolling(false)
      }
    }

    // Hand the immediate-poll entry point to `refresh`, and disarm it on cleanup
    // so a refresh that arrives after unmount cannot poll a torn-down view.
    pollNowRef.current = () => { void poll() }
    void poll()
    const handle = setInterval(() => { void poll() }, pollMs)
    return () => {
      cancelled = true
      clearInterval(handle)
      pollNowRef.current = () => {}
    }
  }, [api, pollMs, active])

  return { frame, polling, error, refresh }
}

/* --- The live socket ------------------------------------------------------- */

/**
 * The byte every binary frame opens with.
 *
 * A screencast frame is a raw byte stream, so the first byte has to say what
 * follows. A binary message that does not start with it is a protocol mistake
 * and is dropped rather than decoded into a broken image.
 */
export const LIVE_FRAME_MAGIC = 0x01

/** Magic byte plus two big-endian uint32 dimensions. */
export const LIVE_HEADER_BYTES = 9

/**
 * Smallest device pixel ratio the Host is asked to render at.
 *
 * One is the CSS-pixel size, which is what the panel's coordinate math assumes
 * when nothing else is known; below it Chrome would render sub-pixel text that
 * cannot be sharper than the panel anyway.
 */
export const MIN_LIVE_DPR = 1

/**
 * Largest device pixel ratio the Host is asked to render at.
 *
 * A sidebar is a few hundred CSS pixels wide; asking for 3× more pixels makes
 * every frame proportionally bigger to encode, send and decode, for sharpness
 * nobody can see at that size.
 */
export const MAX_LIVE_DPR = 2

/** A viewport change smaller than this is sub-pixel noise, not a resize. */
export const LIVE_RESIZE_EPSILON_PX = 2

/** How long a resize settles before it is announced to the Host. */
export const LIVE_RESIZE_DEBOUNCE_MS = 150

/** CDP modifier bits, in the order `Input.dispatchMouseEvent` documents them. */
export const MODIFIER_ALT = 1
/** @see {@link MODIFIER_ALT} */
export const MODIFIER_CONTROL = 2
/** @see {@link MODIFIER_ALT} */
export const MODIFIER_META = 4
/** @see {@link MODIFIER_ALT} */
export const MODIFIER_SHIFT = 8

/** `WebSocket.OPEN`, spelled out so no global has to exist to read it. */
const SOCKET_OPEN = 1

/** How long the client waits between pings, to keep intermediaries from closing an idle socket. */
const LIVE_PING_MS = 20_000

/** How many times a dropped socket is reopened before the panel gives up on it. */
const LIVE_RETRY_LIMIT = 5

/** Backoff before each reopen; the last entry repeats. */
const LIVE_RETRY_DELAYS_MS: readonly number[] = [1_000, 2_000, 4_000, 8_000, 10_000]

/**
 * How many times a panel on the long poll may hand back to the socket.
 *
 * Small on purpose. The retry exists to pick the socket back up after a Host
 * restart, which the first attempt catches. A Host whose upgrade route is blocked
 * by a proxy behaves identically from here and never recovers, so an unbounded
 * count would tear down a working poll on a loop to buy a transport that is not
 * coming. Two attempts distinguish the two cases and then stop.
 */
const SOCKET_RECOVERY_LIMIT = 2

/** What the panel says on mount and on every settled resize. */
export interface LiveHello {
  /** Message tag; `hello` is the only message that carries geometry. */
  t: 'hello'
  /**
   * Ask for the viewport to be announced **now**, without waiting out a parked
   * request.
   *
   * For a display-scale change, which alters the capture ratio without altering
   * the box, so nothing else would notice. The Host never sees this flag — on the
   * long poll the viewport travels in the request's own query string, and a
   * `wait` of 0 is the client's own decision, not a message it has to accept.
   */
  urgent?: boolean
  /** Viewport width in CSS pixels. */
  w: number
  /** Viewport height in CSS pixels. */
  h: number
  /** Device pixel ratio, clamped to {@link MIN_LIVE_DPR}..{@link MAX_LIVE_DPR}. */
  dpr: number
}

/** One pointer or wheel event, forwarded verbatim to CDP. */
export interface LiveMouseEvent {
  /** Event family tag; `m` is pointer/wheel. */
  k: 'm'
  /** CDP dispatch type. */
  type: 'mouseMoved' | 'mousePressed' | 'mouseReleased' | 'mouseWheel'
  /** X in the page's CSS viewport pixels. */
  x: number
  /** Y in the page's CSS viewport pixels. */
  y: number
  /** Button for press/release; `none` for moves and wheels. */
  button: 'none' | 'left' | 'middle' | 'right'
  /** Bitmask of the buttons currently held. */
  buttons: number
  /** Click count for a press or release; zero otherwise. */
  clickCount: number
  /** Horizontal wheel delta, in CSS pixels. */
  deltaX: number
  /** Vertical wheel delta, in CSS pixels. */
  deltaY: number
  /** Modifier bitmask. */
  modifiers: number
}

/** One key event, forwarded verbatim to CDP. */
export interface LiveKeyEvent {
  /** Event family tag; `k` is keys. */
  k: 'k'
  /** CDP dispatch type. */
  type: 'keyDown' | 'keyUp' | 'char'
  /** The `KeyboardEvent.key` value. */
  key: string
  /** The `KeyboardEvent.code` value. */
  code: string
  /** Text to insert; only ever set for a printable key press. */
  text: string
  /** Windows virtual key code. */
  windowsVirtualKeyCode: number
  /** Native virtual key code. */
  nativeVirtualKeyCode: number
  /** Modifier bitmask. */
  modifiers: number
}

/** Either input family the panel forwards. */
export type LiveInputEvent = LiveMouseEvent | LiveKeyEvent

/**
 * One step of an IME composition, as the client observes it.
 *
 * This is the *state*, not a wire message. An input method editor never uses
 * `keydown` for the text it is composing — the candidate process produces
 * composition events, and the only key press that appears in between means "I am
 * composing", not "a key was pressed". The Host expresses a step with
 * `Input.imeSetComposition`, which no `Input.*` mouse or key event can stand in
 * for; `phase: 'end'` is the commit, where the Host ends the composition and
 * inserts the chosen text.
 */
export interface CompositionUpdate {
  /** Which step this is. */
  phase: 'start' | 'update' | 'end'
  /** The text being composed; on `end`, the text that was committed. */
  data: string
  /** Where the caret sits inside `data`. */
  selectionStart: number
  /** Where the selection ends inside `data`. */
  selectionEnd: number
}

/**
 * Every message the panel sends on the live transport.
 *
 * `ime` carries a committed input-method composition. It is a message of its own
 * rather than an `in` event because composition is not a keystroke. The tag is
 * the client's; host-stream owns the final wire name, and renaming it is a
 * one-line change here.
 */
export type LiveClientMessage =
  | LiveHello
  | { t: 'in'; e: LiveInputEvent }
  | {
    t: 'ime'
    update: CompositionUpdate
    /**
     * Whether the page should also receive Enter.
     *
     * Sent rather than acted on here on purpose: the Host inserts the text and
     * only then sends Enter itself, because a page that submits on Enter's
     * keydown needs the characters already in the field.
     */
    enter: boolean
  }
  | { t: 'ping' }

/** One measured poll, as the client saw it, relative to a shared origin. */
export interface PollSample {
  /** Milliseconds from the client's origin to issuing this request. */
  issued: number
  /** Milliseconds to its answer, or undefined while it is still in flight. */
  answered?: number
  /** The `wait` this request asked for. */
  wait: number
  /** The viewport the request carried, if any. */
  width?: number
  /** How it ended: 200, 204, or `failed`. */
  status?: number | 'failed'
}

/** How the retry ladder is currently faring. */
export interface BackoffState {
  /** The rung in use; 1 is the first retry, 0 that no retry is pending. */
  step: number
  /** How many times the ladder has fired since this transport started. */
  count: number
  /** How long the current rung waits, in milliseconds. */
  waitMs: number
}
/** How far the socket got. `failed` means the panel falls back to polling. */
export type LiveSocketState = 'connecting' | 'live' | 'failed'

/**
 * Which wire is carrying the live view.
 *
 * Not a detail: the whole failure this rework exists to prevent was a panel
 * that looked broken for a reason nobody could name, so the transport in use is
 * reported on screen rather than left to be inferred from the behaviour.
 */
export type LiveTransport = 'ws' | 'poll'

/** The newest streamed frame, as something an `<img>` can paint directly. */
export interface LiveSocketFrame {
  /** Blob URL for the JPEG; revoked the moment it is replaced. */
  src: string
  /** Frame width in **device** pixels, as the Host captured it. */
  width: number
  /** Frame height in **device** pixels, as the Host captured it. */
  height: number
  /**
   * The layout viewport in CSS pixels, when the Host measured it: the page's CSS
   * box with the scrollbar **excluded**, which is what a click must be expressed
   * in. The frame cannot stand in for it — the frame is `innerWidth`, which
   * includes the scrollbar strip, and the difference is the ~16px along the
   * right edge where clicks land on nothing.
   */
  layoutWidth?: number
  /** Layout viewport height in CSS pixels, when the Host measured it. */
  layoutHeight?: number
  /**
   * How wide the page's content wants to be, in CSS pixels.
   *
   * Present **only** when the Host measured it as meaningfully wider than it laid
   * the page out. Its absence is a positive statement — this page fits and needs
   * no extra room — and not a missing measurement.
   */
  contentWidth?: number
  /** Frames received on this socket; a render key, not an id from the Host. */
  seq: number
}

/**
 * How long a frame waits for the geometry that explains it.
 *
 * On the long poll the frame and its measurements arrive together, so this never
 * runs. On the socket they are two messages, and a Host that sends only frames -
 * an older one, or one that never measured the page - would leave that frame
 * waiting for ever, which is not conservatism but a blank panel the user reads
 * as a broken plugin.
 *
 * So the wait is bounded, and once it has expired the frame is shown on the
 * geometry that *can* be inferred. Every later frame stops waiting as well: a
 * per-frame delay would be a permanent one, which is worse than the 15px at the
 * right edge that inference can cost.
 */
export const LIVE_GEOMETRY_TIMEOUT_MS = 250
/** What the Host measured alongside a frame, if anything. */
interface FrameGeometry {
  /** Layout viewport width in CSS pixels. */
  layoutWidth?: number
  /** Layout viewport height in CSS pixels. */
  layoutHeight?: number
  /** The CSS width the page's content wants, when it overflows. */
  contentWidth?: number
}

/**
 * Copy only the geometry the Host actually reported.
 *
 * An absent field is left absent rather than filled with zero, because absent
 * means something specific — "this page fits", or "not measured" — and a zero
 * would be a value the surface has to reason about.
 * @param geometry - whatever the Host sent.
 * @returns the fields worth carrying, and nothing else.
 */
function pickGeometry(geometry: FrameGeometry): FrameGeometry {
  const out: FrameGeometry = {}
  // Non-positive is dropped rather than carried. Zero is what a Host sends when it
  // looked and found nothing to report, so on this side it is the *absence* of
  // geometry — and a consumer that has to check for both is a consumer that will
  // eventually check for one of them.
  if (geometry.layoutWidth !== undefined && geometry.layoutWidth > 0) out.layoutWidth = geometry.layoutWidth
  if (geometry.layoutHeight !== undefined && geometry.layoutHeight > 0) out.layoutHeight = geometry.layoutHeight
  if (geometry.contentWidth !== undefined && geometry.contentWidth > 0) out.contentWidth = geometry.contentWidth
  return out
}

/** What the Host last said about the page behind the transport. */
export interface LivePageMeta {
  /** Current URL. */
  url: string
  /** Current title. */
  title: string
  /** Host-reported phase, for diagnostics only. */
  phase: string
  /**
   * The viewport the Host says it applied, when it reports one.
   *
   * Worth carrying rather than discarding: "the panel asked for 360 and the
   * Host laid the page out at 800" is the single most useful thing to know
   * about a view that looks wrong, and the two transports report it by
   * different means, so the field is what makes them comparable.
   */
  viewport: string
  /**
   * Which path produced the frames now arriving.
   *
   * Carried for the same reason {@link LivePageMeta.viewport} is: the two
   * transports learn it by different means - the poll transport reads it from a
   * response header, the socket from a message of its own - and without it a
   * fallback that silently never engaged looks exactly like one that did.
   */
  source: LiveFrameSource
}

/** What the panel renders and sends through. */
export interface LiveSocketView {
  /** Which wire is actually carrying this view. */
  transport: LiveTransport
  /** How far the socket got. */
  state: LiveSocketState
  /** Whether the transport can carry input right now. */
  connected: boolean
  /**
   * The page's own cursor under the pointer, verbatim, or empty when the Host
   * has not reported one.
   *
   * Sampled by the Host on real pointer movement and returned with that input's
   * result, so it costs a round trip already being made — and it stays right on
   * a page that has stopped changing, which sampling it onto frames would not.
   */
  cursor: string
  /** The newest frame, or undefined before the first one arrives. */
  frame: LiveSocketFrame | undefined
  /** The last `meta` the Host sent. */
  meta: LivePageMeta | undefined
  /** The last failure, cleared by the next good answer. */
  error: string | undefined
  /**
   * The client's own timeline: when each poll went out, when it came back, what
   * it asked for and how it ended.
   *
   * Read when diagnosing a panel that stays blank. With the Host's own accounting
   * exhausted, this is the only place a stall can be attributed — to a parked
   * request running its full budget, to the retry ladder, or to the 250ms
   * geometry fallback.
   */
  timeline: { timeline: readonly PollSample[]; backoff: BackoffState }
  /**
   * Send one message.
   * @param message - the client message to put on the wire.
   * @returns whether it was taken. False means no transport is running, and
   *   the caller should drop the event rather than queue it — a queued click
   *   would land somewhere the user is no longer looking.
   */
  send: (message: LiveClientMessage) => boolean
  /**
   * Re-announce the viewport, which is what makes the Host re-emit a frame.
   * A no-op until the panel has sent its first `hello`.
   */
  nudge: () => void
}

/**
 * Decode one binary frame's header and hand back the JPEG that follows it.
 *
 * Exported as a pure function because this is the one place a malformed frame
 * can turn into a painted garbage image, and that is worth a unit test rather
 * than a screenshot.
 * @param bytes - the whole binary message.
 * @returns the dimensions and the JPEG payload, or undefined when the message
 *   is not a frame this client understands.
 */
export function decodeLiveFrame(bytes: Uint8Array): { width: number; height: number; jpeg: Uint8Array } | undefined {
  if (bytes.byteLength < LIVE_HEADER_BYTES) return undefined
  if (bytes[0] !== LIVE_FRAME_MAGIC) return undefined
  // A view over the caller's buffer rather than a copy: `subarray` keeps the
  // Blob pointed at the same bytes the socket already allocated.
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const width = view.getUint32(1)
  const height = view.getUint32(5)
  if (width === 0 || height === 0) return undefined
  return { width, height, jpeg: bytes.subarray(LIVE_HEADER_BYTES) }
}

/**
 * Clamp a device pixel ratio into the band the live view is rendered in.
 * @param dpr - the ratio read from the environment.
 * @returns a finite ratio in {@link MIN_LIVE_DPR}..{@link MAX_LIVE_DPR}.
 */
export function clampLiveDpr(dpr: number): number {
  // Only NaN is special: it survives min/max untouched, so it has to be
  // replaced outright. An infinite ratio is a ratio, and clamping it to the
  // top of the band is what "clamp" means.
  if (Number.isNaN(dpr)) return MIN_LIVE_DPR
  return Math.min(MAX_LIVE_DPR, Math.max(MIN_LIVE_DPR, dpr))
}

/**
 * Build the `hello` message that tells the Host which viewport to lay out in.
 *
 * Rounding and clamping happen here rather than at the call site because this
 * message is the one that decides the geometry of everything else: a fractional
 * or zero viewport makes Chrome lay the page out at a size no frame can fill,
 * and an unrounded one makes every resize a resize.
 * @param width - measured width in CSS pixels.
 * @param height - measured height in CSS pixels.
 * @param dpr - the environment's device pixel ratio.
 * @returns the message to send.
 */
export function liveHello(width: number, height: number, dpr: number): LiveHello {
  return {
    t: 'hello',
    w: clampLiveSize(width),
    h: clampLiveSize(height),
    dpr: clampLiveDpr(dpr),
  }
}

/**
 * Round a measured extent to whole pixels and keep it non-zero.
 *
 * A 0×0 viewport is a real measurement in jsdom and during the first frame of
 * a panel that is still being laid out, and both would tell the Host to render
 * nothing at all.
 * @param value - the measured extent.
 * @returns at least one whole CSS pixel.
 */
function clampLiveSize(value: number): number {
  if (!Number.isFinite(value)) return 1
  return Math.max(1, Math.round(value))
}

/** Read an error or event reason as a sentence worth showing. */
function reasonText(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason)
}

/** Turn a JPEG payload into a URL an `<img>` can paint, with no base64 round trip. */
function jpegObjectUrl(bytes: Uint8Array): string | undefined {
  if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return undefined
  try {
    return URL.createObjectURL(new Blob([bytes], { type: 'image/jpeg' }))
  } catch {
    return undefined
  }
}

/** Read a binary socket message as bytes, or undefined when it is neither shape. */
function toBytes(data: unknown): Uint8Array | undefined {
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  return undefined
}

/* --- The long-polling transport ------------------------------------------- */

/**
 * How long one long-poll asks the Host to hold the request open.
 *
 * Matches the ceiling the Host clamps `wait` to. Asking for more would be
 * silently reduced there and would leave this deadline describing a hold that
 * never happens; asking for less would turn the transport back into the
 * periodic request it exists to replace. A hold this long costs an idle panel
 * a third of a parked request a second, against the half-a-second full capture
 * the polled path spends proving nothing changed.
 *
 * This is the Host's **park budget** and is deliberately not a latency knob.
 * It and {@link LIVE_POLL_MIN_INTERVAL_MS} are easy to confuse because both are
 * milliseconds and only one of them is felt: raising the hold to "feel faster"
 * would leave a page that changed nothing holding a request for three extra
 * seconds, while lowering it would turn the transport back into the periodic
 * request it exists to replace. How fast a frame actually reaches the panel is
 * set by how long the Host holds, not by this number.
 */
export const LIVE_POLL_WAIT_MS = 3_000

/**
 * Extra time a held request gets past that hold before it is cut off.
 *
 * Generous, because the only thing it is for is a Host that has stopped
 * answering at all: a live page must not hang on a connection that died
 * silently.
 */
const LIVE_POLL_SLACK_MS = 5_000

/**
 * How long a superseded frame is kept alive waiting for its replacement to decode.
 *
 * The normal release is the incoming image's `onLoad`, which lands within a frame or two.
 * This is the backstop for the cases where no load will ever come - a collapsed panel, a
 * decode failure, a transport that stops mid-swap - chosen well above any plausible decode
 * so the ordinary path always wins and only a genuine stall reaches it.
 */
const FRAME_HOLD_MS = 2_000

/**
 * The shortest gap between two coalesced input posts.
 *
 * One animation frame at 60Hz. Hover and scroll are the two events that arrive
 * faster than a person can act on them, and a bucket wide enough to average
 * several of them together is visible as the gesture stepping rather than
 * flowing. 16ms still collapses a 250Hz trackpad by roughly four to one, and
 * the collapsing is lossless — the deltas are summed, not dropped, so the page
 * scrolls exactly as far as the gesture asked.
 *
 * Press, release and key presses do not go through this at all; see
 * `LivePollLoop.input`.
 */
export const LIVE_INPUT_THROTTLE_MS = 16

/**
 * The shortest gap between two requests, whatever the previous one answered.
 *
 * The loop re-requests as soon as an answer arrives, which is what turns a held
 * request into a push. That is correct while the Host holds the request for the
 * `wait` it was asked for, and it is a CPU-burning spin if anything in between
 * ever answers sooner — a proxy replaying a cached response, a route shorted by
 * a middleware layer, or a later change that drops the hold by accident.
 *
 * This floor is the client's own and deliberately assumes nothing about the
 * Host: without it, "the Host always honours the hold" is an assumption about
 * another process, and the failure mode is a sidebar pinned at 100% CPU. With
 * it the worst case is a bounded poll, and the ordinary case — a hold of
 * hundreds or thousands of milliseconds — never notices this at all.
 *
 * It is a **floor, not a target**, and its value is chosen for that job alone: a
 * 16ms gap is roughly one frame at 60Hz, so even a pathological Host that
 * answers instantly is capped at about sixty requests a second rather than
 * thousands. Tightening it costs nothing in the steady state and buys nothing
 * either; it is here so that "the Host always honours the hold" is not a
 * belief this client has to hold on the Host's behalf.
 */
export const LIVE_POLL_MIN_INTERVAL_MS = 16

/** One long-poll round trip's parameters, as the loop hands them down. */
export interface LivePollParams {
  /** The newest frame id the loop holds; 0 before the first one. */
  since: number
  /** How long the Host should hold the request open waiting for a frame. */
  waitMs: number
  /** The viewport to apply with this request, when one has been announced. */
  viewport: LiveHello | undefined
  /** Aborted when the loop stops, so a held request cannot outlive it. */
  signal: AbortSignal
}

/**
 * Read the cursor out of an input result, if the Host sent one.
 *
 * Structural rather than typed, because the input route's result shape belongs
 * to the api client rather than to this module. Reading it this way means the
 * plumbing is already in place the moment that route surfaces the field, with
 * nothing here to change.
 * @param result - what the input call returned.
 * @returns the cursor, or undefined when the Host carried none.
 */
function readInputCursor(result: unknown): string | undefined {
  if (typeof result !== 'object' || result === null) return undefined
  const value = (result as { value?: unknown }).value
  if (typeof value !== 'object' || value === null) return undefined
  const cursor = (value as { cursor?: unknown }).cursor
  return typeof cursor === 'string' ? cursor : undefined
}

/** Everything a long-poll transport can report, always complete. */
export interface LivePollState {
  /** Whether a request is in flight right now. */
  connected: boolean
  /** Whether the Host has answered at all since the loop started. */
  live: boolean
  /** Whether the retries are spent and the transport has given up. */
  failed: boolean
  /**
   * The page's own cursor under the pointer, as the Host last reported it.
   *
   * Empty means the Host has not said, which leaves the stylesheet's own cursor
   * in charge. Deliberately not normalised here: the Host maps `auto` to
   * `default` once, and a second mapping on this side would only throw away
   * what the page asked for.
   */
  cursor: string
  /** The newest frame, or undefined before the first one arrives. */
  frame: LiveSocketFrame | undefined
  /** The last page identity the Host reported. */
  meta: LivePageMeta | undefined
  /** The last failure, cleared by the next good answer. */
  error: string | undefined
}

/** The three functions a long-poll transport needs from the outside. */
export interface LivePollDeps {
  /** One long-poll round trip to the Host. */
  frame: (params: LivePollParams) => Promise<SideBrowserResult<LiveFrameResponse>>
  /** Deliver one input event. */
  input: (event: LiveInputEvent) => Promise<SideBrowserResult<null>>
  /**
   * Deliver one committed IME composition.
   *
   * Optional because the Host's route for it may not exist yet, and a transport
   * that cannot compose must say so rather than swallow the text: the panel
   * checks the return and tells the user, instead of leaving them typing into a
   * strip that quietly goes nowhere.
   */
  composition?: (update: CompositionUpdate, enter: boolean) => Promise<unknown>
  /** Every observable change, as a complete state rather than a patch. */
  onState: (state: LivePollState) => void
}

/**
 * The long-polling live transport: one request at a time, forever.
 *
 * ## Why this exists at all
 *
 * The Desktop shell serves the GUI from `dsh-app://app/`, so no `ws:` URL can
 * be derived from it, and an upgrade request it did forward would arrive with
 * an origin the Host's own fence refuses. `fetch` is the one channel
 * demonstrably working in that shell — every other route in this plugin is
 * already a fetch — so the live view runs over `GET /live/frame` there and
 * over the socket everywhere else, with nothing above this class able to tell
 * the difference.
 *
 * ## The discipline that makes it a transport and not a poll storm
 *
 * Exactly one request may be in flight. A `204` is not an answer to wait on
 * but an invitation to ask again at once — that is what turns a held request
 * into a push, which is the entire reason this exists. Every request carries an
 * `AbortController`, so stopping the loop cannot leave a 15-second request
 * hanging against a Host that is already answering the next one.
 *
 * ## Why input is throttled here and not by the surface
 *
 * A pointer crossing the surface fires a move per frame, and a trackpad fires
 * wheel events faster than that. One POST each would spend more of the host on
 * HTTP than on pixels. But a press, a release and a keystroke are events a user
 * is *waiting* on, so those go out immediately no matter what the throttle is
 * doing, and only hover and scroll are coalesced. Wheel deltas are summed
 * rather than replaced: dropping a delta loses scroll distance, which is a
 * different bug from losing a hover.
 */
export class LivePollLoop {
  private readonly frame: LivePollDeps['frame']
  private readonly sendEvent: LivePollDeps['input']
  private readonly composition: LivePollDeps['composition']
  private readonly onState: LivePollDeps['onState']
  private state: LivePollState = {
    connected: false,
    live: false,
    failed: false,
    cursor: '',
    frame: undefined,
    meta: undefined,
    error: undefined,
  }
  private stopped = false
  private inFlight = false
  private attempts = 0
  // One timer for "whatever happens next": the retry backoff after a failure,
  // and the inter-request floor after a success. The two never overlap — a
  // failure schedules a retry and stops, a success schedules the floor — so
  // sharing the slot cannot make one cancel the other.
  private nextTimer: ReturnType<typeof setTimeout> | undefined
  private inputTimer: ReturnType<typeof setTimeout> | undefined
  private controller: AbortController | undefined
  private frameUrl: string | undefined
  /**
   * The picture that has just been replaced, kept alive until its successor decodes.
   *
   * Revoking it the moment it was superseded left the visible `<img>` pointing at a dead
   * URL for the rest of the render, so a repaint in that window drew nothing and the panel
   * showed its own background instead - the flicker. One frame's worth of blob, released
   * by the incoming image's `onLoad`.
   */
  private pendingUrl: string | undefined
  /**
   * Frees {@link pendingUrl} even when no image ever loads for the new frame.
   *
   * The `onLoad` path releases it in the normal case, but a panel that is collapsed, a
   * frame whose decode fails, or a transport that stops mid-swap would otherwise leave the
   * blob alive for the life of the page. One frame's worth is small; unbounded across a
   * long session is not, so a timer backstops it.
   */
  private pendingTimer: ReturnType<typeof setTimeout> | undefined
  private frameId = 0
  private frameSeq = 0
  private lastStartedAt = 0
  /** One origin for every timestamp, so the samples can be read against each other. */
  private readonly origin = Date.now()
  /** The last few polls, newest last. Bounded because this is a report, not a log. */
  private timeline: PollSample[] = []
  private backoffStep = 0
  private backoffCount = 0
  private viewport: LiveHello | undefined
  private pendingMove: LiveMouseEvent | undefined
  private pendingWheel: LiveMouseEvent | undefined

  /**
   * @param deps - the three functions the loop drives the Host through.
   */
  constructor(deps: LivePollDeps) {
    this.frame = deps.frame
    this.sendEvent = deps.input
    this.composition = deps.composition
    this.onState = deps.onState
  }

  /**
   * Begin polling.
   *
   * The first request is deferred by a microtask on purpose. The viewport is
   * announced by the surface, which is a child of this hook, so its effect has
   * not run yet at the moment this one does; polling before then would send
   * the first request without a viewport and leave the page laid out at the
   * headless default for a whole hold window before anything corrected it.
   */
  start(): void {
    this.stopped = false
    this.attempts = 0
    this.report({})
    queueMicrotask(() => { void this.poll() })
  }

  /**
   * Stop polling, cut any held request, and release the current frame.
   *
   * Safe to call more than once, and safe to call while a request is in
   * flight: the abort is what keeps a 15-second hold from outliving the view
   * that asked for it.
   */
  stop(): void {
    this.stopped = true
    if (this.nextTimer !== undefined) {
      clearTimeout(this.nextTimer)
      this.nextTimer = undefined
    }
    if (this.inputTimer !== undefined) {
      clearTimeout(this.inputTimer)
      this.inputTimer = undefined
    }
    this.controller?.abort()
    this.controller = undefined
    this.pendingMove = undefined
    this.pendingWheel = undefined
    this.releaseFrame()
  }

  /**
   * Record the viewport the next request should apply.
   *
   * Recorded rather than sent: the request that applies it is already in
   * flight, and the one after it is at most one hold window away.
   * @param hello - the surface's measured box.
   */
  setViewport(hello: LiveHello): void {
    this.viewport = hello
  }

  /**
   * Deliver one input event, immediately or coalesced.
   *
   * The caller does not choose: a press, a release and a key are what a user
   * waits on, and hover and scroll are what arrives in floods. Deciding it
   * here rather than at the call site is what keeps both transports behaving
   * the same way from the surface's point of view.
   * @param event - the event the surface captured.
   */
  input(event: LiveInputEvent): void {
    if (this.stopped) return
    if (event.k === 'k' || event.type === 'mousePressed' || event.type === 'mouseReleased') {
      void this.post(event)
      return
    }
    if (event.type === 'mouseWheel') {
      // Summed, not replaced: a dropped wheel delta is lost scroll.
      this.pendingWheel = this.pendingWheel === undefined
        ? event
        : {
          ...event,
          x: event.x,
          y: event.y,
          deltaX: this.pendingWheel.deltaX + event.deltaX,
          deltaY: this.pendingWheel.deltaY + event.deltaY,
        }
    } else {
      this.pendingMove = event
    }
    if (this.inputTimer !== undefined) return
    this.inputTimer = setTimeout(() => {
      this.inputTimer = undefined
      this.flushInput()
    }, LIVE_INPUT_THROTTLE_MS)
  }

  /**
   * Announce a viewport now, without waiting out a parked request.
   *
   * The parked request is left alone. It is the Host's park budget and cutting it
   * short risks making it release a viewer it was only holding, so this issues a
   * *second*, non-blocking request with `wait` of 0 instead: one extra round
   * trip, and the new ratio reaches the Host in about one frame instead of up to
   * the whole park.
   *
   * @param viewport - the geometry to announce.
   */
  announceNow(viewport: LiveHello): void {
    if (this.stopped) return
    this.viewport = { t: 'hello', w: viewport.w, h: viewport.h, dpr: viewport.dpr }
    // Deliberately concurrent with whatever is parked: this is a fire-and-forget
    // announcement, not a second stream.
    void this.poll(0)
  }

  /** The measured polls and the retry ladder, for the self-report. */
  timelineForReport(): { timeline: readonly PollSample[]; backoff: BackoffState } {
    return {
      timeline: this.timeline,
      backoff: {
        step: this.backoffStep,
        count: this.backoffCount,
        waitMs: this.backoffStep === 0
          ? 0
          : (LIVE_RETRY_DELAYS_MS[Math.min(this.backoffStep, LIVE_RETRY_DELAYS_MS.length) - 1] ?? 10_000),
      },
    }
  }

  /** Record one request going out, so its cost can be read off later. */
  private recordIssued(wait: number): PollSample {
    const sample: PollSample = { issued: Date.now() - this.origin, wait }
    if (this.viewport !== undefined) sample.width = this.viewport.w
    this.timeline.push(sample)
    if (this.timeline.length > 16) this.timeline.shift()
    return sample
  }

  private report(patch: Partial<LivePollState>): void {
    this.state = { ...this.state, ...patch }
    this.onState(this.state)
  }

  /** Revoke the current frame's object URL. */
  private releaseFrame(): void {
    if (this.frameUrl === undefined) return
    URL.revokeObjectURL(this.frameUrl)
    this.frameUrl = undefined
    this.releasePending()
  }

  /**
   * Release a superseded frame once its replacement is known to be on screen.
   *
   * The outgoing URL is NOT revoked at the moment it is superseded. Doing that was the
   * flicker: `accept` revoked the old blob and only then reported the new `src`, so between
   * the revoke and React's commit the `<img>` still pointed at a dead URL - and any repaint
   * inside that window drew nothing, letting the panel's own background through. Measured
   * on the user's own browser: every frame the Host served was good (40 of 40 carried
   * content) while the panel still flashed, which is only consistent with the picture being
   * lost in the panel rather than in the stream.
   *
   * Holding it costs one blob per frame until the next one decodes, which is the same order
   * as the frame already held. `releasePending` is called from the image's own `onLoad`, so
   * the old URL outlives its replacement's arrival and not a moment more.
   */
  private releasePending(): void {
    if (this.pendingTimer !== undefined) {
      clearTimeout(this.pendingTimer)
      this.pendingTimer = undefined
    }
    if (this.pendingUrl === undefined) return
    URL.revokeObjectURL(this.pendingUrl)
    this.pendingUrl = undefined
  }

  /**
   * Turn a delivered packet into the frame the surface paints.
   *
   * The geometry the Host reported — layout viewport and content width — is
   * applied here rather than on the frame, so a frame and the measurements taken
   * with it always arrive together and a click can never be mapped against a
   * layout the picture does not belong to.
   * @param data - the delivered packet.
   * @param geometry - whatever the Host measured alongside it.
   */
  private accept(data: Uint8Array, geometry: FrameGeometry = {}): void {
    const header = decodeLiveFrame(data)
    if (header === undefined) return
    const src = jpegObjectUrl(header.jpeg)
    if (src === undefined) return
    // The outgoing picture is kept, not revoked, until this one has decoded. See
    // `releasePending` for why: revoking it here leaves the visible `<img>` pointing at a
    // dead URL until React commits, and the gap is painted as the panel's background.
    if (this.frameUrl !== undefined) {
      this.releasePending()
      this.pendingUrl = this.frameUrl
      this.pendingTimer = setTimeout(() => { this.releasePending() }, FRAME_HOLD_MS)
      this.pendingTimer.unref?.()
    }
    this.frameUrl = src
    this.frameSeq += 1
    this.report({
      frame: {
        src,
        width: header.width,
        height: header.height,
        seq: this.frameSeq,
        ...pickGeometry(geometry),
      },
    })
  }

  /** Post whatever is coalesced right now. */
  private flushInput(): void {
    if (this.inputTimer !== undefined) {
      clearTimeout(this.inputTimer)
      this.inputTimer = undefined
    }
    const move = this.pendingMove
    const wheel = this.pendingWheel
    this.pendingMove = undefined
    this.pendingWheel = undefined
    if (move !== undefined) void this.post(move)
    if (wheel !== undefined) void this.post(wheel)
  }

  /** Deliver one event, keeping a refused input from taking the transport down. */
  private async post(event: LiveInputEvent): Promise<void> {
    try {
      const result = await this.sendEvent(event)
      // An input the Host would not take is this event's problem, not the
      // transport's: failing the whole view over one odd key would be a worse
      // outcome than the one lost keystroke.
      if (!result.ok) {
        this.report({ error: result.error })
        return
      }
      // The Host samples the page's own cursor on real pointer movement and
      // rides the answer back on this very call, so adopting it costs nothing
      // that was not already being spent. Used verbatim: no sampling here, no
      // prediction, and no second mapping of `auto`.
      const cursor = readInputCursor(result)
      if (cursor !== undefined && cursor !== this.state.cursor) {
        this.report({ cursor })
      }
    } catch (error) {
      if (!this.stopped) this.report({ error: reasonText(error) })
    }
  }

  /**
   * Wait out a failure and try again, up to the retry budget.
   *
   * A refusal to hand over from here: the long poll is the more compatible
   * transport and works against any Host that serves `/live/frame`, so this
   * route must keep looking for the socket for as long as the budget allows.
   *
   * A failure also **drops the watermark**. `since` is a claim that the client
   * has seen everything up to that id, and a failed request means it may have
   * missed something — a Host restarting Chrome, for one, is a window in which
   * frames are produced while nobody is asking. Keeping the old id would mean
   * the next request asks only for something newer than a frame from a world
   * that may no longer exist, and if the Host's numbering restarted with Chrome
   * there is no such frame and none will ever arrive: a panel that is blank for
   * ever, reporting nothing. Asking from zero costs exactly one extra frame and
   * cannot wedge.
   */
  /**
   * Deliver one committed composition.
   *
   * `enter` is passed straight through and never emulated here: the Host inserts
   * the text first and only then sends Enter itself, because the page submits on
   * Enter's keydown and needs the characters already in the field. A client that
   * sent its own Enter over the input channel could get the two the wrong way
   * round, and the symptom would be a submit with an empty box.
   *
   * Reports the refusal rather than dropping the text: the panel needs to be
   * able to tell the user their input went nowhere, because a typing strip that
   * accepts text and sends nothing is worse than no strip at all.
   * @param update - the composition step to deliver.
   * @param enter - whether the page should also receive Enter.
   * @returns whether the Host was asked to take it.
   */
  sendComposition(update: CompositionUpdate, enter: boolean): boolean {
    if (this.stopped) return false
    const deliver = this.composition
    if (deliver === undefined) {
      this.report({ error: 'this host cannot accept composed text' })
      return false
    }
    void deliver(update, enter).catch((error: unknown) => {
      if (!this.stopped) this.report({ error: reasonText(error) })
    })
    return true
  }

  private fail(message: string): void {
    this.report({ connected: false, error: message })
    this.frameId = 0
    // Counted before the budget check, so a ladder that runs to its end still
    // leaves a number in the report rather than looking like it never fired.
    this.backoffCount += 1
    if (this.attempts >= LIVE_RETRY_LIMIT) {
      this.report({ failed: true })
      return
    }
    this.attempts += 1
    this.backoffStep = this.attempts
    const delay = LIVE_RETRY_DELAYS_MS[Math.min(this.attempts, LIVE_RETRY_DELAYS_MS.length) - 1] ?? 10_000
    this.nextTimer = setTimeout(() => {
      this.nextTimer = undefined
      void this.poll()
    }, delay)
  }

  /**
   * Schedule the next request, respecting the floor between two of them.
   *
   * Measured from when the previous request was *issued*, not when it came
   * back, so an answer that is slower than the floor never delays anything and
   * an answer that is faster can never produce a tight loop.
   * @param delay - extra to wait beyond the floor, for a retry backoff.
   */
  private scheduleNext(delay = 0): void {
    if (this.stopped) return
    const wait = Math.max(0, LIVE_POLL_MIN_INTERVAL_MS - (Date.now() - this.lastStartedAt)) + delay
    if (wait === 0) {
      void this.poll()
      return
    }
    this.nextTimer = setTimeout(() => {
      this.nextTimer = undefined
      void this.poll()
    }, wait)
  }

  /** Run one round trip, then immediately run the next. */
  private async poll(wait = LIVE_POLL_WAIT_MS): Promise<void> {
    const concurrent = wait !== LIVE_POLL_WAIT_MS
    if (this.stopped || (this.inFlight && !concurrent)) return
    const sample = this.recordIssued(wait)
    if (!concurrent) this.inFlight = true
    this.lastStartedAt = Date.now()
    const controller = new AbortController()
    this.controller = controller
    const deadline = setTimeout(() => { controller.abort() }, wait + LIVE_POLL_SLACK_MS)
    let outcome: SideBrowserResult<LiveFrameResponse> | undefined
    try {
      outcome = await this.frame({
        since: this.frameId,
        waitMs: wait,
        viewport: this.viewport,
        signal: controller.signal,
      })
    } catch (error) {
      outcome = { ok: false, error: reasonText(error) }
    } finally {
      // Cleared before anything is reported, so the in-flight flag is already
      // down when the next pump checks it — the loop is a tail call here, and a
      // guard that still saw itself in flight would end it.
      clearTimeout(deadline)
      if (this.controller === controller) this.controller = undefined
      if (!concurrent) this.inFlight = false
    }
    sample.answered = Date.now() - this.origin
    if (this.stopped || outcome === undefined) return
    sample.status = outcome.ok ? (outcome.value.kind === 'frame' ? 200 : 204) : 'failed'
    if (!outcome.ok) {
      // A failure on the announcement is the parked request's business too, so
      // it is allowed to start the ladder rather than ignored.
      if (!concurrent) this.fail(outcome.error)
      return
    }
    const meta = outcome.value.meta
    // Whether this answer is *newer* than what is already held. An announcement
    // answers in milliseconds while the parked request is still counting, so
    // the parked one can arrive second with an older frame. Taking it would step
    // the watermark back — making the next poll re-ask for a frame already on
    // screen — and repaint older bytes over newer ones.
    // check covers the parked request, not the announcement: it is the parked
    // one that can be overtaken, and it is the one whose late answer arrives
    // second. A Host restarting its numbering still recovers, because it gets
    // there by failing and a failure zeroes the watermark.
    const fresh = meta.frameId <= 0 || this.frameId === 0 || meta.frameId > this.frameId
    if (fresh && meta.frameId > 0) this.frameId = meta.frameId
    this.report({ connected: true, live: true, error: undefined })
    // Adopt whatever the Host says, always. Holding an id the Host never
    // reported is the only way this could ask for a frame that cannot exist,
    // so the watermark is a mirror of the Host's own numbering and never a
    // number this module reasoned its way to.
    this.report({
      meta: { url: meta.url, title: meta.title, phase: '', viewport: meta.viewport, source: meta.source },
    })
    if (outcome.value.kind === 'frame' && fresh) this.accept(outcome.value.data, outcome.value)
    // An announcement is not a stream: its answer carries the viewport, and the
    // parked request is still counting. Chaining off it would defeat the point.
    if (concurrent) return
    this.attempts = 0
    this.backoffStep = 0
    // Each answer is an invitation to ask again, not a cadence to wait out —
    // bounded only by the floor, so an instant answer cannot become a spin.
    this.flushInput()
    this.scheduleNext()
  }
}

/**
 * Open the Host's live endpoint over whichever transport this shell supports.
 *
 * Two transports, one interface. A URL means the socket, whose behaviour is
 * unchanged; no URL means the long poll, which is the only thing the Desktop
 * shell's `dsh-app:` origin can actually reach. Neither the panel nor the
 * surface above it knows which one it has: both get the same `send`, the same
 * frame, and the same `meta`, and either one reporting a frame makes the panel
 * show the interactive view.
 *
 * Inert when the tab is hidden, and it retries a bounded number of times before
 * settling on `failed` — a bounded retry keeps a Host that never mounts `/live`
 * from retrying forever, while still surviving the ordinary case of a Host that
 * was not ready when the panel opened. A socket that spends its retries hands
 * over to the long poll rather than ending there.
 * @param api - the route client, or undefined before one exists.
 * @param url - the absolute ws/wss endpoint, or undefined to long-poll instead.
 * @param active - whether the transport should be running.
 * @returns the transport in use, its state, its newest frame, and its send controls.
 */
export function useLiveSocket(
  api: SideBrowserApi | undefined,
  url: string | undefined,
  active: boolean,
): LiveSocketView {
  const [state, setState] = useState<LiveSocketState>('connecting')
  const [connected, setConnected] = useState(false)
  const [cursor, setCursor] = useState('')
  const [timeline, setTimeline] = useState<{ timeline: readonly PollSample[]; backoff: BackoffState }>({ timeline: [], backoff: { step: 0, count: 0, waitMs: 0 } })
  const [frame, setFrame] = useState<LiveSocketFrame | undefined>(undefined)
  // The frame currently on screen, readable from the socket's message handlers
  // so a geometry that arrives late can be applied to it rather than waiting
  // for the page to redraw on its own.
  const shownFrameRef = useRef<LiveSocketFrame | undefined>(undefined)
  shownFrameRef.current = frame
  // The page identity WITHOUT the frame source, which is tracked separately
  // below and merged back in at the return: the two update on different clocks,
  // and a setter that had to name the source would be naming it from a stale
  // closure every time the page changed.
  const [meta, setMeta] = useState<Omit<LivePageMeta, 'source'> | undefined>(undefined)
  /**
   * Which path the Host says the frames now arriving came from.
   *
   * Its own state rather than a field on `meta` because the two update on
   * different clocks: `meta` is the page's identity and changes on a tab switch,
   * while this changes on a scroll gesture. Merged at the return so a reader sees
   * one object either way.
   */
  const [socketSource, setSocketSource] = useState<LiveFrameSource>('screencast')
  const [error, setError] = useState<string | undefined>(undefined)
  /**
   * Set when the socket has spent its retries and the panel has handed over to
   * the long poll.
   *
   * The handover itself is right: the poll needs only `/live/frame`, which any
   * Host serving this feature already has, and it needs no upgrade a network
   * might refuse. What was wrong is that it was permanent. The panel is long
   * lived — the sidebar can stay open for a whole session — and the reason the
   * socket failed is usually the Host restarting underneath it. Latching meant
   * that one restart left the panel on the slow transport for the rest of the
   * session, which is the reported "host 连不上": the Host was back within
   * seconds, the panel never tried again, and nothing on screen said so.
   *
   * So the flag is a state to leave rather than a verdict. It is cleared when the
   * poll reports a live view, and the socket effect then re-runs and reopens.
   * That gate is what keeps a Host with no WebSocket route at all from being
   * hammered: it is only cleared by evidence that the Host is answering, never by
   * a timer.
   */
  const [socketGivenUp, setSocketGivenUp] = useState(false)
  const socketUrl = socketGivenUp ? undefined : url
  /**
   * How many times the panel has left the poll to try the socket again.
   *
   * Bounded, because the two shapes of failure are indistinguishable from a
   * single attempt: a Host restarting underneath the panel comes back, and a Host
   * whose upgrade route a proxy blocks never does. Both look like "the socket
   * failed and the poll works". One is worth retrying indefinitely; the other
   * must not be, or a perfectly good poll would be torn down every 35 seconds to
   * fail at the socket again, and the user would lose their live view in a loop
   * to buy a transport that is not coming.
   *
   * So the panel tries twice. A restart is picked up by the first attempt, and a
   * blocked upgrade route costs the live view twice and then settles for good —
   * which is the behaviour that was already there, arrived at by evidence rather
   * than by a latch on the first failure.
   */
  const socketRecoveriesRef = useRef(0)

  const socketRef = useRef<WebSocket | null>(null)
  const frameUrlRef = useRef<string | undefined>(undefined)
  const seqRef = useRef(0)
  /**
   * The tab the picture on screen belongs to, as the Host last named it.
   *
   * The socket's `meta` message is the only thing that says which page the frames
   * are coming from, and the panel needs it for one decision: a picture of a page
   * the user has left must not stay on screen looking like the page they chose.
   * Reset with the effect that owns the socket, because a reconnect re-establishes
   * the session and the first `meta` after it is not a tab change.
   */
  const shownTabRef = useRef('')
  const helloRef = useRef<LiveHello | undefined>(undefined)
  // Whichever transport is running owns the wire; both are reached through this
  // one indirection so the surface's `send` cannot tell them apart, and so a
  // teardown can only clear the forward it installed.
  const forwardRef = useRef<((message: LiveClientMessage) => boolean) | undefined>(undefined)

  const send = useCallback((message: LiveClientMessage): boolean => {
    // Remember the geometry as it was last announced, so `nudge` can repeat the
    // handshake the Host already agreed to without the surface keeping its own
    // copy of the message.
    if (message.t === 'hello') helloRef.current = message
    const forward = forwardRef.current
    return forward === undefined ? false : forward(message)
  }, [])

  const nudge = useCallback(() => {
    if (helloRef.current !== undefined) send(helloRef.current)
  }, [send])

  // --- The WebSocket transport -----------------------------------------------

  const wsSend = useCallback((message: LiveClientMessage): boolean => {
    const socket = socketRef.current
    if (socket === null || socket.readyState !== SOCKET_OPEN) return false
    try {
      socket.send(JSON.stringify(message))
      return true
    } catch {
      return false
    }
  }, [])

  useEffect(() => {
    // No socket to use — either this shell never had one, or it spent its
    // retries. Leaving the ref alone lets the poll effect install its own.
    if (socketUrl === undefined) return
    forwardRef.current = wsSend
    if (typeof WebSocket === 'undefined') {
      setError('This runtime has no WebSocket')
      setSocketGivenUp(true)
      return
    }
    if (!active) {
      setState('failed')
      setConnected(false)
      setError(undefined)
      return
    }
    // Captured into a `const` so the hoisted `open` below keeps the narrowing
    // the early return above established.
    const endpoint = socketUrl
    let stopped = false
    let socket: WebSocket | null = null
    let retry: ReturnType<typeof setTimeout> | undefined
    let attempts = 0
    // A fresh connection re-establishes the session, so the first `meta` on it
    // must not read as "the user switched pages" and blank a perfectly good frame.
    shownTabRef.current = ''

    const releaseFrame = (): void => {
      if (frameUrlRef.current === undefined) return
      URL.revokeObjectURL(frameUrlRef.current)
      frameUrlRef.current = undefined
      releaseHeld()
    }

    // The picture that has just been replaced, kept alive until its successor decodes.
    //
    // Revoking it at the moment it is superseded is what made the panel flicker: the
    // `<img>` still pointed at the dead URL until React committed the new `src`, and a
    // repaint inside that window drew nothing - the panel's own background showing through.
    // Measured on the user's own browser: every frame the Host served was good (40 of 40
    // carried content) while the panel still flashed, which points at the panel rather than
    // at the stream.
    let heldUrl: string | undefined
    let heldTimer: ReturnType<typeof setTimeout> | undefined
    const releaseHeld = (): void => {
      if (heldTimer !== undefined) {
        clearTimeout(heldTimer)
        heldTimer = undefined
      }
      if (heldUrl === undefined) return
      URL.revokeObjectURL(heldUrl)
      heldUrl = undefined
    }
    const holdForDecode = (): void => {
      if (frameUrlRef.current === undefined) return
      releaseHeld()
      heldUrl = frameUrlRef.current
      // A backstop, so a frame that never loads cannot hold a blob for the whole session.
      heldTimer = setTimeout(() => { releaseHeld() }, FRAME_HOLD_MS)
      heldTimer.unref?.()
    }

    // The geometry that accompanies a frame on this transport. The long poll
    // receives it in headers with the frame; here it is a separate message that
    // may arrive either side of it, so a frame is held until the viewport that
    // explains it lands — a picture is never shown against a layout it does not
    // belong to.
    let pendingFrame: Uint8Array | null = null
    let viewportGeometry: FrameGeometry = {}
    // Whether the Host has answered *at all*, as distinct from whether it had
    // anything to say. A `viewport` message carrying zero is an answer - "no
    // usable geometry here" - and waiting on it would be waiting for something
    // that is never coming. Only silence is worth waiting for.
    let viewportAnswered = false
    let geometryTimer: ReturnType<typeof setTimeout> | undefined
    let geometryTimedOut = false

    const showFrame = (bytes: Uint8Array, geometry: FrameGeometry): void => {
      const header = decodeLiveFrame(bytes)
      if (header === undefined) return
      const src = jpegObjectUrl(header.jpeg)
      if (src === undefined) return
      // Same ordering as the poll transport: the outgoing picture is held, not revoked,
      // until this one decodes. Revoking first left the visible `<img>` pointing at a dead
      // URL for the rest of the render, and the gap painted as the panel's background.
      holdForDecode()
      frameUrlRef.current = src
      seqRef.current += 1
      setFrame({
        src,
        width: header.width,
        height: header.height,
        seq: seqRef.current,
        ...pickGeometry(geometry),
      })
      // A frame is proof the Host is streaming, even if its `hello-ok` never
      // arrived; the panel must not sit on the slow path over one lost message.
      setState('live')
      setError(undefined)
    }

    const deliver = (bytes: Uint8Array, geometry: FrameGeometry = {}): void => {
      if (stopped) return
      // Whatever geometry has arrived so far, merged with what this message
      // brought, because the two messages can arrive in either order.
      viewportGeometry = { ...viewportGeometry, ...pickGeometry(geometry) }
      // Nothing left to wait for: the Host sent its geometry, or it has already
      // been waited for once and every later frame skips the wait entirely.
      if (geometryTimedOut || viewportAnswered) {
        const data = pendingFrame ?? bytes
        pendingFrame = null
        if (geometryTimer !== undefined) { clearTimeout(geometryTimer); geometryTimer = undefined }
        showFrame(data, viewportGeometry)
        return
      }
      // First frame, no geometry: hold it, briefly. The hold is not a fallback
      // that costs the normal path anything — it only runs here.
      pendingFrame = bytes
      if (geometryTimer !== undefined) clearTimeout(geometryTimer)
      geometryTimer = setTimeout(() => {
        geometryTimer = undefined
        // Expired. Show the frame on what can be inferred, and stop waiting for
        // geometry for the rest of this session's connection: a wait that
        // repeats on every frame is not a wait, it is latency.
        geometryTimedOut = true
        const data = pendingFrame
        pendingFrame = null
        if (data !== null) showFrame(data, viewportGeometry)
      }, LIVE_GEOMETRY_TIMEOUT_MS)
    }

    /** Whether the Host has said anything about the page's own geometry. */
    const hasGeometry = (geometry: FrameGeometry): boolean =>
      geometry.layoutWidth !== undefined || geometry.layoutHeight !== undefined || geometry.contentWidth !== undefined

    /**
     * Restate the frame already on screen with geometry that arrived late.
     *
     * The sequence number does not move, so this is a correction and not a new
     * frame: the picture is not remounted, no frame is counted, and nothing is
     * decoded. Only the numbers a click is measured against change.
     */
    const reapplyGeometry = (): void => {
      const current = shownFrameRef.current
      if (current === undefined || !hasGeometry(viewportGeometry)) return
      setFrame({ ...current, ...pickGeometry(viewportGeometry) })
    }

    const readText = (raw: string): void => {
      let parsed: unknown
      try {
        parsed = JSON.parse(raw)
      } catch {
        return
      }
      if (typeof parsed !== 'object' || parsed === null) return
      const record = parsed as Record<string, unknown>
      if (record.t === 'hello-ok') {
        setState('live')
        setError(undefined)
        return
      }
      // The geometry that accompanies a frame on this transport, as the long poll
      // gets it in headers. Held rather than applied at once, because it arrives
      // as a separate message and must not be lost if it beats the frame.
      if (record.t === 'viewport') {
        // The Host has answered, whatever the answer says. A zero here is a
        // measurement that found nothing, not an absence — and treating it as an
        // absence would make every frame wait out the timeout for a message that
        // has already arrived.
        viewportAnswered = true
        viewportGeometry = {
          layoutWidth: typeof record.layoutWidth === 'number' ? record.layoutWidth : undefined,
          layoutHeight: typeof record.layoutHeight === 'number' ? record.layoutHeight : undefined,
          contentWidth: typeof record.contentWidth === 'number' ? record.contentWidth : undefined,
        }
        if (pendingFrame !== null) {
          const data = pendingFrame
          pendingFrame = null
          if (geometryTimer !== undefined) { clearTimeout(geometryTimer); geometryTimer = undefined }
          deliver(data, viewportGeometry)
          return
        }
        // Nothing waiting: this geometry arrived *after* the frame was shown, so
        // it must still take effect rather than waiting for the next one —
        // otherwise a Host that measures late leaves every click 15px out until
        // the page happens to redraw on its own. The sequence number is
        // unchanged, so the surface neither remounts the picture nor counts a
        // spurious frame.
        geometryTimedOut = false
        reapplyGeometry()
        return
      }
      if (record.t === 'frame-source') {
        // Announced by the Host when the path changes and once on attach, so the
        // value describes the pictures being sent rather than any one of them.
        setSocketSource(record.source === 'capture' ? 'capture' : 'screencast')
        return
      }
      if (record.t === 'meta') {
        // The tab this metadata names, which is also the tab the frames belong to.
        //
        // `meta` is how the panel learns the mirror has moved to another page, and
        // it is the ONLY way it can learn that over the socket: the frames
        // themselves carry no tab identity, so a picture of the page the user just
        // left is indistinguishable from a picture of the page they chose. Without
        // this the panel kept showing the previous tab until the new one painted,
        // which on a slow page is long enough to look like the click did nothing.
        const tabId = typeof record.id === 'string' ? record.id : ''
        if (tabId !== '' && tabId !== shownTabRef.current) {
          shownTabRef.current = tabId
          // The old picture is dropped rather than kept as a placeholder: it is a
          // picture of a different page, and leaving it up invites the user to
          // click something that is not there. Nothing is shown until the new
          // page's first frame, which is the honest state.
          releaseFrame()
          setFrame(undefined)
          // A geometry measurement belongs to the page it was taken on, so the
          // stale one goes with the stale frame — otherwise the first click on the
          // new page is mapped against the old page's layout width.
          viewportGeometry = {}
          viewportAnswered = false
        }
        setMeta({
          url: typeof record.url === 'string' ? record.url : '',
          title: typeof record.title === 'string' ? record.title : '',
          phase: typeof record.phase === 'string' ? record.phase : '',
          // The socket's `meta` message carries no viewport; the Host states
          // the applied metrics separately, in `hello-ok`.
          viewport: '',
        })
      }
    }

    const retryLater = (reason: string): void => {
      if (stopped) return
      setConnected(false)
      setError(reason)
      if (attempts >= LIVE_RETRY_LIMIT) {
        // The retries are spent. Rather than dropping the panel back to a
        // screenshot of a page nobody can click, hand over to the long poll:
        // it needs only `/live/frame`, which any Host serving this feature
        // already has, and it needs no upgrade the network might refuse.
        setSocketGivenUp(true)
        return
      }
      attempts += 1
      const delay = LIVE_RETRY_DELAYS_MS[Math.min(attempts, LIVE_RETRY_DELAYS_MS.length) - 1] ?? 10_000
      retry = setTimeout(() => { open() }, delay)
    }

    function open(): void {
      if (stopped) return
      let created: WebSocket
      try {
        created = new WebSocket(endpoint)
      } catch (reason) {
        retryLater(`The live view socket could not be opened: ${reasonText(reason)}`)
        return
      }
      // Without this the browser hands frames over as Blobs, which costs an
      // asynchronous read on the hot path of every single frame.
      created.binaryType = 'arraybuffer'
      socket = created
      socketRef.current = created
      setState('connecting')
      created.onopen = () => {
        if (stopped) return
        attempts = 0
        setConnected(true)
        setError(undefined)
      }
      created.onmessage = (event: MessageEvent) => {
        if (stopped) return
        const data: unknown = event.data
        if (typeof data === 'string') {
          readText(data)
          return
        }
        const bytes = toBytes(data)
        if (bytes !== undefined) {
          deliver(bytes, viewportGeometry)
          return
        }
        // A Blob only arrives if `binaryType` was overridden underneath us;
        // reading it is still cheaper than dropping the frame.
        if (typeof Blob !== 'undefined' && data instanceof Blob) {
          void data.arrayBuffer().then(buffer => { deliver(new Uint8Array(buffer), viewportGeometry) })
        }
      }
      created.onerror = () => {
        if (!stopped) setError('The live view socket reported an error')
      }
      created.onclose = () => {
        if (stopped) return
        retryLater('The live view socket closed')
      }
    }

    open()
    const ping = setInterval(() => { send({ t: 'ping' }) }, LIVE_PING_MS)

    return () => {
      stopped = true
      if (retry !== undefined) clearTimeout(retry)
      if (geometryTimer !== undefined) clearTimeout(geometryTimer)
      clearInterval(ping)
      if (forwardRef.current === wsSend) forwardRef.current = undefined
      const leaving = socket
      socket = null
      socketRef.current = null
      if (leaving !== null) {
        // Handlers first: a close() that races the teardown must not schedule
        // a reconnect for a socket nobody is holding any more.
        leaving.onopen = null
        leaving.onmessage = null
        leaving.onerror = null
        leaving.onclose = null
        try {
          leaving.close()
        } catch {
          // Already closing or closed; nothing left to release.
        }
      }
      releaseFrame()
      setFrame(undefined)
    }
  }, [socketUrl, active, wsSend, send])

  // --- The long-polling transport -------------------------------------------

  useEffect(() => {
    // A socket is in charge; do not disturb its ref.
    if (socketUrl !== undefined) return
    setFrame(undefined)
    setMeta(undefined)
    if (!active) {
      setState('failed')
      setConnected(false)
      setError(undefined)
      return
    }
    // Read structurally, like the URL above: this client half must not go blank
    // because the object it was handed cannot long-poll.
    if (api === undefined || typeof api.liveFrame !== 'function' || typeof api.liveInput !== 'function') {
      setState('failed')
      setConnected(false)
      setError('This client half cannot long-poll the live view')
      return
    }
    setState('connecting')
    setError(undefined)
    const loop = new LivePollLoop({
      frame: params => api.liveFrame({
        since: params.since,
        waitMs: params.waitMs,
        width: params.viewport?.w,
        height: params.viewport?.h,
        dpr: params.viewport?.dpr,
        signal: params.signal,
      }),
      input: event => api.liveInput(event),
      // Read structurally for the same reason as the cursor: the route belongs to
      // the api client, and wiring it there should need no change here. Absent
      // until it exists, and the loop then refuses compositions outright rather
      // than dropping them.
      composition: typeof (api as { liveComposition?: unknown }).liveComposition === 'function'
        ? (update: CompositionUpdate, enter: boolean) => (api as unknown as {
          liveComposition: (u: CompositionUpdate, e: boolean) => Promise<unknown>
        }).liveComposition(update, enter)
        : undefined,
      onState: next => {
        setConnected(next.connected)
        setCursor(next.cursor)
        setTimeline(loop.timelineForReport())
        setError(next.error)
        if (next.meta !== undefined) setMeta(next.meta)
        if (next.frame !== undefined) setFrame(next.frame)
        setState(next.failed ? 'failed' : next.live ? 'live' : 'connecting')
        // The Host is demonstrably answering, so the reason the socket was
        // abandoned may well be gone. Clearing this here and not on a timer is
        // the whole safety property: a Host that truly has no upgrade route never
        // reports a live view, so it is never retried on a clock, and one that
        // restarted underneath the panel is picked back up as soon as it is back.
        //
        // Bounded by {@link socketRecoveriesRef} so a permanently blocked upgrade
        // route cannot turn a working poll into an endless loop of teardowns.
        if (next.live && next.connected && socketRecoveriesRef.current < SOCKET_RECOVERY_LIMIT) {
          socketRecoveriesRef.current += 1
          setSocketGivenUp(false)
        }
      },
    })
    // The same three messages the socket carries, over the same fence. `hello`
    // is recorded rather than sent because the viewport rides on the poll that
    // is already in flight; `ping` has no meaning here, since the request
    // itself is the liveness signal.
    const pollSend = (message: LiveClientMessage): boolean => {
      if (message.t === 'hello') {
        // An urgent hello is a scale change: announce it at once rather than
        // waiting out whatever the Host currently has parked.
        if (message.urgent === true) loop.announceNow(message)
        else loop.setViewport(message)
        return true
      }
      if (message.t === 'ping') return true
      if (message.t === 'ime') return loop.sendComposition(message.update, message.enter)
      loop.input(message.e)
      return true
    }
    forwardRef.current = pollSend
    loop.start()

    return () => {
      if (forwardRef.current === pollSend) forwardRef.current = undefined
      loop.stop()
      setFrame(undefined)
    }
  }, [api, socketUrl, active])

  return {
    transport: socketUrl === undefined ? 'poll' : 'ws',
    state,
    connected,
    cursor,
    frame,
    meta: meta === undefined ? undefined : { ...meta, source: socketSource },
    error,
    timeline,
    send,
    nudge,
  }
}