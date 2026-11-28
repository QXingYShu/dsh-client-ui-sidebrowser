/**
 * CDP screencast as a live view source for the sidebar.
 *
 * Why this exists next to `screenshot-stream.ts`: that module polls a
 * full-resolution PNG on a timer and compares the bytes, which costs a capture
 * on every tick whether or not anything changed, and megabytes per capture when
 * something did. Chrome's screencast inverts both costs — the browser encodes a
 * frame only when the page changes, pushes it as JPEG, and waits for an
 * acknowledgement before producing the next one. An idle page therefore costs
 * the Host nothing at all, and a scrolling page costs only what it is worth
 * showing.
 *
 * What this module is, precisely: a source. It owns the tab a screencast is
 * running on, follows the user's tab switches, applies the viewport the client
 * asked to be mirrored, and hands every frame to whoever is listening. It does
 * not encode, resize, compare, store, or transport anything — a frame is passed
 * through byte-for-byte, because the one thing that would make a live view
 * expensive again is re-touching each picture.
 *
 * The tab switch is the part that cannot be pushed. CDP delivers frames for the
 * session they belong to, so the only way to keep mirroring "whatever the user
 * is looking at" is to notice that the selection moved; hence the ~500 ms poll.
 * It is a poll of the plugin's own tab model (cheap, in-process) rather than of
 * Chrome, and it never launches a browser by itself.
 *
 * @module dsh-sidebrowser/browser/screencast-bridge
 */

import { BrowserError, clampViewportSize, type BrowserDriver, type BrowserTabInfo, type PageViewportFacts, type ScreencastFrameEvent } from './driver.ts'

/** How often the bridge re-reads the tab model while it is running. */
const TAB_POLL_INTERVAL_MS = 500

/**
 * JPEG quality used when the caller does not choose one, and the floor.
 *
 * Measured on the Chrome this plugin ships against, screencasting a text-heavy
 * dark page at 1500x1316 (a 750x658 panel at dpr 2): q=60 averages 245kB a
 * frame, q=85 399kB, q=95 620kB - and the frame production rate does not change
 * across that range, because it is set by how fast Chrome paints, not by how
 * hard the encoder works. Quality here buys clarity with bytes over loopback,
 * and the panel is the only consumer of those bytes.
 *
 * 60 sits below the point where JPEG stops eating thin UI text: it is visibly
 * mush on the small, high-contrast labels a browser page is made of, and no later
 * scaling recovers what the encoder discarded. So the effective quality is
 * clamped UP into this band rather than trusted - a caller (or a hard-coded
 * literal from before this was measured) asking for less gets sharp frames, and
 * one asking for more is honoured up to 100. The honest lever for a cheaper
 * stream is {@link ScreencastBridgeOptions.maxWidth}/{@link ScreencastBridgeOptions.maxHeight}
 * - fewer pixels at the same sharpness per pixel - not a blurrier encoding of
 * the pixels that remain.
 */
const MIN_FRAME_QUALITY = 85

/** Upper bound on the requested quality; past this JPEG has nothing left to give. */
const MAX_FRAME_QUALITY = 100

/** How long one viewport measurement stays good, in milliseconds. */
const VIEWPORT_MEASURE_AGE_MS = 1000

/**
 * How long a burst of resizes is allowed to settle before the screencast is
 * re-armed at the new size.
 *
 * A sidebar drag emits a new size per animation frame, and every re-arm costs a
 * stop/start cycle. Long enough to cover the gap between two drag frames and the
 * pause at the end of a drag; short enough that letting go of the sidebar shows
 * the sharp picture before the user looks away from it.
 */
const REARM_DEBOUNCE_MS = 180

/**
 * How much bigger the panel must get before a running screencast is re-armed.
 *
 * ## Why this is a ratio and not a pixel count
 *
 * Re-arming costs a stop/start cycle, and the panel is never truly still: the
 * sidebar's own ResizeObserver applies a 2 px epsilon and a 150 ms debounce, so a
 * size that reaches this bridge has already had the sub-pixel noise filtered out —
 * but a *deliberate* wobble still gets through. The quality gate drives exactly
 * that case: it oscillates the panel by ±3 px and asserts that a resize never costs
 * a teardown. A fixed 2 px slack failed it, and the failure was real rather than a
 * test artifact: a panel being nudged by 3 px teared the stream down and rebuilt
 * it, blanking the picture to serve a 0.5% improvement nobody can see.
 *
 * So the threshold is perceptual: the frame only has to be re-armed when the panel
 * has outgrown the caps by enough that the upscale would be visible. Two percent of
 * the edge is below the point where a JPEG at quality 90 shows resampling at all,
 * and well above the noise floor of a resize.
 *
 * The FLOOR is what keeps this meaningful on a small panel: 2% of a 200 px edge is
 * 4 px, and a 4 px floor would re-arm on noise the moment someone made the sidebar
 * narrow. The CEILING keeps it meaningful on a large one: 2% of a 4000 px edge is
 * 80 px, which would let the picture soften noticeably before anything reacted.
 *
 * The floor is also never allowed below {@link REARM_MIN_SLACK_PX}, so the one case
 * this must always exclude — the ±3 px wobble — is excluded at every ratio.
 */
const REARM_SLACK_RATIO = 0.02

/** The smallest re-arm threshold, in device pixels. See {@link REARM_SLACK_RATIO}. */
const REARM_MIN_SLACK_PX = 8

/** The largest re-arm threshold, in device pixels. See {@link REARM_SLACK_RATIO}. */
const REARM_MAX_SLACK_PX = 48

/**
 * The re-arm threshold for one edge of the running stream, in device pixels.
 *
 * Measured against the ARMED caps rather than the panel, because those are what
 * the frames are actually limited to: the question "would a bigger frame be
 * visible?" is a question about the picture being produced, not about the box it
 * is being drawn into.
 * @param armedEdge - the capped width or height the running stream was started with.
 * @returns the slack for that edge, clamped into the band above.
 */
function rearmSlackPx(armedEdge: number): number {
  const scaled = Math.round(Math.max(0, armedEdge) * REARM_SLACK_RATIO)
  return Math.min(Math.max(scaled, REARM_MIN_SLACK_PX), REARM_MAX_SLACK_PX)
}

/**
 * How long after the last wheel the capture fallback keeps running.
 *
 * A gesture is not over when the events stop: the compositor is still catching
 * up on tiles it has not rasterised yet, which is the state the fallback exists
 * to avoid presenting. Long enough to cover that tail, short enough that the
 * screencast — which costs nothing while the page is still — takes over again
 * promptly.
 */
const SCROLL_SETTLE_MS = 250

/**
 * The capture loop's interval, in milliseconds: about 15 frames a second.
 *
 * Measured on this machine, one `Page.captureScreenshot` at 536x757 CSS pixels
 * (804x1136 at the panel's 1.5 ratio) takes 21.9 ms at the median and 30.4 ms at
 * the 95th percentile, round trip included. 66 ms therefore leaves better than
 * 2x headroom over the p95, and the loop is serial anyway: a capture that
 * outlives its tick makes that tick a no-op rather than queueing a second.
 *
 * This is deliberately well below the screencast's own 30 fps ceiling. The
 * fallback is the expensive path, it only runs during a gesture, and a picture
 * that lags the wheel by 66 ms is a picture of a page that is still moving.
 */
const SCROLL_CAPTURE_INTERVAL_MS = 66

/**
 * Consecutive capture failures after which the fallback stands down.
 *
 * A browser that has gone away, a dead CDP session, a page that reports no
 * viewport: none of them are fixed by capturing again, and every attempt costs a
 * round trip while the client gets nothing. Three is enough to ride out one
 * transient failure and short enough that a broken browser stops being asked.
 */
const SCROLL_CAPTURE_FAILURES = 3

/**
 * How long after a wheel the page is still allowed to be catching up, in ms.
 *
 * A wheel moves the compositor before the newly exposed region is rasterised, so a
 * frame taken in that window carries a band of the page's own background across the
 * top whose height is exactly the wheel's delta: measured on one wheel, a 40px
 * scroll banded 8.0% of the frame, 160px 31.9%, 400px 79.7%. Every wait of 60 ms or
 * more after that wheel was clean while the wait of 0 was not, so the band heals
 * somewhere inside those 60 ms — and 60 is the smallest interval measured clean,
 * hence the value here.
 *
 * Both capture and screencast are banded at the same instant, so no choice of
 * source avoids this; the only thing that helps is not asking for a picture of a
 * page that has not finished painting.
 *
 * What it costs: ticks landing inside this window are skipped, not captured and
 * then dropped, because the point is not to ask for a picture of a page that is
 * mid-paint at all. A gesture whose wheels are spaced wider than the window (the
 * measured gate gesture spaces them 90 ms apart) still publishes roughly one frame
 * in three; a gesture whose wheels arrive faster than the window suppresses every
 * tick and the panel holds its last frame until the wheels stop — at which point
 * {@link ScreencastBridge.stopScrollFallback} publishes a settled frame. Showing a
 * stale picture during a fast flick is the lesser fault: it is what the screencast
 * itself would do, where a band is a wrongly-painted picture that persists.
 */
