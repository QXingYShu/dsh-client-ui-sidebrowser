/**
 * The interactive live surface: the Host's Chrome, streamed and clickable.
 *
 * ## What changed, and why this file exists
 *
 * The polled view was a picture of a page, not a page. It arrived twice a
 * second, it was letterboxed into the sidebar because headless Chrome lays out
 * at 800×600 whatever the sidebar's size is, and — the part that made it
 * unusable rather than merely ugly — the `<img>` had no pointer handlers at
 * all. The user could not click what they were looking at.
 *
 * Three things fix that together, and all three have to be here:
 *
 * 1. **The panel announces its own size.** A `ResizeObserver` reports this box
 *    in CSS pixels and the device pixel ratio, and the Host lays the page out
 *    at exactly that (`Emulation.setDeviceMetricsOverride`). The frame and the
 *    box are therefore the same size by construction, which is why the frame is
 *    painted 1:1 with no `object-fit: contain` letterboxing and 1:1 text.
 * 2. **Input goes back up.** Pointer, wheel and key events are converted into
 *    the page's own viewport coordinates and forwarded, so the page under the
 *    frames reacts to the user directly instead of waiting to be driven by the
 *    agent's tools.
 * 3. **Something moves immediately.** The Host cannot answer a click before the
 *    next frame exists, which on a slow page is long enough to feel broken. A
 *    local cursor dot and a pressed state follow the pointer with no round trip
 *    at all, so the surface responds on the same frame as the input.
 *
 * ## Where the keyboard actually is
 *
 * An operating-system input method composes into an *editing host*, and this
 * surface is a `div` — so with the box itself holding focus, the first press of a
 * Chinese composition had nowhere to compose. The panel's answer used to be a
 * handoff: the first printable key opened the typing strip, a real `<textarea>`,
 * and the composition happened there instead.
 *
 * That trade is gone, because the user paid for it twice. Every sentence started
 * with a throwaway English letter ("还是要输入一点英文才能召唤出上面的输入框"),
 * and the strip then covered the very field they were typing into ("还是有那个
 * 输入框"). The handoff also could not survive its own premise: the strip took
 * focus away from the page, so the character that opened it never reached the page
 * at all.
 *
 * What is here instead is a real editing host that the user cannot see: a
 * textarea (`.keyboardSink`, `data-dsh-keyboard-sink`) pinned to the last press,
 * focused on every press, and one pixel of transparent nothing on screen. It
 * hosts the composition, its events ride the existing composition channel to the
 * page, and every key press — printable or not — is forwarded to the page as the
 * key it was. So the page's own focused field gets the character, the operating
 * system draws its candidate window where the user clicked, and the only thing on
 * screen besides the page is that candidate window.
 *
 * ## Why the socket is passed in rather than opened here
 *
 * The panel needs the socket's state to decide whether the polled `<img>` is
 * still the thing to show, so it calls the hook one level up and hands the
 * result down. Everything *inside* the box — the viewport handshake, the input
 * mapping, the cursor — belongs to this component.
 *
 * ## Why the coordinate mapping keeps a scale factor
 *
 * With the viewport lock, one CSS pixel of the box is one CSS pixel of the
 * page, and the mapping is a subtraction. Two things can still make that wrong,
 * and both are handled in {@link pagePoint}:
 *
 * - **A stale frame.** The Host may still be streaming the geometry it was
 *   producing before a resize landed, and that older page's picture is being
 *   stretched across the new box — so a click has to be read as a fraction of
 *   the box and re-expressed as a fraction of the page that picture came from.
 * - **A device-pixel capture.** The Host renders the page at `dpr`, and a
 *   screencast taken straight off the surface is therefore twice as many pixels
 *   wide on a HiDPI machine. That is the *same* page, so it must not shift the
 *   mapping; treating it as a different page would put every click on the far
 *   side of it.
 *
 * @module
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import css from '../sidebrowser.module.css'
import { t } from '../locales.ts'
import {
  clampLiveDpr,
  liveHello,
  type CompositionUpdate,
  LIVE_RESIZE_DEBOUNCE_MS,
  LIVE_RESIZE_EPSILON_PX,
  MIN_LIVE_DPR,
  MODIFIER_ALT,
  MODIFIER_CONTROL,
  MODIFIER_META,
  MODIFIER_SHIFT,
  type LiveKeyEvent,
  type LiveMouseEvent,
  type LiveSocketFrame,
  type LiveSocketView,
} from './use-live-frame.ts'

/** The CSS-pixel height one line of wheel delta stands for. */
export const WHEEL_LINE_PX = 16

/**
 * How much scroll distance one refused gesture may hold before replaying it.
 *
 * The wait it covers is a transport reconnect, which is normally a second or two:
 * at a trackpad's rate that is a few hundred pixels. Any more than this and the
 * user has long since stopped dragging, so the extra deltas describe a scroll
 * nobody is making — replaying them would fling the page past where they let go.
 */
export const WHEEL_MAX_OWED_PX = 2_400

/**
 * The widest a page may be laid out at, in CSS pixels.
 *
 * Past this the sidebar shows a document at a size nobody reads, and the frame
 * has to be scaled down to fit the box to get there — so every further pixel
 * makes the text smaller for no gain. 1280 is an ordinary laptop width, which
 * makes it the natural place to stop.
 *
 * Configurable in one place on purpose. It is a constant rather than a setting
 * because making it a setting needs a Host schema field, and the Host half of
 * this change is owned elsewhere; when that field exists this is the only line
 * to touch.
 */
export const MAX_LAYOUT_WIDTH_PX = 1_280

/**
 * The viewport the Host should lay the page out at, in CSS pixels.
 *
 * **Both dimensions, together.**
 *
 * A widened layout width without a matching height lays the page out *wide and
 * short* — 1280 × 800 for a 564 × 900 panel — and the frame is then fitted into
 * the box with `object-fit: fill`, which stretches a 1.6:1 picture into a 0.63:1
 * hole. That distortion is the single most visible thing about the live view,
 * and it also explains the page appearing to lose its top on the first scroll:
 * a page laid out 800 tall has almost nothing to scroll, so the top leaves the
 * captured region almost immediately.
 *
 * Scaling the height by the same factor as the width keeps the frame's aspect
 * equal to the box's, which is what lets `object-fit: fill` be undistorted. The
 * user then sees a 564-wide window onto a 1280-wide page — which is the point.
 *
 * A layout width of zero means "not widened yet", and the box is the page.
 * @param box - the surface's own CSS box.
 * @param layoutWidth - the widened layout width, or 0 when it is still the box's.
 * @returns the CSS width and height to announce.
 */
export function layoutViewportFor(box: { width: number, height: number }, layoutWidth: number): { width: number, height: number } {
  const boxWidth = Math.round(box.width)
  const width = layoutWidth > 0 ? Math.round(layoutWidth) : boxWidth
  if (width <= 0 || boxWidth <= 0) return { width, height: Math.round(box.height) }
  return { width, height: Math.round(box.height * (width / boxWidth)) }
}

/**
 * How much wider than the box a page may want before the panel gives it room.
 *
 * Below this the difference is a scrollbar's worth of rounding or a stray
 * element, and reacting to it would resize the page for nothing.
 */
export const CONTENT_WIDTH_SLACK_PX = 24

/**
 * How many identical content widths must arrive before any of them is believed.
 *
 * The real defence against flicker, and more of one than the threshold is: a
 * single measurement is a sample, and a page that reflows while it is being
 * measured will say something different next time. Three costs a fraction of a
 * second of a wrong layout — invisible — and buys immunity to a number that
 * wobbles.
 */
export const CONTENT_WIDTH_CONFIRMATIONS = 3

/**
 * How long new content widths are ignored after the panel has resized.
 *
 * A resize causes a reflow, and a reflow can itself change what the page
 * reports. Without this the panel reads its own consequence, widens again, and
 * oscillates — which is precisely the flicker this feature must not have.
 */
export const CONTENT_WIDTH_QUIET_MS = 1_000

/**
 * Decide the layout width to ask the Host for, given what the page has reported.
 *
 * Pure, and pure for a reason: this is where the flicker either happens or does
 * not, and a decision this easy to get wrong deserves to be readable in one
 * place rather than spread through effects and refs.
 *
 * Three rules, in order:
 *
 * 1. **Never wider than needed, never narrower than the box.** The box is the
 *    floor: laying a page out narrower than the panel means the capture is then
 *    magnified up to the panel, which is blur for no gain. The page's own need is
 *    the ceiling, and it is latched.
 * 2. **Only on agreement.** A candidate has to be reported `confirmations` times
 *    in a row before it counts; a single spike is a sample, not a finding.
 * 3. **Never past the cap**, however wide the page claims to be. The cap bounds
 *    how far a *narrow* panel will widen a page; it is not a cap on the box, so a
 *    panel dragged wider than the cap is laid out at its own width.
 *
 * The monotonicity is on what the page *needs*, not on the layout width. Those
 * were one number, and that conflation is what stopped the view following the
 * sidebar: a user who widened the panel kept the older, narrower layout and got a
 * magnified picture, and a user who dragged it narrower could never be followed
 * at all. Keeping the requirement and the layout width separate lets the page's
 * need be latched while the width still tracks the box in both directions.
 *
 * @param state - what has been believed so far.
 * @param reported - the width the latest frame asked for, if any.
 * @param boxWidth - the panel box's CSS width, the starting layout width.
 * @returns the next state, and the layout width to use from now on.
 */
export function nextLayoutWidth(
  state: ContentWidthState,
  reported: number | undefined,
  boxWidth: number,
): ContentWidthState {
  const box = Math.max(1, Math.round(boxWidth))
  // What the page has been found to need *beyond* the box, latched and monotone.
  // Kept separate from the layout width so that the two can move independently:
  // the requirement must never shrink (that is the anti-flicker rule), while the
  // layout width must follow the box in both directions.
  const required = state.required ?? 0
  const width = Math.max(box, required)
  // Nothing reported, or nothing wider than what is already in use: the page
  // fits, and any room already given to it is kept. A page that has been widened
  // does not lose that because a later measurement wobbled below the threshold.
  if (reported === undefined || reported <= width + CONTENT_WIDTH_SLACK_PX) {
    return settle(state, { width, required, seen: 0 })
  }
  const candidate = Math.min(Math.round(reported), MAX_LAYOUT_WIDTH_PX)
  if (state.candidate !== candidate) return settle(state, { width, required, candidate, seen: 1 })
  const seen = state.seen + 1
  if (seen < CONTENT_WIDTH_CONFIRMATIONS) return settle(state, { width, required, candidate, seen })
  const nextRequired = Math.max(required, candidate)
  return settle(state, { width: Math.max(box, nextRequired), required: nextRequired, seen: 0 })
}