const SCROLL_PAINT_SETTLE_MS = 60

/**
 * Set `SIDEBROWSER_SCROLL_MODE=0` to keep the screencast for scroll gestures.
 *
 * Two callers. The scroll gate's control needs the pre-fix behaviour to be
 * reachable, because a gate that only ever sees the fixed behaviour cannot show
 * that the fix is what changed the outcome — and a user whose browser reacts
 * badly to the fallback needs a way to turn it off without a rebuild.
 *
 * Read once at module load: this is a property of the process, not of a bridge,
 * and re-reading it would imply it can change under a running live view.
 */
const SCROLL_FALLBACK_DISABLED = process.env.SIDEBROWSER_SCROLL_MODE === '0'

/**
 * Largest frame edge the bridge will ask for, in device pixels.
 *
 * A safety net for a nonsensical panel, not a cost control. It sits far above
 * anything a display produces, deliberately: measured, a 2000x2500 CSS page at
 * 2x wants a 4000x5000 frame, and a cap of 4000 there produced 3200x4000 —
 * smaller than the panel's own device size, which softens the picture AND leaves
 * the client unable to map clicks against the frame. Chrome's own ceiling is
 * higher still (a 4000x4000 page at 3x yields 6000x8000), so it is left to be
 * the thing that clamps first.
 */
const MAX_FRAME_EDGE_PX = 8192

/**
 * Clamp a requested JPEG quality into the band the live view stays legible at.
 * @param quality - the requested quality, or undefined for the default.
 * @returns the effective quality, an integer in {@link MIN_FRAME_QUALITY}..{@link MAX_FRAME_QUALITY}.
 */
export function clampFrameQuality(quality: number | undefined): number {
  if (quality === undefined || !Number.isFinite(quality)) return MIN_FRAME_QUALITY
  return Math.min(Math.max(Math.round(quality), MIN_FRAME_QUALITY), MAX_FRAME_QUALITY)
}

/** One pushed frame, with the pixel size the sidebar needs to scale it. */
export interface ScreencastFrame {
  /** base64 JPEG data, no `data:` prefix */
  data: string
  /**
   * The frame's true pixel width.
   *
   * That is `window.innerWidth` times the ratio Chrome rendered at, so it
   * INCLUDES the scrollbar — which is what the picture shows. For mapping a click
   * onto the page, {@link ScreencastFrame.viewport} is the number to use instead.
   */
  width: number
  /** The frame's true pixel height, on the same terms as {@link ScreencastFrame.width}. */
  height: number
  tabId: string
  /**
   * What the page thinks its own geometry is, once measured.
   *
   * Absent until the first measurement lands. It is measured on the poll rather
   * than per frame, so it can predate the frame carrying it by up to one poll
   * interval — which costs nothing: the layout viewport moves only with a resize,
   * and the content width only with a reflow that a frame follows anyway.
   */
  viewport?: PageViewportFacts
  /**
   * How this frame was produced.
   *
   * Two paths produce frames and only one of them is trustworthy during a scroll
   * gesture: a screencast presents whatever the compositor last presented, which
   * can be a partially rasterised surface, while a capture makes Chrome produce a
   * frame. Saying which one this is costs nothing here and is the only way a
   * client — or a gate — can tell the fallback actually engaged.
   *
   * Absent means `screencast`: every frame had that origin until the fallback
   * existed, so a reader that does not care needs no change.
   */
  source?: ScreencastFrameSource
}

/** Which of the two paths produced a frame. See {@link ScreencastFrame.source}. */
export type ScreencastFrameSource = 'screencast' | 'capture'

/** The viewport the client wants the mirrored page to be rendered at. */
export interface ScreencastViewport {
  /** Viewport width in CSS pixels. */
  width: number
  /** Viewport height in CSS pixels. */
  height: number
  /** Device pixel ratio; values outside 1-3 are clamped. */
  deviceScaleFactor: number
}

/** Receives every frame pushed while the bridge is running. */
export type ScreencastListener = (frame: ScreencastFrame) => void

/** Notified when the bridged screencast moves to a different tab. */
export type ScreencastTabListener = (tabId: string) => void

/** Options for {@link ScreencastBridge}. */
export interface ScreencastBridgeOptions {
  /** JPEG quality for pushed frames, 0-100. */
  quality?: number
  /** Largest frame width Chrome may produce, in pixels. */
  maxWidth?: number
  /** Largest frame height Chrome may produce, in pixels. */
  maxHeight?: number
  /** Push only every Nth frame; 1 pushes every frame. */
  everyNthFrame?: number
  /** Receives failures the bridge absorbed rather than threw. */
  onError?: (error: Error) => void
}

/** The tab a running screencast belongs to, and the identity that made it change. */
interface ScreencastTarget {
  /**
   * Tab id plus session id, compared as one value.
   *
   * The session id belongs in here because a tab whose renderer was swapped is
   * the same tab with a different address: keying on the id alone would leave a
   * screencast aimed at a session Chrome no longer sends frames for, and the
   * live view would simply go quiet with nothing to report.
   */
  key: string
  /** Driver-assigned tab id, for addressing commands. */
  tabId: string
}

/** A pixel size, used for the frame metadata and its fallbacks. */
interface PixelSize {
  width: number
  height: number
}

/**
 * The scroll fallback's own state, kept together so it cannot half-exist.
 *
 * `inFlight` is what makes the loop serial: a capture that outlives its tick must
 * skip that tick rather than start a second, because two captures in flight
 * produce two frames of two different moments and the later one may well be the
 * older picture.
 */
interface ScrollFallback {
  /** Re-armed by every wheel; firing means the gesture is over. */
  settle: NodeJS.Timeout | undefined
  /** Drives the capture loop. */
  tick: NodeJS.Timeout | undefined
  /** True while one capture is on the wire. */
  inFlight: boolean
  /** Consecutive failures; at {@link SCROLL_CAPTURE_FAILURES} the fallback stands down. */
  failures: number
  /**
   * When the newest wheel was noted, in ms, for the {@link SCROLL_PAINT_SETTLE_MS}
   * window. A capture asked for inside that window is a picture of a page that has
   * not finished painting it, so the tick is skipped rather than published.
   */
  lastWheelAt: number
  /**
   * Set once the gesture is over and exactly one closing capture has been asked
   * for. It is the frame that stays on the panel, so it must be a picture of a
   * page that has gone still — which is why it is taken after the gesture rather
   * than during it. Nothing else may be published after it.
   */
  closing: boolean
}

/**
 * Runs one CDP screencast on whichever tab is selected, and publishes its frames.
 *
 * Lifecycle is `start()` / `stop()`, bracketed so a Host effect can tear the
 * live view down cleanly; `dispose()` additionally makes the bridge unusable,
 * which is what plugin shutdown calls. `start()` is deliberately forgiving —
 * the sidebar routinely connects before the browser exists — and reports "no
 * page yet" by doing nothing, because throwing there would mean a live view that
 * can never recover on its own.
 *
 * Note for callers: `stop()` drops the registered listeners and the requested
 * viewport along with the screencast, so a bridge that is started again has to
 * have both registered again. That is what makes teardown a complete release —
 * no base64 frames, no viewport, and no callbacks left holding a reference to a
 * transport that is going away.
 *
 * Sharpness: a frame is only as good as the pixels Chrome produced for it. The
 * bridge therefore does two things beyond owning the screencast — it asks the
 * driver to render Chrome's surface at the panel's device pixel ratio (which is
 * a launch property, see `BrowserDriver.setDeviceScaleFactor`), and it publishes
 * each frame with its TRUE pixel size rather than Chrome's device-independent
 * one, so the client can tell a retina picture from a small one instead of
 * enlarging the latter.
 */
export class ScreencastBridge {
  /** The driver the screencast and the tab model come from. */
  private readonly driver: BrowserDriver

  /** Encoder options handed to Chrome when a screencast starts. */
  private readonly quality: number
  private readonly maxWidth: number | undefined
  private readonly maxHeight: number | undefined
  private readonly everyNthFrame: number | undefined

  /** Error reporter supplied at construction. */
  private readonly onError: ((error: Error) => void) | undefined

  /** Frame consumers; cleared by {@link ScreencastBridge.stop}. */
  private readonly listeners = new Set<ScreencastListener>()

  /** Tab-change consumers; cleared by {@link ScreencastBridge.stop}. */
  private readonly tabListeners = new Set<ScreencastTabListener>()

  /** Releases the driver's frame subscription while the bridge is running. */
  private disposeFrames: (() => void) | undefined

  /** Releases the driver's selection subscription while the bridge is running. */
  private disposeSelection: (() => void) | undefined

  /** Releases the driver's scroll subscription while the bridge is running. */
  private disposeScroll: (() => void) | undefined

  /**
   * The scroll fallback's state, while a gesture has it running.
   *
   * Undefined is the ordinary case: the screencast is what presents frames, and
   * this exists only for the window in which the screencast is untrustworthy.
   */
  private scroll: ScrollFallback | undefined

  /** The tab-following timer, while the bridge is running. */
  private timer: NodeJS.Timeout | undefined

  /** The tab currently being streamed, and the identity that selected it. */
  private target: ScreencastTarget | undefined

  /** The last viewport the client asked to be mirrored, re-applied on every tab switch. */
  private viewport: ScreencastViewport | undefined

  /**
   * The tab {@link viewport} was last applied to, so an unchanged size is not
   * re-sent in front of every switch. Cleared whenever the viewport changes or
   * its tab goes away.
   */
  private viewportTabId: string | undefined

  /**
   * The frame caps the RUNNING screencast was created with, in device pixels.
   *
   * A running screencast cannot be re-armed: `Page.startScreencast` answers
   * `Screencast is already active`, and the frame size stays capped by whatever
   * the stream was created with. Measured on this Chrome, emulating a 900x1447
   * CSS viewport under a stream armed with a 1120x1800 cap produced 1119x1800
   * frames where the correct size is 1350x2171 — the picture really was
   * downsampled to the old cap, and the client had to enlarge it back to fill
   * the panel. That is the reported blur, and it is intermittent for a reason:
   * widening the sidebar while the stream is running hits the stale cap, while
   * widening it with the stream stopped (a collapsed column, an idle release)
   * arms fresh caps and looks correct.
   */
  private armedCaps: { width: number, height: number } | undefined

  /** Coalesces a burst of resizes into one re-arm. */
  private rearmTimer: NodeJS.Timeout | undefined

  /** Set while a re-arm is stopping/starting, so two cannot interleave. */
  private rearming: Promise<void> | undefined

  /**
   * The ratio Chrome is actually producing frames at, as reported by the driver.
   *
   * Starts at 1 and is only raised once the driver confirms it, so a browser the
   * driver could not restart at the requested ratio publishes 1x frames rather
   * than claiming a sharpness it does not have.
   */
  private frameScale = 1

  /** Set once the driver has been asked for a ratio, so it is asked once. */
  private ratioSettled = false

  /** Last known frame size per tab, used only when Chrome sends no metadata. */
  private readonly lastSizes = new Map<string, PixelSize>()

  /**
   * The page's own geometry, as measured on the poll and carried with each frame.
   *
   * Refreshed at most once a second and immediately whenever the viewport changes,
   * because that is the only event that can move the layout viewport; the content
   * width moves on a reflow, which the next poll catches and a following frame
   * will show.
   */
  private viewportFacts: PageViewportFacts | undefined

  /** When {@link viewportFacts} was last measured. */
  private viewportMeasuredAt = 0

  /** Whether the bridge believes it is running. */
  private active = false

  /** Set once {@link ScreencastBridge.dispose} has run. */
  private disposed = false

  /** Set while a re-sync is in flight, so two cannot interleave. */
  private syncing = false

  /** Set when a re-sync was asked for while one was already running. */
  private resyncRequested = false

  /** Last reported message, so an unchanged failure is not re-reported every tick. */
  private lastErrorMessage: string | undefined

  /**
   * @param driver - the browser driver owning the selected tab.
   * @param options - encoder bounds and error reporting.
   */
  constructor(driver: BrowserDriver, options: ScreencastBridgeOptions = {}) {
    this.driver = driver
    this.quality = clampFrameQuality(options.quality)
    this.maxWidth = options.maxWidth
    this.maxHeight = options.maxHeight
    this.everyNthFrame = options.everyNthFrame
    this.onError = options.onError
  }

  /**
   * Start (or re-sync) the live view.
   *
   * With no page open yet this is a no-op rather than a failure: the sidebar
   * connects before the browser does, and the poll picks the tab up as soon as
   * one exists. Calling it while already running re-syncs to whatever is
   * selected now — which is how a caller forces a switch it made itself rather
   * than waiting out the poll interval.
   *
   * @returns void.
   * @throws {BrowserError} with code `disposed` when the bridge has been disposed.
   */
  async start(): Promise<void> {
    if (this.disposed) throw new BrowserError('disposed', 'the screencast bridge has been disposed')
    if (this.active) {
      await this.sync()
      return
    }
    this.active = true
    this.subscribe()
    await this.sync()
    this.startTimer()
  }

  /**
   * Stop the screencast and release everything it held.
   *
   * The local teardown is SYNCHRONOUS: the timer, the frame subscription, the
   * listeners, the retained viewport and the target are all gone by the time
   * this returns, so a caller that ignores the promise still gets a bridge that
   * is completely detached.
   *
   * The Chrome-side stop is DISPATCHED in this same tick — before the promise
   * even exists — and the promise settles when Chrome answers. Both halves earn
   * their place. Dispatching synchronously is what puts `Page.stopScreencast` on
   * the wire ahead of a replacement source's `Page.startScreencast`; the promise
   * is there for a caller that would rather wait for the acknowledgement. A
   * gateway that swaps sources awaits neither, which is precisely why the
   * ordering cannot be left to somebody remembering to await.
   *
   * The tab model is polled, not watched, so clearing the timer here is what
   * stops the bridge from restarting the screencast it just stopped.
   * @returns a promise settling when the stop has been acknowledged, or at once
   * when there was nothing to stop. Ignoring it is safe.
   */
  stop(): Promise<void> {
    this.active = false
    if (this.timer !== undefined) {
      clearInterval(this.timer)
      this.timer = undefined
    }
    if (this.rearmTimer !== undefined) {
      clearTimeout(this.rearmTimer)
      this.rearmTimer = undefined
    }
    this.disposeFrames?.()
    this.disposeFrames = undefined
    this.disposeSelection?.()
    this.disposeSelection = undefined
    this.disposeScroll?.()
    this.disposeScroll = undefined
    // Before the listeners are cleared, so a capture that is already in flight
    // cannot publish into a set that is being emptied.
    this.stopScrollFallback()
    const running = this.target
    this.target = undefined
    this.armedCaps = undefined
    this.viewport = undefined
    this.viewportTabId = undefined
    this.lastSizes.clear()
    this.listeners.clear()
    this.tabListeners.clear()
    this.lastErrorMessage = undefined
    if (running === undefined) return Promise.resolve()
    return this.driver.stopScreencast(running.tabId).catch((error: unknown) => {
      // A driver being disposed underneath this teardown refuses the stop, and a
      // browser that is already gone has nothing left streaming — both are the
      // shutdown working as intended rather than faults worth putting in front
      // of whoever is watching the log.
      if (error instanceof BrowserError && (error.code === 'disposed' || error.code === 'not-attached' || error.code === 'tab-not-found' || error.code === 'no-tab')) return
      this.report(error)
    })
  }