/**
 * Hand back `state` itself when `next` says the same thing, so the caller can
 * skip its `setState`.
 *
 * This is load-bearing rather than an optimisation. The effect that calls this
 * runs once per delivered frame, and returning a fresh object every time would
 * make `setLayout` fire ~30 times a second — a re-render per frame, for a value
 * that almost never changes. Comparing the fields and returning the *same object*
 * is what makes "did anything change?" answerable by identity.
 *
 * @param state - the state as it was.
 * @param next - the state as this call would have it.
 * @returns `state` if the two agree, otherwise `next` with an absent candidate dropped.
 */
function settle(state: ContentWidthState, next: Omit<ContentWidthState, 'candidate'> & { candidate?: number }): ContentWidthState {
  const required = next.required ?? 0
  if (
    next.width === state.width
    && required === (state.required ?? 0)
    && next.candidate === state.candidate
    && next.seen === state.seen
  ) return state
  return next.candidate === undefined
    ? { width: next.width, required: next.required, seen: next.seen }
    : { width: next.width, required: next.required, candidate: next.candidate, seen: next.seen }
}

/** What the content-width decision has settled on so far. */
export interface ContentWidthState {
  /**
   * The layout width in use, CSS pixels; 0 until the box is measured.
   *
   * Never narrower than the box: a page laid out narrower than the panel is then
   * magnified up to it, which is blur for no gain. Tracks the box in both
   * directions as the user drags the sidebar.
   */
  width: number
  /**
   * The room the page has been *proven* to need, beyond the box, in CSS pixels.
   *
   * Monotone, and the anti-flicker property lives here: once a page has asked for
   * room, a later report that wobbles lower may not take it away. Held separately
   * from {@link ContentWidthState.width} so the box can be dragged wider without
   * discarding what the page needs, and dragged narrower without oscillating.
   */
  required?: number
  /** A candidate width seen once, waiting to be confirmed. */
  candidate?: number
  /** How many times that candidate has now been reported in a row. */
  seen: number
}

/**
 * The smallest box the panel will describe to the Host.
 *
 * Below this the panel is not laid out yet — it has just mounted into a column
 * that is still opening — and the size it would report is an artefact of the
 * animation rather than anything the user chose. Two is the first value
 * {@link liveHello} would not clamp, which makes it the boundary between "a box
 * too small to be real" and "a box that is merely small".
 */
export const MIN_REPORTED_VIEWPORT_PX = 2

/** Props the panel injects into the surface. */
export interface LiveSurfaceProps {
  /** The live socket the panel opened; the surface owns everything inside the box. */
  socket: LiveSocketView
  /** Bumped by the tab's refresh to re-announce the viewport and pull a fresh frame. */
  nudgeSignal: number
  /**
   * Whether a picture of the page is on screen right now, from EITHER source.
   *
   * The panel has two ways to show the page and this is the union of them: a
   * frame from the live transport, or the polled screenshot underneath. It is
   * passed in rather than derived here because the surface can only see the
   * first one — and the second is the whole reason this prop exists.
   *
   * The one thing this decides is whether the transparent box is allowed to
   * swallow the pointer (see {@link LiveSurface}). Swallowing is only ever safe
   * when the box is the thing the user is looking at, and on the Desktop shell
   * the polled picture is the ONLY thing they are ever looking at: that shell
   * cannot derive a socket URL at all, so `socket.frame` never becomes defined
   * there. A surface that asked only the socket therefore sat at
   * `pointer-events: none` for the entire session, over a perfectly visible
   * page — the user's click went through it, the page's own field was never
   * focused, and the operating system still drew its candidate window over a
   * field that had received nothing. The report was "我的输入法调用成功了，但是
   * 页面里面的输入框却一点反应也没有".
   */
  hasPicture: boolean
}

/** A box in the GUI's own coordinate space, as `getBoundingClientRect` reports it. */
export interface SurfaceBox {
  /** Distance from the viewport's left edge. */
  left: number
  /** Distance from the viewport's top edge. */
  top: number
  /** Box width in CSS pixels. */
  width: number
  /** Box height in CSS pixels. */
  height: number
}

/** A point in the page's own viewport, in CSS pixels. */
export interface PagePoint {
  /** X, clamped into the page. */
  x: number
  /** Y, clamped into the page. */
  y: number
}

/** The modifier flags both pointer and key events carry. */
interface ModifierLike {
  /** Alt (Option) is held. */
  altKey: boolean
  /** Control is held. */
  ctrlKey: boolean
  /** Meta (Command / Windows) is held. */
  metaKey: boolean
  /** Shift is held. */
  shiftKey: boolean
}

/** The pointer fields the payloads are built from. */
interface MouseLike extends ModifierLike {
  /** `MouseEvent.button`. */
  button: number
  /** `MouseEvent.buttons` bitmask. */
  buttons: number
  /** `MouseEvent.detail`; the click count for a press. */
  detail: number
}

/** `MouseEvent.button`, named as CDP names it. */
const BUTTON_NAMES: Readonly<Record<number, LiveMouseEvent['button']>> = {
  0: 'left',
  1: 'middle',
  2: 'right',
}

/**
 * Virtual key codes for the keys a page actually reacts to.
 *
 * CDP takes a numeric key code rather than a name, and a wrong one makes a
 * page treat a keypress as a bare character — which is how "Escape" ends up
 * typing nothing and "Tab" ends up moving focus somewhere useless. Printable
 * keys are derived from the character itself, so this table only has to hold
 * the keys whose code is not their own character.
 */
export const VIRTUAL_KEY_CODES: Readonly<Record<string, number>> = {
  Backspace: 8,
  Tab: 9,
  Enter: 13,
  Shift: 16,
  Control: 17,
  Alt: 18,
  Pause: 19,
  CapsLock: 20,
  Escape: 27,
  Space: 32,
  PageUp: 33,
  PageDown: 34,
  End: 35,
  Home: 36,
  ArrowLeft: 37,
  ArrowUp: 38,
  ArrowRight: 39,
  ArrowDown: 40,
  Insert: 45,
  Delete: 46,
  Meta: 91,
  ContextMenu: 93,
  NumLock: 144,
  ScrollLock: 145,
  F1: 112,
  F2: 113,
  F3: 114,
  F4: 115,
  F5: 116,
  F6: 117,
  F7: 118,
  F8: 119,
  F9: 120,
  F10: 121,
  F11: 122,
  F12: 123,
}

/** A box of nothing, for the frames before the node has been laid out. */
const EMPTY_BOX: SurfaceBox = { left: 0, top: 0, width: 0, height: 0 }

/**
 * Fold a pointer or key event's modifier flags into CDP's bitmask.
 * @param flags - the pressed modifiers.
 * @returns the CDP modifier mask.
 */
export function modifiersOf(flags: ModifierLike): number {
  return (flags.altKey ? MODIFIER_ALT : 0)
    | (flags.ctrlKey ? MODIFIER_CONTROL : 0)
    | (flags.metaKey ? MODIFIER_META : 0)
    | (flags.shiftKey ? MODIFIER_SHIFT : 0)
}

/**
 * Look a key's virtual key code up.
 *
 * Printable characters carry their own code on a US layout, which is what a
 * page's key handler compares against; everything else comes from the table,
 * and an unknown key reports zero rather than a guess.
 * @param key - the `KeyboardEvent.key` value.
 * @returns the virtual key code.
 */
export function virtualKeyCode(key: string): number {
  const known = VIRTUAL_KEY_CODES[key]
  if (known !== undefined) return known
  return key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0
}

/** Clamp a number into a range, treating anything unusable as the lower bound. */
function clamp(value: number, low: number, high: number): number {
  if (!Number.isFinite(value)) return low
  return Math.min(high, Math.max(low, value))
}

/**
 * Work out how wide the page behind the surface really is, in CSS pixels.
 *
 * **The frame is in device pixels.** That is the whole of it, and getting it
 * wrong is not cosmetic: a page laid out at 960 CSS px on a 1.5× display is
 * captured at 1440 device px, and returning 1440 as the page's CSS width puts
 * every click 1.5× too far right. So the frame is always divided by the ratio
 * before it is believed.
 *
 * The `box × dpr` comparison is a consistency check rather than the source of the
 * answer: with the viewport lock the two must agree, and when they do, the box is
 * the more trustworthy of the pair because it is the one this panel measured.
 *
 * Getting this wrong is not cosmetic: a factor of `dpr` puts every click on the
 * far side of the page.
 * @param boxExtent - the box's width or height in CSS pixels.
 * @param frameExtent - the frame's own width or height in **device** pixels, or
 *   undefined before the first frame.
 * @param dpr - the ratio this surface announced to the Host.
 * @returns the page's extent in CSS pixels.
 */
function pageExtent(
  boxExtent: number,
  frameExtent: number | undefined,
  dpr: number,
  layoutExtent: number | undefined,
): number {
  // The Host's own measurement, when it is there. Everything else is inference,
  // and the Host's number is the only one the page was laid out in.
  if (layoutExtent !== undefined && layoutExtent > 0) return layoutExtent
  if (boxExtent <= 0) return 0
  if (frameExtent === undefined || frameExtent <= 0) return boxExtent
  const ratio = Number.isFinite(dpr) && dpr > 0 ? dpr : 1
  if (Math.abs(frameExtent - boxExtent * ratio) <= 1) return boxExtent
  // Device pixels to CSS pixels. Never the other way: a frame wider than
  // `box × dpr` is a page laid out wider than the box, not a box laid out wider
  // than the page.
  return frameExtent / ratio
}