  /**
   * Subscribe to pushed frames.
   *
   * Delivery is synchronous and in order; a listener that throws is isolated so
   * the others still see the frame, exactly as the CDP client's own handler
   * dispatch behaves.
   * @param listener - called for each frame Chrome pushes.
   * @returns a disposer removing this listener; safe to call more than once.
   */
  onFrame(listener: ScreencastListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /**
   * Subscribe to "the live view now shows a different tab".
   *
   * Separate from the frame channel on purpose: a transport needs to drop a
   * picture it is still holding for the previous page before the first frame of
   * the next one arrives, and no frame is guaranteed to arrive at that moment.
   * @param listener - called with the new tab id after the screencast moves.
   * @returns a disposer removing this listener; safe to call more than once.
   */
  onTabChange(listener: ScreencastTabListener): () => void {
    this.tabListeners.add(listener)
    return () => {
      this.tabListeners.delete(listener)
    }
  }

  /**
   * Ask the mirrored page to render at this viewport, or clear the override.
   *
   * The request is REMEMBERED, not merely applied: the same viewport has to be
   * re-applied to every tab the bridge moves to, or the sidebar would suddenly
   * be mirroring one page at its sidebar size and the next one at its full
   * desktop size.
   *
   * With no live tab there is nothing to address the emulation command at, so
   * the request is stored and applied when a tab appears — the same "the
   * sidebar got there first" case {@link ScreencastBridge.start} handles. With
   * a live tab the driver's error is NOT absorbed: a caller that asked for a
   * size deserves to learn it was refused, and it costs nothing here because a
   * refusal only affects resolution.
   *
   * The size is clamped to the same band the driver applies, so a nonsense
   * measurement from a panel mid-resize cannot reach Chrome as one.
   *
   * The device ratio is applied FIRST, and through the driver rather than
   * through the emulation command: a screencast frame is only as sharp as the
   * surface Chrome produced, and that surface's scale is a launch property. The
   * driver may therefore restart the browser to change it, in which case the
   * screencast is re-armed (and the viewport re-applied) by the tab poll a
   * moment later rather than here.
   * @param viewport - the viewport to mirror, or undefined to clear the override.
   * @returns void.
   * @throws {BrowserError} when Chrome refuses the override on a live tab.
   */
  async setViewport(viewport: ScreencastViewport | undefined): Promise<void> {
    this.viewport = viewport === undefined ? undefined : clampViewportSize(viewport)
    // A released override is a fresh start for the per-tab bookkeeping: the page
    // is back at its real size, so no tab may be considered "already told".
    if (this.viewport === undefined) this.viewportTabId = undefined
    // A cleared override hands the page its real size back; the ratio stays as
    // it is, because it describes the panel rather than the page.
    if (this.viewport !== undefined) await this.applyRenderRatio(this.viewport.deviceScaleFactor)
    const tabId = this.target?.tabId
    if (tabId === undefined) return
    await this.driver.setDeviceMetrics(this.viewport, tabId)
    this.viewportTabId = tabId
    this.lastErrorMessage = undefined
    // Remembered in the same unit frames are published in.
    if (this.viewport !== undefined) this.lastSizes.set(tabId, this.deviceFrameSize() ?? { width: this.viewport.width, height: this.viewport.height })
    // A panel that just grew has outgrown the caps the running stream was armed
    // with, and a running stream cannot be re-armed in place. Checked here rather
    // than left to the poll so a resize is answered at once instead of up to a
    // whole tick later — which is the difference between "the picture is sharp
    // when I let go" and "the picture is sharp a moment later".
    void this.rearmIfUndersized(tabId)
  }

  /**
   * Make Chrome produce frames at the panel's device pixel ratio.
   *
   * The screencast arrives at the client's true pixel size only when this
   * succeeded, so `frameScale` is what the bridge reports and sizes frame caps
   * against. A ratio the driver could not apply (an adopted browser it may not
   * restart) leaves it at 1: publishing 1x frames as 2x would be worse than
   * publishing them truthfully, because a client that believes a frame is
   * twice the size of its box maps every click to the wrong page coordinate.
   *
   * Asking for a ratio the driver already has is free — it answers from memory.
   * When it really does restart the browser, the screencast dies with it and the
   * tab poll re-arms on the page that comes back, re-applying the viewport at
   * the new resolution.
   * @param scale - the ratio the client reported.
   * @returns void.
   */
  private async applyRenderRatio(scale: number): Promise<void> {
    // Asked once per distinct ratio: a failed attempt must not turn every panel
    // resize into another restart request.
    if (this.ratioSettled && scale === this.frameScale) return
    this.ratioSettled = true
    const before = this.frameScale
    try {
      this.frameScale = await this.driver.setDeviceScaleFactor(scale)
      this.lastErrorMessage = undefined
    } catch (error) {
      this.report(error)
      return
    }
    // A ratio the driver can only change by restarting Chrome: the tab being
    // streamed died with the old process, so the bridge stops addressing it and
    // re-arms immediately rather than waiting for the next poll tick - the panel
    // is looking at a blank surface in between. A driver that recorded the ratio
    // without a browser running answers with what the next launch will produce,
    // which also differs from the previous value; nothing is running in that case,
    // so there is no target to drop.
    if (this.frameScale !== before && this.target !== undefined) {
      this.target = undefined
      if (this.active) await this.sync()
    }
  }

  /**
   * Whether the bridge believes it is streaming.
   *
   * True even when no tab exists yet: the bridge is running and will start as
   * soon as one appears, which is the state a client cares about (it should not
   * ask for a frame source it does not have).
   * @returns true between {@link ScreencastBridge.start} and {@link ScreencastBridge.stop}.
   */
  get running(): boolean {
    return this.active
  }

  /**
   * Stop the bridge for good.
   *
   * Idempotent, and terminal: a disposed bridge will not stream again, so a late
   * `start()` from a racing effect fails loudly instead of resurrecting a
   * screencast whose transport is gone.
   * @returns void.
   */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.stop()
  }

  /**
   * Whether Chrome is restarting, right now, for any reason.
   *
   * A pass-through to the driver, which is where the restart actually happens -
   * deliberately no second copy of this state, because two of them would
   * eventually disagree and the panel would be warned about a restart that is
   * not happening (or not warned about one that is).
   *
   * Worth surfacing to the user: a restart is destructive and takes a couple of
   * seconds during which there is no page to show, so the panel should say what
   * is about to happen instead of showing a blank frame. Read it on a poll for
   * a state route; this is a method rather than a property so a state route can
   * read it without the caller wondering whether the value is live or captured.
   * @returns true while Chrome is restarting; false once it settles, including
   * when the restart failed or the driver was disposed underneath it.
   */
  isRestarting(): boolean {
    return this.driver.isRestarting()
  }

  /**
   * Subscribe to restart transitions.
   *
   * Unlike the frame subscriptions, this one survives {@link ScreencastBridge.stop}:
   * the restart belongs to the browser rather than to a frame stream, and a
   * consumer reporting browser-level state is usually watching across viewer
   * churn. Transitions only — read {@link ScreencastBridge.isRestarting} for the
   * level, including right after a subscription (which is not replayed).
   * @param listener - called with true when a restart begins, false when it settles.
   * @returns a disposer removing this listener; safe to call more than once.
   */
  onRestartChange(listener: (restarting: boolean) => void): () => void {
    return this.driver.onRestartChange(listener)
  }

  /** Register the one driver frame subscription the bridge needs. */
  private subscribe(): void {
    if (this.disposeFrames !== undefined) return
    this.disposeFrames = this.driver.onScreencastFrame((event, tabId) => {
      this.publish(event, tabId)
    })
    // Follow the selection the moment it moves rather than on the next tick.
    //
    // The poll below IS the reconciliation path and stays: a selection can move
    // for a reason this driver never hears about, and the poll is what notices.
    // But the ordinary case — the user clicks a tab chip — is a thing the driver
    // did itself, and making the user wait up to a whole poll interval for their
    // own click is what made switching pages feel slow. Worse, two clicks inside
    // one interval collapse into a single transition, so the first click looks
    // like it did nothing at all.
    //
    // `sync()` is already re-entrant (a tick landing on a running one collapses
    // into one extra pass), so this cannot interleave two switches.
    //
    // Read structurally, because it is an enhancement and not a requirement: a
    // driver that does not offer it keeps working exactly as before, on the poll.
    // Subscribed before the early return below, and independent of it: the two
    // enhancements are unrelated, and a driver offering one but not the other
    // must still get whichever it does offer.
    this.subscribeToScroll()
    const subscribe = (this.driver as { onSelectionChange?: (listener: (tabId: string | undefined) => void) => () => void }).onSelectionChange
    if (typeof subscribe !== 'function') return
    this.disposeSelection = subscribe.call(this.driver, () => {
      if (this.active) void this.sync()
    })
  }

  /**
   * Follow scroll gestures, so the frames during one come from a capture.
   *
   * Read structurally for the same reason the selection subscription above is: a
   * driver that cannot report scrolls keeps a working live view, it simply keeps
   * the screencast throughout. That is the old behaviour, not a broken one.
   */
  private subscribeToScroll(): void {
    const subscribe = (this.driver as { onUserScroll?: (listener: () => void) => () => void }).onUserScroll
    if (typeof subscribe !== 'function') return
    this.disposeScroll = subscribe.call(this.driver, () => {
      this.noteScrollActivity()
    })
  }