/**
 * What the client knows about the picture's geometry.
 *
 * `width`/`height` are the frame in **device** pixels. `layoutWidth`/
 * `layoutHeight` are the layout viewport the Host measured, in CSS pixels, and
 * are what a click should be expressed in whenever the Host has said. Absent
 * them, the frame divided by the ratio is the fallback — which is exactly what
 * this client did before the Host began reporting them, so a Host that does not
 * send them must not move where clicks land.
 */
export interface FrameGeometry {
  /** Frame width in device pixels. */
  width: number
  /** Frame height in device pixels. */
  height: number
  /** Layout viewport width in CSS pixels, when the Host measured one. */
  layoutWidth?: number
  /** Layout viewport height in CSS pixels, when the Host measured one. */
  layoutHeight?: number
}

/**
 * Convert a pointer position into the page's viewport coordinates.
 *
 * With the viewport lock the page *is* this box, one CSS pixel for one, and
 * this is a subtraction. The frame's own size only matters when it disagrees,
 * because the Host can still be streaming the geometry it was producing before
 * a resize landed and that older page's picture is being stretched across the
 * new box — so a click has to be read as a fraction of the box and
 * re-expressed as a fraction of the page that picture came from. Otherwise the
 * user would be aiming at a page laid out at a size it no longer has.
 * @param clientX - pointer X in the GUI's viewport.
 * @param clientY - pointer Y in the GUI's viewport.
 * @param box - the surface's own rectangle.
 * @param frame - the frame currently on screen, or undefined before the first.
 * @param dpr - the ratio announced to the Host, which is the unit the frame is measured in.
 * @returns the point in the page's CSS viewport, clamped to its edges.
 */
export function pagePoint(
  clientX: number,
  clientY: number,
  box: SurfaceBox,
  frame: FrameGeometry | undefined,
  dpr = 1,
): PagePoint {
  const pageWidth = pageExtent(box.width, frame?.width, dpr, frame?.layoutWidth)
  const pageHeight = pageExtent(box.height, frame?.height, dpr, frame?.layoutHeight)
  const scaleX = box.width > 0 ? pageWidth / box.width : 1
  const scaleY = box.height > 0 ? pageHeight / box.height : 1
  return {
    x: Math.round(clamp((clientX - box.left) * scaleX, 0, pageWidth)),
    y: Math.round(clamp((clientY - box.top) * scaleY, 0, pageHeight)),
  }
}

/**
 * The device pixel ratio this surface announces to the Host.
 *
 * Read through one function so the handshake and the coordinate mapping can
 * never disagree about the capture scale — a mismatch between them is exactly
 * what puts a click on the wrong side of the page.
 * @returns the clamped ratio, or 1 where there is no window to read one from.
 */
function liveDpr(): number {
  return typeof window === 'undefined' ? MIN_LIVE_DPR : clampLiveDpr(window.devicePixelRatio)
}

/**
 * Normalize a wheel delta into CSS pixels.
 *
 * A `WheelEvent` carries its delta in three different units — pixels, lines or
 * pages — and which one it is arrives as an enum the receiver cannot infer from
 * the number. Forwarding the raw delta is how a page scrolls by a third of what
 * the user asked for, or by twelve lines per notch. Fractions are kept: a
 * trackpad reports sub-pixel deltas on purpose, and rounding them turns a
 * smooth gesture into a stuttering one.
 * @param deltaX - the event's horizontal delta.
 * @param deltaY - the event's vertical delta.
 * @param deltaMode - 0 for pixels, 1 for lines, 2 for pages.
 * @param pageHeight - the page's height, for page-mode deltas.
 * @returns both axes in CSS pixels.
 */
export function normalizeWheel(
  deltaX: number,
  deltaY: number,
  deltaMode: number,
  pageHeight = 600,
): { deltaX: number; deltaY: number } {
  // Anything but a known mode is treated as pixels, which is both the spec's
  // default and the only mode whose unit is the one CDP takes.
  const factor = deltaMode === 1
    ? WHEEL_LINE_PX
    : deltaMode === 2
      ? Math.max(1, Number.isFinite(pageHeight) ? pageHeight : 1)
      : 1
  return {
    deltaX: Number.isFinite(deltaX) ? deltaX * factor : 0,
    deltaY: Number.isFinite(deltaY) ? deltaY * factor : 0,
  }
}

/**
 * Whether one key press belongs to an input method rather than to the user.
 *
 * The distinction is deliberately *not* "is the key printable". On Windows with
 * the Microsoft Pinyin IME, the first letter of a composition is an ordinary
 * `keydown` — `key: 'n'`, `keyCode: 78`, `isComposing: false` — and the input
 * method only starts composing on a later event. Treating that letter as "the
 * user wants the typing strip" is exactly the reported "我还是要先打一个英文字母
 * 才能召唤出输入框": one throwaway Latin letter per sentence, forwarded nowhere,
 * because the strip is not an editing host the page can see either.
 *
 * So the two cases are separated by what the press *is*, not by what it looks
 * like: an input method's press carries a key code of 229 — the DOM's placeholder
 * for "this key belongs to the IME, I do not know its name" — or sets
 * `isComposing`, and `Process` is the third spelling, on platforms that name the
 * key directly. Everything else is a real key, goes to the page as that key, and
 * either reaches the page's own field or starts a composition in the sink.
 *
 * @param event - the React key event.
 * @returns true when the press is the input method working and must not be forwarded.
 */
function isImeKey(event: React.KeyboardEvent<HTMLElement>): boolean {
  if (event.key === 'Process') return true
  // Read off the native event: React's synthetic `isComposing` is not present on
  // every version, and `keyCode` is deprecated-but-universal and still what an
  // input method sets.
  const native = event.nativeEvent as unknown as { isComposing?: boolean, keyCode?: number }
  return native.isComposing === true || native.keyCode === 229
}

/**
 * Build one pointer event for the wire.
 * @param type - the CDP dispatch type.
 * @param point - the position in the page's viewport.
 * @param mouse - the event's button and modifier state.
 * @returns the message payload.
 */
export function mousePayload(
  type: LiveMouseEvent['type'],
  point: PagePoint,
  mouse: MouseLike,
): LiveMouseEvent {
  const isClick = type === 'mousePressed' || type === 'mouseReleased'
  return {
    k: 'm',
    type,
    x: point.x,
    y: point.y,
    button: isClick ? (BUTTON_NAMES[mouse.button] ?? 'none') : 'none',
    // A MOVE still has to say which buttons are HELD, and this is the whole of
    // why dragging did not work.
    //
    // `buttons` was zeroed for every non-press event, which is right for a hover
    // and wrong for the moves in the middle of a drag: the page's own handler
    // reads `event.buttons` (or CDP's mirror of it) to answer "is the user still
    // holding the mouse down?", sees 0, and concludes the gesture ended. Sliders,
    // canvas editors, drag-to-select, split panes and sortable lists all take
    // that branch, so a press-and-drag arrived as press, a trail of hovers, and
    // a release — which is a click that moved, not a drag.
    //
    // The low three bits are the same mask CDP documents for
    // `Input.dispatchMouseEvent`: 1 left, 2 right, 4 middle. `button` stays
    // `none` on a move, because that field means "which button CHANGED state"
    // and on a move none did.
    buttons: isClick ? mouse.buttons : (mouse.buttons & 0b111),
    // A pointer event reports detail 0 even on a double click, so a press with
    // no count is a first click; anything below one would tell the page a
    // click never happened at all.
    clickCount: isClick ? Math.max(1, Math.round(mouse.detail)) : 0,
    deltaX: 0,
    deltaY: 0,
    modifiers: modifiersOf(mouse),
  }
}

/**
 * Build one wheel event for the wire.
 * @param point - the pointer's position in the page's viewport.
 * @param delta - the normalized, CSS-pixel wheel delta.
 * @param mouse - the event's modifier state.
 * @returns the message payload.
 */
export function wheelPayload(
  point: PagePoint,
  delta: { deltaX: number; deltaY: number },
  mouse: ModifierLike,
): LiveMouseEvent {
  return {
    k: 'm',
    type: 'mouseWheel',
    x: point.x,
    y: point.y,
    button: 'none',
    buttons: 0,
    clickCount: 0,
    deltaX: delta.deltaX,
    deltaY: delta.deltaY,
    modifiers: modifiersOf(mouse),
  }
}

/**
 * Build one key event for the wire.
 *
 * Text rides on the `keyDown` and never on the `keyUp`: `Input.dispatchKeyEvent`
 * inserts the character from a `keyDown` that carries one, so sending a
 * `char` as well would type every character twice. The `char` type stays in the
 * wire type for a Host that asks for it explicitly.
 *
 * **And it rides only when the key is not a shortcut.** A `keyDown` carrying
 * text makes the page *insert* that character, so forwarding Ctrl+V as
 * key 'v' with text 'v' types a literal v into the page, and Ctrl+A types an
 * a -- the two most ordinary browser shortcuts, turned into stray keystrokes.
 * Shift is exempt, because Shift+1 really is a character.
 *
 * @param type - `keyDown` or `keyUp`.
 * @param event - the key and its modifier state.
 * @returns the message payload.
 */
export function keyPayload(
  type: LiveKeyEvent['type'],
  event: ModifierLike & { key: string; code: string },
): LiveKeyEvent {
  const printable = event.key.length === 1
  const shortcut = event.ctrlKey || event.altKey || event.metaKey
  return {
    k: 'k',
    type,
    key: event.key,
    code: event.code,
    text: type === 'keyDown' && printable && !shortcut ? event.key : '',
    windowsVirtualKeyCode: virtualKeyCode(event.key),
    nativeVirtualKeyCode: virtualKeyCode(event.key),
    modifiers: modifiersOf(event),
  }
}

/**
 * The selection offsets a native composition event carries.
 *
 * Declared here rather than taken from `CompositionEvent` because the DOM lib in
 * this build does not declare them, and React's synthetic composition event does
 * not re-declare them either — so both have to be reached structurally. The
 * Host needs them to place the caret inside a composition that is only partly
 * converted.
 */
interface CompositionSelection {
  /** Caret position inside the composed text. */
  selectionStart?: number
  /** Selection end inside the composed text. */
  selectionEnd?: number
}