  /**
   * A scroll gesture reached the page, so stop trusting the screencast for it.
   *
   * ## Why a gesture needs a different path at all
   *
   * A screencast presents whatever the compositor last presented. While a page
   * scrolls that can be a partially rasterised surface: a band of the page's own
   * background where content has not been drawn, or two scroll positions visible
   * at once. Measured on deepseek.com through this plugin's own route: 22 of 60
   * frames carried a band of at least 15%, the rate rose with scroll depth from
   * 0% at the top of the document to 100% at the bottom, and an independent
   * `Page.captureScreenshot` at the same instant was clean in 6 of 6 comparisons.
   * A capture makes Chrome produce a frame instead of handing over the last one,
   * which is why the same moment is correct on that path.
   *
   * ## What it costs, and why the trade is worth it
   *
   * Measured, one capture is 21.9 ms at the median, so the loop below is bounded
   * at ~15 fps and serial; the screencast's own ceiling is ~30 fps. The fallback
   * therefore halves the frame rate for the length of the gesture and nothing
   * else — and it is only ever the gesture, because a still page needs no frames
   * at all on either path.
   *
   * ## Why the screencast is not stopped
   *
   * Stopping and restarting it re-applies the device metrics and, when the ratio
   * changes, restarts Chrome — losing scroll position and SPA state — and it would
   * put `Page.stopScreencast`/`startScreencast` in the middle of a gesture the
   * user is watching. Suppressing its frames costs nothing and leaves no state to
   * put back.
   */
  private noteScrollActivity(): void {
    // See {@link SCROLL_FALLBACK_DISABLED}: the off switch exists for the gate's
    // control and for a user whose browser dislikes the fallback.
    if (SCROLL_FALLBACK_DISABLED) return
    // Without a running screencast this bridge is not what presents frames, so
    // there is nothing to fall back from and a capture would be a second opinion
    // racing whoever actually owns the live view.
    if (!this.active || this.target === undefined) return
    const fallback = this.scroll ?? this.beginScrollFallback()
    // Timestamped here rather than at capture time: what matters is when the page
    // was last asked to move, and a tick only learns about it afterwards.
    fallback.lastWheelAt = Date.now()
    // A wheel arriving while the closing frame was being waited for or taken means
    // the gesture is under way again: that frame is no longer the end of anything,
    // and the loop it stood down has to be started again. Without this a wheel that
    // lands during the closing wait would leave the gesture with no capture loop at
    // all — the fallback suppressing the screencast and nothing replacing it.
    if (fallback.closing || fallback.tick === undefined) {
      fallback.closing = false
      this.armCaptureLoop(fallback)
    }
    // Re-armed by every wheel, so it fires only once the gesture is really over.
    if (fallback.settle !== undefined) clearTimeout(fallback.settle)
    fallback.settle = setTimeout(() => {
      this.stopScrollFallback(true)
    }, SCROLL_SETTLE_MS)
    // The Host must not be held open by a live view during shutdown.
    fallback.settle.unref?.()
  }

  /**
   * Start the capture loop, and the suppression that goes with it.
   *
   * Deliberately does NOT capture immediately: the wheel that raised this has only
   * just been dispatched, so a capture now would usually race the page's own
   * repaint and publish a picture of the moment before the scroll.
   * @returns the fallback's state, for the caller to arm its settle timer on.
   */
  private beginScrollFallback(): ScrollFallback {
    const fallback: ScrollFallback = {
      settle: undefined,
      tick: undefined,
      inFlight: false,
      failures: 0,
      // The wheel that raised this has only just been noted, so the paint-settle
      // window starts here and the first tick or two are skipped.
      lastWheelAt: Date.now(),
      closing: false,
    }
    this.scroll = fallback
    this.armCaptureLoop(fallback)
    return fallback
  }

  /**
   * Put the capture loop on the beat, once.
   *
   * Idempotent, because two paths arm it: a gesture starting, and a wheel arriving
   * while the closing frame is being waited for — the second has to undo the
   * stand-down the settle timer did, or the fallback would go on suppressing the
   * screencast with nothing left to publish.
   * @param fallback - the fallback to drive.
   */
  private armCaptureLoop(fallback: ScrollFallback): void {
    if (fallback.tick !== undefined) return
    fallback.tick = setInterval(() => {
      void this.captureFrame()
    }, SCROLL_CAPTURE_INTERVAL_MS)
    fallback.tick.unref?.()
  }

  /**
   * Stop the capture loop and let the screencast present frames again.
   *
   * Synchronous and idempotent, because every path that ends the gesture ends up
   * here: the settle timer, `stop()`, and a run of failed captures. A capture
   * still on the wire is not awaited — it checks on its return that it is still
   * the fallback it started under, and drops the frame if it is not.
   *
   * With `closeWith` set, the gesture does not merely stop: the fallback stays in
   * place, suppressing screencast frames, until one more capture has been taken of
   * the page now that it has gone still, and that frame is published. That frame is
   * the one the user is left looking at — with no clip to force a re-layout, the
   * capture of a settled page is a finished picture — and since a still page makes
   * the screencast push nothing at all, without it the last thing published would
   * be whatever the final mid-gesture frame happened to be, band and all.
   *
   * The immediate stand-down stays the default because the other two callers are
   * not ending a gesture: `stop()` is tearing the live view down and has already
   * emptied the listeners this would publish into, and the failure path has just
   * watched three captures in a row fail — asking for a fourth is the one thing
   * that cannot help.
   * @param closeWith - whether to publish a settled closing frame before standing
   * down. Only the settle timer asks for it.
   */
  private stopScrollFallback(closeWith = false): void {
    const fallback = this.scroll
    if (fallback === undefined) return
    if (fallback.settle !== undefined) clearTimeout(fallback.settle)
    if (fallback.tick !== undefined) clearInterval(fallback.tick)
    if (!closeWith || fallback.closing) {
      this.scroll = undefined
      return
    }
    // The loop is disarmed but the fallback object stays, so `publish` keeps
    // dropping screencast frames until the closing frame is on the screen.
    fallback.settle = undefined
    fallback.tick = undefined
    fallback.closing = true
    void this.closeScrollFallback(fallback)
  }

  /**
   * Take and publish the one frame that ends a gesture.
   *
   * Deliberately still publishes through {@link publishCaptured}, so the closing
   * frame carries the same size, ratio and `source` as the frames around it and
   * nothing about the picture changes when the gesture ends.
   *
   * A failure here does not revive the fallback, does not throw, and does not
   * re-arm anything: the browser is gone or busy, and the panel keeps whatever it
   * last showed. The one thing this must never do is leave the fallback suppressing
   * frames — hence the unconditional stand-down in `finally`.
   * @param fallback - the fallback that is ending, as the identity check requires.
   */
  private async closeScrollFallback(fallback: ScrollFallback): Promise<void> {
    // Normally already elapsed: the settle timer fired 250 ms after the last wheel
    // and the paint window is 60. A caller that gets here sooner — a wheel landing
    // in between, `stop()` racing the timer — waits the remainder rather than
    // asking for a picture the page has not finished painting.
    const remaining = fallback.lastWheelAt + SCROLL_PAINT_SETTLE_MS - Date.now()
    if (remaining > 0) {
      await new Promise<void>((resolve) => {
        const wait = setTimeout(resolve, remaining)
        wait.unref?.()
      })
    }
    // A wheel arriving during the wait re-arms the loop and clears `closing`, which
    // makes this frame belong to a gesture that is under way again.
    if (this.scroll !== fallback || !fallback.closing) return
    const tabId = this.target?.tabId
    if (tabId === undefined) {
      if (this.scroll === fallback) this.scroll = undefined
      return
    }
    fallback.inFlight = true
    try {
      const data = await this.driver.captureFrame({ quality: this.quality }, tabId)
      if (this.scroll !== fallback || !fallback.closing || this.target?.tabId !== tabId) return
      this.publishCaptured(data, tabId)
    } catch (error) {
      fallback.failures += 1
      this.report(error)
    } finally {
      fallback.inFlight = false
      if (this.scroll === fallback) this.scroll = undefined
    }
  }

  /**
   * Take one frame from a capture, and publish it.
   *
   * Serial by construction: a capture that outlives its tick makes that tick a
   * no-op rather than starting a second. Two captures in flight would produce two
   * frames of two different moments, and the one that resolved second is not
   * necessarily the newer picture.
   */
  private async captureFrame(): Promise<void> {
    const fallback = this.scroll
    const tabId = this.target?.tabId
    if (fallback === undefined || tabId === undefined || fallback.inFlight) return
    // Skipped, not captured and then thrown away: a raw capture of a page inside
    // its paint window is a banded picture, and there is no reason to make the
    // driver produce one. See {@link SCROLL_PAINT_SETTLE_MS} — measured, a wheel
    // moves the compositor about 60 ms before the newly exposed region is
    // rasterised, and both capture and screencast are banded for that whole time.
    if (Date.now() - fallback.lastWheelAt < SCROLL_PAINT_SETTLE_MS) return
    fallback.inFlight = true
    try {
      // No clip and no beyond-viewport, deliberately, and this is the only caller
      // that has to be this careful: it runs on a 66 ms beat for the length of a
      // gesture, so anything it asks for the page re-lays-out for ~13 times a
      // second. Naming neither is what measures to 0.00 `resize` events per
      // capture where a clip plus the beyond-viewport rect measures 1.04-1.09 —
      // and the compositor's own viewport is the panel's size anyway, because the
      // live view keeps an `Emulation` device-metrics override in force.
      const data = await this.driver.captureFrame({ quality: this.quality }, tabId)
      // The fallback may have stood down, the tab may have moved, the bridge may
      // have stopped: all three mean this frame belongs to a picture that is no
      // longer being shown, and publishing it would put an older moment back on
      // the screen after the newer one had already arrived.
      if (this.scroll !== fallback || this.target?.tabId !== tabId) return
      fallback.failures = 0
      // The size comes from the frames around it rather than from a new
      // measurement, so a captured frame is the same size as the screencast
      // frames on either side of it and the picture cannot jump at the moment a
      // gesture starts. Measured: the two paths agree exactly at 804x900.
      this.publishCaptured(data, tabId)
    } catch (error) {
      // Counted rather than reported per attempt: a browser that has gone away
      // fails every time, and the count is what stops the asking.
      fallback.failures += 1
      if (fallback.failures >= SCROLL_CAPTURE_FAILURES) {
        this.report(error)
        this.stopScrollFallback()
      }
    } finally {
      fallback.inFlight = false
    }
  }

  /**
   * Publish one captured frame.
   * @param data - base64 JPEG, straight from the driver.
   * @param tabId - the tab it is a picture of.
   */
  private publishCaptured(data: string, tabId: string): void {
    const size = this.fallbackSize(tabId)
    this.publishFrame({
      data,
      width: size.width,
      height: size.height,
      tabId,
      ...(this.viewportFacts === undefined ? {} : { viewport: this.viewportFacts }),
      source: 'capture',
    })
  }

  /** Start the tab-following timer, if it is not already running. */
  private startTimer(): void {
    if (this.timer !== undefined) return
    this.timer = setInterval(() => {
      void this.sync()
    }, TAB_POLL_INTERVAL_MS)
    // The live view must not by itself hold the Host process open during shutdown.
    this.timer.unref?.()
  }

  /**
   * Bring the screencast in line with the current selection.
   *
   * Re-entrant calls (a tick that lands while a tick is still awaiting Chrome)
   * collapse into one extra pass instead of interleaving two switches: two
   * concurrent syncs could each stop the tab the other just started.
   * @returns void.
   */
  private async sync(): Promise<void> {
    if (this.syncing) {
      this.resyncRequested = true
      return
    }
    this.syncing = true
    try {
      do {
        this.resyncRequested = false
        await this.syncOnce()
      } while (this.resyncRequested && this.active)
    } finally {
      this.syncing = false
    }
  }

  /**
   * Measure what the page thinks its own geometry is, at most once a second.
   *
   * Called from the poll and straight after a viewport change, because those are
   * the only two moments the answer can have moved: the layout viewport moves with
   * the emulated size, and the content width moves on a reflow. Between them a
   * still page costs nothing, which matters because this is one evaluate against
   * the same renderer the screencast is being read from.
   * @param force - measure even when the last measurement is still fresh.
   * @returns void.
   */
  private async measureViewport(force: boolean): Promise<void> {
    const now = Date.now()
    if (!force && this.viewportFacts !== undefined && now - this.viewportMeasuredAt < VIEWPORT_MEASURE_AGE_MS) return
    // Optional on the driver, like composition: a driver predating the
    // measurement still mirrors pages perfectly well, and losing the geometry is
    // a smaller failure than losing the live view.
    if (typeof this.driver.measureViewport !== 'function') return
    const facts = await this.driver.measureViewport().catch((error: unknown) => {
      // The tab may be mid-navigation, or gone; the next poll asks again.
      this.report(error)
      return undefined
    })
    this.viewportMeasuredAt = now
    if (facts !== undefined) this.viewportFacts = facts
  }

  /**
   * Move the screencast to the selected tab, if it is not already there.
   *
   * The new target is recorded only once Chrome has answered, so a transient
   * failure leaves the bridge unsynchronised and the next tick retries — a
   * screencast that gave up on its first attempt would never come back.
   * @returns void.
   */
  private async syncOnce(): Promise<void> {
    const tab = await this.selectedTab()
    const key = tab === undefined ? undefined : `${tab.id} ${tab.sessionId}`
    const current = this.target
    if (key === current?.key) {
      // Nothing moved, so the only two things a tick can still be useful for are
      // noticing that the page changed its mind about how wide it wants to be,
      // and noticing that the panel outgrew the caps the stream was armed with.
      await this.measureViewport(false)
      if (tab !== undefined) await this.rearmIfUndersized(tab.id)
      return
    }
    if (current !== undefined) {
      this.target = undefined
      this.armedCaps = undefined
      this.lastSizes.delete(current.tabId)
      // DISPATCHED, NOT AWAITED, and the ordering guarantee is preserved by the
      // driver rather than by `await` here. `withOrderedStop` writes
      // `Page.stopScreencast` to the socket in the same tick, so the replacement's
      // `Page.startScreencast` below is still written after it — while the switch
      // no longer waits a full round trip (up to 30 seconds against a page whose
      // renderer has stopped answering) before it can show the tab the user is
      // actually looking at. That wait WAS the reported latency of switching
      // pages: the stop of a wedged tab was in the critical path of every switch.
      this.stopTab(current.tabId)
    }
    if (tab === undefined || key === undefined) return
    try {
      // The viewport is applied BEFORE the screencast starts, and that order is
      // load-bearing rather than cosmetic: Chrome fixes a screencast's frame
      // size when it is created, so a stream started against an un-emulated
      // window keeps producing frames at the window's scale even after the page
      // is resized to the panel. Measured: emulating after `Page.startScreencast`
      // yields 750x658 frames on a 2x panel; emulating first yields 1500x1316.
      //
      // Skipped when the page is already at that viewport, which is the ordinary
      // case for every switch after the first: the emulation is per-tab, but the
      // SIZE the panel wants is not, so re-sending the same numbers costs one
      // round trip in front of every switch and changes nothing. Only a tab this
      // bridge has not measured at the current size pays for it.
      if (!this.viewportAppliedTo(tab.id)) await this.applyViewport(tab.id)
      const options = this.screencastOptions()
      await this.driver.startScreencast(options, tab.id)
      // Recorded from what was actually sent, and only once Chrome accepted it:
      // these caps are what the running stream is limited to, and comparing them
      // against the wanted size is how a stale stream is detected.
      this.armedCaps = options.maxWidth === undefined || options.maxHeight === undefined
        ? undefined
        : { width: options.maxWidth, height: options.maxHeight }
      this.target = { key, tabId: tab.id }
      this.lastErrorMessage = undefined
      this.notifyTabChange(tab.id)
      // Measured AFTER the stream is live, deliberately. The page geometry is
      // metadata a click is mapped against; it is not what makes the picture
      // appear. Measuring first put two more round trips (getLayoutMetrics plus
      // an evaluation) in front of `startScreencast`, so every tab switch paid
      // them before showing anything. The frames that arrive in the meantime
      // simply carry no geometry, which the client already handles.
      void this.measureViewport(true).catch(() => undefined)
    } catch (error) {
      this.report(error)
    }
  }