/**
 * Where composition updates go, installed by whoever knows the Host's IME
 * protocol.
 *
 * Undefined until then, which is deliberate: inventing a message shape here
 * would only guarantee that the two halves disagree. Until it is installed the
 * surface still does the half that is protocol-independent — it stops
 * forwarding keys as text while a composition is open, which is what makes
 * typing Chinese produce junk rather than nothing.
 */
let compositionSender: ((update: CompositionUpdate, enter: boolean) => void) | undefined

/**
 * Install the callback that carries an IME composition to the Host.
 * @param sender - the callback, or undefined to remove it.
 */
export function setCompositionSender(
  sender: ((update: CompositionUpdate, enter: boolean) => void) | undefined,
): void {
  compositionSender = sender
}

/**
 * Hand one composition step to the installed sender, if there is one.
 *
 * The seam is a single function rather than an import so the surface, which owns
 * the DOM events, and the panel, which owns the transport, need not know about
 * each other. Nothing here throws: a missing sender means no Host protocol is
 * wired yet, and the composition simply is not delivered — which is still better
 * than the panel throwing on a click.
 * @param update - the step to deliver.
 */
export function sendComposition(update: CompositionUpdate, enter = false): void {
  compositionSender?.(update, enter)
}

/**
 * How long a frame took to reach the screen, measured in this renderer.
 *
 * Everything else here has measured the *transport* - how long the Host takes to
 * answer, how long a request takes to arrive. None of that says the picture was
 * ever painted. This is that gap, and it is the only number that can be taken
 * where the picture is actually drawn: inside the Electron renderer, in the same
 * process as the chat and every other React tree.
 */
export interface FrameTiming {
  /** Arrival -> the next animation-frame callback, which is where paint lands. */
  paintMeanMs: number | null
  /** p95 of the same, because a mean hides exactly the stalls that matter. */
  paintP95Ms: number | null
  /** Arrival -> the image reporting itself loaded and decoded. */
  decodeMeanMs: number | null
  /** Distinct frames that completed, per second. */
  fps: number | null
  /** How many samples the two averages are over. */
  samples: number
}

/** Arrival -> paint, most recent first. Bounded: this is a window, not a log. */
const paintSamples: number[] = []
/** Arrival -> decoded. */
const decodeSamples: number[] = []
let lastPresentedAt = 0
let presentedCount = 0
let presentedPerSecond = 0

/** Round to a tenth, so the number on the diagnostics line stays short. */
function round1(value: number): number {
  return Math.round(value * 10) / 10
}

/** Mean and p95 of a window, or undefined when there is nothing in it. */
function summarise(samples: number[]): { mean: number; p95: number } | undefined {
  if (samples.length === 0) return undefined
  const sorted = [...samples].sort((a, b) => a - b)
  const mean = samples.reduce((sum, value) => sum + value, 0) / samples.length
  const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] ?? 0
  return { mean: round1(mean), p95: round1(p95) }
}

/**
 * Record that a frame arrived, and how long until the renderer let it through.
 *
 * `requestAnimationFrame` is the measurement, and it is also why this can see
 * the problem it is looking for: Chromium throttles animation frames for an
 * occluded or minimised window, so the gap between arrival and the callback is
 * exactly where "the frame arrived and nothing was drawn" shows up. Nothing is
 * sampled or predicted on top - what the callback says is what the report says.
 * @param arrivedAt - the timestamp the frame reached this renderer.
 */
export function recordFrameArrival(arrivedAt: number): void {
  requestAnimationFrame((paintedAt) => {
    paintSamples.push(paintedAt - arrivedAt)
    if (paintSamples.length > 60) paintSamples.shift()
    const now = performance.now()
    if (lastPresentedAt > 0) presentedCount += 1
    // Over a one-second window, so a stalled run reports a small number rather
    // than a large one.
    if (lastPresentedAt === 0 || now - lastPresentedAt >= 1_000) {
      if (lastPresentedAt > 0) {
        presentedPerSecond = round1(presentedCount / ((now - lastPresentedAt) / 1_000))
      }
      presentedCount = 0
      lastPresentedAt = now
    }
  })
}

/**
 * Record that the image reported itself loaded and decoded.
 *
 * This is the image's own `load` event, not a forced `decode()` call: calling
 * `decode()` on the painted element would change the very path being measured,
 * and decoding the same blob a second time would compete with the real one for
 * the decoder. So this brackets decode with load, and is reported as what it is.
 * @param arrivedAt - the timestamp the frame reached this renderer.
 */
export function recordFrameDecoded(arrivedAt: number): void {
  decodeSamples.push(performance.now() - arrivedAt)
  if (decodeSamples.length > 60) decodeSamples.shift()
}

/**
 * The timing of the frames this renderer has painted.
 *
 * Read from a real machine this is the only measurement that counts: a harness
 * renders in a different process with a different amount of work around it.
 * @returns the current window, or nothing before the first frame.
 */
export function frameTiming(): FrameTiming | undefined {
  const paint = summarise(paintSamples)
  const decode = summarise(decodeSamples)
  if (paint === undefined) return undefined
  return {
    paintMeanMs: paint.mean,
    paintP95Ms: paint.p95,
    decodeMeanMs: decode?.mean ?? null,
    fps: presentedPerSecond > 0 ? presentedPerSecond : null,
    samples: paintSamples.length,
  }
}
/**
 * The route every keystroke and every composition takes, in one order.
 *
 * ## Why the keyboard needs one at all
 *
 * Correcting the first letter of a pinyin word means sending a press, then a
 * Backspace, then a preedit, and the correction is only right if they arrive in
 * that order. The Host keeps that order for anything that reaches it in order —
 * every input event and every composition step share a single queue there, so one
 * message is applied before the next is even read. What it cannot do is un-reorder
 * a message that arrived out of order.
 *
 * And the panel's two transports differ exactly there. A socket is a stream, so
 * order is free. The long poll is **one HTTP request per message**, and it issues
 * input events and composition steps as independent requests — two issued back to
 * back are two connections the server may answer in either order. On that path a
 * press could be overtaken by the Backspace meant to undo it, and the page would
 * lose a character the user typed: silent, occasional, and impossible to
 * reproduce.
 *
 * So the panel installs this channel, and everything on it is queued: nothing
 * reaches the transport until the previous message has been answered. The live
 * transport stays as the fallback for a surface mounted without a panel.
 */
interface InputChannel {
  /** Deliver one composition step, behind whatever is already queued. */
  deliver: (update: CompositionUpdate, enter: boolean) => void
  /** Deliver one key press or release, behind whatever is already queued. */
  deliverKey: (event: LiveKeyEvent) => void
  /**
   * Send the page one Backspace, behind whatever is already queued.
   *
   * The only way to take back a character the page has already been handed: CDP
   * has no "remove the last character" command, and an editing command applies to
   * the page's own focused field, which is where the character landed.
   */
  backspace: (event: KeyEventPayload) => void
}

/** A CDP key event, in the shape the Host's `Input.dispatchKeyEvent` takes it. */
export interface KeyEventPayload {
  /** The `KeyboardEvent.key` value. */
  key: string
  /** The `KeyboardEvent.code` value. */
  code: string
  /** The virtual key code the page's handlers compare against. */
  windowsVirtualKeyCode: number
  /** The modifier bitmask, in CDP's encoding. */
  modifiers: number
}

/**
 * The ordered keyboard route, installed by the panel that owns the transport.
 *
 * Undefined until then, and everything still works without it: presses and
 * compositions go straight to the live transport, and the only thing lost is the
 * guarantee of order between a press and the retraction that may undo it. That is
 * a duplicate letter on a transport that answers out of order, not a dead
 * keyboard — so the fallback is worth keeping.
 */
let inputChannel: InputChannel | undefined

/**
 * Install the ordered route a keystroke or a composition takes to the Host.
 * @param channel - the channel, or undefined to remove it.
 */
export function setInputChannel(channel: InputChannel | undefined): void {
  inputChannel = channel
}

/** The Backspace the retraction sends, in CDP terms. */
const BACKSPACE_KEY: KeyEventPayload = { key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8, modifiers: 0 }

/**
 * The live view, painted and driven.
 *
 * `style.cursor` is the page's own cursor, verbatim. The Host samples it on real
 * pointer movement and returns it with that input's result, so it costs a round
 * trip the input was making anyway — and it stays correct on a page that is not
 * changing, which a cursor sampled onto frames would not be. Nothing here
 * remaps it: `auto` is the Host's to normalise, and a second mapping on this
 * side would only throw away what the page asked for. An absent value leaves
 * the stylesheet's own `cursor: default` in charge.
 *
 * @param props - the socket the panel opened and its refresh counter.
 * @returns the surface.
 */