  /**
   * Re-arm the running screencast when the panel has outgrown its frame caps.
   *
   * ## The defect this exists to fix
   *
   * A screencast's frame size is fixed when the stream is created. Widening the
   * sidebar re-emulates the page at a bigger CSS viewport, and the running stream
   * keeps encoding to the OLD ceiling — measured on this Chrome: a stream armed
   * with 1120x1800 produced 1119x1800 frames for a page that now wants 1350x2171,
   * so the client enlarged the picture back to the panel and it looked soft.
   *
   * What made this read as "sometimes blurry, sometimes fine" is that widening
   * while the stream was stopped — a collapsed column, an idle release, a tab
   * switch — arms fresh caps and comes out correct, while widening with the
   * stream running does not. It is the same user gesture with two different
   * outcomes depending on state the user cannot see.
   *
   * ## Why it only ever grows
   *
   * A frame larger than the panel is downscaled by the client for free and looks
   * better than one that was captured small, so a narrower panel is left alone:
   * re-arming on every step of a drag would stop and start Chrome's encoder for
   * no visible gain, and a drag produces a continuous stream of sizes. Growth is
   * also the only direction that can cause the blur being fixed.
   *
   * ## Why it is debounced
   *
   * A sidebar drag is a burst of resizes. Each one would otherwise cost a
   * stop/start cycle, and the picture blanks for the duration of each; one
   * re-arm after the drag settles costs one.
   * @param tabId - the tab currently being streamed.
   * @returns void.
   */
  private async rearmIfUndersized(tabId: string): Promise<void> {
    if (!this.active || this.disposed) return
    const armed = this.armedCaps
    const wanted = this.deviceFrameSize()
    // `armed === undefined` means the running stream was started with NO caps —
    // and such a stream never needs a re-arm, which is measured rather than
    // assumed: an uncapped screencast TRACKS the viewport.
    //
    //   uncapped, 840x1350 then grown to 1350x2171 -> frame 1350x2171 (correct)
    //   capped at 840x1350, same growth            -> frame  839x1350 (frozen)
    //   capped, then stop/start at the new size    -> frame 1350x2171 (correct)
    //
    // So the cap is what freezes a stream, and the absence of one is what makes it
    // self-maintaining. This returns early for that case rather than re-arming on
    // every tick, and the early return is load-bearing in the other direction too:
    // a re-arm here would tear down and restart a stream that is already correct,
    // blanking the picture for a stop/start cycle on every single poll.
    //
    // `wanted === undefined` means no viewport is known yet, so there is nothing to
    // compare against and the next tick asks again.
    if (armed === undefined || wanted === undefined) return
    // A panel drag lands on fractional sizes and the sidebar's own ResizeObserver
    // leaves a couple of pixels of deliberate wobble in, so a re-arm has to be
    // worth the teardown it costs. See `rearmSlackPx` for why the threshold is a
    // ratio with a floor rather than a fixed number of pixels.
    const slackW = rearmSlackPx(armed.width)
    const slackH = rearmSlackPx(armed.height)
    if (wanted.width <= armed.width + slackW && wanted.height <= armed.height + slackH) return
    if (this.rearmTimer !== undefined) return
    this.rearmTimer = setTimeout(() => {
      this.rearmTimer = undefined
      void this.rearm(tabId)
    }, REARM_DEBOUNCE_MS)
    this.rearmTimer.unref?.()
  }

  /**
   * Stop the running screencast and start it again with the current caps.
   *
   * Serialised against itself, because two overlapping stop/start pairs would
   * let one pair's stop cancel the other pair's stream. The frames simply stop
   * for the length of one stop/start cycle, which is a couple of milliseconds on
   * this Chrome (measured: `Page.stopScreencast` 1ms, `Page.startScreencast`
   * 0-1ms), and the panel keeps showing its last frame throughout rather than
   * blanking.
   * @param tabId - the tab to re-arm.
   * @returns void; failures are reported, never thrown.
   */
  private rearm(tabId: string): Promise<void> {
    if (this.rearming !== undefined) return this.rearming
    const run = (async (): Promise<void> => {
      // Re-read at fire time: the drag that scheduled this has settled, so this
      // is the size actually wanted now rather than the one that triggered it.
      const wanted = this.deviceFrameSize()
      const armed = this.armedCaps
      if (wanted === undefined || armed === undefined) return
      // Re-checked against the same band as the scheduling path: the drag has
      // settled by now, so a wobble that shrank back on its own must not still
      // cost a teardown just because it was over the line when it was scheduled.
      const slackW = rearmSlackPx(armed.width)
      const slackH = rearmSlackPx(armed.height)
      if (wanted.width <= armed.width + slackW && wanted.height <= armed.height + slackH) return
      if (this.target?.tabId !== tabId) return
      const options = this.screencastOptions()
      try {
        await this.driver.stopScreencast(tabId)
        // The target is dropped across the gap so a frame still in flight from
        // the old stream cannot be published as if it belonged to the new one.
        this.armedCaps = undefined
        await this.driver.startScreencast(options, tabId)
        this.armedCaps = options.maxWidth === undefined || options.maxHeight === undefined
          ? undefined
          : { width: options.maxWidth, height: options.maxHeight }
        this.lastErrorMessage = undefined
      } catch (error) {
        this.report(error)
      }
    })()
    this.rearming = run.finally(() => { this.rearming = undefined })
    return this.rearming
  }

  /**
   * Ask Chrome to stop one tab's screencast without waiting for the answer.
   *
   * A tab the browser has already retired is not a failure to report: there is
   * nothing left streaming to stop, and the same holds after a device ratio
   * change, which restarts Chrome and takes the tab id with it. Everything else
   * is reported, because a stop that genuinely failed means a screencast is
   * still running somewhere and the next frame from it would be a picture of a
   * page nobody is watching.
   *
   * Called through the driver's ordered-stop path, which is what keeps "stop
   * before start" true by construction even though nothing here awaits it.
   * @param tabId - the tab to stop streaming.
   */
  private stopTab(tabId: string): void {
    const ignorable = (error: unknown): boolean =>
      error instanceof BrowserError
      && (error.code === 'tab-not-found' || error.code === 'no-tab' || error.code === 'not-attached')
    try {
      // Read structurally so a driver without the ordered path still stops: the
      // guarantee the ordering buys is about staying ahead of a replacement's
      // start, and a driver that cannot offer it is better served by an ordinary
      // stop than by none at all.
      const ordered = (this.driver as { withOrderedStop?: (id?: string) => Promise<void> }).withOrderedStop
      const stop = typeof ordered === 'function'
        ? ordered.call(this.driver, tabId)
        : this.driver.stopScreencast(tabId)
      void stop.catch((error: unknown) => {
        if (ignorable(error)) return
        this.report(error)
      })
    } catch (error) {
      // Either path throws synchronously when there is no tab or no connection at
      // all; both mean there is nothing streaming to stop.
      if (ignorable(error)) return
      this.report(error)
    }
  }

  /**
   * The encoder options for the next `Page.startScreencast`.
   *
   * The frame caps are derived from the viewport rather than left to Chrome,
   * and are never below it. Two cases make that necessary: before the client has
   * said how big the panel is, Chrome would stream the real window's size
   * (possibly 2560x1440) to a 400-pixel sidebar; and a cap left below the
   * emulated page's DEVICE size makes Chrome downsample the frame back to the
   * resolution the ratio exists to provide. The driver's own floor enforces the
   * second rule independently, so a caller that configures a smaller cap gets a
   * sharp frame rather than a quietly downsampled one.
   *
   * ## The cost of a cap, and why it is paid here and not by Chrome
   *
   * A cap is permanent for the life of the stream: Chrome fixes a screencast's
   * frame size when it is created, so a capped stream does NOT grow with the
   * viewport (measured: capped at 840x1350, grown to 1350x2171, the frames stayed
   * 839x1350). The caps are still right to send — they are what stops a
   * full-window frame reaching a narrow sidebar — and the price is that growth has
   * to be handled by `rearmIfUndersized` rather than by Chrome.
   *
   * Omitting the caps entirely is the interesting alternative, and it is
   * deliberately NOT taken: an uncapped stream does track the viewport, but only
   * because the emulation is what bounds it, and that leaves the frame size decided
   * by whatever the emulated viewport happens to be. Deriving it here keeps the
   * frame size a decision this bridge makes, which is what lets it hold the frame
   * at exactly the panel's own device size instead of at whatever the page was
   * last told.
   * @returns the options to start a screencast with.
   */
  private screencastOptions(): { quality: number, maxWidth?: number, maxHeight?: number, everyNthFrame?: number } {
    const device = this.deviceFrameSize()
    return {
      quality: this.quality,
      ...(device === undefined ? {} : { maxWidth: device.width, maxHeight: device.height }),
      ...(this.maxWidth === undefined ? {} : { maxWidth: Math.max(this.maxWidth, device?.width ?? 0) }),
      ...(this.maxHeight === undefined ? {} : { maxHeight: Math.max(this.maxHeight, device?.height ?? 0) }),
      ...(this.everyNthFrame === undefined ? {} : { everyNthFrame: this.everyNthFrame }),
    }
  }

  /**
   * The frame size this bridge wants, in device pixels.
   *
   * That is the mirrored viewport multiplied by the ratio Chrome is producing
   * frames at — the size the client will draw the picture into on its own
   * display, so a frame of exactly this size is displayed 1:1.
   * @returns the wanted frame size, or undefined when no viewport is known yet.
   */
  private deviceFrameSize(): { width: number, height: number } | undefined {
    if (this.viewport === undefined) return undefined
    return {
      width: Math.min(Math.round(this.viewport.width * this.frameScale), MAX_FRAME_EDGE_PX),
      height: Math.min(Math.round(this.viewport.height * this.frameScale), MAX_FRAME_EDGE_PX),
    }
  }

  /**
   * Read the tab the live view should be showing.
   *
   * A failure here means the tab model could not be read at all, which is
   * reported like any other background failure and treated as "no tab yet" —
   * the next tick asks again.
   * @returns the selected tab, or undefined when there is none or none could be read.
   */
  private async selectedTab(): Promise<BrowserTabInfo | undefined> {
    try {
      const tabs = await this.driver.listTabs()
      return tabs.find(tab => tab.selected) ?? tabs[0]
    } catch (error) {
      this.report(error)
      return undefined
    }
  }

  /**
   * Apply the remembered viewport to one tab.
   *
   * Used by the background paths (start and tab switch), which have no caller to
   * reject to: a refusal is reported and the screencast continues at the page's
   * own size, because losing resolution is always better than losing the view.
   * @param tabId - the tab to apply the override to.
   * @returns void.
   */
  private applyViewport(tabId: string): Promise<void> {
    const wanted = this.viewport
    if (wanted === undefined) return Promise.resolve()
    return this.driver.setDeviceMetrics(wanted, tabId)
      .then(() => {
        this.viewportTabId = tabId
        // Remembered in the same unit frames are published in, so the fallback
        // size for a metadata-less frame is a device size too.
        this.lastSizes.set(tabId, this.deviceFrameSize() ?? { width: this.viewport?.width ?? 0, height: this.viewport?.height ?? 0 })
      })
      .catch((error: unknown) => {
        // A refusal must NOT be recorded as "in force", or the tab would never be
        // told again and it would mirror at desktop size for the rest of the run.
        if (this.viewportTabId === tabId) this.viewportTabId = undefined
        this.report(error)
      })
  }

  /**
   * Whether a tab has already been laid out at the viewport now in force.
   *
   * The emulation is per tab, so every tab a bridge moves to needs it once — but
   * only once. Without this, every switch re-sent the same numbers and paid a CDP
   * round trip before it could start streaming, which is pure latency in front of
   * the one operation the user is waiting on.
   *
   * The tab id is remembered rather than the size alone, because "was this size
   * applied" is a question about one page: a tab that was closed and re-adopted
   * under the same id — a reload, a crash and restore — is a fresh renderer with
   * no override at all, and it must be told again.
   * @param tabId - the tab about to be streamed.
   * @returns true when the override is known to be in place for it.
   */
  private viewportAppliedTo(tabId: string): boolean {
    return this.viewport !== undefined && this.viewportTabId === tabId
  }

  /**
   * Publish one pushed frame, carrying its real pixel size.
   *
   * The bytes are passed through untouched. Decoding, re-encoding or resizing
   * here would cost more than everything else the screencast avoids, and would
   * be the first place a live view could drift from what the user sees.
   * @param event - the frame the driver reported.
   * @param tabId - the tab it came from.
   */
  private publish(event: ScreencastFrameEvent, tabId: string): void {
    // Dropped, not forwarded, while a scroll gesture is running.
    //
    // A screencast presents whatever the compositor last presented, and mid-scroll
    // that can be a partially rasterised surface — which is the whole reason the
    // fallback exists. The captures being produced instead are frames of the same
    // moments that Chrome actually finished, so these are simply not sent: the
    // client keeps the last good picture it holds rather than receiving a band of
    // background painted over the page.
    //
    // The size cache is deliberately not updated from here either: a captured
    // frame is published at the size of the frames around it, and letting a
    // suppressed screencast frame rewrite that would give a gesture two sizes.
    if (this.scroll !== undefined) return
    const size = this.frameSize(event, tabId)
    this.lastSizes.set(tabId, size)
    const frame: ScreencastFrame = {
      data: event.data,
      width: size.width,
      height: size.height,
      tabId,
      // Carried from the cache rather than measured here: a measurement per frame
      // would put a round trip in front of every picture, and the numbers move
      // on a resize or a reflow rather than on a repaint.
      ...(this.viewportFacts === undefined ? {} : { viewport: this.viewportFacts }),
    }
    this.publishFrame(frame)
  }

  /**
   * Hand one frame to every listener, isolating a listener that throws.
   *
   * Shared by both sources, because "who receives a frame and what happens when
   * one of them fails" is a property of the bridge rather than of the path the
   * frame arrived by.
   * @param frame - the frame to deliver.
   */
  private publishFrame(frame: ScreencastFrame): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(frame)
      } catch (error) {
        console.warn('[dsh-sidebrowser] a screencast frame listener threw:', error)
      }
    }
  }

  /**
   * The pixel size to publish a frame with.
   *
   * Chrome's `metadata.deviceWidth`/`deviceHeight` is measured in device
   * INDEPENDENT pixels — it reports the page's CSS box even when the frame it
   * came with was encoded at twice that. Publishing it verbatim is what made the
   * live view look blurry: a client that believes the frame is exactly its box
   * wide draws it 1:1, so a 1500-pixel picture on a 2x display was quietly
   * enlarged to 3000. The size published here is therefore the metadata scaled
   * by the ratio Chrome actually rendered at, which is the frame's TRUE pixel
   * size — the one the client needs both to draw the picture 1:1 and to map a
   * click back onto the page.
   *
   * The fallbacks exist for a frame that arrives without metadata at all: the
   * previous frame of the same tab, then the requested viewport at the current
   * ratio, then the frame bounds this bridge was configured with. They
   * deliberately do NOT reach for a layout-metrics command — that would turn
   * every frame into a round trip to Chrome, which is the cost this whole design
   * exists to avoid.
   * @param event - the frame the driver reported.
   * @param tabId - the tab it came from.
   * @returns the size to publish, in device pixels.
   */
  private frameSize(event: ScreencastFrameEvent, tabId: string): PixelSize {
    const { deviceWidth, deviceHeight } = event.metadata
    const scale = this.frameScale
    if (typeof deviceWidth === 'number' && deviceWidth > 0 && typeof deviceHeight === 'number' && deviceHeight > 0) {
      return { width: Math.round(deviceWidth * scale), height: Math.round(deviceHeight * scale) }
    }
    return this.fallbackSize(tabId)
  }

  /**
   * The size to publish a frame with when Chrome reported none of its own.
   *
   * Also what a captured frame is published at, and there the first entry does
   * the work: the last screencast frame of this tab is the picture the fallback
   * is replacing, so matching it is what keeps a gesture from changing the
   * picture's size at the very moment it starts.
   * @param tabId - the tab the frame belongs to.
   * @returns the size to publish, in device pixels.
   */
  private fallbackSize(tabId: string): PixelSize {
    const previous = this.lastSizes.get(tabId)
    if (previous !== undefined) return previous
    const wanted = this.deviceFrameSize()
    if (wanted !== undefined) return wanted
    if (this.maxWidth !== undefined && this.maxHeight !== undefined) return { width: this.maxWidth, height: this.maxHeight }
    return { width: 0, height: 0 }
  }

  /**
   * Tell the tab-change listeners which tab the live view moved to.
   * @param tabId - the tab now being streamed.
   */
  private notifyTabChange(tabId: string): void {
    for (const listener of [...this.tabListeners]) {
      try {
        listener(tabId)
      } catch (error) {
        console.warn('[dsh-sidebrowser] a screencast tab-change listener threw:', error)
      }
    }
  }

  /**
   * Report a background failure, without repeating an identical one.
   *
   * The poll runs twice a second, so a persistent failure would otherwise be
   * reported two hundred times a minute for one problem. Repeats of the message
   * already reported are dropped; any success clears the memory, so a failure
   * that comes back after a recovery is reported again.
   * @param error - whatever was thrown by the driver.
   */
  private report(error: unknown): void {
    const wrapped = error instanceof Error ? error : new Error(String(error))
    if (wrapped.message === this.lastErrorMessage) return
    this.lastErrorMessage = wrapped.message
    this.onError?.(wrapped)
  }
}