export function LiveSurface(props: LiveSurfaceProps): React.ReactElement {
  const { socket, nudgeSignal, hasPicture } = props
  const boxRef = useRef<HTMLDivElement | null>(null)
  const ringRef = useRef<HTMLSpanElement | null>(null)
  const ringPosRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 })
  // The newest frame, readable from listeners that must not be re-bound every
  // frame: the wheel handler is attached once, and re-attaching it at the
  // frame rate would churn the event target sixty times a second.
  const frameRef = useRef<LiveSocketFrame | undefined>(undefined)
  frameRef.current = socket.frame
  // A drag's moves are coalesced into one message per animation frame, and the
  // move still owed when the button comes back up is kept here so it is sent.
  const pendingMoveRef = useRef<{ clientX: number; clientY: number; mouse: MouseLike } | null>(null)
  const rafRef = useRef<number | undefined>(undefined)
  // The editing host the OS input method composes into. See `focusSink`.
  const sinkRef = useRef<HTMLTextAreaElement | null>(null)

  /**
   * Where the caret actually is, as far as the OS input method is concerned.
   *
   * The sink is a real editing host pinned to this point, so the candidate window
   * is drawn where the user clicked rather than in a corner. It follows the last
   * press, which is the best available answer: the page's own caret is on the other
   * side of the wire and cannot be read back per keystroke.
   */
  const [sinkAt, setSinkAt] = useState<{ x: number, y: number }>({ x: 0, y: 0 })

  /**
   * Put the keyboard on the sink, without disturbing the page.
   *
   * Called on every press, because a press is the user saying "this is where I am
   * typing" — and the sink has to be the focused element BEFORE the first
   * keystroke, not after it. That ordering is the whole of the reported "I have to
   * type an English letter before the Chinese input method appears": the surface
   * is a `div`, an IME cannot begin a composition on it, so the first keypress had
   * nowhere to compose and was spent opening the typing strip instead. With the
   * sink focused from the press onwards, the first letter of a pinyin word starts
   * the composition in the sink — and is forwarded to the page as well, so nothing
   * about it is lost.
   *
   * The click position also decides where the sink sits, which is what puts the OS
   * candidate window next to the text being typed instead of in a corner.
   *
   * `preventScroll` because focusing an offscreen control otherwise scrolls its
   * scrollable ancestor, which here is the shell's conversation column — the same
   * column whose scrolling is the reported "black curtain".
   */
  const focusSink = useCallback((at?: { x: number, y: number }): void => {
    const sink = sinkRef.current
    if (at !== undefined) setSinkAt(at)
    if (sink === null) return
    if (document.activeElement === sink) return
    sink.focus({ preventScroll: true })
  }, [])

  /**
   * Stop the press itself from taking the keyboard back off the sink.
   *
   * ## The regression this undoes, measured
   *
   * `focusSink` runs inside the `pointerdown` handler, and that is where the
   * problem is: `pointerdown` is not `mousedown`. The browser's focus-on-click is
   * the **default action of `mousedown`**, which fires after `pointerdown` has
   * been dispatched and handled. The surface carries `tabIndex={-1}`, so it is a
   * perfectly good focus target — and the browser obligingly moved the keyboard
   * off the sink and onto the surface.
   *
   * Recorded from Chrome's own event order with the shipped DOM structure, one
   * real click:
   *
   * ```text
   *   focusin-surface=surface   pointerdown-start=surface
   *   focusout-surface=body     focusin-sink=sink     after-focus-call=sink
   *   mousedown-seen=sink
   *   focusout-sink=body        focusin-surface=surface   <-- the sink is gone
   * ```
   *
   * The element that ends up focused is the one thing an operating-system input
   * method cannot compose into. So from the press onwards the keyboard belonged to
   * a `div`: no composition could start, `compositionstart` never fired, nothing
   * was ever sent over the composition channel, and the only thing that still
   * worked was plain Latin typing — which is precisely "Chinese input is
   * completely broken". The previous build was only reachable through a printable
   * key that opened a real `<textarea>` strip, and the press that opened it had
   * already been spent, which is why the older symptom was "one English letter
   * first".
   *
   * The fix is the one line that belongs to this element: cancel the default
   * action that performs the focus change. Measured the same way, after it:
   *
   * ```text
   *   focusin-surface=surface   pointerdown-start=surface
   *   focusout-surface=body     focusin-sink=sink     after-focus-call=sink
   *   mousedown-prevented=sink  mousedown-seen=sink   <-- the sink keeps it
   * ```
   *
   * Only `mousedown` is cancelled. `pointerdown`'s own default action is pointer
   * capture for touch and pen, the drag path depends on it, and the page under the
   * frames is reached by the messages this component sends rather than by anything
   * the browser does with the event here.
   */
  const keepKeyboardInSink = useCallback((event: React.MouseEvent<HTMLDivElement>): void => {
    event.preventDefault()
  }, [])
  // Wheel deltas the transport refused, waiting for it to come back. See the
  // wheel handler for why the gesture is never simply dropped.
  const pendingWheelRef = useRef<{
    point: PagePoint
    deltaX: number
    deltaY: number
    modifiers: ModifierLike
  } | undefined>(undefined)
  // Whether an IME currently owns the keyboard, and what it has composed so
  // far. Refs rather than state on purpose: the key handler reads this on every
  // press and must not cause a render to answer it.
  const composingRef = useRef(false)
  const compositionRef = useRef({ data: '', selectionStart: 0, selectionEnd: 0 })
  // The press whose character is on the page and may have to be taken back.
  // See `retractPendingChar`.
  const pendingCharRef = useRef<LiveKeyEvent | undefined>(undefined)

  /**
   * Hand one key press or release to the Host, on the ordered route.
   *
   * The channel when the panel has installed one, and the live transport otherwise
   * — a harness, or a host that predates the channel, values a keyboard that works
   * over one that is merely ordered. What is gained by the channel is that a press
   * and the retraction that may undo it, and the release between them, cannot
   * overtake each other on a transport that issues each message as its own request.
   */
  const sendKey = useCallback((payload: LiveKeyEvent): void => {
    const channel = inputChannel
    if (channel === undefined) socket.send({ t: 'in', e: payload })
    else channel.deliverKey(payload)
  }, [socket.send])

  /**
   * Take back a character the page was handed before an input method claimed it.
   *
   * ## The bug this exists for
   *
   * The first letter of a pinyin word is, on Windows with Microsoft Pinyin, an
   * ordinary `keydown` — `key: 'n'`, `keyCode: 78`, `isComposing: false` — and
   * the input method announces itself only on a later event. A panel that forwards
   * that press with its text has typed a character the user never asked for, and
   * the input method then composes the same letter again on top of it: the pinyin
   * appears twice, in front of the word being chosen.
   *
   * ## Why it is a retraction and not a delay
   *
   * Holding the character back until the window closes would delay every ordinary
   * letter, and a delay whose length is chosen by a stopwatch is a race with the
   * input method: too short and the character still lands under a composition,
   * too long and typing feels broken. Retracting has no such parameter. The letter
   * is typed the moment the key is pressed, exactly as it always was, and the one
   * case that was wrong — a composition opening on the very next event — is the
   * one case that pays a visibly cheap price: one Backspace, in the same frame.
   *
   * ## Why the Backspace is safe
   *
   * It edits the page's focused field, which is where the character went, and it is
   * ordered against the preedit that follows it by the panel's own queue: every
   * step this channel carries reaches the Host before the next one is sent, and the
   * Host applies them through a single queue of its own. Measured against real
   * Chrome, "type n, close the preedit, Backspace, preedit n, preedit ni, commit
   * 你" leaves the field holding exactly 你.
   */
  const retractPendingChar = useCallback((): void => {
    const payload = pendingCharRef.current
    if (payload === undefined) return
    pendingCharRef.current = undefined
    const channel = inputChannel
    if (channel === undefined) return
    // The preedit is closed first, because an editing command applies to whatever
    // the page's field currently holds — and with a composition open, that is the
    // preedit, which would be what the Backspace deleted instead.
    channel.deliver({ phase: 'end', data: '', selectionStart: 0, selectionEnd: 0 }, false)
    channel.backspace({ ...BACKSPACE_KEY, modifiers: payload.modifiers })
  }, [])
  const ringTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const [ring, setRing] = useState<{ x: number; y: number; phase: 'down' | 'up' } | undefined>(undefined)
  const [sizeSignal, setSizeSignal] = useState(0)
  // How wide the page is laid out, which is the box width until the Host says
  // the page needs more room. Never narrower once widened — see `nextLayoutWidth`.
  const [layout, setLayout] = useState<ContentWidthState>({ width: 0, seen: 0 })
  const quietUntilRef = useRef(0)
  const layoutRef = useRef(layout)
  // The last size actually announced, or `undefined` before the first. Both
  // dimensions, because either one alone changes the aspect ratio the Host lays
  // the page out at.
  const lastHelloRef = useRef<{ width: number, height: number, session: number } | undefined>(undefined)
  // Bumped on every fresh connection. The Host drops the emulated viewport when
  // its last viewer leaves, and the client cannot observe that directly, so a
  // new connection is the signal that whatever the Host remembers is gone.
  const sessionRef = useRef(0)
  useEffect(() => {
    if (socket.connected) sessionRef.current += 1
  }, [socket.connected])

  const readBox = useCallback((): SurfaceBox => {
    const node = boxRef.current
    if (node === null) return EMPTY_BOX
    const rect = node.getBoundingClientRect()
    return { left: rect.left, top: rect.top, width: rect.width, height: rect.height }
  }, [])

  /* --- The viewport handshake ------------------------------------------------ */

  useEffect(() => {
    const node = boxRef.current
    if (node === null) return
    const sizeRef = { w: 0, h: 0 }
    let timer: ReturnType<typeof setTimeout> | undefined

    // The mount measurement only seeds the record; it raises no signal, because
    // the hello effect below already reports the box as it stands when it first
    // runs, and announcing the same size twice buys nothing but a second chance
    // to be wrong.
    //
    // Every change after that is debounced. The column animates open, so a panel
    // mounting into it would otherwise report a size on its way to its real one,
    // and a viewport locked to an intermediate width is the "wrong ratio that
    // sticks" the user reported.
    const apply = (seed: boolean): void => {
      const rect = node.getBoundingClientRect()
      const next = { w: Math.round(rect.width), h: Math.round(rect.height) }
      if (
        !seed
        && Math.abs(next.w - sizeRef.w) < LIVE_RESIZE_EPSILON_PX
        && Math.abs(next.h - sizeRef.h) < LIVE_RESIZE_EPSILON_PX
      ) return
      sizeRef.w = next.w
      sizeRef.h = next.h
      if (seed) return
      if (timer !== undefined) clearTimeout(timer)
      timer = undefined
      timer = setTimeout(() => { setSizeSignal(n => n + 1) }, LIVE_RESIZE_DEBOUNCE_MS)
    }

    apply(true)
    // Absent in jsdom and in any older embedding; the socket handshake still
    // runs, it just never learns about a later resize.
    if (typeof ResizeObserver !== 'function') return
    const observer = new ResizeObserver(() => { apply(false) })
    observer.observe(node)
    return () => {
      observer.disconnect()
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [])

  // One place that announces geometry, so a resize, a reconnect and the tab's
  // refresh all take the same path.
  //
  // Not gated on `connected`, because the two transports need the viewport at
  // different moments: a socket cannot be told anything before it opens, while
  // a long poll has to carry the viewport on its very first request or the page
  // stays laid out at the headless default for a whole hold window. Sending it
  // always, and letting each transport do what it can with it, is what makes
  // one handshake correct for both.
  useEffect(() => {
    const box = readBox()
    // Re-measured at send time rather than remembered from the observer: the
    // debounce means the last resize is up to 150ms stale, and the Host would
    // then lay the page out at a size the box no longer has.
    //
    // And **not sent at all** while the box has no real size. This panel mounts
    // while the column is still opening, so there is a moment when it is laid out
    // at nothing; `liveHello` clamps such a value to 1, and handing the Host a
    // 1×1 viewport is not a small mistake — the page is re-laid-out to fit it and
    // stays there until something else changes it, which is what the user sees as
    // a stale ratio. Silence is the honest answer: the Host keeps whatever
    // viewport it already has, and the first real measurement arrives with the
    // next observation.
    if (box.width < MIN_REPORTED_VIEWPORT_PX || box.height < MIN_REPORTED_VIEWPORT_PX) return
    // The width, not the box: once a page has been given room it is laid out
    // wider than the panel and the picture is scaled back into it.
    const { width, height } = layoutViewportFor(box, layout.width)
    // Announced once per *size*, not once per render that produced it. The layout
    // width starts unset and is filled in by the first measurement, and without
    // this the surface says the same size to the Host twice on the way up.
    //
    // Both dimensions, not just the width. The box very often changes height
    // while its width stands still — the sidebar is resized vertically, the tab
    // strip wraps to a second line, the diagnostics line is toggled, the composer
    // opens — and a guard that remembered only the width dropped every one of
    // those. The Host then kept the stale height and laid the page out at an
    // aspect ratio that no longer matched the box, which `object-fit: fill`
    // stretched. The height is half of the ratio; it has to be remembered too.
    // Re-announced on every new *session*, not only on every new size.
    //
    // The dedupe exists so the same size is not said twice on the way up. It was
    // comparing geometry across a socket that had been replaced underneath it,
    // and geometry is not the fact that matters: the Host *forgets* the viewport
    // when the last viewer leaves (a closed sidebar, an idle poll, a dropped
    // socket all release the emulation override), and it hands the page back its
    // real window size. The panel's own box has not changed by a pixel in any of
    // those cases, so the guard swallowed the re-announcement and the Host had
    // nothing to restore the ratio from — which is exactly the user's "I reopen
    // the sidebar and the ratio is wrong until I drag it, and switching pages
    // does it too". Dragging changed the size, the guard let that through, and
    // the picture snapped correct: the workaround was the missing message.
    //
    // A new connection is a new conversation, so the remembered geometry is
    // dropped with it. This is deliberately on the session rather than on the
    // frame, because the release is a Host-side lifecycle event the client
    // cannot see, and the reconnect is the only signal it gets.
    //
    // Only a new connection defeats the dedupe, and that is the whole fix: the
    // refresh button re-runs this effect, but it does so on a socket that never
    // dropped, and a socket that never dropped means the Host still holds the
    // viewport it was given — re-sending the same size would be the redundant
    // hello the guard exists to prevent.
    const session = sessionRef.current
    // The remembered size is only usable when it belongs to THIS connection.
    //
    // ## The bug this shape fixes
    //
    // It used to be two statements against one local:
    //
    //     const last = lastHelloRef.current
    //     if (last !== undefined && last.session !== session) lastHelloRef.current = undefined
    //     if (last !== undefined && last.width === width && last.height === height) return
    //
    // The first line cleared the ref, and the second line then consulted the local
    // `last`, which still held the object that had just been discarded. So on the
    // one path this whole mechanism exists for — a reconnect, where the size is
    // identical and only the session differs — the guard found a matching width and
    // height and returned without sending anything. The re-announcement was written,
    // reasoned about, and never reached the wire.
    //
    // Reading the ref once, AFTER the session check, is what makes the two agree: a
    // stale entry reads as `undefined`, which the dedupe treats as "nothing to
    // compare against", which is the truth.
    if (lastHelloRef.current !== undefined && lastHelloRef.current.session !== session) {
      lastHelloRef.current = undefined
    }
    const last = lastHelloRef.current
    if (last !== undefined && last.width === width && last.height === height) return
    lastHelloRef.current = { width, height, session }
    socket.send(liveHello(width, height, liveDpr()))
  }, [socket.connected, sizeSignal, nudgeSignal, readBox, socket.send, layout.width])

  // Widen the layout when the Host keeps reporting that the page needs more room
  // than it has. Three guards, and each of them is load-bearing: the box as a
  // floor, confirmation (never on one sample), and a quiet period after every
  // resize (never on our own reflow's echo).
  //
  // The dependencies are the *frame*, not the width it carries, and that is not an
  // optimisation — using the width made the confirmation guard unreachable. Three
  // consecutive agreeing samples are required, but a page that overflows by the
  // same amount every frame reports the *same number* every frame, so an effect
  // keyed on that number ran exactly once, counted one sample, and stopped. The
  // widening it guarded therefore never happened at all. A new frame is the new
  // sample, so the frame is what the effect has to watch.
  //
  // `sizeSignal` is in the dependencies for the same reason from the other side:
  // the decision depends on the box, and a drag that changes only the box changes
  // nothing else here. Without it the width was decided once and never revisited,
  // which is the user's "it does not adapt the ratio when I resize".
  useEffect(() => {
    const reported = socket.frame?.contentWidth
    const box = readBox()
    if (box.width <= 0) return
    if (Date.now() < quietUntilRef.current) return
    const previous = layoutRef.current
    const next = nextLayoutWidth(previous, reported, box.width)
    // `nextLayoutWidth` returns its input unchanged when the answer is unchanged,
    // so this identity check is what keeps a ~30fps stream from re-rendering.
    if (next === previous) return
    layoutRef.current = next
    setLayout(next)
    // A resize is the one moment this panel may go quiet about widths, so the
    // reflow it triggers cannot be mistaken for the page changing its mind.
    quietUntilRef.current = Date.now() + CONTENT_WIDTH_QUIET_MS
  }, [socket.frame, readBox, sizeSignal])

  // The two halves of "did the picture actually get on screen": the stamp taken
  // the moment a frame arrives, and the image's own load event when it is ready
  // to be painted.
  const arrivedAtRef = useRef(0)
  useEffect(() => {
    if (socket.frame === undefined) return
    arrivedAtRef.current = performance.now()
    recordFrameArrival(arrivedAtRef.current)
  }, [socket.frame?.src])

  /* --- Scale changes --------------------------------------------------------- */

  /**
   * Announce a display-scale change the moment it happens.
   *
   * A scale change alters the capture ratio without altering the box, so nothing
   * else in this surface notices it: no resize fires and no measurement differs.
   * Left to the normal path it would wait out whatever the Host currently has
   * parked - up to its whole three-second budget - and the panel would show a
   * picture at the old ratio for all of it.
   *
   * So it is announced at once, over its own short request. The parked one is
   * deliberately left alone: it is the Host's budget, and cutting it short risks
   * it releasing a viewer it was only holding. One extra round trip turns three
   * seconds into about one frame.
   *
   * `matchMedia` on the current ratio is how a browser announces such a change -
   * there is no event for the ratio itself - and the query is rebuilt after each
   * change, because the one that just fired matched the old value.
   */
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const urgentHello = (): void => {
      const box = readBox()
      const { width, height } = layoutViewportFor(box, layout.width)
      socket.send({ ...liveHello(width, height, liveDpr()), urgent: true })
      watch()
    }
    let query: MediaQueryList | undefined
    function watch(): void {
      query?.removeEventListener('change', urgentHello)
      query = window.matchMedia(`(resolution: ${String(liveDpr())}dppx)`)
      query.addEventListener('change', urgentHello)
    }
    watch()
    return () => { query?.removeEventListener('change', urgentHello) }
  }, [layout.width, readBox, socket.send])
  /* --- Local affordance ------------------------------------------------------ */

  /**
   * The press feedback: a ring at the point of contact, from pointerdown until
   * it has faded.
   *
   * ## Why this is not a cursor
   *
   * This used to draw a dot that followed the pointer and hid the real one. That
   * was a bad trade: the system cursor already answers "did my pointer move?",
   * locally and with the correct hotspot, and a hand-drawn dot threw away the
   * one thing it could have added — the *shape*. A page shows a hand over a
   * link and an I-beam in a field, and swapping that for a featureless circle
   * made this view look worse than any screenshot.
   *
   * What the system cursor genuinely cannot say is "did my click register?" —
   * that answer arrives over a socket and comes back in a frame. So that, and
   * only that, is drawn: a ring for the duration of the press, gone shortly
   * after. The user's own cursor is left alone throughout.
   *
   * It cannot be the page's cursor either, and that is a property of the design
   * rather than of this code: what is on screen is a JPEG, so the page has no way
   * to reach the panel's cursor at all. Mirroring the real one would mean asking
   * the Host to read the computed cursor under the pointer and apply it here,
   * which is a round trip per hover — a feature, not a fix, and deliberately not
   * attempted here.
   */
  const pressRing = useCallback((x: number, y: number, phase: 'down' | 'up'): void => {
    const node = ringRef.current
    if (node !== null) node.style.transform = `translate(${x}px, ${y}px)`
    ringPosRef.current = { x, y }
    setRing({ x, y, phase })
  }, [])

  useEffect(() => () => {
    if (ringTimerRef.current !== undefined) clearTimeout(ringTimerRef.current)
  }, [])

  /* --- Input ----------------------------------------------------------------- */

  const localPoint = useCallback((clientX: number, clientY: number, box: SurfaceBox): { x: number; y: number } => ({
    // Clamped into the box: pointer capture keeps delivering moves after the
    // pointer leaves, and a dot parked outside the surface is a dot the user
    // cannot see.
    x: clamp(clientX - box.left, 0, box.width),
    y: clamp(clientY - box.top, 0, box.height),
  }), [])

  const handlePointerDown = useCallback((event: React.PointerEvent<HTMLDivElement>): void => {
    // The keyboard first, before anything else can take it: a press on a hidden
    // input is also the browser's cue to move focus to another control, and the
    // input method loses its editing host the moment that happens. See
    // `keepKeyboardInSink` for the measurement behind this.
    keepKeyboardInSink(event)
    // A press moves the caret, so the character an earlier press typed is no
    // longer the one a retraction would have to take back. Forgetting it here is
    // what stops a Backspace aimed at that character from deleting whatever the
    // user clicks next to instead.
    pendingCharRef.current = undefined
    const node = boxRef.current
    const box = readBox()
    if (node !== null) {
      try {
        node.setPointerCapture(event.pointerId)
      } catch {
        // A pointer the browser will not capture still gets its press; only a
        // drag that leaves the surface would be lost.
      }
    }
    const point = pagePoint(event.clientX, event.clientY, box, frameRef.current, liveDpr())
    const local = localPoint(event.clientX, event.clientY, box)
    // The click says where the user is typing, so the editing host the OS input
    // method composes into moves there and takes the keyboard — before the first
    // keystroke, which is what lets a Chinese composition start on key one.
    focusSink(local)
    if (ringTimerRef.current !== undefined) {
      clearTimeout(ringTimerRef.current)
      ringTimerRef.current = undefined
    }
    pressRing(local.x, local.y, 'down')
    // The move first: a page whose control only opens on hover has never seen
    // this pointer, so a bare press would land on a closed menu.
    socket.send({ t: 'in', e: mousePayload('mouseMoved', point, event) })
    socket.send({ t: 'in', e: mousePayload('mousePressed', point, event) })
  }, [readBox, localPoint, pressRing, socket.send, focusSink])

  const flushMove = useCallback((): void => {
    if (rafRef.current !== undefined) {
      cancelAnimationFrame(rafRef.current)
      rafRef.current = undefined
    }
    const pending = pendingMoveRef.current
    pendingMoveRef.current = null
    if (pending === null) return
    const point = pagePoint(pending.clientX, pending.clientY, readBox(), frameRef.current, liveDpr())
    socket.send({ t: 'in', e: mousePayload('mouseMoved', point, pending.mouse) })
  }, [readBox, socket.send])

  const handlePointerMove = useCallback((event: React.PointerEvent<HTMLDivElement>): void => {
    const box = readBox()
    if (event.buttons === 0) {
      // No drag in progress: a hover is one message, because the page's own
      // hover state is worth keeping live.
      flushMove()
      const point = pagePoint(event.clientX, event.clientY, box, frameRef.current, liveDpr())
      socket.send({ t: 'in', e: mousePayload('mouseMoved', point, event) })
      return
    }
    // A drag sends one move per animation frame. A mouse can cross the whole
    // surface between two frames, and every one of those samples would cost a
    // round trip to be coalesced on the Host side anyway.
    pendingMoveRef.current = { clientX: event.clientX, clientY: event.clientY, mouse: event }
    if (rafRef.current !== undefined) return
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = undefined
      flushMove()
    })
  }, [readBox, flushMove, socket.send])

  const handlePointerUp = useCallback((event: React.PointerEvent<HTMLDivElement>): void => {
    const box = readBox()
    const point = pagePoint(event.clientX, event.clientY, box, frameRef.current, liveDpr())
    // The move the drag still owed is sent before the release, so the page ends
    // the gesture at the position the user actually let go.
    flushMove()
    const node = boxRef.current
    if (node !== null) {
      try {
        node.releasePointerCapture(event.pointerId)
      } catch {
        // Not captured; nothing to release.
      }
    }
    const local = localPoint(event.clientX, event.clientY, box)
    pressRing(local.x, local.y, 'up')
    if (ringTimerRef.current !== undefined) clearTimeout(ringTimerRef.current)
    // Long enough to register, short enough that it is never in the way.
    ringTimerRef.current = setTimeout(() => {
      ringTimerRef.current = undefined
      setRing(undefined)
    }, 220)
    socket.send({ t: 'in', e: mousePayload('mouseReleased', point, event) })
  }, [readBox, localPoint, flushMove, pressRing, socket.send])

  const handlePointerCancel = useCallback((): void => {
    flushMove()
    if (ringTimerRef.current !== undefined) clearTimeout(ringTimerRef.current)
    ringTimerRef.current = setTimeout(() => {
      ringTimerRef.current = undefined
      setRing(undefined)
    }, 220)
  }, [flushMove])

  // Wheel is attached natively rather than through React: React registers
  // `wheel` on its root as a passive listener, where `preventDefault` is a
  // silent no-op — and without it every scroll gesture also scrolls the
  // sidebar, which is the one thing a control inside the sidebar must not do.
  //
  // ## Why the default is ALWAYS prevented
  //
  // It used to be prevented only when the send succeeded, and the reasoning was
  // sound as far as it went: a control that swallows what it cannot deliver gives
  // the user nothing. What that missed is where the gesture goes instead. The live
  // surface is a fixed, `overflow: hidden` box inside the sidebar column, so it is
  // not itself scrollable — the event's default action therefore scrolls the
  // nearest SCROLLABLE ANCESTOR, which is the shell's conversation column, and the
  // gesture is delivered to the wrong thing entirely.
  //
  // So the gesture belongs to the surface unconditionally, and not losing it is
  // the transport's problem instead of the user's: a wheel the transport refuses
  // is accumulated and replayed as soon as the transport is back. The user gets
  // one of the two acceptable outcomes — the page scrolls, or the page scrolls a
  // moment later — instead of the page being thrown away under them.
  //
  // ## One claim that used to be here, and is not true
  //
  // An earlier version of this comment said the escaped gesture WAS the reported
  // black curtain — that the whole live view had slid up out of sight while the
  // column background came down over it. That was reasoned from the symptom and
  // not from the pixels, and the pixels refute it: in the user's screenshots the
  // panel's own chrome (the tab strip, the URL bar) has not moved at all, and it
  // would have moved with the column. The curtain is INSIDE the picture — frames
  // whose upper region is the page's own background, which is the fault
  // `ScreencastBridge`'s scroll fallback exists for. See
  // `docs/HANDOFF-2026-10-06-flicker.md` and the scroll gate.
  //
  // The unconditional `preventDefault` stays, because it is right for the reason
  // above rather than for the one that was retracted.
  /**
   * Send the scroll distance a refusing transport made us hold, if it will take it.
   *
   * This is the frame-driven half: a reconnect that resumes streaming is the moment
   * the transport is provably back, and the held scroll goes out with that frame.
   * The wheel handler covers the other way a transport comes back — one that is
   * merely idle-but-willing, where nothing arrives to trigger an effect and the
   * very next gesture is the first evidence of it.
   *
   * The held distance is sent ONCE and only as one complete event. Merging it into
   * the next live gesture is the handler's job rather than this one's, because two
   * wheel events in a row would make the page scroll twice: the second would start
   * from wherever the first left it, and the user would see the page move further
   * than they asked.
   */
  const flushOwedWheel = useCallback((): void => {
    const owed = pendingWheelRef.current
    if (owed === undefined) return
    if (!socket.send({ t: 'in', e: wheelPayload(owed.point, { deltaX: owed.deltaX, deltaY: owed.deltaY }, owed.modifiers) })) return
    pendingWheelRef.current = undefined
  }, [socket.send])

  useEffect(() => {
    flushOwedWheel()
  }, [socket.frame, socket.connected, flushOwedWheel])

  useEffect(() => {
    const node = boxRef.current
    if (node === null) return
    const onWheel = (event: WheelEvent): void => {
      event.preventDefault()
      const box = readBox()
      const delta = normalizeWheel(event.deltaX, event.deltaY, event.deltaMode, box.height)
      const point = pagePoint(event.clientX, event.clientY, box, frameRef.current, liveDpr())
      // Whatever was held rides out with this gesture, as ONE event. A transport
      // that is merely idle-but-willing never produces the frame that would wake
      // the effect above, so the next gesture is the first evidence it is back —
      // and splitting the held distance into its own event would make the page
      // scroll twice.
      const held = pendingWheelRef.current
      const outgoing = held === undefined
        ? delta
        : { deltaX: held.deltaX + delta.deltaX, deltaY: held.deltaY + delta.deltaY }
      if (socket.send({ t: 'in', e: wheelPayload(point, outgoing, event) })) {
        pendingWheelRef.current = undefined
        return
      }
      // Refused: the transport has no forward installed right now. Held rather
      // than dropped, and bounded so a long outage cannot grow a queue of
      // thousands of deltas nobody asked for.
      const owed = pendingWheelRef.current
      if (owed === undefined) {
        pendingWheelRef.current = { point, deltaX: delta.deltaX, deltaY: delta.deltaY, modifiers: event }
        return
      }
      owed.deltaX += delta.deltaX
      owed.deltaY += delta.deltaY
      // The anchor follows the latest gesture: a replayed scroll should land under
      // the pointer as it is now, not under where it was when the outage began.
      owed.point = point
      owed.modifiers = event
      const total = Math.abs(owed.deltaX) + Math.abs(owed.deltaY)
      if (total > WHEEL_MAX_OWED_PX) {
        // Keep the most recent of it: the newest deltas describe where the user
        // wants to be, and a replay that starts from a stale position jumps.
        const keep = WHEEL_MAX_OWED_PX / total
        owed.deltaX *= keep
        owed.deltaY *= keep
      }
    }
    node.addEventListener('wheel', onWheel, { passive: false })
    return () => { node.removeEventListener('wheel', onWheel) }
  }, [readBox, socket.send])

  const handleKeyDown = useCallback((event: React.KeyboardEvent<HTMLElement>): void => {
    // An input method's own presses are not keys — they are the candidate
    // process saying "I am working". Forwarding them as text-bearing presses
    // types junk over the composition; forwarding them as bare presses types a
    // stray character. Neither is right, so nothing goes, and the composition
    // channel carries the text instead. Read from the event rather than from
    // `composingRef` alone, because the first press of a composition can be one
    // the input method has already claimed before any `compositionstart`.
    if (composingRef.current || isImeKey(event)) return
    // The character from the previous press is settled here rather than inside the
    // composition handler: reaching the next keystroke means the input method did
    // not claim that press, and the character it typed is the user's to keep.
    // Deliberately no timer — the next key is the only thing that can make a
    // composition out of the last one, and a stopwatch racing the input method is
    // a race with two ways to lose.
    pendingCharRef.current = undefined
    event.preventDefault()
    const payload = keyPayload('keyDown', event)
    // The press goes on the ordered channel, because a retraction may have to
    // follow it and the retraction is only correct if it arrives second.
    sendKey(payload)
    // Only a printable press can be retracted: a key with no character of its own
    // types nothing, so there is nothing for a later Backspace to undo. Remembering
    // it here is what the very next composition event consults. The character
    // itself is already on its way — nothing is delayed, and the one case that used
    // to go wrong pays one Backspace instead.
    if (payload.text !== '') pendingCharRef.current = payload
  }, [sendKey])

  const handleKeyUp = useCallback((event: React.KeyboardEvent<HTMLElement>): void => {
    // The same rule as the press, for the same reason — and note that it is asked
    // of the EVENT rather than of `composingRef`. The input method releases the key
    // *after* it commits, so by the time this arrives the composition is already
    // closed and the ref says false; the press it is releasing, however, is one the
    // page never saw, and a keyUp without its keyDown is a key a page's own held-key
    // tracking never lets go of.
    if (composingRef.current || isImeKey(event)) return
    // A release does not settle anything: the input method releases its key after
    // the commit, so by then the composition has already decided what the press
    // meant. It only has to stay behind the press it belongs to.
    event.preventDefault()
    sendKey(keyPayload('keyUp', event))
  }, [sendKey])

  /* --- IME composition ------------------------------------------------------ */

  const pushComposition = useCallback((phase: CompositionUpdate['phase'], event: React.CompositionEvent<HTMLElement>): void => {
    if (phase === 'start') {
      composingRef.current = true
      compositionRef.current = { data: '', selectionStart: 0, selectionEnd: 0 }
      // The input method has claimed the press before this one, so the character
      // that press typed was never the user's to type — it was the first letter of
      // a pinyin word. Take it back before the preedit below replaces the same
      // letter in the same place. See `retractPendingChar`.
      retractPendingChar()
    } else {
      const { data } = event
      // React's synthetic composition event does not re-declare the selection
      // offsets that the native one carries, so they are read from the native
      // event and default to the end of the text — which is where a caret sits
      // in every composition but the middle of a partially converted one.
      const native = event.nativeEvent as unknown as CompositionSelection
      compositionRef.current = {
        data,
        selectionStart: native.selectionStart ?? data.length,
        selectionEnd: native.selectionEnd ?? data.length,
      }
      // The committed text arrives with the `end`, so nothing is typed again
      // afterwards: a key press here would type the same characters twice.
      if (phase === 'end') composingRef.current = false
    }
    // A composition in progress must never submit anything; only an explicit
    // commit from the strip carries the Enter flag.
    const update: CompositionUpdate = { ...compositionRef.current, phase }
    const channel = inputChannel
    // Through the channel when the panel has installed one, so that the preedit
    // and the retraction in front of it reach the Host on a single ordered route:
    // on the long-poll transport each message is its own HTTP request, and two
    // requests issued at once can be answered in either order. The sender stays as
    // the fallback for a surface mounted without a panel — a harness, or an older
    // host — where composing at all matters more than ordering.
    if (channel === undefined) compositionSender?.(update, false)
    else channel.deliver(update, false)
  }, [])

  const handleCompositionStart = useCallback((event: React.CompositionEvent<HTMLElement>): void => {
    pushComposition('start', event)
  }, [pushComposition])

  const handleCompositionUpdate = useCallback((event: React.CompositionEvent<HTMLElement>): void => {
    pushComposition('update', event)
  }, [pushComposition])

  const handleCompositionEnd = useCallback((event: React.CompositionEvent<HTMLElement>): void => {
    pushComposition('end', event)
  }, [pushComposition])

  // The panel shows the polled `<img>` underneath until the socket is actually
  // streaming; a transparent box on top of it would otherwise swallow the
  // pointer over a view that is not there.
  //
  // ## Why the question is "is there a picture", and neither "is the socket up"
  // nor "has the socket sent a frame"
  //
  // `data-live` decides exactly one thing: whether this box may swallow the
  // pointer, because a transparent box over a picture that is not there would
  // eat every click the user makes on it. The condition that rule needs is
  // "is there a picture on screen", and nothing else.
  //
  // Two earlier answers to that question were each wrong in a different way, and
  // both are recorded here because both were shipped:
  //
  // - `socket.connected && socket.frame !== undefined`. `connected` is not the
  //   question: an input event is addressed to a point in the picture, and the
  //   picture stays on screen and stays correct while the socket reconnects. So
  //   a socket blip silently stopped the wheel and the clicks with the page
  //   perfectly visible and no error shown - the reported "sometimes the wheel
  //   works and sometimes it does not".
  // - `socket.frame !== undefined`. That fixed the blip, and then broke every
  //   session where the live transport never produces a frame at all. The
  //   polled `<img>` is a first-class picture, not a fallback that only appears
  //   before the socket wakes up: the panel keeps showing it whenever the live
  //   view has nothing, and on the Desktop shell it is the ONLY picture there
  //   ever is, because that shell serves the GUI from `dsh-app://` and can
  //   derive no socket URL whatsoever. A box that asked only the socket
  //   therefore stayed `pointer-events: none` for the whole session, over a
  //   page the user could plainly see. Their press went straight through it -
  //   `focusSink` never ran, the page's own field was never focused, and every
  //   message the surface would have sent was never sent - while the operating
  //   system, which knows nothing about any of this, still drew its candidate
  //   window. Hence "我的输入法调用成功了，但是页面里面的输入框却一点反应也没有".
  //
  // So the caller passes the union of both sources, which is a fact the panel
  // already computes for its own rendering decision, and this is the only place
  // that reads it.
  const live = hasPicture
  const frame = socket.frame

  return (
    <div
      ref={boxRef}
      className={css.liveSurface}
      data-dsh-live-surface=""
      data-live={live ? 'true' : 'false'}
      tabIndex={-1}
      aria-label={t('panel.title')}
      title={t('panel.windowOnDesktop')}
      onPointerDown={handlePointerDown}
      // The press's own default action is the browser moving focus, and it runs
      // after the handler above has put the keyboard on the sink. See
      // `keepKeyboardInSink` for the measured sequence and why nothing else here
      // is cancelled.
      onMouseDown={keepKeyboardInSink}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerCancel}
      style={socket.cursor === '' ? undefined : { cursor: socket.cursor }}
      onContextMenu={event => { event.preventDefault() }}
      // The key and composition handlers live here rather than on the sink, and
      // they still fire for every keystroke: the sink is focused, so its events
      // BUBBLE up to this box. One handler for both paths is what keeps "a press
      // is forwarded once" true whether the keyboard is on the sink or, before the
      // first click, on the surface itself.
      onKeyDown={handleKeyDown}
      onKeyUp={handleKeyUp}
      onCompositionStart={handleCompositionStart}
      onCompositionUpdate={handleCompositionUpdate}
      onCompositionEnd={handleCompositionEnd}
      onFocus={() => { /* focus stays where the user put it */ }}
    >
      {/*
        The keyboard's real target, and the whole of the input-method fix.

        The surface is a `div`, and an operating-system input method cannot start
        a composition on an element that is not an editing host. With the surface
        itself holding focus, the first letter of a pinyin word therefore started
        no composition, and the panel spent that letter opening its typing strip
        instead — which the user reported as "还是要输入一点英文才能召唤出上面的
        输入框", one throwaway Latin letter per sentence, plus a strip covering the
        field they were typing into.

        This textarea is the editing host that removes both halves. It is pinned to
        the last press, so the OS candidate window is drawn where the user clicked
        rather than in a corner, and because it is focused from the press onwards
        the very first letter of a composition composes here. Its composition
        events bubble to the handlers above and ride the existing `ime` channel to
        the page, and the key presses themselves are forwarded as keys, so the
        page's own focused field receives the character too.

        It stays invisible on purpose — one pixel, transparent, no border, no
        background, no caret — because the only thing the user should see on top of
        the page is their own input-method window.
      */}
      <textarea
        ref={sinkRef}
        className={css.keyboardSink}
        data-dsh-keyboard-sink=""
        aria-hidden="true"
        tabIndex={-1}
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="off"
        spellCheck={false}
        style={{ left: `${sinkAt.x}px`, top: `${sinkAt.y}px` }}
        onChange={() => {
          // The sink is a conduit, never a document. Anything a browser or an
          // input method manages to write into it is discarded: the text reaches
          // the page through the composition messages the handlers below produce,
          // and leaving characters here would grow a buffer nobody reads — and
          // that a later composition would inherit, which is how a sink like this
          // starts inserting the previous word.
          //
          // NOT cleared while the input method is composing. Emptying an editing
          // host mid-composition tells the IME its own text vanished, and the
          // candidate list is then redrawn from nothing.
          const sink = sinkRef.current
          if (sink !== null && !composingRef.current && sink.value !== '') sink.value = ''
        }}
      />
      {frame !== undefined && (
        <img
          className={css.liveFrame}
          data-dsh-frame=""
          // Deliberately NOT keyed on the layout width.
          //
          // It used to be, so that a widening would mount a fresh image and crossfade
          // into it instead of rescaling the old one. That is what caused the reported
          // flat rectangle: remounting replaces the element, and a freshly-mounted
          // <img> paints nothing until its source has decoded, so every width change
          // blanked the view for part of a frame. A page being scrolled changes its
          // layout width often, so the blank was not rare — it was what the user was
          // looking at while the wheel moved.
          //
          // Left unkeyed, React reuses this element and only its `src` changes — and a
          // browser keeps displaying an <img>'s PREVIOUS picture until the new source
          // is ready. The continuity is native and free; the key was actively
          // destroying it.
          src={frame.src}
          onLoad={() => { recordFrameDecoded(arrivedAtRef.current) }}
          alt={t('panel.screenshot.alt')}
          draggable={false}
        />
      )}
      {ring !== undefined && (
        <span
          ref={ringRef}
          className={css.pressRing}
          data-phase={ring.phase}
          style={{ transform: `translate(${ring.x}px, ${ring.y}px)` }}
          aria-hidden="true"
        />
      )}
    </div>
  )
}
