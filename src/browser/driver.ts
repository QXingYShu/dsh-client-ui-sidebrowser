/**
 * The stateful browser controller: launch Chrome, own its tabs, and expose the
 * operations the sidebar and the agent tools need.
 *
 * Architecture note that shapes every decision here: DeepSeek web, Bing and
 * Baidu all refuse to be framed (X-Frame-Options / frame-ancestors CSP), so the
 * sidebar CANNOT embed these pages in an iframe. The only workable embedding is
 * a real Chrome on the Host desktop, driven over CDP. Consequently the client
 * half of this plugin cannot show a live interactive view — it renders a
 * screenshot stream plus controls, while the real window sits on the user's
 * desktop. That tradeoff is deliberate and is why the login flow works: the
 * user signs into DeepSeek once in the real window, and the dedicated profile
 * directory keeps that session for every later run.
 *
 * The driver keeps exactly one selected tab addressable at a time, but tracks
 * every tab it opened so the sidebar's tab strip and the agent's tab tools share
 * one model of the world.
 *
 * @module dsh-sidebrowser/browser/driver
 */

import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { request as httpRequest } from 'node:http'
import { access, mkdir, readFile, readdir, stat, writeFile, unlink } from 'node:fs/promises'
import { constants as fsConstants } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { CdpClient, CdpError, type CdpEvent } from './cdp-client.ts'
import { PageIssueLog, type PageIssues } from './page-issues.ts'
import { scalePng } from './png-scale.ts'
import { TAB_NAME_MAX, isBlankTarget, normalizeTabName, sameTabName, tabSlug, uniqueTabName } from './tab-name.ts'

/**
 * Chrome/Edge executable locations probed in order when none is configured.
 *
 * The fixed Windows entries cover machine-wide installs; the environment-driven
 * ones cover per-user installs (`%LOCALAPPDATA%`), custom roots (a Program Files
 * on another drive, a machine image that relocates it) and Linux installs that
 * use the versioned `/opt/google/chrome` layout. Missing entries are skipped by
 * the `access` probe, so listing a location that does not exist costs nothing.
 */
const BROWSER_CANDIDATES: readonly string[] = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  // Per-user installs: the common case on a machine without admin rights.
  ...['LOCALAPPDATA'].map(root => `${process.env[root] ?? ''}\\Google\\Chrome\\Application\\chrome.exe`),
  ...['LOCALAPPDATA'].map(root => `${process.env[root] ?? ''}\\Microsoft\\Edge\\Application\\msedge.exe`),
  // Non-standard roots on Windows.
  ...['PROGRAMFILES', 'PROGRAMFILES(X86)'].flatMap(root => {
    const base = process.env[root]
    return base === undefined
      ? []
      : [`${base}\\Google\\Chrome\\Application\\chrome.exe`, `${base}\\Microsoft\\Edge\\Application\\msedge.exe`]
  }),
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/opt/google/chrome/chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
]

/** Filename prefix marking a screenshot this plugin wrote. */
const SCREENSHOT_PREFIX = 'dsh-sidebrowser-shot-'

/** How long a written screenshot survives before a later capture prunes it. */
const SCREENSHOT_RETENTION_MS = 6 * 60 * 60 * 1000

/**
 * Targets the plugin refuses to track.
 *
 * Chrome's own blank surfaces carry no page an agent can read or act on, and
 * they are the one place where synthesized input and capture misbehave: a
 * `Page.captureScreenshot` or `Input.dispatchMouseEvent` addressed at
 * `chrome://newtab` can hang until the command timeout instead of answering.
 * A freshly launched browser always has one, so adopting it would put a dead
 * tab at the head of the strip and, worse, let it become the selection the next
 * command acts on.
 */
const UNTRACKABLE_URL_PREFIXES: readonly string[] = [
  'about:blank',
  'chrome://newtab',
  'chrome://new-tab-page',
  'edge://newtab',
  'edge://new-tab-page',
]

/** Whether a target url is one the plugin will not track. */
function isUntrackableUrl(url: unknown): boolean {
  if (typeof url !== 'string') return false
  return UNTRACKABLE_URL_PREFIXES.some(prefix => url.startsWith(prefix))
}

/**
 * Whether a failure means "this tab's CDP session is gone".
 *
 * A session detaches in ways `Target.targetDestroyed` never reports: the
 * renderer is discarded, the target navigates cross-process, or Chrome reuses
 * the id. The tab then stays in the strip - still selected, still showing an
 * empty url - and every command on it fails with `Session with given id not
 * found`, which is what a user sees as a panel that no longer works.
 * @param error - the failure a command produced.
 * @returns whether it denotes a dead session.
 */
function isDeadSessionError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /Session with given id not found|No target with given id|Inspector detached|Target closed|Target crashed/i.test(message)
}

/**
 * How many times a full-page capture may be taken when the page moved during it.
 *
 * Two, not a loop: the first attempt is the answer whenever the page held still,
 * which is almost always, and a page that is scrolling continuously will not settle
 * for a third try either. What must not happen is delivering a picture the page has
 * already contradicted - that is the strip-at-the-top defect this guard is for.
 */
const CAPTURE_ATTEMPTS = 2

/** Read a capture result's PNG payload, refusing an empty one. */
function requireFrameData(result: { data?: unknown }): string {
  const data = result.data
  if (typeof data !== 'string' || data === '') throw new BrowserError('capture-failed', 'Chrome returned no screenshot data')
  return data
}

/** Where a page is scrolled to and how big the part of it on screen is, in CSS pixels. */
interface VisualViewport {
  /** The scroll offset: page coordinates, which is what `clip.x` wants. */
  pageX: number
  pageY: number
  clientWidth: number
  clientHeight: number
}

/**
 * Read a `Page.getLayoutMetrics` answer's visual viewport.
 *
 * The visual viewport rather than the layout viewport because it is the one that
 * carries the SCROLL OFFSET. Measured on this Chrome, a capture clip at `0,0` on
 * a page scrolled to 1200 is a blank picture - the region it names is outside the
 * document - so a caller that wants "what the user is looking at" needs these
 * numbers and not merely the size.
 * @param metrics - whatever `Page.getLayoutMetrics` returned.
 * @returns the viewport, or undefined when the answer did not carry one.
 */
function readVisualViewport(metrics: unknown): VisualViewport | undefined {
  const visual = (metrics as { cssVisualViewport?: Record<string, unknown> } | undefined)?.cssVisualViewport
  if (visual === undefined) return undefined
  const pageX = visual.pageX
  const pageY = visual.pageY
  const clientWidth = visual.clientWidth
  const clientHeight = visual.clientHeight
  if (typeof clientWidth !== 'number' || typeof clientHeight !== 'number') return undefined
  if (clientWidth <= 0 || clientHeight <= 0) return undefined
  return {
    pageX: typeof pageX === 'number' && Number.isFinite(pageX) ? pageX : 0,
    pageY: typeof pageY === 'number' && Number.isFinite(pageY) ? pageY : 0,
    clientWidth,
    clientHeight,
  }
}

/**
 * Reject a clip Chrome would refuse, before spending a round trip on it.
 * @param clip - the region a caller asked to capture.
 * @throws {BrowserError} when the numbers are not finite, or name no area.
 */
function assertClip(clip: { x: number, y: number, width: number, height: number, scale: number }): void {
  if (![clip.x, clip.y, clip.width, clip.height, clip.scale].every(value => typeof value === 'number' && Number.isFinite(value))) {
    throw new BrowserError('capture-failed', 'the frame clip is not a set of finite numbers')
  }
  if (clip.width <= 0 || clip.height <= 0 || clip.scale <= 0) {
    throw new BrowserError('capture-failed', 'the frame clip has no area')
  }
}

/** Shortcuts the `browser_open` tool and the sidebar expose by name. */
export const BROWSER_SHORTCUTS: Readonly<Record<string, string>> = {
  deepseek: 'https://chat.deepseek.com/',
  deepseekWeb: 'https://chat.deepseek.com/',
  bing: 'https://www.bing.com/',
  baidu: 'https://www.baidu.com/',
  youdao: 'https://fanyi.youdao.com/',
  youdaoTranslate: 'https://fanyi.youdao.com/',
  googleTranslate: 'https://translate.google.com/',
  google: 'https://www.google.com/',
}

/** Configuration for {@link BrowserDriver}. */
export interface BrowserDriverOptions {
  /** Explicit browser executable; when absent, the standard locations are probed. */
  executablePath?: string
  /** Debugging port for the CDP endpoint; 0 or absent picks a free port. */
  port?: number
  /** Chrome profile directory; the dedicated dir keeps the DeepSeek login persistent. */
  userDataDir?: string
  /** Start without a visible window. Off by default: the user signs into DeepSeek in this window. */
  headless?: boolean
  /** Extra flags appended verbatim to the launch command line. */
  extraArgs?: readonly string[]
  /**
   * Also select a tab the PAGE opens by itself (`window.open`, `target=_blank`,
   * a link that spawns one) **when the user is the one who asked for it**.
   *
   * A tab the page opens is adopted either way; this decides only whether the
   * live view follows it. On by default, because a click that opens a tab showing
   * nothing is a bug the user reports as "the click did nothing".
   *
   * "By itself" is the operative phrase, and it is why this is not simply
   * "select every new tab". The distinction the user needs is between two events
   * that are identical on the wire:
   *
   * - a **user gesture** — they clicked a link with `target=_blank`, or a page
   *   script opened a window in response to their click. They asked to go there,
   *   so the view must follow.
   * - a page acting **on its own** — a script opening a popup on a timer, an ad
   *   spawning a window, or CDP injecting one. Nothing was asked for, and taking
   *   the picture away from what the user is reading is the reported
   *   "我随便改一个标签页,所有的页面就会跟着改".
   *
   * The two are told apart by recency of real input (see
   * {@link BrowserDriver.noteUserInput}): a new tab arriving just after a
   * synthesized click or keystroke is one the user caused, and one arriving out of
   * a quiet page is not. That is a judgement rather than a fact — the wire carries
   * no "this was a gesture" bit — so it is deliberately generous about the window
   * and merely errs toward following the user's click.
   *
   * A caller that wants tabs adopted without the selection ever moving — a driver
   * following an additional window in parallel with a person — turns this off, and
   * then only an explicit `selectTab` moves the selection. `open()` is unaffected
   * either way: a tab the driver itself was asked to create is always selected.
   */
  autoSelectNewTabs?: boolean
  /**
   * Device pixel ratio Chrome renders at, applied as `--force-device-scale-factor`.
   *
   * Prefer {@link BrowserDriver.setDeviceScaleFactor}: the live view only learns
   * the panel's ratio when a sidebar connects, which is normally after the
   * browser has already launched.
   */
  deviceScaleFactor?: number
  /**
   * Answer JavaScript dialogs on the page's behalf instead of waiting for a person.
   *
   * ON by default, and the default is the whole point. A page that opens
   * `alert()` or `confirm()` blocks its own renderer: `Runtime.evaluate` never
   * returns, so every later command on that tab times out and the driver reads
   * the silence as a dead session. It was observed as an upload page that could
   * only be killed through `/json/close`, taking the whole run with it. Accepting
   * the dialog keeps the page alive; the dialog's text is reported back through
   * {@link BrowserDriver.takePageIssues}, so the agent still learns a question it
   * did not see was answered "yes".
   *
   * Off is available for a caller that wants to look at the dialog itself — but
   * that caller is then responsible for dismissing it, because nothing else will.
   */
  autoDismissDialogs?: boolean
}

/** One tab the driver is tracking. */
export interface BrowserTabInfo {
  /** Driver-assigned stable id (distinct from the CDP target id). */
  id: string
  /**
   * Short human-and-model-readable handle, unique among live tabs.
   *
   * The id is `tab-3` — a sequence number, which tells a reader nothing and
   * changes meaning as tabs come and go. Every agent-facing parameter that
   * takes a tab accepts either form, but a name is what a model can reason
   * about ("the github one") and what the sidebar can show.
   */
  name: string
  /** CDP target id backing this tab. */
  targetId: string
  /** Flat-mode CDP session id for issuing page commands. */
  sessionId: string
  /**
   * Conversation that opened this tab, when one did.
   *
   * Absent means the user opened it (the + button, or a click in the live
   * view), which makes it theirs: agents may read it but not close it.
   */
  owner?: string
  /**
   * True when the owner published this tab for other conversations.
   *
   * Private by default: a tab another conversation opened is invisible to
   * `listTabs` and refuses reads until its owner shares it.
   */
  shared?: boolean
  /** Current URL. */
  url: string
  /** Current page title. */
  title: string
  /** True when this is the tab commands act on. */
  selected: boolean
  /** Epoch millis when the driver started tracking this tab; used for oldest-first eviction. */
  createdAt?: number
}

/** A page snapshot: title, url, load state, and text — the agent's view of what the user sees. */
export interface PageSnapshot {
  /** The selected tab, or undefined when no tab is open. */
  tab?: BrowserTabInfo
  /** Whether the browser is running and attached. */
  attached: boolean
  /** True when the page reports itself still loading. */
  loading: boolean
  /** Page title, empty for a blank or unfinshed page. */
  title: string
  /** Page url. */
  url: string
}

/** Result of a readable-text extraction. */
export interface ExtractedText {
  /** Page title. */
  title: string
  /** Page url. */
  url: string
  /** The extracted readable text (truncated to the requested cap). */
  text: string
  /** True when more text follows the returned window. */
  truncated: boolean
  /** Length of the whole extractable text, so a caller can plan its reads. */
  total: number
  /** Character offset the returned window started at. */
  offset: number
  /** Offset to pass as `offset` to read the next window; absent at the end. */
  nextOffset?: number
  /** Where matches of `find` were found, when a search was requested. */
  matches?: TextMatches
  /** Optional compact inventory of headings/links/forms, for orientation. */
  inventory?: PageInventory
}

/** Result of searching a page's text for a substring. */
export interface TextMatches {
  /** How many times the needle occurs in the searched text. */
  count: number
  /** Character offset of the first occurrence, or -1. */
  firstOffset: number
  /** Up to a handful of windows around occurrences, for a caller to read in place. */
  snippets: readonly { offset: number, text: string }[]
}

/** A compact map of the page's structure, so the model can aim clicks instead of guessing. */
export interface PageInventory {
  /** Up to a handful of headings, in document order. */
  headings: readonly string[]
  /** Up to a bounded number of links, as `text -> href`. */
  links: readonly { text: string, href: string }[]
  /** Interactive elements with a stable selector, for click/type. */
  fields: readonly { selector: string, tag: string, type?: string, placeholder?: string }[]
}

/** Options for {@link BrowserDriver.extractText}. */
export interface ExtractTextOptions {
  /** Hard cap on returned characters (the model transcript is the scarce resource). */
  maxChars?: number
  /** Also return a compact heading/link/field inventory. */
  includeInventory?: boolean
  /**
   * Keep the END of the page rather than the beginning when the cap bites.
   *
   * For a chat or a log, the newest content is at the bottom and is what the
   * caller is actually asking about: the panel's send verification looks for the
   * message it just inserted, and the DeepSeek bridge looks for the newest turn.
   * Taking the head there silently answers about the wrong part of the page.
   */
  fromEnd?: boolean
  /**
   * Start this many characters into the text, for reading a long page in windows.
   *
   * The alternative a caller reaches for is a bigger cap, which is the one
   * resource the model transcript cannot afford: a 40k-character article read in
   * one go costs every later turn of the conversation. `nextOffset` in the
   * result is where the next window starts.
   */
  offset?: number
  /**
   * Read only inside the first element matching this selector.
   *
   * Most of a real page is navigation, cookie banners and footers. A caller that
   * knows where the content is should be able to say so instead of paying for
   * the chrome around it.
   */
  selector?: string
  /**
   * Report where this substring occurs, without returning the whole page.
   *
   * This is the cheap question ("is the answer on this page?") that otherwise
   * costs a full extraction just to answer.
   */
  find?: string
}

/** Observable state of the real Chrome desktop window. */
export interface BrowserWindowState {
  /** Whether the real desktop window is visible; adopted browsers report `unknown`. */
  visible: boolean | 'unknown'
  /** Whether a Chrome process is attached or owned by this driver. */
  running: boolean
  /** Whether this driver started Chrome and may therefore relaunch it. */
  owned: boolean
  /** Whether a launch-property change is currently restarting Chrome. */
  restarting: boolean
}

/** Options for {@link BrowserDriver.open}. */
export interface OpenTabOptions {
  /**
   * Handle for the new tab; a slug derived from the target when omitted.
   *
   * Passing one is worth the keystrokes: it is what later calls can say
   * (`tabId: "github"`) and what the sidebar chip shows.
   */
  name?: string
  /** Conversation opening the tab; omit when the user is the one opening it. */
  owner?: string
  /** Publish the tab to other conversations immediately. */
  shared?: boolean
  /**
   * Create the tab without selecting it.
   *
   * Useful for a background lookup that must not yank the user's view away
   * from what they are reading.
   */
  background?: boolean
  /** Restore an existing logical id across a relaunch; not exposed by agent tools. */
  id?: string
  /** Restore the original creation time so cap eviction keeps its ordering. */
  createdAt?: number
  /** Do not wait for the load event when restoring several tabs. */
  waitForLoad?: boolean
}

/** Options for {@link BrowserDriver.startScreencast}. */
export interface ScreencastOptions {
  /** Encoder to use; JPEG by default because a pushed frame is a picture, not a document. */
  format?: 'jpeg' | 'png'
  /** JPEG quality, 0-100; ignored by Chrome for PNG. */
  quality?: number
  /** Largest frame width Chrome may produce, in pixels. */
  maxWidth?: number
  /** Largest frame height Chrome may produce, in pixels. */
  maxHeight?: number
  /** Push only every Nth frame; 1 pushes every frame. */
  everyNthFrame?: number
}

/**
 * One on-demand frame request, for {@link BrowserDriver.captureFrame}.
 *
 * The clip is supplied by the caller rather than measured here, and that is
 * deliberate: the live view's whole contract is that the picture is the panel's
 * own box, so the box has ONE owner — whoever knows what metrics are in force.
 * Measuring it again inside this method would be a second opinion that can
 * disagree with the one the screencast is already using.
 */
export interface FrameCaptureRequest {
  /**
   * The region to capture, in CSS pixels of the page, plus the scale the
   * compositor applies.
   *
   * `x`/`y` are page coordinates, not viewport coordinates: measured, a caller
   * that passes `0,0` while the page is scrolled to 1200 gets a blank picture,
   * because the clip then names a region outside the document. Omit the clip
   * entirely to capture what the page is showing — see
   * {@link BrowserDriver.captureFrame}.
   */
  clip?: { x: number, y: number, width: number, height: number, scale: number }
  /** Encoder to use; JPEG by default, because a live frame is a picture. */
  format?: 'jpeg' | 'png'
  /** JPEG quality, 0-100. Only sent for JPEG: PNG ignores it at best. */
  quality?: number
  /**
   * Capture beyond the viewport. Defaults to whether a `clip` was named.
   *
   * Both defaults are measured, and they differ because the two shapes ask Chrome
   * for different things:
   *
   * - **With a `clip`** the default is TRUE, and that is what keeps the picture
   *   finished: a named region is served out of the surface the compositor
   *   already has, so with this off a capture taken mid-scroll comes back with a
   *   strip Chrome has not drawn. Measured interleaved through one gesture: 7 of
   *   8 frames banded with it off (18.3% of the picture, a white strip at the
   *   top), 0 of 8 with it on.
   * - **With no `clip`** the default is FALSE, because there is nothing left for
   *   it to fix. Chrome hands back the viewport the compositor actually painted,
   *   so the band cannot arise — and asking for beyond-viewport is what makes
   *   Chrome re-lay-out the page at 1x1 to build the requested rect. Measured on
   *   the same gesture: 1.04-1.09 `resize` events per capture with the flag on
   *   (the page's own JS sees `innerWidth === 1`, and a responsive page stays
   *   deformed), 0.00 with it off, at the same 804x1136 picture and a median of
   *   32 ms against 32 ms.
   *
   * Set it explicitly to measure the difference; that is the only reason to.
   */
  captureBeyondViewport?: boolean
}

/**
 * One frame Chrome pushed, as handed to a {@link ScreencastFrameListener}.
 *
 * `metadata` is Chrome's own report of the page's current size, and it is the
 * only trustworthy width/height a pushed frame carries: the encoded bytes say
 * nothing about their dimensions without decoding them, and re-encoding or
 * resizing to learn them would cost more than the screencast saves.
 */
export interface ScreencastFrameEvent {
  /** Base64 image data with no `data:` prefix. */
  data: string
  /**
   * Chrome's own numeric frame id, which every acknowledgement must echo.
   *
   * This is NOT a CDP session id: flat-mode session ids are strings and live on
   * the event envelope, while this number identifies the frame within the
   * screencast of one page.
   */
  sessionId: number
  /**
   * The page geometry at the moment the frame was produced.
   *
   * These are CSS pixels and they are `window.innerWidth`/`innerHeight`, NOT the
   * layout viewport. Measured on a page with a scrollbar under an emulated 542px
   * viewport: the frame came back 813x1224 device pixels — 542x816 CSS, exactly
   * `innerWidth` — while `cssLayoutViewport.clientWidth` was 526. The difference
   * is the scrollbar gutter, so the right edge of the picture is the scrollbar
   * and a click there lands on the scrollbar rather than on the page.
   */
  metadata: {
    /** `window.innerWidth` in CSS pixels, scrollbar included. */
    deviceWidth?: number
    /** `window.innerHeight` in CSS pixels, scrollbar included. */
    deviceHeight?: number
    /** Page scale factor (pinch-zoom level). */
    pageScaleFactor?: number
    /** Vertical offset of the visual viewport within the layout viewport. */
    offsetTop?: number
  }
}

/**
 * What the page thinks its own geometry is, measured rather than inferred.
 *
 * Carried with every frame so a client can do two things a frame's own dimensions
 * cannot support on their own: map a click onto the page's coordinate space (which
 * is the layout viewport, narrower than the picture by the scrollbar), and learn
 * that a page is wider than it is being shown (a phone site at 960px in a 526px
 * layout viewport).
 */
export interface PageViewportFacts {
  /** `cssLayoutViewport.clientWidth`: the width the page lays out in, scrollbar excluded. */
  layoutWidth: number
  /** `cssLayoutViewport.clientHeight`: likewise for height. */
  layoutHeight: number
  /** `document.documentElement.clientWidth`: the layout width less its own scrollbar. */
  clientWidth: number
  /** `document.documentElement.scrollWidth`: how wide the page wants to be. */
  contentWidth: number
}

/**
 * Receives every pushed screencast frame, tagged with the tab it belongs to.
 *
 * The tab id is passed alongside the frame rather than baked into it so one
 * listener serves every tab; the driver holds exactly one screencast at a time,
 * but a caller that restarts one on a tab switch must not have to re-subscribe.
 */
export type ScreencastFrameListener = (event: ScreencastFrameEvent, tabId: string) => void

/** Parameters for {@link BrowserDriver.dispatchMouse}, mirroring `Input.dispatchMouseEvent`. */
export interface MouseDispatchParams {
  /** Which phase of the gesture this event represents. */
  type: 'mouseMoved' | 'mousePressed' | 'mouseReleased' | 'mouseWheel'
  /** Viewport x coordinate, in CSS pixels. */
  x: number
  /** Viewport y coordinate, in CSS pixels. */
  y: number
  /** Button involved; `none` for plain movement. */
  button?: 'none' | 'left' | 'middle' | 'right'
  /** Bitmask of buttons currently held (1 left, 2 right, 4 middle). */
  buttons?: number
  /** Click count for press/release pairs; drives double- and triple-click. */
  clickCount?: number
  /** Horizontal wheel delta, for `mouseWheel`. */
  deltaX?: number
  /** Vertical wheel delta, for `mouseWheel`. */
  deltaY?: number
  /** CDP modifier bitmask (Alt/Ctrl/Meta/Shift). */
  modifiers?: number
}

/**
 * Which gesture to perform and where, for {@link BrowserDriver.click}.
 *
 * One interface for left/double/right click because the difference between them
 * is two fields, and three methods would mean three copies of the selector
 * resolution that decides `selector-not-found`.
 */
export interface ClickOptions {
  /** CSS selector for the element to click, when clicking by selector. */
  selector?: string
  /** Viewport x coordinate, when clicking by point. */
  x?: number
  /** Viewport y coordinate, when clicking by point. */
  y?: number
  /** Which mouse button; defaults to left. */
  button?: 'left' | 'right' | 'middle'
  /** 1 for a click, 2 for a double-click. */
  clickCount?: number
  /** CDP modifier bitmask (Alt=1, Ctrl=2, Meta=4, Shift=8). */
  modifiers?: number
  /** Optional explicit tab id. */
  tabId?: string
}

/**
 * What {@link BrowserDriver.waitFor} should wait for.
 *
 * All conditions are checked in one page evaluation per poll, so asking for
 * several at once costs no more than asking for one.
 */
export interface WaitOptions {
  /** Wait for the document to reach `complete`. Defaults to true. */
  readyState?: boolean
  /** Wait until this selector matches an element. */
  selector?: string
  /** Wait until the page's text contains this substring. */
  text?: string
  /** Give up after this many milliseconds. */
  timeoutMs?: number
}

/** Parameters for {@link BrowserDriver.dispatchKey}, mirroring `Input.dispatchKeyEvent`. */
export interface KeyDispatchParams {
  /** Which phase of the keystroke this event represents. */
  type: 'keyDown' | 'keyUp' | 'char'
  /** The `KeyboardEvent.key` value. */
  key: string
  /** The `KeyboardEvent.code` value; derived from `key` when omitted. */
  code?: string
  /** Text the key inserts; used by the `char` type. */
  text?: string
  /** Windows virtual key code; derived from `key` when omitted. */
  windowsVirtualKeyCode?: number
  /** Native virtual key code; derived from `key` when omitted. */
  nativeVirtualKeyCode?: number
  /** CDP modifier bitmask (Alt/Ctrl/Meta/Shift). */
  modifiers?: number
  /**
   * Editing commands to perform with this key event, as CDP names them.
   *
   * Measured against real Chrome: `paste` on a keyDown raises a paste event in
   * the page carrying the real clipboard contents, and `selectAll`, `copy` and
   * `cut` all work. They are NOT needed for the shortcuts a keyboard already
   * expresses — Ctrl+A/C/V fire the same commands — but they are the only way to
   * reach an editing command without a modifier key, which is the state an IME
   * client is often in.
   */
  commands?: readonly EditingCommand[]
}

/**
 * Editing commands CDP accepts on `Input.dispatchKeyEvent`.
 *
 * A union rather than `string[]` because these go straight to the protocol: an
 * unrecognised value is a rejected command, and a client typo would otherwise
 * cost a round trip per keystroke.
 */
export type EditingCommand = 'selectAll' | 'copy' | 'paste' | 'cut' | 'undo' | 'redo'

/**
 * What an input method is doing right now.
 *
 * Three states, because that is what an IME actually does and no fewer: the user
 * is part-way through choosing a character, has chosen one, or has abandoned the
 * choice. Modelled as an explicit action rather than inferred from the text,
 * because "empty text" is genuinely ambiguous - it is both "end the composition"
 * and "the user cleared it" - and guessing wrong loses the user's characters.
 */
export type CompositionAction = 'update' | 'commit' | 'cancel'

/** Parameters for {@link BrowserDriver.setComposition}. */
export interface CompositionParams {
  /** Whether this updates the composition, commits it, or abandons it. */
  action: CompositionAction
  /** The text being composed (update), or the text chosen (commit); ignored when cancelling. */
  text?: string
  /** Caret offset within the composed text; defaults to the end of it. */
  selectionStart?: number
  /** Caret end offset within the composed text; defaults to `selectionStart`. */
  selectionEnd?: number
}

/** A failure the caller can present to a user without leaking a stack trace. */
export class BrowserError extends Error {
  /**
   * @param code - a stable machine-readable code the UI and tools branch on.
   * @param message - a human-readable explanation.
   */
  constructor(
    /** Stable machine-readable failure code. */ readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = 'BrowserError'
  }
}

/** Default cap on extracted characters; generous for prose, bounded for transcripts. */
const DEFAULT_MAX_CHARS = 8000

/** Render any thrown value as a message string. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Whether a CDP failure is the "this object handle belongs to a context that no
 * longer exists" error, which a navigation causes by invalidating the old one.
 *
 * Only this specific retryable failure is matched; every other error is real and
 * must surface to the caller.
 * @param error - the thrown value.
 * @returns true when the cached handle should be discarded and the call retried.
 */
function isStaleContextError(error: unknown): boolean {
  if (!(error instanceof CdpError)) return false
  return error.message.includes('Cannot find context with specified id')
      || error.message.includes('Execution context was destroyed')
      || error.message.includes('Cannot find object with given id')
}

/** Hard ceiling on extracted characters regardless of the requested cap. */
const MAX_TEXT_CEILING = 200_000

/**
 * Default budget for {@link BrowserDriver.waitFor}.
 *
 * Long enough to cover a real page load on a slow connection, short enough that
 * a caller which waited for something that will never appear still gets its
 * answer inside one tool call. A caller with a slower page asks for more.
 */
const DEFAULT_WAIT_MS = 8_000

/** Hard ceiling on a wait, so a stuck page cannot hold a tool call open indefinitely. */
const MAX_WAIT_MS = 60_000

/**
 * How often {@link BrowserDriver.waitFor} re-asks the page.
 *
 * Polling rather than an event: the conditions a caller cares about (a selector
 * appearing, text changing) have no single CDP event that covers them all, and a
 * quarter second is below the noise floor of a human watching the panel.
 */
const WAIT_POLL_MS = 250

/**
 * Bounds for a device-metrics override.
 *
 * A viewport override comes from the sidebar's panel size, which is neither
 * trusted input nor fully under the plugin's control (a window dragged to a
 * sliver, a Retina panel reporting a fractional scale). Chrome happily accepts
 * absurd values and then renders an unusable page — or silently refuses — so the
 * plugin clamps once, here, and every caller of `setDeviceMetrics` gets the same
 * band: large enough for a real desktop page, small enough that a pushed frame
 * stays inside the CDP client's per-message budget.
 */
const MIN_DEVICE_DIMENSION = 200

/** Upper bound on an overridden viewport edge, in CSS pixels. */
const MAX_DEVICE_DIMENSION = 4000

/** Lower bound on the device pixel ratio; below 1 the page renders blurrier than the display. */
const MIN_DEVICE_SCALE = 1

/** Upper bound on the device pixel ratio; beyond 3 a frame costs 9x the pixels for no visible gain. */
const MAX_DEVICE_SCALE = 3

/**
 * Upper bound on a screencast frame's edge, in device pixels.
 *
 * A safety net for pathological input, not a cost control, because a cost
 * control here is self-defeating: measured on this plugin's Chrome, a 2000x2500
 * CSS page at 2x wants a 4000x5000 frame, and capping it at 4000 produced
 * 3200x4000 — a frame smaller than the panel's own device size, which is both a
 * soft picture and a frame the client can no longer map clicks against. Chrome's
 * own ceiling is higher still (a 4000x4000 page at 3x yields 6000x8000, not the
 * 12000x12000 asked for), so it is left to be the thing that clamps first:
 * 8192 covers every real display, 8K at 4x included.
 */
const MAX_FRAME_EDGE_PX = 8192

/** Scale used when the caller asks for none, and when the one it asks for is not a number. */
const DEFAULT_DEVICE_SCALE = 1

/** Width used when the requested one is not a number. */
const DEFAULT_DEVICE_WIDTH = 1280

/** Height used when the requested one is not a number. */
const DEFAULT_DEVICE_HEIGHT = 800

/**
 * How long after real input a newly adopted tab still counts as user-caused.
 *
 * Generous on purpose, because the two errors are not symmetric. A tab opened by
 * the user's click that does NOT follow them is the bug they report as "the click
 * did nothing", and it is certain and immediate. A tab the page opened on its own
 * within this window of unrelated input merely keeps the old behaviour — the view
 * moves to a page the user did not ask for, which is annoying but recoverable and
 * rare. So the window is set wide enough to cover a slow page: a click, a scripted
 * window.open behind a request, and the frame the target appears on can easily be
 * a second apart.
 */
const USER_GESTURE_WINDOW_MS = 2_500

/**
 * Keys whose press is not a request for anything.
 *
 * Holding Ctrl or Shift is how a user modifies OTHER input, so it is stamped when
 * that other input arrives. Stamping the modifier itself would keep the gesture
 * window warm for as long as a key is held down, which is the difference between
 * "the user just asked for something" and "the user is resting a finger on Ctrl".
 */
const MODIFIER_KEYS = new Set(['Control', 'Shift', 'Alt', 'Meta', 'CapsLock', 'AltGraph'])

/**
 * Clamp one viewport edge into the band Chrome renders sensibly in.
 * @param value - the requested edge, in CSS pixels.
 * @param fallback - the value to use when the request is not a finite number.
 * @returns the clamped, rounded edge.
 */
function clampDeviceDimension(value: number, fallback: number): number {
  // A non-finite request (NaN from a divide-by-zero panel size, Infinity from a
  // detached layout) is not "a very large viewport", it is a broken measurement,
  // so it falls back instead of propagating into the Emulation command.
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(Math.max(Math.round(value), MIN_DEVICE_DIMENSION), MAX_DEVICE_DIMENSION)
}

/**
 * Clamp a requested device pixel ratio into the band the live view accepts.
 * @param value - the requested ratio, when the caller gave one.
 * @returns the clamped ratio.
 */
function clampDeviceScale(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_DEVICE_SCALE
  return Math.min(Math.max(value, MIN_DEVICE_SCALE), MAX_DEVICE_SCALE)
}

/**
 * Normalise a requested viewport into the shape {@link BrowserDriver.setDeviceMetrics} sends.
 *
 * Exported so every caller clamps to the same band: the live view applies a
 * viewport override from a client message, and a second, differently-bounded
 * clamp in the layer above would be one more place for the two to disagree.
 * @param size - the requested viewport, possibly with unusable fields.
 * @returns a finite width, height and device pixel ratio inside the accepted band.
 */
export function clampViewportSize(size: { width: number, height: number, deviceScaleFactor?: number }): { width: number, height: number, deviceScaleFactor: number } {
  return {
    width: clampDeviceDimension(size.width, DEFAULT_DEVICE_WIDTH),
    height: clampDeviceDimension(size.height, DEFAULT_DEVICE_HEIGHT),
    deviceScaleFactor: clampDeviceScale(size.deviceScaleFactor),
  }
}

/**
 * Build the `Page.startScreencast` parameters, dropping what Chrome would reject.
 *
 * Unusable fields are omitted rather than sent as `null`/`undefined`: a rejected
 * `quality` aborts the whole command, which would leave the live view with no
 * frames at all for a setting the user probably never touched.
 * @param options - the caller's screencast options.
 * @returns the CDP parameter object.
 */
function screencastParams(options: ScreencastOptions, floor?: { width: number, height: number }): Record<string, unknown> {
  const cap = (requested: number | undefined, required: number | undefined): number | undefined => {
    if (typeof requested !== 'number' || !Number.isFinite(requested)) return required
    if (required === undefined) return requested
    return Math.max(requested, required)
  }
  const width = cap(options.maxWidth, floor?.width)
  const height = cap(options.maxHeight, floor?.height)
  return {
    format: options.format ?? 'jpeg',
    ...(typeof options.quality === 'number' && Number.isFinite(options.quality) ? { quality: options.quality } : {}),
    ...(width === undefined ? {} : { maxWidth: Math.round(width) }),
    ...(height === undefined ? {} : { maxHeight: Math.round(height) }),
    ...(typeof options.everyNthFrame === 'number' && Number.isFinite(options.everyNthFrame) ? { everyNthFrame: Math.round(options.everyNthFrame) } : {}),
  }
}

/**
 * The frame size floor one session's screencast must respect, in device pixels.
 *
 * A screencast frame is the emulated page's CSS viewport scaled by the ratio
 * Chrome renders its surface at, NOT by the `deviceScaleFactor` sent to the
 * emulation (measured: that field alone leaves frames at CSS size). A cap below
 * this floor is not a cost saving, it is a downsample: Chrome silently encodes
 * the page smaller and the client enlarges it again, which is precisely the
 * reported blur.
 * @param emulated - the emulated viewport in CSS pixels, when one is in force.
 * @param scale - the ratio Chrome is rendering its surface at.
 * @returns the smallest caps that still carry the page's full detail, or undefined when the page is not emulated.
 */
function screencastSizeFloor(emulated: { width: number, height: number } | undefined, scale: number): { width: number, height: number } | undefined {
  if (emulated === undefined) return undefined
  return {
    width: Math.min(Math.round(emulated.width * scale), MAX_FRAME_EDGE_PX),
    height: Math.min(Math.round(emulated.height * scale), MAX_FRAME_EDGE_PX),
  }
}

/**
 * Narrow the `metadata` object a screencast frame carries.
 *
 * Chrome sends numbers, but a plugin-facing type that promises them must not
 * hand a caller a `NaN` it will divide by: unusable fields are dropped so the
 * listener's own fallbacks take over.
 * @param raw - the event's `metadata` value.
 * @returns the metadata with only finite numeric fields.
 */
function readScreencastMetadata(raw: unknown): ScreencastFrameEvent['metadata'] {
  if (typeof raw !== 'object' || raw === null) return {}
  const source = raw as { deviceWidth?: unknown, deviceHeight?: unknown, pageScaleFactor?: unknown, offsetTop?: unknown }
  const finite = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) ? value : undefined)
  const deviceWidth = finite(source.deviceWidth)
  const deviceHeight = finite(source.deviceHeight)
  const pageScaleFactor = finite(source.pageScaleFactor)
  const offsetTop = finite(source.offsetTop)
  return {
    ...(deviceWidth === undefined ? {} : { deviceWidth }),
    ...(deviceHeight === undefined ? {} : { deviceHeight }),
    ...(pageScaleFactor === undefined ? {} : { pageScaleFactor }),
    ...(offsetTop === undefined ? {} : { offsetTop }),
  }
}

/** How long to wait for Chrome's debug port to accept connections after launch. */
const LAUNCH_TIMEOUT_MS = 30_000

/**
 * Budget for asking an endpoint on a debugging port what it is.
 *
 * A health check, not a wait: the port is either answering now or it is not, and there
 * is nothing to be gained from holding the launch open for a slow responder. Measured
 * on this machine: single-digit milliseconds against a live Chrome, and the failure it
 * guards against (`ECONNREFUSED` on a port nobody bound) is immediate.
 */
const ENDPOINT_PROBE_TIMEOUT_MS = 2_000

/**
 * File in the profile directory recording the CDP endpoint it is talking to.
 *
 * This is the record of the LAST successful connect, which is what the adoption path
 * compares a listener's endpoint against. It is not the only source of identity, and
 * it is no longer the gate: it goes stale the moment the browser it names is replaced,
 * and a mismatch here is now a reason to keep looking rather than to give up — see
 * {@link BrowserDriver.adoptRunningBrowser}, which also asks the live process holding
 * this profile. Before that, a stale record was permanent: adoption was refused, Chrome
 * could not start because the live browser held the profile lock, and nothing ever
 * rewrote the record.
 *
 * Named with a leading dot so it sits apart from Chrome's own profile files, which
 * is cosmetic but keeps it obvious this is the plugin's and safe to delete.
 */
const ENDPOINT_RECORD_FILE = '.dsh-cdp-endpoint.json'

/**
 * Chrome's own record of the endpoint it chose, written only for
 * `--remote-debugging-port=0`.
 *
 * Line 1 is the port it bound, line 2 the WebSocket path it generated. Neither can
 * be produced by anything but the browser that wrote the file, which makes the file
 * the one durable identity a Host restart can still find — the plugin's own record
 * above lives in memory as far as the *port* is concerned, and that is exactly what
 * a restart loses.
 */
const DEVTOOLS_ACTIVE_PORT_FILE = 'DevToolsActivePort'

/**
 * The exit code Chrome returns when another process already holds the profile.
 *
 * Chrome's `RESULT_CODE_PROFILE_IN_USE`. Measured on this machine: a second instance
 * on a held profile exits `code=21` about 60ms after spawn, having never bound a
 * port. Reporting the code turns a 30-second misleading "port did not open" into the
 * real condition, and the mapping is what lets the message name the cause.
 */
const EXIT_CODE_PROFILE_IN_USE = 21

/**
 * Budget for the process listing that finds a browser already holding the profile.
 *
 * Measured on this machine: PowerShell filtered to one process name answers in about
 * 230ms, and an unfiltered listing in about 1.4s. The listing sits on the launch path,
 * so it gets a budget just above the slower form rather than none at all — a machine
 * where the listing hangs must still end up launching a browser.
 */
const PROFILE_SCAN_TIMEOUT_MS = 5_000

/**
 * Budget for asking an endpoint which process it is.
 *
 * This runs on the launch path only when the socket listing could not attribute the
 * port, so it is a fallback rather than a step every launch pays. Measured on this
 * machine: 16–17ms for the whole connect-and-ask against a freshly launched browser,
 * against a 30-second launch budget.
 */
const OWNERSHIP_PROBE_TIMEOUT_MS = 2_000

/**
 * How to ask the OS which process owns a listening TCP port.
 *
 * `netstat -ano` on Windows, `ss -lntp` elsewhere; 37ms measured for the whole Windows
 * listing, against 579ms for `Get-NetTCPConnection` on a single port.
 */
const NETSTAT_COMMAND = process.platform === 'win32' ? 'netstat' : 'ss'
const NETSTAT_ARGS: readonly string[] = process.platform === 'win32' ? ['-ano'] : ['-lntp']

/**
 * Floor between two cursor queries, in milliseconds.
 *
 * A mouse can report far more moves a second than a person makes; asking at
 * every one of them would turn a fast sweep across a page into a stream of round
 * trips. 33ms is about thirty a second, which is well past the rate at which the
 * shape under the pointer changes.
 */
const CURSOR_MIN_INTERVAL_MS = 33

/**
 * How long one viewport point is trusted without asking again.
 *
 * A pointer resting on a boundary jitters by a pixel and would otherwise keep
 * the query running for as long as the user hovers there.
 */
const CURSOR_SAME_SPOT_MS = 50

/**
 * What one restart of Chrome costs the user, measured end to end.
 *
 * 2954ms from the panel's resolution change to the first frame at the new size,
 * broken down on this project's Chrome: 2579ms to kill, wait for the process to
 * go, relaunch, reconnect and re-open the page, plus 375ms for the reloaded page
 * to paint its first screencast frame. None of that is idle time — the bulk is
 * Chrome launching, not the plugin waiting.
 *
 * (A user can report far longer than this, because the client keeps polling and
 * backing off while the panel is blank. That tail belongs to the transport; this
 * side owns the 2.95s, and the frame is pushed the moment Chrome produces it.)
 *
 * Two facts here are a PROMISE, not an accident, and both are on display through
 * {@link BrowserDriver.isRestarting}: the user is warned before it happens, and
 * the page reloads, so form state and scroll position are gone — while the URL
 * and the signed-in session survive (both live in the profile directory, not in
 * the process; measured across a hard kill, cookies intact).
 *
 * Making this number smaller is welcome. Making it zero by not restarting is
 * not: a screencast frame's pixel size follows the browser's surface scale,
 * which is a launch property, so a skipped restart means every frame comes out
 * at CSS size and the panel enlarges a soft picture — the exact defect this
 * restart exists to remove.
 */
const RESTART_COST_MS = 2954

/** Delay between probing the debug port during launch. */
const LAUNCH_POLL_MS = 250

/**
 * Resolve a usable browser executable.
 *
 * A missing browser is a normal, reportable condition (the user may not have
 * Chrome installed), not a reason to crash the Host, so this returns undefined
 * and the caller turns it into a {@link BrowserError}.
 * @param configured - an explicit path from config, if the user set one.
 * @returns the first existing candidate, or undefined when none is present.
 */
async function resolveExecutable(configured: string | undefined): Promise<string | undefined> {
  const candidates = configured !== undefined && configured !== '' ? [configured, ...BROWSER_CANDIDATES] : BROWSER_CANDIDATES
  for (const candidate of candidates) {
    try {
      await access(candidate, fsConstants.X_OK)
      return candidate
    } catch {
      // Try the next candidate; a missing executable is expected here.
    }
  }
  return undefined
}

/**
 * Resolve the Chrome profile directory, defaulting to a stable per-user path.
 *
 * The default lives under the OS temp dir keyed by the current user so two
 * users on one machine (or two DSH profiles) do not share a Chrome profile,
 * which Chrome refuses anyway.
 * @param configured - an explicit directory from config, if set.
 * @returns an absolute directory path.
 */
function resolveUserDataDir(configured: string | undefined): string {
  if (configured !== undefined && configured !== '') return configured
  const user = process.env.USER ?? process.env.USERNAME ?? 'dsh'
  return join(tmpdir(), `dsh-sidebrowser-${user}`)
}

/**
 * Run a small external command and read its stdout, or nothing on any failure.
 *
 * The process listing below is the only caller, and a machine that cannot list
 * processes — no permission, no `ps`, a container with neither — must still be able to
 * launch a browser. So every failure mode resolves to "no answer" instead of throwing:
 * a refused spawn, a non-zero exit, and the timeout that kills the child.
 * @param command - the executable to run.
 * @param args - its arguments.
 * @param timeoutMs - budget after which the child is killed.
 * @returns the non-empty output lines, or an empty array.
 */
async function captureCommand(command: string, args: readonly string[], timeoutMs: number): Promise<string[]> {
  return await new Promise<string[]>(resolve => {
    try {
      execFile(command, [...args], { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (error, stdout) => {
        if (error !== null) {
          resolve([])
          return
        }
        resolve(String(stdout).split(/\r?\n/).map(line => line.trim()).filter(line => line !== ''))
      })
    } catch {
      resolve([])
    }
  })
}

/**
 * The process names a browser process can appear under on this machine.
 *
 * Used only when no executable has been resolved yet, and deliberately NOT the empty
 * string: an unfiltered `Win32_Process` query returns every process on the machine, and
 * the listing is then text-searched for our profile directory — which turns any process
 * that merely MENTIONS the path in its arguments into a candidate holder. Measured:
 * `node.exe --user-data-dir=<our profile> --remote-debugging-port=0` was adopted as the
 * browser under the default configuration, because the filter had collapsed to nothing
 * when `executablePath` was unset. The names below are the same list
 * {@link BROWSER_CANDIDATES} probes, so a machine whose browser lives somewhere unusual
 * still reaches the listing (through its configured path) and a machine whose browser is
 * installed normally matches one of these.
 */
const BROWSER_PROCESS_NAMES: readonly string[] = [...new Set(
  BROWSER_CANDIDATES.map(candidate => basename(candidate)),
)]

/**
 * The Windows PowerShell that reports candidate browser command lines.
 *
 * Filtering by process name is what keeps this off the critical path: an unfiltered
 * `Win32_Process` query on this machine took 451ms against 425ms for the nine-name
 * filter and 389ms for a single name, and — more importantly — the unfiltered answer is
 * not the same one, because it includes processes that cannot be the browser but can
 * quote our profile path. Narrowing the listing is therefore an identity property, not
 * only a speed one.
 *
 * The filter is never empty. When the driver has no executable to name — adoption
 * reached on a machine where nothing has been resolved yet — the browser NAMES are used
 * rather than the whole process table.
 * @param executable - the browser this driver resolved, when it resolved one.
 * @returns the command line to hand PowerShell.
 */
export function browserProcessListCommand(executable: string | undefined): string {
  const names = executable === undefined ? BROWSER_PROCESS_NAMES : [basename(executable)]
  const filter = ` -Filter "${names.map(name => `Name='${name}'`).join(' OR ')}"`
  // The pid travels with the command line, tab-separated: adoption has to prove that the
  // process naming a port is the process OWNING it, and a command line alone cannot say
  // which process it came from. A tab cannot appear in a Windows command line argument.
  // `CommandLine` is null for processes the listing may not inspect, and a null would
  // otherwise read as a command line that matches nothing — harmless, but it costs a
  // line of output per system process on every launch.
  return `Get-CimInstance Win32_Process${filter}`
    + ' | Where-Object { $_.CommandLine -ne $null }'
    + ' | ForEach-Object { "$($_.ProcessId)`t$($_.CommandLine)" }'
}

/**
 * Compare two spellings of a profile path the way the platform compares them.
 *
 * Windows paths are case-insensitive and a command line may carry a trailing
 * separator; both spellings name the same directory and must compare equal.
 * @param value - the path as written.
 * @returns the normalised form.
 */
function normalizeProfilePath(value: string): string {
  const trimmed = value.replace(/[\\/]+$/, '')
  return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed
}

/**
 * The debug port of a browser process that already holds this profile.
 *
 * ## Why this is an identity, and not just a hint
 *
 * The two flags have to appear on the SAME command line: a process that was launched
 * with `--user-data-dir=<this profile>` and `--remote-debugging-port=<port>`. That
 * combination is the whole claim — the listener on that port belongs to the process
 * holding our profile directory, which is the browser the user is asking us to take
 * over rather than fight.
 *
 * It is deliberately narrow. A stranger's debug port (`node --inspect`, an Electron
 * app, a Chromium the user started against their own profile) does not name our
 * profile directory, so it cannot match. To forge a match a process would have to be
 * launched against our profile directory AND open a debug port on it — which is
 * either the browser we are looking for, or an actor already able to write into that
 * directory, where this plugin's own identity record lives as well.
 *
 * ## Why the children are excluded
 *
 * Chrome hands its own command line down to every renderer, gpu and utility process,
 * so all of them carry both flags verbatim (measured: a renderer of the profile holder
 * repeats `--user-data-dir` and `--remote-debugging-port`). They all name the same
 * port, so they cannot change the answer — but they are not the process that owns the
 * port, and `--type=` is exactly what tells the two apart.
 * @param lines - `"<pid>\t<command line>"` entries to examine.
 * @param userDataDir - the profile directory this driver uses.
 * @returns the holder, or undefined when no process holds this profile.
 */
export function profileHolderFrom(lines: readonly string[], userDataDir: string): ProfileHolder | undefined {
  const wanted = normalizeProfilePath(userDataDir)
  for (const line of lines) {
    // Windows is asked for `<pid>\t<command line>`; POSIX `ps -eo pid=,args=` pads the
    // pid into a column instead. Both are the pid, then whitespace, then the command.
    const head = /^\s*(\d+)\s+(\S.*)$/.exec(line)
    if (head === null) continue
    const pidText = head[1]
    const command = head[2]
    if (pidText === undefined || command === undefined) continue
    const pid = Number(pidText)
    if (!Number.isInteger(pid) || pid <= 0) continue
    if (command.includes('--type=')) continue
    if (!command.includes('--remote-debugging-port=')) continue
    // Switches may be quoted (the crash handler's are not, the browser's are), so both
    // spellings have to be accepted or the answer depends on how Chrome was launched.
    const directory = /--user-data-dir=(?:"([^"]*)"|(\S+))/.exec(command)
    const named = directory?.[1] ?? directory?.[2]
    if (named === undefined || normalizeProfilePath(named) !== wanted) continue
    const port = /--remote-debugging-port=(\d+)/.exec(command)
    const portText = port?.[1]
    if (portText === undefined) continue
    const value = Number(portText)
    // 0 is accepted and means "Chrome chose": such a process DOES hold this profile, and
    // its port is recorded in `DevToolsActivePort` instead of on its command line.
    if (Number.isInteger(value) && value >= 0 && value <= 65_535) return { pid, port: value }
  }
  return undefined
}

/**
 * The endpoint Chrome itself recorded for this profile.
 *
 * `DevToolsActivePort` is written only for `--remote-debugging-port=0`, which this
 * driver now asks for whenever no port was configured — so for every browser it starts
 * itself, the port and the generated WebSocket path survive in the profile directory
 * and a later Host start can find them without remembering anything.
 *
 * Line 1 is the bound port, line 2 the generated path (`/devtools/browser/<uuid>`).
 * Nothing but the browser holding the profile can have written either.
 * @param userDataDir - the profile directory.
 * @returns the recorded port and socket path, or undefined when there is none.
 */
async function readActivePort(userDataDir: string): Promise<{ port: number, socketPath: string } | undefined> {
  try {
    const text = await readFile(join(userDataDir, DEVTOOLS_ACTIVE_PORT_FILE), 'utf8')
    const [portLine, pathLine] = text.split(/\r?\n/)
    const port = Number((portLine ?? '').trim())
    const socketPath = (pathLine ?? '').trim()
    if (!Number.isInteger(port) || port <= 0 || port > 65_535) return undefined
    if (socketPath === '') return undefined
    return { port, socketPath }
  } catch {
    return undefined
  }
}

/**
 * The path part of an endpoint URL.
 *
 * Only the path is compared against Chrome's record because it is the part that
 * carries the per-launch identifier; the host and port are how we reached it.
 * @param webSocketUrl - the endpoint a listener reported.
 * @returns the path, or undefined when the value is not a URL.
 */
function endpointPath(webSocketUrl: string): string | undefined {
  try {
    return new URL(webSocketUrl).pathname
  } catch {
    return undefined
  }
}

/**
 * Read `/json/version` off a loopback port without going through `fetch`.
 *
 * ## Why not `fetch`
 *
 * Node's bundled undici refuses a fixed list of ports outright — the "bad port" list
 * that exists so a page cannot be tricked into speaking HTTP to an unsafe service. It
 * applies to `fetch` from a server context too, and it fires BEFORE any connection is
 * attempted, so the failure is indistinguishable from "nothing is listening". Measured
 * on this machine (Node v24.18.1), with a real listener bound to 6566:
 *
 *     fetch('http://127.0.0.1:6566/json/version')  -> throws, cause: `bad port`
 *     http.request({ port: 6566, path: '/json/version' }) -> 200, body read
 *
 * The list is 19 ports wide (`1719,1720,1723,2049,3659,4045,4190,5060,5061,6000,6566,
 * 6665-6669,6679,6697,10080`), which is 0.136% of 1024..15000 and exactly the width of
 * the bug it caused: a browser that landed on one of them was healthy, holding the
 * profile, answering on the port — and this driver could not see it, waited out the
 * full {@link LAUNCH_TIMEOUT_MS}, and left a working browser running with no panel.
 *
 * `node:http` does not consult that list, and it is a drop-in here: the request is a
 * fixed, plugin-authored `GET` to a loopback literal, never attacker-influenced input,
 * so the SSRF concern the port list exists for does not apply.
 *
 * Every failure — refused, timed out, non-200, malformed JSON, a body that is not an
 * object — resolves `undefined` rather than throwing, which is the contract the callers
 * depend on. `fetch`'s `redirect: 'error'` equivalent is kept by refusing 3xx: a
 * debugging endpoint has no business redirecting.
 *
 * ## Known boundaries, accepted
 *
 * The bad-port list belongs to the Node build, so the measurement above pins the bug to a
 * version rather than to the platform: it was reproduced on Node v24.18.1 and not checked
 * against other releases. The fix does not rest on the list's exact contents anyway —
 * `node:http` consults no such list — but a different Node could in principle move the
 * boundary rather than remove it.
 *
 * {@link ENDPOINT_PROBE_TIMEOUT_MS} was measured against a listener that accepts and never
 * answers (2171ms to give up); a real Chrome answered within 270-310ms on this machine. A
 * machine slow enough to exceed the budget would see a healthy endpoint as absent, which
 * costs one poll interval, not a wrong verdict.
 * @param port - the loopback port to ask.
 * @returns the `webSocketDebuggerUrl`, or undefined when nothing usable answers.
 */
async function readDebuggerEndpoint(port: number): Promise<string | undefined> {
  return await new Promise<string | undefined>(resolve => {
    let settled = false
    const finish = (value: string | undefined): void => {
      if (settled) return
      settled = true
      resolve(value)
    }
    let request: ReturnType<typeof httpRequest>
    try {
      request = httpRequest({
        host: '127.0.0.1',
        port,
        path: '/json/version',
        method: 'GET',
        headers: { accept: 'application/json' },
        timeout: ENDPOINT_PROBE_TIMEOUT_MS,
      })
    } catch {
      // An out-of-range port is one failure among many, not a special case.
      finish(undefined)
      return
    }
    request.on('timeout', () => { request.destroy(); finish(undefined) })
    request.on('error', () => { finish(undefined) })
    request.on('response', response => {
      const status = response.statusCode ?? 0
      if (status < 200 || status >= 300) {
        response.resume()
        finish(undefined)
        return
      }
      let text = ''
      response.setEncoding('utf8')
      response.on('data', chunk => { text += chunk })
      response.on('error', () => { finish(undefined) })
      response.on('end', () => {
        try {
          const body = JSON.parse(text) as { webSocketDebuggerUrl?: unknown }
          const url = body.webSocketDebuggerUrl
          finish(typeof url === 'string' && url !== '' ? url : undefined)
        } catch {
          finish(undefined)
        }
      })
    })
    request.end()
  })
}

/** One child process's exit, as Node reports it. */
interface ChildExit {
  readonly code: number | null
  readonly signal: NodeJS.Signals | null
}

/** A browser process found holding the profile, and the port it advertises. */
interface ProfileHolder {
  readonly pid: number
  /**
   * The port from its command line, or 0 when it let Chrome choose one.
   *
   * 0 is not "no port": it is a browser holding this profile whose port is only in
   * `DevToolsActivePort`. Dropping such a process would lose the browser entirely,
   * because a command line saying `=0` names no port to try — and that is the flag this
   * driver passes whenever the operator configured none.
   */
  readonly port: number
}

/**
 * One place a browser holding this profile might be listening, and what proves it.
 *
 * `proof` is the whole point of the type: the two channels establish very different
 * things, and the record file may only be consulted for the one it can vouch for.
 * - `active-port` — Chrome wrote this port AND the endpoint path it generated for this
 *   profile in `DevToolsActivePort`, so both the port and the identity are its own
 *   statement and the plugin's record is a legitimate second opinion.
 * - `holder` — the port came from a command line naming this profile; the only thing
 *   that can tie that claim to the listener is socket ownership, so the record must
 *   NOT be consulted. It is precisely the file that goes stale.
 */
interface AdoptionCandidate {
  readonly port: number
  readonly proof: 'active-port' | 'holder'
  /** For `active-port`: the WebSocket path Chrome recorded for this profile. */
  readonly socketPath?: string
  /** For `holder`: the pid that must own `port` for the candidate to count. */
  readonly ownerPid?: number
}

/**
 * One OS socket listing, shared by every question this file asks about port ownership.
 *
 * `netstat` is used rather than a PowerShell cmdlet because it is one process spawn with
 * a flat format, measured at 37ms for the whole system vs 579ms for
 * `Get-NetTCPConnection` on a single port. It answers two directions — which pid owns a
 * port, and which ports a pid owns — and both must come from the SAME snapshot, so the
 * capture is a seam of its own rather than being repeated inside each reader.
 * @returns the listing's non-empty lines, or an empty array when it cannot be read.
 */
async function portListingLines(): Promise<readonly string[]> {
  return await captureCommand(NETSTAT_COMMAND, NETSTAT_ARGS, PROFILE_SCAN_TIMEOUT_MS)
}

/**
 * The listing capture, overridable for tests.
 *
 * A test that needs to control socket ownership has to answer both directions at once —
 * `portOwnerResolver` alone cannot describe a pid that owns a port, and a suite that
 * stubbed only one of them would let the two disagree. This is the seam that keeps them
 * consistent.
 */
let portListing: () => Promise<readonly string[]> = portListingLines

/**
 * Replace the socket-listing capture for the duration of a test.
 * @param resolver - the replacement, or undefined to restore the real one.
 */
export function setPortListingResolver(resolver: (() => Promise<readonly string[]>) | undefined): void {
  portListing = resolver ?? portListingLines
}

/**
 * The pid that owns a listening TCP port, as the OS reports it.
 *
 * ## Why this is part of the identity proof
 *
 * A command line is a claim; socket ownership is a fact the OS enforces. A process can
 * be launched with `--user-data-dir=<our profile>` and never bind the port it also
 * names — Chrome itself does exactly that when the profile lock turns it away — and then
 * something else can be listening there. Requiring that the port's owning pid is the
 * very process whose command line named both the profile and that port closes that gap:
 * both facts have to hold, and the second is not forgeable from the command line.
 * @param port - the port to look up.
 * @returns the owning pid, or undefined when nothing listens there.
 */
async function portOwnerPid(port: number): Promise<number | undefined> {
  return portOwnerFrom(await portListing(), port)
}

/**
 * Every port one pid is listening on, read from a fresh listing.
 *
 * The reverse of {@link portOwnerPid}, and the reason it exists is on
 * {@link portsOwnedBy}: a browser started on `--remote-debugging-port=0` names no port
 * on its command line, so the only way to ask "which port is that process on?" is to
 * attribute the sockets instead.
 * @param pid - the process whose listening ports are wanted.
 * @returns its ports, in listing order, or an empty array when the listing is unreadable.
 */
async function portsOfPid(pid: number): Promise<number[]> {
  return portsOwnedBy(await portListing(), pid)
}

/**
 * The owning pid of a listening port, read from one OS listing.
 *
 * Whitespace is the only structure either tool guarantees, so the local address is
 * found as the token that ends in `:<port>` rather than by column position — the
 * Windows listing pads its columns and the POSIX one changes width with the address
 * family. `0.0.0.0:0` beside it cannot be confused for the port because a real port is
 * never 0.
 * @param lines - the listing, already trimmed and split.
 * @param port - the port to look up.
 * @returns the owning pid, or undefined when nothing listens there.
 */
export function portOwnerFrom(lines: readonly string[], port: number): number | undefined {
  for (const line of lines) {
    const row = portRowOf(line)
    if (row !== undefined && row.port === port) return row.pid
  }
  return undefined
}

/**
 * Every port one pid is LISTENING on, read from the same listing.
 *
 * This is the reverse of {@link portOwnerFrom}, and it exists because a browser
 * started on `--remote-debugging-port=0` does not name its port anywhere but
 * `DevToolsActivePort`: its command line says `=0`, so the process listing can name the
 * browser but not the port. Socket ownership still answers it — the listing attributes
 * every listening port to a pid, so asking for the ports under THAT pid recovers what
 * the command line could not say. Measured on this machine: a port-0 browser process
 * listens on exactly one TCP port, the debugging one.
 * @param lines - the same `netstat -ano` / `ss -lntp` listing.
 * @param pid - the process whose listening ports are wanted.
 * @returns its listening ports, in listing order.
 */
export function portsOwnedBy(lines: readonly string[], pid: number): number[] {
  const ports: number[] = []
  for (const line of lines) {
    const row = portRowOf(line)
    if (row !== undefined && row.pid === pid && !ports.includes(row.port)) ports.push(row.port)
  }
  return ports
}

/**
 * One listening row of an OS listing, as a port and the pid it is attributed to.
 *
 * Whitespace is the only structure either tool guarantees, so the local address is
 * found as the first token that ends in `:<digits>` rather than by column position —
 * the Windows listing pads its columns and the POSIX one changes width with the address
 * family. `0.0.0.0:0` beside it cannot be confused for a real port because port 0 is
 * rejected.
 *
 * Which reader applies is decided by the LINE, not by `process.platform`: the two
 * formats are self-describing, and a platform switch would make the POSIX branch
 * unreachable — and therefore untested — on the machine this is developed on.
 * @param line - one trimmed line of the listing.
 * @returns the row, or undefined when it is not a listening one.
 */
function portRowOf(line: string): { port: number, pid: number } | undefined {
  // `netstat -ano`:  TCP    127.0.0.1:8850    0.0.0.0:0    LISTENING    15096
  // `ss -lntp`:      LISTEN 0  511  127.0.0.1:8850  0.0.0.0:*  users:(("chrome",pid=15096,fd=99))
  const inline = /pid=(\d+)/.exec(line)
  // A Windows row ends with the pid, but only a LISTENING one; the ESTABLISHED row for
  // the same port also ends with a number and is not a listener.
  if (inline === null && !line.includes('LISTENING')) return undefined
  const pid = Number(inline === null ? /(\d+)\s*$/.exec(line)?.[1] : inline[1])
  const port = Number(line.split(/\s+/).find(value => /:\d+$/.test(value))?.split(':').pop())
  if (!Number.isInteger(pid) || !Number.isInteger(port) || port <= 0 || port > 65_535) return undefined
  return { port, pid }
}

/**
 * The hook that resolves a port's owning pid, overridable for tests.
 *
 * The listing is the only part of adoption a test cannot produce from a real browser,
 * so it is injectable rather than mocked at the module boundary — nothing else uses
 * `netstat`, and a suite that had to fake the module would stop exercising the real
 * parsing above.
 */
let portOwnerResolver: (port: number) => Promise<number | undefined> = portOwnerPid

/**
 * Replace the port-ownership lookup for the duration of a test.
 * @param resolver - the replacement, or undefined to restore the real one.
 */
export function setPortOwnerResolver(resolver: ((port: number) => Promise<number | undefined>) | undefined): void {
  portOwnerResolver = resolver ?? portOwnerPid
}

/**
 * What the launch path must be able to ask about the child it just spawned.
 *
 * `childExit` is a reader rather than a field because the answer arrives
 * asynchronously; `exited` is the same event as a promise so the poll below can stop
 * waiting for a port the moment the process is gone.
 */
interface LaunchWatch {
  readonly spawnError: () => Error | undefined
  readonly childExit: () => ChildExit | undefined
  readonly exited: Promise<void>
  /**
   * The pid of the child just spawned, when the platform reported one.
   *
   * Used to require that the port we are about to accept is owned by the process we
   * started — measured true for Chrome on both an explicit port and port 0, where the
   * spawned pid is the one `netstat` reports as the listener. That check is what makes
   * a STALE `DevToolsActivePort` harmless: a file left by a dead launch names a port
   * that either does not answer or is owned by somebody else, so the wait keeps going
   * until the new Chrome rewrites the file, with nothing deleted in the meantime.
   */
  readonly pid: number | undefined
}

/**
 * A human-readable reason for a child that died before its port opened.
 * @param exit - the reported exit.
 * @returns the message for a `launch-failed` refusal.
 */
function exitMessage(exit: ChildExit): string {
  const how = exit.code === null
    ? `signal ${exit.signal ?? 'unknown'}`
    : `exit code ${exit.code}`
  // Chrome's profile lock is the case a user actually hits, and it is the one where
  // the exit code alone reads as noise: the browser they are looking at is fine, it
  // simply already owns the profile this driver was about to use.
  const cause = exit.code === EXIT_CODE_PROFILE_IN_USE
    ? '; another browser is already using this profile, so it must be adopted rather than started'
    : ''
  return `Chrome exited before opening its debugging port (${how})${cause}`
}

/**
 * The stateful browser facade.
 *
 * Responsibilities are deliberately narrow: own the Chrome process, own the CDP
 * connection, own the tab set, and translate high-level intents (navigate,
 * click, type, read) into CDP calls. It registers no routes and no agent tools —
 * that wiring lives in `host/`, so this class stays independently testable and
 * reusable by the screenshot streamer.
 */
export class BrowserDriver {
  /** Resolved config; defaults are applied per-field so an empty config is valid. */
  /** Launch configuration. Mutable only by the window toggle, which relaunches. */
  private options: BrowserDriverOptions

  /** The Chrome child process, while it is running. */
  private process: ChildProcess | undefined

  /** The CDP session, while Chrome is reachable. */
  private client: CdpClient | undefined

  /** Tabs the driver tracks, in creation order. */
  private readonly tabs = new Map<string, BrowserTabInfo>()

  /** The id of the tab commands currently act on. */
  private selectedTabId: string | undefined

  /**
   * Show or hide the real Chrome window.
   *
   * Chrome cannot add or remove its window at runtime, so this relaunches it in
   * the requested mode against the SAME profile directory - which is what makes
   * it safe for signing in: the session is in the profile, not in the window.
   * Open tabs are re-opened by URL; unsaved form state and history are not restored.
   *
   * @param visible - true to show a window, false to go back to headless.
   * @returns nothing; throws {@link BrowserError} when the relaunch fails.
   */
  async setWindowVisible(visible: boolean): Promise<void> {
    if (this.disposed) throw new BrowserError('disposed', 'the side browser has been disposed')
    if (this.restarting) throw new BrowserError('browser-restarting', 'Chrome is already restarting; wait for it to finish')
    if (this.launching !== undefined) await this.launching
    if (this.disposed) throw new BrowserError('disposed', 'the side browser has been disposed')
    if (this.restarting) throw new BrowserError('browser-restarting', 'Chrome is already restarting; wait for it to finish')
    const wanted = !visible
    if (this.windowStatus().visible === 'unknown' || (this.options.headless === true) !== wanted || this.options.headless === undefined) {
      await this.withRestart(() => this.relaunch(() => {
        this.options = { ...this.options, headless: wanted }
      }))
    }
    if (visible) await this.ensureAttached()
  }

  /** Describe the desktop window without launching Chrome or exposing local paths. */
  windowStatus(): BrowserWindowState {
    const adopted = this.process === undefined && this.client?.isOpen === true
    return {
      visible: adopted ? 'unknown' : this.options.headless !== true,
      running: this.process !== undefined || this.client?.isOpen === true,
      owned: this.process !== undefined,
      restarting: this.restarting,
    }
  }

  /**
   * Render Chrome's surface at a given device pixel ratio.
   *
   * This is the fix for the live view arriving blurry, and the reason it is a
   * launch-level property is not obvious: `Emulation.setDeviceMetricsOverride`'s
   * `deviceScaleFactor` does NOT enlarge a screencast frame. Measured against the
   * Chrome this plugin ships against, with a 750x658 CSS viewport emulated:
   *
   * - `deviceScaleFactor: 2`, no `maxWidth`/`maxHeight`: frame **750x658**.
   * - `deviceScaleFactor: 3`, no caps: frame **750x658**.
   * - same viewport, Chrome launched with `--force-device-scale-factor=2`:
   *   frame **1500x1316**, CSS viewport still 750x658.
   *
   * The screencast encodes the widget's backing surface, whose scale only the
   * process-wide flag changes; the emulation field is what the PAGE believes its
   * ratio to be (media queries, `devicePixelRatio`, canvas backing stores). Both
   * matter, and they are not the same knob - which is why the page is told one
   * ratio through emulation while the frame is produced at another.
   *
   * A frame smaller than the panel's device pixels is a picture the client has to
   * enlarge, and no encoder setting recovers detail that was never captured;
   * that is exactly the reported "very low resolution" complaint.
   *
   * Changing the ratio restarts Chrome, because the flag cannot be set on a
   * running browser, and that restart is a destructive event the user can see
   * coming: see {@link BrowserDriver.isRestarting} for the state to surface, and
   * {@link RESTART_COST_MS} for what it costs.
   *
   * THE RESTART IS NOT OPTIONAL. A screencast frame's pixel size is fixed when
   * the browser process starts, so a ratio that never reaches the command line
   * means every frame is produced at CSS size and the panel enlarges it — the
   * reported blur, back again. Anything that makes this call cheaper must make
   * it cheaper by not needing a restart (a ratio that is already right, or a
   * browser that is not running yet), never by skipping one.
   *
   * The restart is deliberately cheap to call: it is a no-op whenever the ratio
   * is unchanged, and when the browser is not running yet - the common case,
   * since the panel connects before the first page opens - the value is simply
   * remembered for the next launch and nothing restarts.
   * @param scale - the ratio to render at, or undefined to use Chrome's own (1).
   * @returns the ratio Chrome is now running at, which is 1 for a browser this driver adopted rather than launched.
   * @throws {BrowserError} when the driver is disposed or the restart fails.
   */
  async setDeviceScaleFactor(scale: number | undefined): Promise<number> {
    if (this.disposed) throw new BrowserError('disposed', 'the side browser has been disposed')
    // 1 is Chrome's own default and is stored as "unset", so a panel on a 1x
    // display - the majority - asks for the ratio the browser already has and
    // pays nothing. Normalising both sides before comparing is what makes that
    // true: without it the first such request reads as a change from "unset" to
    // 1 and restarts a perfectly good browser.
    const requested = scale === undefined ? undefined : clampDeviceScale(scale)
    const wanted = requested === undefined || requested === DEFAULT_DEVICE_SCALE ? undefined : requested
    if (this.renderRatioOf(wanted) === this.renderRatioOf(this.deviceScaleFactor)) return this.effectiveDeviceScaleFactor()
    if (this.restarting) throw new BrowserError('browser-restarting', 'Chrome is already restarting; wait for it to finish')
    this.deviceScaleFactor = wanted
    // Nothing running: the recorded ratio is what the next launch of ours will
    // produce, and there are no frames yet to contradict it — which matters,
    // because the panel usually states its ratio before the first page opens.
    // A browser we did not launch is the exception: it is rendering at whatever
    // its owner chose, we may not restart it, and saying otherwise would have a
    // consumer size its frame caps for detail Chrome will never produce.
    if (this.process === undefined) {
      return this.client?.isOpen === true ? DEFAULT_DEVICE_SCALE : this.renderRatioOf(this.deviceScaleFactor)
    }
    // The ratio is read AFTER the restart, never assumed from the request: the
    // answer has to describe the browser that is actually running.
    await this.withRestart(() => this.relaunch(() => {}))
    return this.effectiveDeviceScaleFactor()
  }

  /**
   * Whether Chrome is restarting right now, for any reason.
   *
   * This exists so the blank is not silent. A restart takes
   * {@link RESTART_COST_MS} of measured wall clock during which there is no page
   * to show, and it discards whatever the user had typed but not submitted - so
   * the one thing the plugin must do is let the panel say so *before* the user
   * wonders where their page went. Reading this on a poll is enough for a state
   * route; {@link BrowserDriver.onRestartChange} is for a caller that wants the
   * transition rather than the level.
   *
   * The level is cleared in a `finally`, so a relaunch that fails does not leave
   * the browser permanently "restarting" - that failure is reported through the
   * promise instead.
   * @returns true from the moment a restart is decided until it settles.
   */
  isRestarting(): boolean {
    return this.restarting
  }

  /**
   * Subscribe to restart transitions.
   *
   * Transitions only, never the current level: a listener that arrives mid
   * restart reads {@link BrowserDriver.isRestarting} for that, which keeps a
   * subscription from having to replay history it was not there for.
   * @param listener - called with true when a restart begins, false when it settles.
   * @returns a disposer removing this listener; safe to call more than once.
   */
  onRestartChange(listener: (restarting: boolean) => void): () => void {
    this.restartListeners.add(listener)
    return () => {
      this.restartListeners.delete(listener)
    }
  }

  /**
   * Subscribe to "the selected tab moved".
   *
   * ## Why this has to exist
   *
   * The live view mirrors whichever tab is selected, and the only thing that
   * knew a selection had moved was `ScreencastBridge`'s half-second poll. A user
   * who clicks a tab chip therefore waited up to 500ms before anything happened,
   * and — the part that reads as a bug rather than as latency — if they clicked a
   * second tab inside that window the poll might only ever see the second one,
   * so the first click looked like it did nothing.
   *
   * The driver is the only place that knows: `selectTab`, `open`, `closeTab` and
   * `dropTab` all write `selectedTabId` through {@link setSelectedTab}, which is
   * where this is published. The poll stays as the reconciliation path for a
   * selection that moved for a reason this driver cannot see (Chrome's own window
   * being driven by something else), so nothing here replaces it.
   *
   * Transitions only. A caller that needs the level reads `listTabs()`.
   * @param listener - called with the newly selected tab id, or undefined when nothing is left.
   * @returns a disposer removing this listener; safe to call more than once.
   */
  onSelectionChange(listener: (tabId: string | undefined) => void): () => void {
    this.selectionListeners.add(listener)
    return () => {
      this.selectionListeners.delete(listener)
    }
  }

  /**
   * Report that a scroll gesture reached a page.
   *
   * The live view has one defect this exists to give the bridge a way around:
   * while a page scrolls, a screencast presents whatever the compositor last
   * presented, and that frame can be a partially rasterised surface. A band of
   * the page's own background appears where content has not been drawn, and at
   * depth the band and the real content can be visible at once. Measured on
   * deepseek.com: 22 of 60 polled frames carried a band of at least 15%, the
   * blank rate rose monotonically with scroll depth (0% -> 100% from the top of
   * the document to the bottom), and an independent `Page.captureScreenshot`
   * taken at the same instant was clean in 6 of 6 comparisons. So the bridge
   * swaps capture paths for the duration of the gesture, and this is the signal
   * that starts and extends it.
   *
   * Deliberately NOT {@link noteUserInput}'s stamp, and that is not a detail: a
   * wheel is excluded there on purpose — it arrives continuously while the user
   * merely looks at a page, and counting it would hold a popup window open
   * forever. Reusing that stamp would either weaken a real rule or force two
   * different questions to share an answer they do not share.
   *
   * Both entry points are covered: {@link scroll} for an explicit scroll the
   * agent asked for, and {@link dispatchMouse} for the wheel the panel forwards.
   * Either can leave the compositor mid-raster, so either has to raise this.
   * @param listener - called once per scroll gesture that reached a page.
   * @returns a disposer removing this listener; safe to call more than once.
   */
  onUserScroll(listener: () => void): () => void {
    this.userScrollListeners.add(listener)
    return () => {
      this.userScrollListeners.delete(listener)
    }
  }

  /**
   * Set the selected tab and tell every listener, but only on a real change.
   *
   * The single write path for the selection, so a new caller cannot forget to
   * publish. Re-setting the tab that is already selected stays silent: the
   * screencast bridge answers a notification by re-syncing, and re-syncing is
   * cheap but not free, so a no-op must not look like a move.
   * @param tabId - the tab to select, or undefined when there is none.
   */
  private setSelectedTab(tabId: string | undefined): void {
    if (this.selectedTabId === tabId) {
      // Already selected — but still make sure Chrome agrees.
      //
      // The activation below used to live after this early return, which made it a
      // one-shot effect of a selection CHANGE. Chrome's front tab is not ours to
      // keep, so it can move without this driver being told (a window focus change,
      // another tool, the user clicking a tab in a real window). The streamed tab
      // then silently becomes `hidden`, its compositor stops, and every frame is the
      // page's own background — the reported black screen, measured at 6484 bytes of
      // pure rgb(56,56,56) repeating identically while the DOM still held content.
      //
      // Re-asking on every call is what makes it a standing guarantee. `activateTarget`
      // skips the CDP round trip when the target is already known to be in front, so
      // this costs a comparison rather than a command.
      void this.activateTarget(tabId)
      return
    }
    this.selectedTabId = tabId
    // Tell CHROME, not just ourselves.
    //
    // The selection above is this driver's own bookkeeping. Chrome has its own idea of
    // which tab is in front, and it only paints that one: a background tab's renderer is
    // throttled and its compositor stops producing frames, so both
    // `Page.captureScreenshot` and `Page.startScreencast` keep returning the last surface
    // it managed to produce — and for a page that has never been in front, that surface
    // is a single flat field of the page's own background colour.
    //
    // That is the reported black screen: a flat, hard-edged rectangle of exactly one
    // colour, appearing while scrolling and sometimes alternating with a correct view.
    // Nothing in this class ever activated a target, so the page being streamed could be
    // one Chrome considered hidden while a different tab held the front, and the panel
    // then showed that page's frozen surface.
    //
    // Best-effort and deliberately not awaited: `setSelectedTab` is called from model
    // bookkeeping that has to stay synchronous, and a browser that refuses the activation
    // is a degraded view rather than a broken one — the next frame simply stays stale.
    void this.activateTarget(tabId)
    for (const listener of [...this.selectionListeners]) {
      try {
        listener(tabId)
      } catch (error) {
        console.warn('[dsh-sidebrowser] a selection listener threw:', error)
      }
    }
  }

  /**
   * Ask Chrome to bring a tab to the front, so its compositor keeps producing frames.
   *
   * Chrome throttles and eventually stops compositing a tab that is not in front, so a
   * page streamed from the background returns a frozen surface for ever. This is the only
   * thing that makes Chrome's own notion of "in front" agree with
   * {@link setSelectedTab}'s, and without it the panel can show a page that Chrome has
   * stopped painting.
   *
   * Errors are swallowed on purpose: this is a liveness improvement rather than a command
   * the caller asked for, so a detached browser or a closed tab must not turn a selection
   * change into a failure.
   * @param tabId - the tab to activate, or undefined when there is nothing to activate.
   */
  private async activateTarget(tabId: string | undefined): Promise<void> {
    if (tabId === undefined) return
    const tab = this.tabs.get(tabId)
    if (tab === undefined) return
    // Skipped when this target is already known to be in front.
    //
    // {@link setSelectedTab} now asks on every call rather than only on a change, and
    // a selection is read on every poll. Without this the panel would send a CDP
    // command per poll for a state that is almost always already correct — and the
    // cache is per connection as well as per target, so a relaunched browser is asked
    // again rather than assumed.
    if (this.frontTargetId === tab.targetId && this.frontTargetClient === this.client) return
    try {
      const client = await this.requireClient()
      await client.send('Target.activateTarget', { targetId: tab.targetId })
      this.frontTargetId = tab.targetId
      this.frontTargetClient = client
    } catch (error) {
      // Forget the claim: the activation did not happen, so the next call must retry
      // rather than trust a cache that was written on a failure path.
      this.frontTargetId = undefined
      this.frontTargetClient = undefined
      console.warn('[dsh-sidebrowser] could not bring the tab to the front:', error)
    }
  }

  /**
   * The target last successfully brought to the front, and the connection it was
   * activated over.
   *
   * Remembered so the standing activation {@link setSelectedTab} performs is not a CDP
   * round trip on every poll. Both fields are cleared on failure, and the connection is
   * compared as well as the target so a relaunched browser is activated again.
   */
  private frontTargetId: string | undefined
  private frontTargetClient: unknown

  /**
   * Run one relaunch with the restart state published around it.
   *
   * Listener failures are isolated: a consumer that throws must not turn a
   * finished restart into a failed one, or leave the flag stuck on.
   * @param restart - the relaunch to run.
   * @returns the relaunch's result.
   */
  private async withRestart<T>(restart: () => Promise<T>): Promise<T> {
    this.restarting = true
    for (const listener of [...this.restartListeners]) this.notifyRestart(listener, true)
    try {
      return await restart()
    } finally {
      this.restarting = false
      for (const listener of [...this.restartListeners]) this.notifyRestart(listener, false)
    }
  }

  /**
   * Deliver one restart transition, isolating the listener's failure.
   * @param listener - the consumer to tell.
   * @param restarting - the new state.
   */
  private notifyRestart(listener: (restarting: boolean) => void, restarting: boolean): void {
    try {
      listener(restarting)
    } catch (error) {
      console.warn('[dsh-sidebrowser] a restart listener threw:', error)
    }
  }

  /**
   * The ratio a stored request renders at, so "unset" and an explicit 1 compare equal.
   * @param scale - the stored or requested ratio.
   * @returns the ratio it means.
   */
  private renderRatioOf(scale: number | undefined): number {
    return scale === undefined ? DEFAULT_DEVICE_SCALE : scale
  }

  /**
   * The ratio Chrome's frames are actually produced at.
   *
   * Only a browser THIS driver launched can be carrying the flag; one it adopted
   * on a fixed port is at whatever its owner chose, and reporting the flag we
   * merely hold would make every frame look twice as sharp as it is.
   * @returns the effective ratio, or 1 when the flag is unset or the browser is not ours.
   */
  private effectiveDeviceScaleFactor(): number {
    return this.process !== undefined && this.deviceScaleFactor !== undefined ? this.deviceScaleFactor : 1
  }

  /**
   * Restart Chrome against the same profile, re-opening what the user had.
   *
   * Shared by the window toggle and the device-ratio change: both are launch
   * properties Chrome cannot change on a running process, and both must preserve
   * the sign-in (which lives in the profile) and the pages (re-opened by URL).
   *
   * The old process is waited for rather than merely signalled, and adoption is
   * switched off across the relaunch: `launch` now finds a running browser by looking
   * for the process holding this profile, so without that it would adopt the very
   * Chrome it is trying to replace - a relaunch that silently keeps the old flags is
   * worse than one that visibly fails.
   *
   * ## A browser this driver adopted is refused, before anything is touched
   *
   * Restarting means replacing the process, and the only process this driver may
   * replace is one it started. On an adopted browser there is no child to kill, so
   * the teardown below reached for the wrong thing - and the damage was measured:
   * the CDP client was disposed, `skipAdoption` blocked the adoption that would have
   * reconnected, the replacement Chrome died on the profile lock in 21ms, and the
   * driver was left detached with `headless` already flipped while the error blamed
   * the profile lock. Checking ownership FIRST is what makes the failure cost nothing.
   *
   * Ownership, not liveness, is the test: `process === undefined` with an open client
   * is a browser someone else started, while `process === undefined` with no client
   * at all is simply nothing running yet - there the option change is only the
   * configuration of the next launch, which is what callers relied on.
   * @param mutate - applies the option change between shutdown and launch.
   * @returns void.
   * @throws {BrowserError} when the relaunch fails, or when the browser is not ours.
   */
  private async relaunch(mutate: () => void): Promise<void> {
    if (this.process === undefined && this.client?.isOpen === true) {
      throw new BrowserError(
        'relaunch-refused',
        'this browser was adopted by the plugin, not started by it, so its launch flags'
        + ' (a window, a device scale) cannot be changed without stopping it - and the plugin'
        + ' will not stop a browser it does not own. Stop that browser yourself and ask again,'
        + ' and the plugin will start its own with the flags you asked for.',
      )
    }
    // Remember where the user was, so the window reappears on the same pages —
    // and remember who owned each page. Reopening by url alone handed every tab
    // to nobody, which after a relaunch meant a conversation's private tab
    // became a user tab that any other conversation could then read.
    const remembered: {
      id: string, url: string, name: string, owner?: string, shared?: boolean,
      createdAt?: number, selected: boolean,
    }[] = []
    for (const tab of this.tabs.values()) {
      if (typeof tab.url !== 'string' || tab.url === '') continue
      remembered.push({
        id: tab.id,
        url: tab.url,
        name: tab.name,
        ...(tab.owner === undefined ? {} : { owner: tab.owner }),
        ...(tab.shared === true ? { shared: true } : {}),
        ...(tab.createdAt === undefined ? {} : { createdAt: tab.createdAt }),
        selected: tab.id === this.selectedTabId,
      })
    }
    await this.shutdownBrowser()
    if (this.disposed) throw new BrowserError('disposed', 'the side browser has been disposed')
    mutate()
    this.skipAdoption = true
    try {
      await this.launch()
    } finally {
      this.skipAdoption = false
    }
    // Restore every page, not an arbitrary first three. Keep the logical ids and
    // names stable so agent calls and panel routes survive the same relaunch.
    let failed = 0
    for (const entry of remembered) {
      await this.open(entry.url, {
        id: entry.id,
        name: entry.name,
        ...(entry.owner === undefined ? {} : { owner: entry.owner }),
        ...(entry.shared === true ? { shared: true } : {}),
        ...(entry.createdAt === undefined ? {} : { createdAt: entry.createdAt }),
        background: true,
        waitForLoad: false,
      }).catch(() => { failed += 1 })
    }
    const selected = remembered.find(entry => entry.selected)?.id
      ?? (this.selectedTabId === undefined ? this.tabs.keys().next().value : this.selectedTabId)
    if (selected !== undefined && this.tabs.has(selected)) this.setSelectedTab(selected)
    this.syncSelectionFlag()
    if (failed > 0) throw new BrowserError('restore-incomplete', `Chrome restarted, but ${failed} of ${remembered.length} tabs could not be restored; list the remaining tabs before continuing`)
  }

  /**
   * Bumped whenever the tab model changes locally (`open`, `closeTab`).
   *
   * `refreshTargets` reads a snapshot from the browser and applies it
   * asynchronously; `adoptExistingTargets` is deliberately fire-and-forget. A
   * snapshot taken BEFORE a concurrent open lands AFTER it, and without this
   * guard its removal step deletes the freshly opened tab (it is absent from
   * the stale list) and hands selection to whatever tab the stale list did
   * contain. Every subsequent command then acts on the wrong page. A refresh
   * that finds the epoch moved discards itself; the next refresh is
   * authoritative.
   */
  private tabModelEpoch = 0

  /**
   * Creation order of every tracked tab, and the counter behind it.
   *
   * A `Target.getTargets` snapshot is a moment in the past by the time it is
   * applied, so "this target is absent from it" only proves anything about tabs
   * that already existed when the snapshot was taken. A refresh therefore
   * refuses to remove a tab whose order is at or beyond its own start order —
   * that tab was created concurrently, and its absence from the snapshot is
   * arithmetic, not evidence that the user closed it.
   */
  private readonly tabCreationOrder = new Map<string, number>()

  /**
   * Chrome target ids a local `open()` is in the middle of claiming.
   *
   * `open()` cannot put its record into `tabs` until it has a session id, and
   * `attachSession` is a round trip. In that window the target already exists in
   * Chrome and already carries its real url, so a concurrent
   * `Target.getTargets` snapshot finds a target that no record claims and adopts
   * it as a brand-new tab. The user then holds two chips bound to one page —
   * measured under a poll storm, six — and clicking between them switches
   * nothing, because both resolve to the same `targetId`. It gets worse on the
   * way out: `findByTargetId` returns only the first match, so the siblings are
   * ghosts, and closing the group destroys the shared target on the first close
   * and then fails with HTTP 400 for every remaining one.
   *
   * The epoch guard above does not cover this: it only discards snapshots taken
   * *before* a local change, and these snapshots are taken after it. Reserving
   * the id the moment Chrome hands it over is what makes the window invisible to
   * adoption.
   */
  private readonly pendingTargets = new Set<string>()

  /**
   * The refresh that is currently in flight, if any.
   *
   * Two snapshots of the same browser are not merely redundant, they race: both
   * call `Target.getTargets`, both miss a target that neither has inserted yet
   * (the insert awaits an attach), and both then adopt it. Coalescing the calls
   * gives one snapshot at a time, so a poll storm cannot multiply a tab.
   */
  private refreshInFlight: Promise<void> | undefined
  private nextCreationOrder = 0

  /**
   * When the driver last delivered synthesized input to a page.
   *
   * The only available proxy for "the user asked for this". An adopted tab
   * appearing shortly after real input is one the input caused — a link with
   * `target=_blank`, or a script opening a window in response to a click — and the
   * live view follows it. One appearing against a page nobody has touched is the
   * page acting on its own, and the view stays where the user put it.
   *
   * Updated by {@link noteUserInput} on every path that reaches a page as input,
   * including the text and composition paths, because any of them can be what a
   * page responds to with `window.open`.
   */
  private lastUserInputAt = 0

  /**
   * Remote object id of each tab's page global scope, keyed by CDP session id.
   *
   * `Runtime.callFunctionOn` addresses its callee by object id, so evaluations
   * must run against the page's global object; caching it keeps one evaluation
   * from allocating one renderer handle. Entries are dropped when a tab closes.
   */
  private readonly globalObjectIds = new Map<string, string>()

  /** Monotonic tab-id counter; keeps ids readable and independent of target ids. */
  private nextTabSeq = 1

  /**
   * Tabs Chrome is currently pushing frames for, mapped to the flat session id
   * that screencast belongs to.
   *
   * The session id is part of the key's meaning, not bookkeeping: a tab whose
   * renderer was replaced is addressed by a new session, and frames arriving on
   * the old one describe a page that no longer exists. Keying on the session is
   * what keeps a late frame from a dead renderer out of the live view.
   */
  private readonly screencastTabs = new Map<string, string>()

  /**
   * Unsubscribes from `Page.screencastFrame`, held while any tab is streaming.
   *
   * One CDP subscription serves every screencast, and it exists only while there
   * is something to receive: leaving it attached after the last tab stops would
   * keep Chrome's encoder pushing frames into a listener set nobody reads.
   */
  private unsubscribeScreencast: (() => void) | undefined

  /** Listeners every pushed frame is fanned out to, each tagged with its tab. */
  private readonly screencastListeners = new Set<ScreencastFrameListener>()

  /**
   * The viewport override in force per session, when this driver applied one.
   *
   * Remembered because it decides what a screencast frame is allowed to be: a
   * frame cap below the emulated page's DEVICE size silently downsamples the
   * picture back to the blur the device ratio exists to remove, and only the
   * driver knows both the emulated size and the ratio Chrome renders at.
   */
  private readonly emulatedMetrics = new Map<string, { width: number, height: number, deviceScaleFactor: number }>()

  /** Set while a launch is in progress, so concurrent callers share one launch. */
  private launching: Promise<void> | undefined

  /**
   * Set for the duration of a {@link relaunch}, which is replacing the browser.
   *
   * Adoption exists to connect to a browser that outlived the Host. A relaunch wants
   * the opposite — the old process is killed and a new one started with the new flags —
   * and adopting there would silently keep the very browser it is meant to replace.
   */
  private skipAdoption = false

  /** Set once the driver is disposed, to reject any late use. */
  private disposed = false

  /**
   * @param options - browser launch configuration; every field is optional.
   */
  constructor(options: BrowserDriverOptions = {}) {
    this.options = { ...options }
    this.deviceScaleFactor = options.deviceScaleFactor === undefined ? undefined : clampDeviceScale(options.deviceScaleFactor)
  }

  /** The device pixel ratio Chrome is to be launched at; see {@link setDeviceScaleFactor}. */
  private deviceScaleFactor: number | undefined

  /** True from the moment a restart is decided until it settles. */
  private restarting = false

  /** Consumers of the restart state; see {@link onRestartChange}. */
  private readonly restartListeners = new Set<(restarting: boolean) => void>()

  /**
   * Consumers of "the selected tab changed"; see {@link onSelectionChange}.
   *
   * Separate from the restart listeners because the two events have nothing in
   * common beyond being interesting to a long-lived consumer: a restart is rare
   * and destructive, a selection change is ordinary and happens on every click
   * in the tab strip.
   */
  private readonly selectionListeners = new Set<(tabId: string | undefined) => void>()

  /** Consumers of "a scroll gesture reached a page"; see {@link onUserScroll}. */
  private readonly userScrollListeners = new Set<() => void>()

  /**
   * Where the cursor was last asked about, and when.
   *
   * Per driver rather than per tab, because the throttle is about not asking the
   * page too often — and a pointer that has not moved has not become more
   * interesting because the selection did.
   */
  private lastCursorQuery: { x: number, y: number, at: number } | undefined

  /**
   * Failed requests, console errors and dialogs per page, drained on the way out.
   *
   * Lives here rather than in the tool layer because the facts arrive on the CDP
   * event stream, which only the driver is holding. See {@link takePageIssues}.
   */
  private readonly issues = new PageIssueLog()

  /**
   * Ensure Chrome is running and attached, launching it if needed.
   *
   * Launch is lazy by design: mounting the plugin must not pop a browser window
   * on every Host start. The first tool call, route hit, or sidebar mount pulls
   * the browser up, and concurrent first calls share one launch via the
   * `launching` promise rather than racing two Chrome instances.
   * @returns void; throws {@link BrowserError} when no browser can be launched.
   */
  private async ensureAttached(): Promise<void> {
    if (this.disposed) throw new BrowserError('disposed', 'the side browser has been disposed')
    if (this.client?.isOpen === true) return
    if (this.restarting) throw new BrowserError('browser-restarting', 'Chrome is already restarting; wait for it to finish')
    if (this.launching !== undefined) {
      await this.launching
      return
    }
    this.launching = this.launch().finally(() => {
      this.launching = undefined
    })
    await this.launching
  }

  /**
   * Launch Chrome with a debugging port and connect a CDP client.
   *
   * On a reused port a stale or foreign instance may already be listening; if
   * the endpoint answers with a usable browser target we adopt it instead of
   * failing, which is what makes a Host restart reuse the still-open window.
   * @throws {BrowserError} when no executable exists or the port never opens.
   */
  private async launch(): Promise<void> {
    // Any screencast subscription belonged to the connection that just died with
    // the browser, and the tabs it described went with it; `startScreencast`
    // re-arms against the client this method installs below.
    this.resetScreencasts()
    const executable = await resolveExecutable(this.options.executablePath)
    if (executable === undefined) {
      throw new BrowserError('no-browser', 'no Chrome/Chromium/Edge executable found; set the side browser executable in its settings')
    }
    const userDataDir = resolveUserDataDir(this.options.userDataDir)
    await mkdir(userDataDir, { recursive: true })
    // An operator's explicit port keeps its meaning: it is asked for verbatim and it
    // is stable across relaunches. Without one, the port is NOT chosen here any more —
    // see the note on `requested` below.
    const configured = this.options.port !== undefined && this.options.port > 0 ? this.options.port : undefined

    // Adopt a browser that is already holding this profile, wherever its port is.
    // Skipped during a relaunch, which is replacing the browser on purpose.
    if (!this.skipAdoption) {
      const adopted = await this.adoptRunningBrowser(configured, userDataDir, executable)
      if (adopted !== undefined) {
        if (this.disposed) {
          adopted.dispose()
          throw new BrowserError('disposed', 'the side browser has been disposed')
        }
        this.client = adopted
        this.watchDestroyedTargets(adopted)
        this.adoptExistingTargets()
        return
      }
    }

    // 0 when the operator named no port: Chrome then binds a free one AND writes it,
    // with the endpoint path it generated, into `DevToolsActivePort` in this profile
    // directory. That file is what makes the browser findable on the next Host start.
    // Asking for a port this driver picks itself would leave no such record — the file
    // is not written for an explicit port, measured — so a restart would have to guess.
    const requested = configured ?? 0
    // NO `DevToolsActivePort` deletion here, tempting as it looks. A file left by a dead
    // launch is stale, but a file left by a LIVE port-0 browser is the only pointer to
    // it that exists — its command line says `=0`, so the process listing cannot supply
    // a port either, and deleting the file would make that browser permanently
    // unfindable. The staleness is handled where it can be tested instead: the wait
    // below accepts a port only when the process we just spawned owns it.
    const args = [
      `--remote-debugging-port=${requested}`,
      `--user-data-dir=${userDataDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      ...(this.options.headless === true ? ['--headless=new'] : []),
      // The only knob that makes a screencast frame device-sized; see
      // `setDeviceScaleFactor` for the measurement behind that claim.
      ...(this.deviceScaleFactor === undefined ? [] : [`--force-device-scale-factor=${this.deviceScaleFactor}`]),
      ...(this.options.extraArgs ?? []),
    ]
    if (this.disposed) throw new BrowserError('disposed', 'the side browser has been disposed')
    const child = spawn(executable, args, { stdio: 'ignore', detached: false })
    this.process = child
    // `spawn` reports failure asynchronously on the child, and an EventEmitter
    // 'error' with no listener throws. Without this listener a bad
    // `executablePath` — a directory, a .lnk, a quarantined or half-deleted
    // binary — takes down the whole Host process instead of just this plugin.
    // Windows treats `access(X_OK)` as `F_OK`, so the probe above proves
    // existence, not executability, so this path is genuinely reachable.
    let spawnError: Error | undefined
    let exit: ChildExit | undefined
    let reportExit: () => void = () => undefined
    const exited = new Promise<void>(resolve => { reportExit = resolve })
    child.once('error', (error: Error) => {
      spawnError = error
      if (this.process === child) this.process = undefined
    })
    // The exit is REMEMBERED, not merely used to clear `this.process`. It used to be
    // discarded, and that was the whole of the "等满 30 秒" defect: the wait loop read
    // `this.process?.exitCode`, which the line above had just cleared, so a Chrome that
    // died in 60ms on the profile lock still cost the user the full timeout and was
    // finally reported as a port that never opened rather than as a browser that
    // refused to start.
    child.once('exit', (code, signal) => {
      exit = { code, signal }
      reportExit()
      if (this.process === child) this.process = undefined
    })
    const port = await this.waitForDebugPort(requested, { spawnError: () => spawnError, childExit: () => exit, exited, pid: child.pid }, userDataDir)
    // `userDataDir` is passed so the record is (re)written for THIS endpoint. It used to
    // be omitted here, and that was the half of the deadlock that made the profile's
    // record unrepairable: only a successful connect writes it, and the only path that
    // ever connected successfully was the one that did not write it. So the file kept
    // naming a browser that had been dead for days, adoption kept refusing the live one
    // on that stale name, and the user had no way back except deleting the file.
    const client = await this.tryConnect(port, userDataDir)
    if (client === undefined) {
      throw new BrowserError('launch-failed', `Chrome started but its debugging port ${port} never accepted a CDP connection`)
    }
    if (this.disposed) {
      client.dispose()
      throw new BrowserError('disposed', 'the side browser has been disposed')
    }
    this.client = client
    this.watchDestroyedTargets(client)
    this.adoptExistingTargets()
  }

  /**
   * Connect to a browser that is already holding this profile, wherever it listens.
   *
   * ## The failure this exists to remove
   *
   * The port used to be remembered in memory only, so a Host restart forgot it and
   * picked a fresh one; the profile's own record still named the old endpoint, the
   * match failed, and adoption was refused. Chrome then could not start either,
   * because the live browser held the profile lock — so the panel reported "no
   * browser window available" forever, with no way back except deleting a file by
   * hand. Measured on this machine: the live browser sat on port 8850 while the
   * record named 9372, and a second Chrome on that profile exited `code=21` in 61ms.
   *
   * ## How the browser is found, and why that is identity enough
   *
   * Two independent channels, both of which only the real profile holder can satisfy,
   * and each of which must agree with the endpoint the listener actually reports:
   *
   * 1. the OS process listing, for a process whose command line carries BOTH this
   *    profile directory and a debug port (see {@link portOfProfileHolder});
   * 2. `DevToolsActivePort` in the profile directory, whose second line is the
   *    WebSocket path Chrome generated (see {@link readActivePort}).
   *
   * Neither is trusted on its own statement. A port is only adopted once
   * `/json/version` on it answers, and — when the file supplied the path — only once
   * that answer's path equals the one in the file. A file left behind by a dead
   * browser pointing at a port something else has since taken therefore fails the
   * comparison instead of adopting a stranger. The plugin's own record is still
   * consulted first, so a browser recorded by the previous version of this code is
   * adopted exactly as before.
   * @param configured - the operator's explicit port, when one was configured.
   * @param userDataDir - the profile directory this driver uses.
   * @returns a connected client, or undefined when nothing holds this profile.
   */
  private async adoptRunningBrowser(configured: number | undefined, userDataDir: string, executable?: string): Promise<CdpClient | undefined> {
    // The operator's port first: it is a statement about where the browser is, and an
    // explicit port that answers with our recorded endpoint is adopted as it always was.
    if (configured !== undefined) {
      const client = await this.tryConnect(configured, userDataDir, true)
      if (client !== undefined) return client
    }

    const candidates: AdoptionCandidate[] = []
    // Cheapest signal first: the file Chrome writes for port 0.
    const active = await readActivePort(userDataDir)
    if (active !== undefined && active.port !== configured) {
      candidates.push({ port: active.port, proof: 'active-port', socketPath: active.socketPath })
    }
    // Then the live process, which covers a browser started with an EXPLICIT port — the
    // case the file cannot describe, and the one the user's own browser is in. Its
    // proof is socket ownership, so it does NOT consult the profile's record: that
    // record is exactly what goes stale (measured: it named a port 11 days dead while
    // the browser sat on another), and refusing on it is the deadlock being fixed.
    //
    // That includes the configured port itself. Excluding it here used to leave the
    // operator's port judged by the record ALONE — the one piece of evidence that
    // goes stale — so a fixed port, which is the most natural way to ask for "the
    // same browser across restarts", recreated the deadlock this method exists to
    // remove: the live browser was refused, a second Chrome died on the profile lock
    // in 61ms, and the panel stayed empty. The record check above has already had its
    // turn and returned undefined, and socket ownership is strictly stronger evidence
    // than the record it just failed on, so falling back to it cannot admit anything
    // the record would have admitted.
    // Which ports that process could be answering on. A command line saying `=0` names
    // no port at all, and it is the flag this driver passes whenever the operator
    // configured none, so dropping such a process loses the browser entirely. The
    // pid→port direction of the SAME listing answers what the command line cannot.
    const holder = await this.profileHolder(userDataDir, executable)
    if (holder !== undefined) {
      const ports = holder.port > 0 ? [holder.port] : await portsOfPid(holder.pid)
      for (const port of ports) {
        // Deliberately NOT deduplicated against an `active-port` candidate on the same
        // port: that one carries the file's socket path and is refused when the path is
        // stale, while this one is proved by socket ownership alone. Letting a weaker
        // candidate claim the port is what let one stale line in a file refuse a browser
        // that was adoptable the whole time.
        if (candidates.some(candidate => candidate.proof === 'holder' && candidate.port === port)) continue
        candidates.push({ port, proof: 'holder', ownerPid: holder.pid })
      }
    }

    for (const candidate of candidates) {
      const client = await this.tryConnect(
        candidate.port,
        userDataDir,
        candidate.proof === 'active-port',
        candidate.socketPath,
        candidate.ownerPid,
      )
      if (client !== undefined) return client
    }
    return undefined
  }

  /**
   * The process holding this profile, with the debug port it advertises.
   * @param userDataDir - the profile directory this driver uses.
   * @param executable - the browser this driver resolved, when it resolved one.
   * @returns the holder, or undefined when no listing is available or nothing matches.
   */
  private async profileHolder(userDataDir: string, executable?: string): Promise<ProfileHolder | undefined> {
    const lines = process.platform === 'win32'
      ? await captureCommand('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', browserProcessListCommand(executable ?? this.options.executablePath)], PROFILE_SCAN_TIMEOUT_MS)
      : await captureCommand('ps', ['-eo', 'pid=,args='], PROFILE_SCAN_TIMEOUT_MS)
    return profileHolderFrom(lines, userDataDir)
  }

  /**
   * Probe a debugging port and, if OUR browser answers, connect to it.
   *
   * ## Why the answer is not enough
   *
   * A port is a shared resource and the answer on it says nothing about ownership:
   * a Chromium the user started themselves, an Electron app's debug port, or
   * `node --inspect` on a busy machine all answer `/json/version` perfectly well —
   * and every port this method is handed was found somewhere rather than created
   * here (an operator's setting, a line in `DevToolsActivePort`, or a command line).
   *
   * Adopting a foreign listener is not a cosmetic failure. The driver would then
   * drive whatever page that browser has open, publish its frames into the user's
   * sidebar, and — the part that matters — forward the user's typing into it.
   *
   * ## How identity is established
   *
   * By the endpoint URL the profile recorded at its last connect. Chrome generates a
   * fresh identifier in the WebSocket path on every launch and nothing outside the
   * browser chooses it, so a stranger cannot answer with ours without being the
   * process that generated it. When the caller also has the path out of
   * `DevToolsActivePort` — the record Chrome writes for a browser started on port 0 —
   * that path is required to match too; see {@link readActivePort}.
   *
   * Refusing on a mismatch is the safe direction. A miss only means launching a
   * second browser instead of reusing one, which the next tick recovers from; a
   * false accept means driving somebody else's browser.
   * @param port - the CDP port to probe.
   * @param userDataDir - this driver's profile directory, when it has one.
   * @param requireOwnership - whether to demand the profile's recorded endpoint, which
   *   only the adoption path does; see the note at the call site.
   * @param expectedSocketPath - the WebSocket path Chrome recorded for this profile,
   *   when the caller has one; a listener that answers with any other path is not it.
   * @param ownerPid - a pid that must own this port, when the caller identified the
   *   browser by its command line; see {@link portOwnerPid}.
   * @returns a connected client, or undefined when nothing usable answers.
   */
  private async tryConnect(port: number, userDataDir?: string, requireOwnership = false, expectedSocketPath?: string, ownerPid?: number): Promise<CdpClient | undefined> {
    // Ownership is checked BEFORE the endpoint is even asked, because it is the one test
    // that cannot be answered by the responder: a process that took the port over is a
    // stranger however well it speaks CDP, and there is no point in handing it a request.
    // The same helper backs the launch path, so both treat an unreadable listing the same
    // way — as a refusal; see {@link portOwnedBy}.
    if (ownerPid !== undefined && !await this.portOwnedBy(port, ownerPid)) return undefined
    const webSocketUrl = await readDebuggerEndpoint(port)
    if (webSocketUrl === undefined) return undefined
    // A path out of `DevToolsActivePort` is Chrome's own statement about the endpoint
    // it generated for this profile, so a listener answering with a different one is
    // NOT that browser — even when the plugin's own record would otherwise allow it.
    // This is the case a stale file creates: the browser that wrote it is long dead
    // and something else has taken the port it names.
    if (expectedSocketPath !== undefined) {
      const answered = endpointPath(webSocketUrl)
      if (answered === undefined || answered !== expectedSocketPath) return undefined
    }
    // Only the ADOPTION path asks who is answering. The connect after a launch is
    // to a browser this method's caller started a moment ago, so checking there
    // would compare the profile's previous record against a brand-new endpoint and
    // refuse the browser we just started.
    if (requireOwnership && userDataDir !== undefined && !await this.isRecordedEndpoint(webSocketUrl, userDataDir)) {
      return undefined
    }
    let client: CdpClient
    try {
      client = await CdpClient.connect(webSocketUrl)
    } catch {
      return undefined
    }
    // Recorded on BOTH paths, so the next Host restart has something to compare
    // against. This is the write half of the guard below.
    if (userDataDir !== undefined) await this.recordEndpoint(webSocketUrl, userDataDir)
    return client
  }

  /**
   * Whether the endpoint answering on this port is the one this profile recorded.
   *
   * ## Why the first attempt at this was wrong, and how it was caught
   *
   * The obvious signal is Chrome's own `DevToolsActivePort` file: it holds the port
   * the browser bound, and it lives in the user-data directory a foreign process
   * cannot write to. It was measured before shipping:
   *
   *     --remote-debugging-port=0      -> file says 5618
   *     --remote-debugging-port=12777  -> FILE ABSENT
   *     --remote-debugging-port=12778  -> FILE ABSENT
   *
   * Chrome writes that file so a caller who asked for port 0 can discover what it
   * chose, and this driver now asks for port 0 whenever the operator named none — so
   * the file IS available on the path that matters. It is still not this guard: a
   * file on disk outlives the browser that wrote it (measured: the file survives a
   * clean exit unchanged), so it is a place to LOOK for a port, never proof of who is
   * answering on it. That proof is the comparison below, and `tryConnect` applies it
   * to the file's second line as well — see the `expectedSocketPath` parameter.
   *
   * ## What is used instead
   *
   * Chrome generates a fresh identifier in the WebSocket path on every launch —
   * `ws://127.0.0.1:6025/devtools/browser/3ca0570c-…` — and nothing outside the
   * browser chooses or can predict it. Recording that URL in the profile at every
   * successful connect and comparing it on the next adoption is therefore a test
   * that a stranger cannot pass: to answer with our identifier it would have to BE
   * the process that generated it.
   *
   * It also answers the case `DevToolsActivePort` could not: our browser dying and
   * something else taking its port. The old record is still there, the stranger's
   * identifier is different, and the adoption is refused.
   *
   * ## When the question cannot be put
   *
   * An absent or unreadable record answers `true`, which is deliberately the
   * permissive direction. There is nothing to compare against on a profile's first
   * ever run, and a profile written by an older version of this plugin has no record
   * either — refusing both would break the one thing this record exists to protect,
   * a Host restart adopting the browser that outlived it. The guard is against a
   * stranger being adopted, not a licensing check on a browser.
   *
   * ## The cost, accepted knowingly (D4, unchanged this round)
   *
   * With `config.port > 0` and a profile that has NEVER recorded an endpoint, this
   * returns true for whatever answers on that port, so a stranger can be adopted
   * outright. That is not new — it is HEAD's behaviour too, verified by an independent
   * reviewer against a foreign Chrome on an explicit port — and it is the same branch
   * that makes "first run" and "the record was deleted" work at all. Tightening it (for
   * instance: refuse only when the file EXISTS but cannot be read or parsed, and keep
   * allowing an absent file) is possible but deliberately NOT done here, because the
   * permissive case is load-bearing; the decision belongs to the change owner.
   * @param webSocketUrl - the endpoint the listener on the probed port reports.
   * @param userDataDir - the profile directory this driver uses.
   * @returns whether the endpoint is provably ours, or cannot be proven foreign.
   */
  private async isRecordedEndpoint(webSocketUrl: string, userDataDir: string): Promise<boolean> {
    let recorded: string
    try {
      const text = await readFile(join(userDataDir, ENDPOINT_RECORD_FILE), 'utf8')
      const parsed = JSON.parse(text) as { webSocketDebuggerUrl?: unknown }
      if (typeof parsed.webSocketDebuggerUrl !== 'string' || parsed.webSocketDebuggerUrl === '') return true
      recorded = parsed.webSocketDebuggerUrl
    } catch {
      return true
    }
    return recorded === webSocketUrl
  }

  /**
   * Remember the endpoint this profile is talking to, for the check above.
   *
   * Best effort on purpose. A profile directory that cannot be written is a
   * permissions problem the launch path will report on its own terms; failing here
   * as well would turn a read-only `userDataDir` into a browser that never starts.
   * The cost of a missed write is that the next adoption falls back to the
   * permissive branch, which is the behaviour that shipped before this guard existed.
   * @param webSocketUrl - the endpoint that answered.
   * @param userDataDir - the profile directory this driver uses.
   */
  private async recordEndpoint(webSocketUrl: string, userDataDir: string): Promise<void> {
    try {
      const body = JSON.stringify({ webSocketDebuggerUrl: webSocketUrl, recordedAt: new Date().toISOString() })
      await writeFile(join(userDataDir, ENDPOINT_RECORD_FILE), body, 'utf8')
    } catch {
      // See above: a missed record degrades the guard, it does not break the launch.
    }
  }

  /**
   * Wait for a freshly launched browser's debugging port to accept connections.
   *
   * Two things this has to get right, both of them measured failures before:
   *
   * 1. **A browser that dies must be reported at once, and truthfully.** The exit is
   *    remembered by the caller now; before, the exit handler cleared `this.process`
   *    and the check below read `this.process?.exitCode`, which was therefore always
   *    undefined. A Chrome that exited `code=21` on the profile lock in 61ms made the
   *    user wait out the full {@link LAUNCH_TIMEOUT_MS} and then print "port did not
   *    open" — a message that names neither the cause nor the real failure.
   * 2. **The port may not be known yet.** With `--remote-debugging-port=0` Chrome
   *    binds one itself and reports it in this profile's `DevToolsActivePort`, so the
   *    port is discovered here and returned to the caller rather than being assumed.
   * @param requested - the port asked for on the command line; 0 asks Chrome to choose.
   * @param watch - readers for the child's failure and exit, plus the exit as a promise.
   * @param userDataDir - the profile directory, read for `DevToolsActivePort` when 0.
   * @returns the port the browser is listening on.
   * @throws {BrowserError} when the browser exits, fails to spawn, or never listens.
   */
  private async waitForDebugPort(requested: number, watch: LaunchWatch, userDataDir: string): Promise<number> {
    const deadline = Date.now() + LAUNCH_TIMEOUT_MS
    while (Date.now() < deadline) {
      const failure = watch.spawnError()
      if (failure !== undefined) {
        throw new BrowserError('launch-failed', `Chrome could not be started: ${failure.message}`)
      }
      const exit = watch.childExit()
      if (exit !== undefined) {
        throw new BrowserError('launch-failed', exitMessage(exit))
      }
      const listening = await this.listeningPort(requested, userDataDir, watch.pid)
      if (listening !== undefined) return listening
      // Waiting cannot help when the only thing missing is a listing that reports no
      // owner: the port answered, so the socket provably existed before the listing was
      // taken, and the same listing will answer the same way for the rest of the
      // deadline. Reporting it as a timeout would name the wrong cause.
      const settle = async (): Promise<ChildExit | undefined> => {
        if (watch.pid === undefined) return undefined
        await Promise.race([
          new Promise(resolve => { setTimeout(resolve, LAUNCH_POLL_MS) }),
          watch.exited,
        ])
        return watch.childExit()
      }
      const blind = await this.ownershipUnreadable(requested, userDataDir, watch.pid, settle)
      if (blind !== undefined) throw new BrowserError('launch-failed', blind)
      // Sleeping the full poll interval would still hold the user for 250ms after a
      // browser that dies immediately, so the exit is raced against the sleep.
      await Promise.race([
        new Promise(resolve => { setTimeout(resolve, LAUNCH_POLL_MS) }),
        watch.exited,
      ])
    }
    const exit = watch.childExit()
    if (exit !== undefined) throw new BrowserError('launch-failed', exitMessage(exit))
    const where = requested === 0 ? 'a port of its own choosing' : `port ${requested}`
    throw new BrowserError('launch-timeout', `Chrome did not open ${where} within ${LAUNCH_TIMEOUT_MS}ms`)
  }

  /**
   * Why waiting for the launch cannot succeed, when the only missing piece is the listing.
   *
   * {@link listeningPort} requires the port to be provably owned by the process that was
   * spawned, and `portOwnedBy` refuses when the owner cannot be read at all. On a machine
   * where the listing tool is missing or lacks permission to report socket owners, that
   * refusal is permanent: the port answers, the process is alive, and nothing will ever
   * satisfy the ownership test. Reporting that as `launch-timeout` would send the user
   * looking for a slow start that is not happening, so it is named for what it is.
   *
   * Only fires when a browser IS answering, so a genuinely slow start still gets the full
   * {@link LAUNCH_TIMEOUT_MS}.
   * @param requested - the port asked for on the command line; 0 asks Chrome to choose.
   * @param userDataDir - the profile directory, read for `DevToolsActivePort` when 0.
   * @param ownerPid - the pid that must own the port, or undefined when there is none to check.
   * @param settle - consulted only on the occupant branch; see the note there.
   * @returns the reason a launch cannot proceed, or undefined when it still might.
   */
  private async ownershipUnreadable(requested: number, userDataDir: string, ownerPid?: number, settle?: () => Promise<ChildExit | undefined>): Promise<string | undefined> {
    if (ownerPid === undefined) return undefined
    let port: number
    if (requested !== 0) {
      if (await this.endpointOn(requested) === undefined) return undefined
      port = requested
    } else {
      const active = await readActivePort(userDataDir)
      if (active === undefined) return undefined
      const answered = await this.endpointOn(active.port)
      // A different endpoint is a different browser, which is a refusal for another
      // reason and is reported by the caller's own message.
      if (answered === undefined || endpointPath(answered) !== active.socketPath) return undefined
      port = active.port
    }
    const owner = await portOwnerResolver(port)
    const listing = `${NETSTAT_COMMAND} ${NETSTAT_ARGS.join(' ')}`
    if (owner === undefined) {
      // Unreadable: nothing can say who holds the port, so the honest answer is that this
      // driver cannot tell it apart from somebody else's browser. Kept deliberately
      // lenient in its DIRECTION (see {@link childOwnsPort}, which is what saves the
      // launch of our own child on such a machine) and deliberately immediate, because
      // no amount of waiting will make the listing readable.
      return `a browser is answering on port ${port}, but '${listing}' reports no owning process for it, so this driver cannot tell it apart from somebody else's browser and will not drive it`
    }
    if (owner === ownerPid) return undefined
    // Readable AND somebody else's: this is positive evidence that the port is occupied
    // by a process that is not the child we spawned, so waiting cannot change the answer.
    // Measured before this was named: adoption fell through to a spawn, the spawn lost
    // the port, and the user waited 30513ms for a `launch-timeout` that blamed the clock
    // — the same misleading timeout the exit-code work removed from the profile-lock
    // path. Naming the occupant is a bug report the user can act on.
    //
    // But two true facts can meet here and only one of them is actionable: the occupant
    // often IS the browser that holds this profile, which is also why the child we spawned
    // died — exit 21 on Chrome's single-instance lock. That exit is recorded a few
    // milliseconds AFTER the listing that named the occupant, so a caller that reports the
    // occupant immediately would never hear the profile-lock sentence, which is the one
    // that carries the remedy ("... it must be adopted rather than started") and the whole
    // point of remembering exit codes. `settle` is the caller's chance to let that verdict
    // land first; whatever it returns wins, and an unchanged child leaves the occupant as
    // the answer. Only the launch path passes it — this branch decides a refusal either
    // way, so the extra interval costs the user nothing but is not imposed on the direct
    // callers that have no child to wait for.
    const settled = settle === undefined ? undefined : await settle()
    if (settled !== undefined) return exitMessage(settled)
    return `a browser is answering on port ${port}, and '${listing}' reports that process ${owner} owns it — not the browser this driver just started (pid ${ownerPid}). Something else holds the debugging port; this driver will not drive it`
  }

  /**
   * The port the browser is answering on, if it is listening yet.
   *
   * With an explicit port the question is just "does it answer". With port 0 the port
   * is unknown, so it is read from `DevToolsActivePort` — and the answer is only
   * accepted when the endpoint's own path equals the one in that file. That is the
   * same identity test adoption uses, and it is what makes reading the file safe when
   * it still describes a browser that has since died: a dead port does not answer, and
   * a different browser answering on that port fails the path comparison.
   *
   * When the caller knows the pid it spawned, that ownership is required as well. The
   * file is not deleted before a launch — a LIVE browser's file is the only pointer to
   * its port, since its command line says `=0` — so a stale one may still be sitting
   * there, and ownership is what distinguishes it from the file the new Chrome has yet
   * to write.
   * @param requested - the port asked for; 0 means Chrome chooses.
   * @param userDataDir - the profile directory to read the chosen port from.
   * @param ownerPid - the pid that must own the port, when the caller spawned it.
   * @returns the listening port, or undefined while there is none.
   */
  private async listeningPort(requested: number, userDataDir: string, ownerPid?: number): Promise<number | undefined> {
    if (requested !== 0) {
      if (!await this.portAnswers(requested)) return undefined
      if (ownerPid !== undefined && !await this.portOwnershipHolds(requested, ownerPid)) return undefined
      return requested
    }
    const active = await readActivePort(userDataDir)
    if (active === undefined) return undefined
    const answered = await this.endpointOn(active.port)
    if (answered === undefined) return undefined
    if (endpointPath(answered) !== active.socketPath) return undefined
    if (ownerPid !== undefined && !await this.portOwnershipHolds(active.port, ownerPid)) return undefined
    return active.port
  }

  /**
   * Whether the port we are about to accept belongs to the process we started.
   *
   * Two proofs, and this is the ONE place allowed to use the second. The first is socket
   * ownership from the OS listing, which is what adoption uses too. The second is the
   * answering endpoint naming its own browser process, which matters precisely when the
   * listing cannot be read: `netstat` needs no privileges on Windows, but `ss` reports
   * nothing for another user's sockets, and a machine without the tool reports nothing
   * for every port. Requiring the listing there refused the browser THIS driver had just
   * spawned — measured: `launch-failed: a browser is answering on port 8178, but
   * 'netstat -ano' reports no owning process for it` on a launch that was working.
   *
   * The direction stays asymmetric on purpose. Adoption keeps `unknown ⇒ refuse`
   * ({@link portOwnedBy}): there the driver has no prior relationship with the browser
   * and nothing but the listing distinguishes it from a stranger's. Here the driver
   * holds the child's pid, so the endpoint can be asked to confirm that same pid, and a
   * stranger answering instead simply reports a different one.
   * @param port - the port the endpoint is answering on.
   * @param ownerPid - the pid of the child this driver spawned.
   * @returns true when either proof attributes the port to that pid.
   */
  private async portOwnershipHolds(port: number, ownerPid: number): Promise<boolean> {
    if (await this.portOwnedBy(port, ownerPid)) return true
    return await this.childOwnsPort(port, ownerPid)
  }

  /**
   * Whether the CDP endpoint on this port reports itself as that pid.
   *
   * `SystemInfo.getProcessInfo` is answered by the browser process itself and lists its
   * own pid, so this is first-party evidence that needs no OS listing. It cannot be used
   * before the port is known, which is why it only ever corroborates a port that already
   * answered `/json/version`.
   *
   * Like the stderr announcement Chrome prints at launch, it proves which process is
   * answering — not that the process is the one holding our profile, which is what
   * socket ownership adds when it is readable.
   *
   * ## The accepted risk, stated plainly
   *
   * This is the responder's own claim, so a hostile local process that binds the port
   * and lies about its pid satisfies it. That is a DELIBERATE, documented tradeoff and
   * not an oversight: this proof only ever runs when `netstat`/`ss` could not attribute
   * the port at all (see {@link portOwnershipHolds}), and the only alternative there is
   * to refuse — which would make the browser completely unusable on every machine where
   * `ss` lacks permission to read another user's sockets, i.e. the F-A regression this
   * exists to close. What it does NOT do is widen adoption: {@link tryConnect} keeps the
   * strict `unknown ⇒ refuse` direction, and adoption has no child pid to compare
   * against, so it never reaches this method.
   *
   * A stronger proof of the same cost would have to bind the claim to something the
   * responder cannot invent — e.g. requiring the claiming pid to still be the live child
   * this driver spawned (`watch.pid`, checked against the process listing or a signal
   * probe). That is proposed, not implemented, because it needs a liveness check that
   * the launch path does not currently have.
   * @param port - the port to ask.
   * @param ownerPid - the pid the endpoint must claim.
   * @returns true only when the endpoint names that pid as its browser process.
   */
  private async childOwnsPort(port: number, ownerPid: number): Promise<boolean> {
    const webSocketDebuggerUrl = await this.endpointOn(port)
    if (webSocketDebuggerUrl === undefined) return false
    let client: CdpClient | undefined
    try {
      client = await CdpClient.connect(webSocketDebuggerUrl, { timeoutMs: OWNERSHIP_PROBE_TIMEOUT_MS })
      const answer = await client.sendObject('SystemInfo.getProcessInfo')
      const entries = answer['processInfo']
      if (!Array.isArray(entries)) return false
      return entries.some(entry => {
        if (typeof entry !== 'object' || entry === null) return false
        const record = entry as Record<string, unknown>
        return record['type'] === 'browser' && record['id'] === ownerPid
      })
    } catch {
      // An endpoint that answers HTTP but refuses the CDP handshake is not ours to
      // claim; the caller falls back to the refusal it would have given anyway.
      return false
    } finally {
      client?.dispose()
    }
  }

  /**
   * Whether a port is provably owned by the process that should own it.
   *
   * Deliberately "is it owned by ours" rather than "is it owned by somebody else", so
   * that an unreadable listing is a REFUSAL. A machine where the listing tool is
   * missing or refuses to report pids — `ss` without permission to read another
   * user's sockets, a minimal container image — answers "unknown" for every port,
   * and treating unknown as acceptable there would let a stranger's browser be
   * adopted and driven. Refusing costs a real but honest `launch-failed` naming the
   * ownership test as the reason, which is a bug report a user can act on; adopting a
   * foreign browser is a silent breach that forwards their typing into it.
   *
   * This matches the direction {@link tryConnect} takes for the same input, so the
   * two no longer disagree about what "unknown" means.
   * @param port - the port to look up.
   * @param ownerPid - the pid that must own it.
   * @returns true only when that pid is known to own the port.
   */
  private async portOwnedBy(port: number, ownerPid: number): Promise<boolean> {
    const owner = await portOwnerResolver(port)
    return owner !== undefined && owner === ownerPid
  }

  /**
   * The endpoint a debugging port reports, or undefined when nothing usable answers.
   * @param port - the port to ask.
   * @returns the `webSocketDebuggerUrl`, when the port answers with one.
   */
  private async endpointOn(port: number): Promise<string | undefined> {
    return await readDebuggerEndpoint(port)
  }

  /**
   * Whether a debugging port answers at all.
   * @param port - the port to ask.
   * @returns true when `/json/version` answers.
   */
  private async portAnswers(port: number): Promise<boolean> {
    return await this.endpointOn(port) !== undefined
  }

  /**
   * Adopt the browser's current page targets into the tab model.
   *
   * A freshly launched Chrome opens an initial blank page, and an adopted
   * reused browser may already have tabs; both are recorded so `tabs()` and the
   * selected tab reflect reality instead of an empty model.
   */
  private adoptExistingTargets(): void {
    void this.refreshTargets().catch(() => {
      // Adoption is best-effort: the first explicit open/navigate creates a tab
      // regardless, so a failure here must not block the launch.
    })
  }

  /**
   * Stop tracking one tab and release its session-scoped caches.
   *
   * Shared by the snapshot diff, `Target.targetDestroyed` and `closeTab` so no
   * path can forget one of the three things that must go together: the tab row,
   * its creation order, and the renderer-bound global handle. The screencast
   * bookkeeping goes with them: a dropped tab's session is gone, so no
   * `Page.stopScreencast` could ever be answered, and leaving the entry behind
   * would pin a subscription to a page that no longer exists.
   * @param tabId - the tab to forget.
   */
  private dropTab(tabId: string): void {
    this.releaseScreencast(tabId)
    const tab = this.tabs.get(tabId)
    this.tabs.delete(tabId)
    this.tabCreationOrder.delete(tabId)
    if (tab !== undefined) {
      this.globalObjectIds.delete(tab.sessionId)
      this.emulatedMetrics.delete(tab.sessionId)
      // Nothing will ever drain this session's log, so it must not outlive the
      // tab: a closed page's last failure is not an answer to any later call.
      this.issues.forget(tab.sessionId)
    }
    if (this.selectedTabId === tabId) {
      const next = this.tabs.keys().next()
      this.setSelectedTab(next.done ? undefined : next.value)
    }
    this.syncSelectionFlag()
  }
  /**
   * Run a command against a tab, healing it if its CDP session has died.
   *
   * A dead session used to surface as a raw `Page.navigate failed (-32001):
   * Session with given id not found` in the panel, with the dead tab still
   * selected - so every later action failed the same way and the strip kept
   * jumping. Instead the tab is dropped (which clears the selection when it
   * pointed at it) and the command is retried once against whatever is live.
   * @param tabId - the tab the caller asked for, if any.
   * @param run - performs one attempt with a resolved tab.
   * @returns the attempt's result.
   */
  private async withLiveTab<T>(tabId: string | undefined, run: (tab: BrowserTabInfo) => Promise<T>): Promise<T> {
    try {
      return await run(await this.requireTab(tabId))
    } catch (error) {
      if (!isDeadSessionError(error)) throw error
      const dead = tabId ?? this.selectedTabId
      const tab = dead === undefined ? undefined : this.tabs.get(dead)
      if (tab !== undefined) {
        this.dropTab(tab.id)
        // A resync re-adopts whatever Chrome really has, so the retry has a
        // live page to act on rather than another corpse.
        await this.refreshTargets().catch(() => undefined)
      }
      return await run(await this.requireTab(tabId))
    }
  }

  /**
   * Drop tabs the browser destroys on its own, without waiting for a resync.
   *
   * The user closing a tab in the real Chrome window is the common case, and
   * inferring it from "it is missing from the next snapshot" makes every
   * command in between act on a dead target. Chrome tells us directly.
   * @param client - the attached client to subscribe on.
   */
  private watchDestroyedTargets(client: CdpClient): void {
    client.on('Target.targetDestroyed', event => {
      const targetId = (event.params as { targetId?: unknown } | undefined)?.targetId
      if (typeof targetId !== 'string') return
      const tab = this.findByTargetId(targetId)
      if (tab !== undefined) this.dropTab(tab.id)
    })
  }

  /**
   * Refresh the tracked tab set from the browser's live targets.
   *
   * Chrome may close a tab behind the driver's back (the user closes the real
   * window); resyncing keeps the model honest so commands never act on a dead
   * target.
   *
   * This is also the ONLY place a tab the driver did not open is discovered, so
   * it is where a page-opened tab is made the selected one — see the adoption
   * rule at the end of the body for why that belongs here rather than on a CDP
   * event.
   * @throws {BrowserError} when the browser is not attached.
   */
  private async refreshTargets(): Promise<void> {
    // One snapshot at a time. `listTabs` runs this on every poll, so a panel
    // that is merely redrawing can have several of these in the air at once, and
    // concurrent snapshots of the same browser do not agree: each misses a
    // target the other has not inserted yet and each adopts it, which is how one
    // page became six chips. Joining the snapshot already running is also the
    // cheapest answer — the later caller wants "what does the browser have", and
    // an in-flight read of that is exactly as good as a new one.
    const inFlight = this.refreshInFlight
    if (inFlight !== undefined) return await inFlight
    const run = this.snapshotTargets()
    this.refreshInFlight = run
    try {
      await run
    } finally {
      if (this.refreshInFlight === run) this.refreshInFlight = undefined
    }
  }

  /**
   * Read the browser's targets and reconcile the tab model with them.
   *
   * Called only through {@link refreshTargets}, which serializes it.
   */
  private async snapshotTargets(): Promise<void> {
    const epoch = this.tabModelEpoch
    // Anything created from here on is invisible to the snapshot below.
    const startedOrder = this.nextCreationOrder
    // Whether the user already had a tab in front, captured before this snapshot
    // can add to or prune the model. It is the difference between "a running
    // browser was adopted" (there was no selection, so the pre-existing
    // first-tab rule decides) and "a page opened a tab while the user was
    // looking at one" (the new tab is what makes the click visible).
    const hadSelection = this.selectedTabId !== undefined && this.tabs.has(this.selectedTabId)
    const client = await this.requireClient()
    const result = await client.sendObject('Target.getTargets')
    // A local change (open/close) happened while this snapshot was in flight;
    // applying it would resurrect a just-closed tab or delete a just-opened one.
    if (epoch !== this.tabModelEpoch) return
    const infos = Array.isArray(result.targetInfos) ? result.targetInfos : []
    const live = new Set<string>()
    const added: string[] = []
    for (const raw of infos) {
      if (typeof raw !== 'object' || raw === null) continue
      const info = raw as { targetId?: string, type?: string, url?: string, title?: string }
      if (info.type !== 'page' || typeof info.targetId !== 'string') continue
      live.add(info.targetId)
      // Skip the browser's own blank surfaces (see UNTRACKABLE_URL_PREFIXES),
      // and drop any tracked tab the user navigated onto one: neither is a page
      // the agent can read, and the selection must not settle on it.
      const infoUrl = typeof info.url === 'string' ? info.url : ''
      const existing = this.findByTargetId(info.targetId)
      if (isUntrackableUrl(infoUrl)) {
        // A tab that was ALREADY blank is the `+ 新标签页` the user asked for,
        // and it must survive: `open()` creates it on `about:blank` on purpose,
        // so dropping every untrackable target would make the button create a
        // chip that erases itself on the very next poll. A tab that *became*
        // untrackable is the other case — the user navigated a real page onto a
        // browser surface — and removing that one is the point of this rule.
        if (existing !== undefined && !isUntrackableUrl(existing.url)) this.dropTab(existing.id)
        continue
      }
      if (existing !== undefined) {
        // The target is known, but its url and title are not frozen: the page may
        // have navigated, redirected or retitled itself since adoption, and this
        // snapshot is the only place that hears about it. Leaving the cached
        // values alone made a chip name a page the tab had long left — the strip
        // said `cn.bing.com` while the page was on `httpbin.org`.
        // Only these two fields are touched. Rewriting the record wholesale would
        // drop `sessionId`, which is the live handle every command needs.
        const title = typeof info.title === 'string' ? info.title : ''
        if (existing.url !== infoUrl) existing.url = infoUrl
        if (existing.title !== title) existing.title = title
        continue
      }
      // Claimed by a local `open()` that has not finished inserting its record
      // yet. Adopting it here is the duplicate-chip bug; `open()` owns this
      // target and will publish it under its own id.
      if (this.pendingTargets.has(info.targetId)) continue
      const id = this.newTabId()
      const adoptedUrl = typeof info.url === 'string' ? info.url : ''
      this.tabs.set(id, {
        id,
        // An adopted target is one the driver did not create: a popup the page
        // opened, or a tab that existed before the driver attached. It gets a
        // name like any other, derived from wherever it already is, so the strip
        // and the model never see a nameless chip.
        name: this.allocateTabName(adoptedUrl),
        targetId: info.targetId,
        sessionId: await this.attachSession(info.targetId),
        url: adoptedUrl,
        title: typeof info.title === 'string' ? info.title : '',
        selected: false,
        createdAt: Date.now(),
      })
      added.push(id)
      if (epoch !== this.tabModelEpoch) {
        // A local change landed while the attaches were in flight: roll back
        // this snapshot's additions and leave the authoritative work to the
        // next refresh, which starts under the new epoch.
        for (const rollback of added) {
          this.tabs.delete(rollback)
          this.tabCreationOrder.delete(rollback)
        }
        return
      }
    }
    // Drop the tabs the browser has actually destroyed. Without this the strip
    // only ever grew: a closed tab was re-adopted from a stale `Target.getTargets`
    // as a brand-new record with the same targetId, so the user could click a
    // ghost tab and then watch a later command fail against a dead target.
    for (const [id, tab] of [...this.tabs]) {
      if (live.has(tab.targetId)) continue
      // Created after this snapshot was taken: its absence proves nothing. An
      // unknown order means the row predates this bookkeeping, so it is treated
      // as the oldest possible tab and stays eligible for removal.
      if ((this.tabCreationOrder.get(id) ?? -1) >= startedOrder) continue
      this.dropTab(id)
    }
    // A tab the PAGE opened (`window.open`, `target=_blank`, a link that spawns
    // one) reaches the model here and nowhere else: `open()` is the driver acting,
    // and every CDP event carries information a poll already has. Adopting such a
    // tab WITHOUT selecting it is one reported bug — the tab is in the strip, the
    // panel keeps showing the old page, and the click looks like it did nothing —
    // and selecting it unconditionally is the other: the picture is taken away
    // from what the user was reading by a page that opened a window on its own.
    //
    // Both reports are real, and they are the same event on the wire: nothing in
    // `Target.getTargets` says whether a person asked for this. So the driver
    // supplies the missing fact from the only place that has it — whether it just
    // delivered input to a page. A tab appearing within
    // {@link USER_GESTURE_WINDOW_MS} of a synthesized click or keystroke is one the
    // user caused and the view follows it; one appearing against a page nobody has
    // touched is the page acting alone, and the selection stays put. See
    // {@link BrowserDriver.noteUserInput}.
    //
    // The decision rests on what this snapshot ADDED, not on what it contains, and
    // that distinction is the whole of the 4ed452b guarantee: a resync that
    // re-lists the same targets adds nothing and therefore moves nothing, so a
    // user's deliberate `selectTab` survives every later poll. For the same reason
    // a released snapshot can be discarded wholesale above without a second flag
    // to remember what it was about to do — `selectedTabId` stays the single source
    // of truth for which tab is in front. The gesture test does not weaken that: it
    // can only ever apply to a tab this snapshot is adopting for the first time.
    //
    // A tab the driver itself opened is not affected either way. `open()` sets the
    // selection directly and never routes through here, because a caller that asked
    // for a tab has plainly asked for it.
    //
    // Non-page targets never reach `added`: they are filtered by `type !== 'page'`
    // above, so a service worker, iframe or dedicated worker that appears steals
    // nothing.
    if (this.options.autoSelectNewTabs !== false
      && hadSelection
      && added.length > 0
      && this.userInputIsRecent()) {
      // Several new tabs in one snapshot carry no information to choose between
      // them; the last is the most recently created, which is the same tab
      // repeated `open()` calls would leave selected.
      this.setSelectedTab(added[added.length - 1])
    }
    if (this.selectedTabId === undefined || !this.tabs.has(this.selectedTabId)) {
      const first = this.tabs.keys().next()
      if (!first.done) this.setSelectedTab(first.value)
    }
    this.syncSelectionFlag()
  }

  /**
   * Attach a flat-mode CDP session to a target and enable the domains we drive.
   *
   * Flat mode means one session id addresses the page for all subsequent
   * commands; enabling Page/Runtime/DOM up front means the first navigation or
   * evaluate does not race a domain that was never switched on.
   * @param targetId - the CDP target id to attach to.
   * @returns the flat-mode session id.
   */
  private async attachSession(targetId: string): Promise<string> {
    const client = await this.requireClient()
    const attached = await client.sendObject('Target.attachToTarget', { targetId, flatten: true })
    const sessionId = typeof attached.sessionId === 'string' ? attached.sessionId : ''
    if (sessionId === '') throw new BrowserError('attach-failed', `could not attach a CDP session to target ${targetId}`)
    await client.send('Page.enable', {}, sessionId).catch(() => undefined)
    await client.send('Runtime.enable', {}, sessionId).catch(() => undefined)
    // Issue collection is an enhancement, never a precondition: a browser that
    // refuses Network.enable still gives the agent a working page, just a less
    // explainable one.
    try {
      this.issues.enable(client, sessionId, this.options.autoDismissDialogs === undefined
        ? {}
        : { autoDismissDialogs: this.options.autoDismissDialogs })
    } catch {
      // Ignored on purpose; see above.
    }
    // Resolve the page's global object once and cache it: every argument-passing
    // evaluation runs against it, and a fresh remote object per call would leak
    // one handle per evaluation in the renderer.
    const globalRef = await client.sendObject('Runtime.evaluate', { expression: 'globalThis' }, sessionId).catch(() => undefined)
    const objectId = (globalRef?.result as { objectId?: unknown } | undefined)?.objectId
    if (typeof objectId === 'string' && objectId !== '') {
      this.globalObjectIds.set(sessionId, objectId)
    }
    return sessionId
  }

  /**
   * Allocate the next readable tab id.
   *
   * The id stays a sequence number on purpose. It is the stable key that routes,
   * the live gateway and the tests index by, and it never changes — which is
   * exactly why it is the wrong thing to show a model. The readable handle is
   * {@link BrowserTabInfo.name}; see {@link allocateTabName}.
   * @returns a fresh tab id like `tab-1`.
   */
  private newTabId(): string {
    const id = `tab-${this.nextTabSeq++}`
    this.tabCreationOrder.set(id, this.nextCreationOrder++)
    return id
  }

  /** Reuse a logical tab id after relaunch without moving the sequence backwards. */
  private restoreTabId(id: string): string {
    const match = /^tab-(\d+)$/.exec(id)
    if (match !== null) this.nextTabSeq = Math.max(this.nextTabSeq, Number(match[1]) + 1)
    this.tabCreationOrder.set(id, this.nextCreationOrder++)
    return id
  }

  /**
   * Every name currently in use, optionally ignoring one tab.
   *
   * `exceptId` exists so a rename can keep its own current name: without it,
   * renaming `github` to `github` would see its own name as taken and produce
   * `github-2`.
   * @param exceptId - a tab id whose name should not count as taken.
   * @returns the live names.
   */
  private takenNames(exceptId?: string): string[] {
    const names: string[] = []
    for (const tab of this.tabs.values()) {
      if (tab.id === exceptId) continue
      if (tab.name !== '') names.push(tab.name)
    }
    return names
  }

  /**
   * Choose the name for a tab, honouring a requested one when it is free.
   *
   * A model that says `name: "docs"` gets `docs`; a second `docs` becomes
   * `docs-2` rather than failing, because a collision is the caller forgetting
   * what it already has, not a reason to make the call fail.
   * @param target - the URL or shortcut the tab is opening, used for the slug.
   * @param requested - the caller's requested name, if any.
   * @param exceptId - a tab id whose name should not count as taken.
   * @returns a name unique among live tabs.
   * @throws {BrowserError} when the requested name is present but unusable.
   */
  private allocateTabName(target: string, requested?: string, exceptId?: string): string {
    const taken = this.takenNames(exceptId)
    if (requested !== undefined) {
      const normalized = normalizeTabName(requested)
      if (normalized === undefined) {
        throw new BrowserError('bad-tab-name', `a tab name must contain at least one letter or digit and be at most ${TAB_NAME_MAX} characters; got "${requested}"`)
      }
      return uniqueTabName(normalized, taken)
    }
    return uniqueTabName(tabSlug(target, { shortcuts: BROWSER_SHORTCUTS }), taken)
  }

  /**
   * Find a tracked tab by its CDP target id.
   * @param targetId - the CDP target id.
   * @returns the tracked tab, or undefined when it is not tracked.
   */
  private findByTargetId(targetId: string): BrowserTabInfo | undefined {
    for (const tab of this.tabs.values()) if (tab.targetId === targetId) return tab
    return undefined
  }

  /**
   * Get the live CDP client, ensuring the browser is attached first.
   *
   * Every public operation funnels through here so a dead browser relaunches
   * transparently instead of surfacing a protocol error.
   * @returns a connected CDP client.
   * @throws {BrowserError} when the browser cannot be launched.
   */
  private async requireClient(): Promise<CdpClient> {
    await this.ensureAttached()
    const client = this.client
    if (client === undefined || !client.isOpen) throw new BrowserError('not-attached', 'the side browser is not connected to Chrome')
    return client
  }

  /**
   * Resolve which tab a command should act on.
   *
   * An explicit tab id wins; otherwise the selected tab; otherwise the first
   * tracked tab. Returns undefined only when the browser has no page at all.
   * @param tabId - an optional explicit tab id from a caller.
   * @returns the target tab, or undefined when none exists.
   */
  private async resolveTab(tabId?: string): Promise<BrowserTabInfo | undefined> {
    return this.resolveTabNow(tabId)
  }

  /**
   * Resolve which tab a command should act on, without yielding.
   *
   * The same rule as {@link resolveTab}, split out because one caller must not
   * yield between deciding and sending: a screencast stop that reaches Chrome
   * after a replacement's start cancels the replacement instead of the source it
   * was meant to stop. Splitting keeps the rule in ONE place, so the two cannot
   * drift apart.
   * @param tabId - an optional explicit tab id from a caller.
   * @returns the target tab, or undefined when none exists.
   * @throws {BrowserError} when an explicit tab id is not tracked.
   */
  private resolveTabNow(tabId?: string): BrowserTabInfo | undefined {
    if (tabId !== undefined && tabId !== '') {
      const tab = this.tabs.get(tabId)
      if (tab !== undefined) return tab
      // A name is a handle too. Models read the name off `listTabs` and will
      // quote it back; refusing that would make every call a two-step lookup.
      // The typeof guard is not paranoia: a row can reach the model without a
      // name (a tab adopted by an older code path, a row seeded by a test), and
      // comparing an undefined name would throw a TypeError out of a lookup that
      // is supposed to answer "no such tab".
      for (const candidate of this.tabs.values()) {
        if (typeof candidate.name === 'string' && candidate.name !== '' && sameTabName(candidate.name, tabId)) return candidate
      }
      throw new BrowserError('tab-not-found', this.describeMissingTab(tabId))
    }
    if (this.selectedTabId !== undefined) {
      const tab = this.tabs.get(this.selectedTabId)
      if (tab !== undefined) return tab
    }
    return this.tabs.values().next().value
  }

  /**
   * Explain a tab lookup that found nothing, without naming other tabs.
   *
   * The driver does not know which conversation is asking, so it cannot tell
   * which tabs that conversation is allowed to see; enumerating here would leak
   * the names of other conversations' private tabs. The hint points at the one
   * call that answers the question with the caller's own permissions applied.
   * @param tabId - the id or name the caller supplied.
   * @returns the refusal message.
   */
  private describeMissingTab(tabId: string): string {
    return `no tab with id or name "${tabId}"; call browser_tabs {action:"list"} to see the tabs available to this conversation`
  }

  /**
   * Keep exactly one tab flagged selected.
   *
   * The flag is derived from `selectedTabId` so the two can never disagree after
   * a tab is opened or closed.
   */
  private syncSelectionFlag(): void {
    for (const tab of this.tabs.values()) tab.selected = tab.id === this.selectedTabId
  }

  /**
   * Open a URL (or a named shortcut) in a new tab and select it.
   *
   * A new tab rather than reusing the current one keeps the user's browsing
   * context intact when the agent follows a link — the sidebar's tab strip and
   * the selected tab make that explicit.
   *
   * The target is created blank and then navigated explicitly, rather than
   * passing the url to `Target.createTarget`. That ordering matters: creating a
   * target already at a url starts the load before the session is attached, so
   * the driver's `Runtime.enable` and global-object lookup race the navigation
   * and the first extraction sees a half-loaded page (or a stale execution
   * context). Navigating after attach means every domain this driver relies on is
   * live before the document starts loading.
   * @param target - a full URL or one of {@link BROWSER_SHORTCUTS}.
   * @param options - name, owner, sharing and selection for the new tab.
   * @returns the newly opened tab.
   * @throws {BrowserError} when the target is neither a valid URL nor a known shortcut.
   */
  async open(target: string, options: OpenTabOptions = {}): Promise<BrowserTabInfo> {
    // Invalidate any in-flight snapshot before it is taken, so a refresh that
    // predates this tab cannot delete it the moment its response lands.
    this.tabModelEpoch++
    // A blank target is the one non-http url this method accepts, and it has to
    // be accepted here because it is what "new tab" *means*. `resolveNavigationTarget`
    // exists to keep synthesized navigation off `chrome://` and `about:` surfaces,
    // which is right for {@link navigate} — but applying it to the creation path
    // made the panel's own `+ 新标签页` button a guaranteed HTTP 400, so the strip
    // could never gain a tab. The blank page is created and then simply left
    // blank, which is precisely a browser's new-tab behaviour.
    //
    // Only a *named* blank surface counts. An empty or whitespace-only string is
    // still refused: it says the caller forgot to pass a url, which is a bug in
    // the caller worth reporting, whereas `about:blank` is an explicit request for
    // an empty tab. Treating both as "new tab" would turn every malformed call
    // into a silently created tab.
    const blank = isUntrackableUrl(target.trim())
    const url = blank ? 'about:blank' : resolveNavigationTarget(target)
    const client = await this.requireClient()
    const created = await client.sendObject('Target.createTarget', { url: 'about:blank' })
    const targetId = typeof created.targetId === 'string' ? created.targetId : ''
    if (targetId === '') throw new BrowserError('open-failed', 'Chrome did not return a target id for the new tab')
    // Reserved before the attach, because the attach is the window: from here
    // until the record lands in `tabs`, a concurrent refresh would find this
    // target unclaimed and adopt it as a second tab pointing at the same page.
    this.pendingTargets.add(targetId)
    try {
      const sessionId = await this.attachSession(targetId)
      if (!blank) {
        await client.send('Page.navigate', { url }, sessionId).catch((error: unknown) => {
          throw new BrowserError('navigate-failed', messageOf(error))
        })
      }
      const id = options.id !== undefined && !this.tabs.has(options.id)
        ? this.restoreTabId(options.id)
        : this.newTabId()
      const tab: BrowserTabInfo = {
        id,
        // The name is derived from the URL here rather than by the caller, so a
        // tab opened by the panel's + button or by a click in the live view has
        // a handle too — otherwise only agent-opened tabs would be nameable and
        // the sidebar would show a mix of names and ids.
        name: this.allocateTabName(url, options.name),
        targetId,
        sessionId,
        url,
        title: '',
        selected: true,
        createdAt: options.createdAt ?? Date.now(),
      }
      if (options.owner !== undefined) tab.owner = options.owner
      if (options.shared === true) tab.shared = true
      this.tabs.set(id, tab)
      // A background tab is created, tracked and left unselected: the caller
      // wants the page, not the user's attention. The exception is the first
      // tab — a selection is a standing requirement of the panel (something has
      // to be streamed), so with nothing else to keep showing, the new tab is
      // selected whatever the caller asked for.
      if (options.background !== true || this.selectedTabId === undefined) {
        this.setSelectedTab(id)
      }
      // Derived rather than left as the literal above, because the background
      // path is exactly the one that must not claim the flag: the record is
      // built with `selected: true` (most opens do select), and skipping the
      // sync left two tabs flagged selected in the strip at once.
      this.syncSelectionFlag()
      // Wait for the first paint so the tab carries a real title and the sidebar
      // does not show an empty tab strip entry until the next refresh.
      if (!blank && options.waitForLoad !== false) await this.waitForLoad(sessionId)
      return tab
    } finally {
      // Released on every path. A failed open leaves no record, so holding the
      // reservation would hide the tab Chrome did create from every later
      // refresh — the one outcome worse than the duplicate it prevents.
      this.pendingTargets.delete(targetId)
    }
  }

  /**
   * Navigate the selected (or a named) tab to a URL or shortcut.
   * @param target - a full URL or a {@link BROWSER_SHORTCUTS} key.
   * @param tabId - optional explicit tab id.
   * @returns the resulting tab snapshot after the navigation is requested.
   * @throws {BrowserError} when no tab is available or the target is invalid.
   */
  async navigate(target: string, tabId?: string, options: OpenTabOptions = {}): Promise<PageSnapshot> {
    const url = resolveNavigationTarget(target)
    // Cold start: there is no tab to navigate yet, so open one. The options are
    // forwarded because this tab is a real tab the caller now owns: dropping them
    // would leave a tab an agent opened looking like one the user opened, and the
    // ownership rules that keep two conversations apart would not apply to it.
    if (await this.resolveTab(tabId) === undefined) return await this.openAndSnapshot(url, options)
    return await this.withLiveTab(tabId, async tab => {
      const client = await this.requireClient()
      await client.send('Page.navigate', { url }, tab.sessionId)
      // A navigation is about to replace the execution context, so the cached
      // global handle is dropped now rather than being recovered by the retry path.
      this.globalObjectIds.delete(tab.sessionId)
      await this.waitForLoad(tab.sessionId)
      tab.url = url
      return await this.snapshot(tab.id)
    })
  }

  /**
   * Open a URL in a fresh tab and snapshot the browser in one step.
   *
   * Used when the first navigation happens before any tab exists (a cold
   * start), so `navigate` never has to fail for lack of a tab.
   * @param url - the validated target url.
   * @returns the post-open snapshot.
   */
  private async openAndSnapshot(url: string, options: OpenTabOptions = {}): Promise<PageSnapshot> {
    await this.open(url, options)
    return await this.snapshot()
  }

  /**
   * Go back in the selected tab's history.
   * @param tabId - optional explicit tab id.
   * @returns the resulting snapshot.
   */
  async back(tabId?: string): Promise<PageSnapshot> {
    return await this.historyStep(-1, tabId)
  }

  /**
   * Go forward in the selected tab's history.
   * @param tabId - optional explicit tab id.
   * @returns the resulting snapshot.
   */
  async forward(tabId?: string): Promise<PageSnapshot> {
    return await this.historyStep(1, tabId)
  }

  /**
   * Step the tab's history by a signed offset.
   *
   * History navigation is asynchronous in the page: we ask the page to go and
   * then let the load event land before snapshotting, so the reported url/title
   * is the destination rather than the origin.
   * @param delta - -1 for back, +1 for forward.
   * @param tabId - optional explicit tab id.
   * @returns the resulting snapshot.
   */
  private async historyStep(delta: -1 | 1, tabId?: string): Promise<PageSnapshot> {
    return await this.withLiveTab(tabId, async tab => {
      const client = await this.requireClient()
      // Back and forward are the same operation against the history index; the
      // direction is `delta`, not a different command.
      const history = await client.sendObject('Page.getNavigationHistory', {}, tab.sessionId)
      const entries = Array.isArray(history.entries) ? history.entries : []
      const index = typeof history.currentIndex === 'number' ? history.currentIndex : 0
      const target = index + delta
      const entry = entries[target] as { id?: number } | undefined
      if (entry === undefined || typeof entry.id !== 'number') return await this.snapshot(tab.id)
      await client.send('Page.navigateToHistoryEntry', { entryId: entry.id }, tab.sessionId)
      await this.waitForLoad(tab.sessionId)
      return await this.snapshot(tab.id)
    })
  }

  /**
   * Reload the selected tab.
   * @param tabId - optional explicit tab id.
   * @param ignoreCache - bypass the HTTP cache (default false).
   * @returns the resulting snapshot.
   */
  async reload(tabId?: string, ignoreCache = false): Promise<PageSnapshot> {
    return await this.withLiveTab(tabId, async tab => {
      const client = await this.requireClient()
      await client.send('Page.reload', { ignoreCache }, tab.sessionId)
      await this.waitForLoad(tab.sessionId)
      return await this.snapshot(tab.id)
    })
  }

  /**
   * Wait briefly for a page load to settle after a history/reload step.
   *
   * CDP fires `Page.loadEventFired` when the document is ready; we wait for it
   * with a bounded timeout so a slow or hung page never stalls the driver. The
   * wait is skipped if load already happened (the event can race subscription).
   * @param sessionId - the tab's flat-mode session id.
   */
  private async waitForLoad(sessionId: string): Promise<void> {
    const client = this.client
    if (client === undefined) return
    await new Promise<void>((resolve) => {
      let settled = false
      const done = (): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        off()
        resolve()
      }
      const off = client.on('Page.loadEventFired', (event) => {
        // Flat mode puts the session id at the top level of the envelope, not in
        // params. Reading it out of `params` yields undefined against a real
        // Chrome, so this used to settle on the FIRST tab's load event — sending
        // navigate/open/reload on to a text extraction that reads a document
        // still half-rendered.
        if (event.sessionId === undefined || event.sessionId === sessionId) done()
      })
      const timer = setTimeout(done, 5000)
      timer.unref?.()
    })
  }

  /**
   * Select which tab subsequent commands act on.
   * @param tabId - the tab to select.
   * @returns the newly selected tab.
   * @throws {BrowserError} when the tab id is unknown.
   */
  async selectTab(tabId: string): Promise<BrowserTabInfo> {
    const tab = await this.resolveTab(tabId)
    if (tab === undefined) throw new BrowserError('tab-not-found', this.describeMissingTab(tabId))
    this.setSelectedTab(tab.id)
    this.syncSelectionFlag()
    return tab
  }

  /**
   * Rename a tab.
   *
   * The name is the handle a model reasons with, so a wrong one is worth
   * correcting rather than living with: a tab named `new-tab` after it
   * navigated to a search result is exactly the ambiguity the name exists to
   * remove.
   * @param tabId - the tab id or current name.
   * @param name - the new name.
   * @returns the updated tab.
   * @throws {BrowserError} when the tab is unknown or the name is unusable.
   */
  async renameTab(tabId: string, name: string): Promise<BrowserTabInfo> {
    const tab = await this.resolveTab(tabId)
    if (tab === undefined) throw new BrowserError('tab-not-found', this.describeMissingTab(tabId))
    const normalized = normalizeTabName(name)
    if (normalized === undefined) {
      throw new BrowserError('bad-tab-name', `a tab name must contain at least one letter or digit and be at most ${TAB_NAME_MAX} characters; got "${name}"`)
    }
    tab.name = uniqueTabName(normalized, this.takenNames(tab.id))
    return { ...tab }
  }

  /**
   * Publish a tab to other conversations, or withdraw it again.
   *
   * Ownership is the caller's to check ({@link refusalFor}); this only records
   * the flag. Privacy is the default because a tab is a browsing session, and a
   * browsing session routinely contains things the user did not mean to hand to
   * every other conversation in the app.
   * @param tabId - the tab id or name.
   * @param shared - true to publish, false to withdraw.
   * @returns the updated tab.
   * @throws {BrowserError} when the tab is unknown.
   */
  async shareTab(tabId: string, shared: boolean): Promise<BrowserTabInfo> {
    const tab = await this.resolveTab(tabId)
    if (tab === undefined) throw new BrowserError('tab-not-found', this.describeMissingTab(tabId))
    if (shared) tab.shared = true
    else delete tab.shared
    return { ...tab }
  }

  /**
   * Adopt an unowned tab for a conversation, as a side effect of renaming it.
   *
   * A user-opened tab has no owner, and `refusalFor` lets any conversation
   * rename one. Without this the rename would be cosmetic: the tab would keep
   * having no owner, so every other conversation could rename it again and
   * would be free to close it — the opposite of "the conversation that named it
   * owns it".
   * @param tabId - the tab id or name.
   * @param owner - the conversation claiming it.
   * @returns the updated tab, or undefined when the tab is unknown.
   */
  async claimTab(tabId: string, owner: string): Promise<BrowserTabInfo | undefined> {
    const tab = await this.resolveTab(tabId)
    if (tab === undefined) return undefined
    if (tab.owner === undefined) tab.owner = owner
    return { ...tab }
  }

  /**
   * Close every tab a conversation opened, oldest first.
   *
   * The explicit counterpart to `browser_tabs {action:"close"}`: a model that
   * knows it is finished should be able to say "close what I opened" without
   * first listing tabs and closing them one at a time — which is the reason it
   * never closed anything.
   * @param owner - the conversation whose tabs should go.
   * @param keepId - a tab id to spare (the one the caller is still using).
   * @returns the tabs that were closed.
   */
  async closeTabsByOwner(owner: string, keepId?: string): Promise<BrowserTabInfo[]> {
    const doomed = [...this.tabs.values()].filter(tab => tab.owner === owner && tab.id !== keepId)
    // Oldest first, so the tab the caller most likely still wants is the last
    // one standing if something throws halfway through.
    doomed.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))
    const closed: BrowserTabInfo[] = []
    for (const tab of doomed) {
      await this.closeTab(tab.id).catch(() => undefined)
      closed.push(tab)
    }
    return closed
  }

  /**
   * Resolve the tab a call would act on, without acting on it.
   *
   * The agent tool layer must decide permission before it types into a page, and
   * that decision needs the tab's owner — which lives here. Keeping the lookup
   * rule in one place means the tab a call is checked against is the same tab it
   * ends up touching, instead of two resolutions that could disagree after an
   * intervening close.
   * @param tabId - an optional explicit tab id or name.
   * @returns the resolved tab, or undefined when the browser has no page.
   * @throws {BrowserError} when an explicit id or name is not tracked.
   */
  async findTab(tabId?: string): Promise<BrowserTabInfo | undefined> {
    const tab = await this.resolveTab(tabId)
    return tab === undefined ? undefined : { ...tab }
  }

  /**
   * Hand back what the page did wrong since the last call, and clear it.
   *
   * ## Why the agent needs this
   *
   * A tool answer used to be `title` and `url` and nothing else, so a click that
   * fired `POST /upload` -> `500 {"code":244001}` and a click that did nothing at
   * all were the same answer. The model's only recourse was to retry, or to take
   * a screenshot and infer from pixels what the network had already stated in a
   * status code. This is that statement, attached to the answer for the action
   * that caused it.
   *
   * ## Why it is drained rather than read
   *
   * An answer describes the action that produced it. A log that accumulates
   * would re-tell the previous failure on every later call, which is exactly the
   * kind of stale evidence that makes a model retry a fixed problem.
   *
   * ## Why a missing tab is not an error
   *
   * This is an annotation on someone else's answer. Throwing because the tab
   * vanished would turn a successful click into a failed tool call, which is a
   * worse outcome than the annotation being absent.
   *
   * ## Why it is async
   *
   * The response body is fetched over the wire, and it is the half of the
   * evidence that carries a business error code. Measured on a real 412, a
   * synchronous drain delivered the status alone one run in three, because the
   * fetch had not returned when the answer was assembled. Waiting — bounded, at
   * {@link ISSUE_LIMITS.bodyWaitMs} — is what makes the body part of the answer
   * instead of a race that only sometimes wins.
   * @param tabId - optional explicit tab id or name; defaults to the selected tab.
   * @returns the issues, or undefined when the page behaved or is unknown.
   */
  async takePageIssues(tabId?: string): Promise<PageIssues | undefined> {
    const tab = this.resolveTabNow(tabId)
    if (tab === undefined) return undefined
    return this.issues.drainSettled(tab.sessionId)
  }

  /**
   * List the tracked tabs, with the selected one flagged.
   * @returns a snapshot of every tracked tab.
   */
  async listTabs(): Promise<BrowserTabInfo[]> {
    if (this.client !== undefined && this.client.isOpen) {
      await this.refreshTargets().catch(() => {
        // Keep the last-known model if the resync fails; callers still get a list.
      })
    }
    return [...this.tabs.values()].map(tab => ({ ...tab }))
  }

  /**
   * Close a tracked tab, moving selection to a neighbour when the selected tab closes.
   * @param tabId - the tab to close.
   * @returns void; closing an unknown tab is a no-op guarded by resolveTab's error.
   */
  async closeTab(tabId: string): Promise<void> {
    this.tabModelEpoch++
    const tab = await this.resolveTab(tabId)
    if (tab === undefined) return
    const client = await this.requireClient()
    await client.send('Target.closeTarget', { targetId: tab.targetId }).catch(() => undefined)
    this.dropTab(tab.id)
  }

  /**
   * Take a snapshot of the selected tab's title, url, and load state.
   * @param tabId - optional explicit tab id.
   * @returns the page snapshot.
   */
  async snapshot(tabId?: string): Promise<PageSnapshot> {
    const attached = this.client?.isOpen === true
    const tab = await this.resolveTab(tabId).catch(() => undefined)
    if (!attached || tab === undefined) {
      return { attached: false, loading: false, title: '', url: '', ...(tab === undefined ? {} : { tab: { ...tab } }) }
    }
    const client = this.client as CdpClient
    const meta = await this.readPageMeta(client, tab.sessionId)
    return { attached: true, loading: meta.loading, title: meta.title, url: meta.url, tab: { ...tab, url: meta.url, title: meta.title } }
  }

  /**
   * Read title/url/loading from a page without failing the whole operation.
   *
   * A page mid-navigation can transiently refuse evaluation; treating that as
   * "unknown but attached" keeps a snapshot useful instead of throwing.
   * @param client - the CDP client.
   * @param sessionId - the tab's flat-mode session id.
   * @returns title, url, and a best-effort loading flag.
   */
  private async readPageMeta(client: CdpClient, sessionId: string): Promise<{ title: string, url: string, loading: boolean }> {
    try {
      const result = await this.evaluate(client, sessionId, PAGE_META_EXPRESSION, [])
      const meta = result as { title?: unknown, url?: unknown, ready?: unknown } | undefined
      return {
        title: typeof meta?.title === 'string' ? meta.title : '',
        url: typeof meta?.url === 'string' ? meta.url : '',
        loading: meta?.ready === 'loading',
      }
    } catch {
      return { title: '', url: '', loading: true }
    }
  }

  /**
   * Evaluate a CONSTRUCTED expression in the page with serialized arguments.
   *
   * This is the security boundary of the whole plugin: the expression string is
   * always a literal this module controls, and any caller-supplied value is
   * passed as a CDP argument value rather than being concatenated into the code.
   * Raw user/model text is therefore never parsed as JavaScript. Callers must use
   * the high-level helpers (`click`, `typeText`, `extractText`) rather than
   * passing a free-form expression.
   *
   * The mechanism is `callFunctionOn`, not `Runtime.evaluate`'s (nonexistent)
   * `args` field: CDP hands the function a real `__args` object it materialises
   * from the serialized values, so the expression body reads them as ordinary
   * data. `Runtime.evaluate` with an interpolated string would be the obvious
   * alternative and is exactly the injection this design avoids.
   * @param client - the CDP client.
   * @param sessionId - the tab's flat-mode session id.
   * @param expression - a literal expression this module defines (an IIFE reading `__args`).
   * @param args - the arguments object to expose to the expression as `__args`.
   * @returns the expression's return value, by value.
   * @throws {BrowserError} when the page throws or the result is not serializable.
   */
  private async evaluate(client: CdpClient, sessionId: string, expression: string, args: readonly unknown[]): Promise<unknown> {
    try {
      return await this.callOnce(client, sessionId, expression, args)
    } catch (error) {
      // A navigation replaces the page's execution context, which invalidates the
      // cached global object handle. That is expected rather than exceptional —
      // it just means a navigation raced the evaluation — so the handle is
      // re-resolved and the call retried exactly once. A second failure is real.
      if (!isStaleContextError(error)) throw error
      this.globalObjectIds.delete(sessionId)
      return await this.callOnce(client, sessionId, expression, args)
    }
  }

  /**
   * Call one literal function declaration in the page, passing serialized arguments.
   *
   * This is the security boundary of the whole plugin. The function body is
   * always a literal this module controls, and every caller-supplied value is
   * passed as a CDP argument *value*, which the page materialises as a real
   * argument — never as source text. Raw user or model text is therefore data
   * inside the page and can never be parsed as JavaScript. Callers must use the
   * high-level helpers (`click`, `typeText`, `extractText`) rather than passing a
   * free-form expression.
   *
   * `Runtime.callFunctionOn` is the mechanism rather than `Runtime.evaluate`
   * with an interpolated string, which is precisely the injection this avoids.
   * It calls the declaration as `fn.call(objectId, ...arguments)`, so the
   * declaration takes its inputs as ordinary *positional* parameters; the
   * signature each expression must expose is therefore
   * `function (cap, includeInventory) { ... }` for the extraction helper and so
   * on. Spreading the argument object into the call keeps that shape explicit.
   * @param client - the CDP client.
   * @param sessionId - the tab's flat-mode session id.
   * @param expression - a literal function declaration this module defines.
   * @param args - the arguments, passed positionally into the declaration.
   * @returns the function's return value, by value.
   * @throws {BrowserError} when the page throws or returns no value.
   */
  private async callOnce(client: CdpClient, sessionId: string, expression: string, args: readonly unknown[]): Promise<unknown> {
    const objectId = await this.resolveGlobalObjectId(client, sessionId)
    const result = await client.sendObject('Runtime.callFunctionOn', {
      functionDeclaration: expression,
      objectId,
      // Each entry is a serialized CDP argument value; the page materialises it
      // as a real argument object, so caller text is never part of the source.
      arguments: args.map(value => ({ value })),
      returnByValue: true,
      awaitPromise: true,
    }, sessionId)
    const exception = result.exceptionDetails as { text?: string, exception?: { description?: string } } | undefined
    if (exception !== undefined && exception !== null) {
      throw new BrowserError('eval-failed', exception.exception?.description ?? exception.text ?? 'the page threw while evaluating')
    }
    return (result.result as { value?: unknown } | undefined)?.value
  }

  /**
   * Resolve (and cache) the remote object id of a page's global scope.
   *
   * `Runtime.callFunctionOn` addresses its `this` by object id, so the page's
   * global object is what an expression must be called on. A navigation can
   * invalidate a cached handle, so a stale id is re-resolved once and the
   * failure is only reported if the second attempt also fails.
   * @param client - the CDP client.
   * @param sessionId - the tab's flat-mode session id.
   * @returns the remote object id for the page's global scope.
   * @throws {BrowserError} when the page has no reachable global object.
   */
  private async resolveGlobalObjectId(client: CdpClient, sessionId: string): Promise<string> {
    const cached = this.globalObjectIds.get(sessionId)
    if (cached !== undefined) return cached
    const resolved = await this.fetchGlobalObjectId(client, sessionId)
    if (resolved !== undefined) {
      this.globalObjectIds.set(sessionId, resolved)
      return resolved
    }
    throw new BrowserError('eval-failed', 'could not obtain the page global object')
  }

  /**
   * Fetch a fresh global object id, dropping the cache first when retrying.
   * @param client - the CDP client.
   * @param sessionId - the tab's flat-mode session id.
   * @returns the remote object id, or undefined when the page refused.
   */
  private async fetchGlobalObjectId(client: CdpClient, sessionId: string): Promise<string | undefined> {
    this.globalObjectIds.delete(sessionId)
    const evaluated = await client.sendObject('Runtime.evaluate', { expression: 'globalThis' }, sessionId).catch(() => undefined)
    const objectId = (evaluated?.result as { objectId?: unknown } | undefined)?.objectId
    return typeof objectId === 'string' && objectId !== '' ? objectId : undefined
  }

  /**
   * Resolve a selector to a remote object id, for the commands that need one.
   *
   * Almost every helper here wants the page's ANSWER, so it is serialized by
   * value and read straight out of the reply. `DOM.setFileInputFiles` is the
   * exception: it takes an object handle, and a handle only exists in the
   * protocol reply — by-value serialization destroys it. So this one call asks
   * for the handle instead, through the same constructed-expression boundary
   * (selector as a CDP argument value, never as source text).
   * @param client - the CDP client.
   * @param sessionId - the tab's flat-mode session id.
   * @param selector - the CSS selector to resolve.
   * @returns the object id, or undefined when nothing matched.
   * @throws {BrowserError} when the page throws.
   */
  private async elementObjectId(client: CdpClient, sessionId: string, selector: string): Promise<string | undefined> {
    const ask = async (): Promise<string | undefined> => {
      const objectId = await this.resolveGlobalObjectId(client, sessionId)
      const result = await client.sendObject('Runtime.callFunctionOn', {
        functionDeclaration: RESOLVE_ELEMENT_EXPRESSION,
        objectId,
        arguments: [{ value: selector }],
        // Deliberately NOT by value: the handle IS the answer here.
        returnByValue: false,
        awaitPromise: true,
      }, sessionId)
      const exception = result.exceptionDetails as { text?: string, exception?: { description?: string } } | undefined
      if (exception !== undefined && exception !== null) {
        throw new BrowserError('eval-failed', exception.exception?.description ?? exception.text ?? 'the page threw while evaluating')
      }
      const handle = (result.result as { objectId?: unknown } | undefined)?.objectId
      return typeof handle === 'string' && handle !== '' ? handle : undefined
    }
    try {
      return await ask()
    } catch (error) {
      if (!isStaleContextError(error)) throw error
      this.globalObjectIds.delete(sessionId)
      return await ask()
    }
  }

  /**
   * Click an element by CSS selector or by viewport coordinates.
   *
   * Two mechanisms because CDP input is coordinate-based: a selector click first
   * asks the page for the element's center coordinates (a constructed query),
   * then synthesizes real mouse events there — the same thing a user click does,
   * so it works on elements that ignore `.click()`.
   *
   * `button` and `clickCount` are here rather than in three near-copies of this
   * method because a right-click and a double-click are the SAME gesture with two
   * fields changed, and the parts that must not drift are the selector resolution
   * and the user-input stamp, not the button number.
   * @param opts - the click target and gesture shape; see {@link ClickOptions}.
   * @returns void.
   * @throws {BrowserError} when neither/both click modes are given, or the selector matches nothing.
   */
  async click(opts: ClickOptions): Promise<void> {
    // The arguments are validated INSIDE the live-tab wrapper, so that "no
    // browser is attached" is still reported ahead of a malformed click: when
    // nothing is attached, that is the real problem, and `bad-click` would send
    // the user looking at their own call instead.
    await this.withLiveTab(opts.tabId, async tab => {
      const client = await this.requireClient()
      const point = await this.pointFor(client, tab, opts)
      await this.synthesizeClick(client, tab.sessionId, point.x, point.y, opts.button ?? 'left', opts.clickCount ?? 1, opts.modifiers ?? 0)
    })
  }

  /**
   * Resolve a gesture target to viewport coordinates.
   *
   * Shared by every pointer gesture (click, double-click, right-click, hover,
   * drag endpoints, element capture), because they all need the same two
   * answers: which point, and what happens when the selector matches nothing.
   * @param client - the CDP client.
   * @param tab - the resolved tab.
   * @param opts - a selector or an explicit coordinate pair.
   * @returns the viewport point.
   * @throws {BrowserError} when neither/both targets are given, or the selector matches nothing visible.
   */
  private async pointFor(client: CdpClient, tab: BrowserTabInfo, opts: { selector?: string, x?: number, y?: number }): Promise<{ x: number, y: number }> {
    const bySelector = opts.selector !== undefined && opts.selector !== ''
    const byPoint = typeof opts.x === 'number' && typeof opts.y === 'number'
    if (bySelector === byPoint) {
      throw new BrowserError('bad-click', 'this action needs either a selector or both x and y coordinates')
    }
    if (byPoint) return { x: opts.x as number, y: opts.y as number }
    const box = await this.evaluate(client, tab.sessionId, CLICK_HELPER_EXPRESSION, [opts.selector])
    if (typeof box !== 'object' || box === null) throw new BrowserError('selector-not-found', `no element matched selector ${JSON.stringify(opts.selector)}`)
    const point = box as { x?: unknown, y?: unknown }
    if (typeof point.x !== 'number' || typeof point.y !== 'number') {
      throw new BrowserError('selector-not-found', `the element matching ${JSON.stringify(opts.selector)} is not visible`)
    }
    return { x: point.x, y: point.y }
  }

  /**
   * Synthesize a full press/release click at viewport coordinates.
   * @param client - the CDP client.
   * @param sessionId - the tab's flat-mode session id.
   * @param x - viewport x coordinate.
   * @param y - viewport y coordinate.
   * @param button - which button to press.
   * @param clickCount - 1 for a click, 2 for a double-click.
   * @param modifiers - CDP modifier bitmask.
   */
  private async synthesizeClick(client: CdpClient, sessionId: string, x: number, y: number, button: 'left' | 'right' | 'middle', clickCount: number, modifiers: number): Promise<void> {
    this.noteUserInput()
    // `buttons` is the bitmask of what is HELD during the event, and Chrome needs
    // it set on the move and the press to route the gesture as a drag-capable
    // press rather than a bare hover. 1/2/4 are left/right/middle.
    const held = button === 'left' ? 1 : button === 'right' ? 2 : 4
    const common = { x, y, button, clickCount, ...(modifiers === 0 ? {} : { modifiers }) }
    await client.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', ...(modifiers === 0 ? {} : { modifiers }) }, sessionId)
    await client.send('Input.dispatchMouseEvent', { type: 'mousePressed', buttons: held, ...common }, sessionId)
    await client.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...common }, sessionId)
  }

  /**
   * Move the pointer over an element (or a point) without pressing anything.
   *
   * Hover is not cosmetic: menus, tooltips, hover cards and a large share of
   * "the button only exists after you point at the row" UI are unreachable
   * without it, and a caller that can only click has to guess.
   * @param opts - the hover target.
   * @returns void.
   * @throws {BrowserError} when the selector matches nothing visible.
   */
  async hover(opts: { selector?: string, x?: number, y?: number, tabId?: string }): Promise<void> {
    await this.withLiveTab(opts.tabId, async tab => {
      const client = await this.requireClient()
      const point = await this.pointFor(client, tab, opts)
      // Deliberately NOT noteUserInput(): a hover is the one gesture a page
      // receives continuously while a user is merely looking (the live view
      // mirrors every pointer move), and stamping it would keep the
      // popup-adoption window warm forever. Same reasoning as dispatchMouse.
      await client.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y, button: 'none' }, tab.sessionId)
    })
  }

  /**
   * Press at one point, move, and release at another — a real drag.
   *
   * HTML5 drag-and-drop and canvas/range-slider dragging do not respond to
   * scripted `.click()` at all: they need the pointer events a mouse actually
   * produces, in the order a mouse produces them. The intermediate moves are
   * what makes Chrome treat the gesture as a drag rather than a teleport.
   * @param opts - from/to targets and how many intermediate moves to send.
   * @returns void.
   * @throws {BrowserError} when either endpoint cannot be resolved.
   */
  async drag(opts: {
    fromSelector?: string
    fromX?: number
    fromY?: number
    toSelector?: string
    toX?: number
    toY?: number
    steps?: number
    tabId?: string
  }): Promise<void> {
    await this.withLiveTab(opts.tabId, async tab => {
      const client = await this.requireClient()
      const from = await this.pointFor(client, tab, { selector: opts.fromSelector, x: opts.fromX, y: opts.fromY })
      const to = await this.pointFor(client, tab, { selector: opts.toSelector, x: opts.toX, y: opts.toY })
      const steps = Math.min(Math.max(Math.trunc(opts.steps ?? 8), 1), 40)
      this.noteUserInput()
      await client.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: from.x, y: from.y, button: 'none' }, tab.sessionId)
      await client.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: from.x, y: from.y, button: 'left', buttons: 1, clickCount: 1 }, tab.sessionId)
      for (let step = 1; step <= steps; step += 1) {
        const x = from.x + (to.x - from.x) * (step / steps)
        const y = from.y + (to.y - from.y) * (step / steps)
        await client.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'left', buttons: 1 }, tab.sessionId)
      }
      await client.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: to.x, y: to.y, button: 'left', clickCount: 1 }, tab.sessionId)
    })
  }

  /**
   * Type text into an element (by selector) or into whatever has focus.
   *
   * `Input.insertText` is used rather than per-key events because it is far more
   * reliable for IME-free bulk text (the common case: filling a search box or a
   * prompt box) and does not depend on the page's key handling. When a selector
   * is given we focus the element first via a constructed query.
   *
   * Focusing deliberately does NOT click first. The click was measured to fire a
   * page's own click handler on a plain field — a real run recorded a
   * `click:<field>` event from a `type` call — which on a combobox or a
   * custom select opens a dropdown the caller never asked for, and on a field
   * wrapped in a link can navigate away before the text lands. A caller that
   * wants the click asks for it (the `click` verb, or `focus` semantics of
   * their own page). The click is kept only as a fallback for elements that
   * `focus()` cannot reach (no tabindex, a plain `div` acting as a text host),
   * where a click is the only way to move the caret.
   * @param text - the literal text to type.
   * @param selector - optional CSS selector to focus before typing.
   * @param tabId - optional explicit tab id.
   * @returns void.
   * @throws {BrowserError} when the selector matches nothing or is not focusable.
   */
  async typeText(text: string, selector?: string, tabId?: string): Promise<void> {
    await this.withLiveTab(tabId, async tab => {
      const client = await this.requireClient()
      if (selector !== undefined && selector !== '') {
        const focused = await this.evaluate(client, tab.sessionId, FOCUS_ONLY_EXPRESSION, [selector])
        if (focused !== true) {
          // Not reachable by focus(): fall back to the clicking helper, which is
          // how a non-focusable element receives the caret in the first place.
          const clicked = await this.evaluate(client, tab.sessionId, FOCUS_HELPER_EXPRESSION, [selector])
          if (clicked !== true) throw new BrowserError('selector-not-found', `could not focus an element matching ${JSON.stringify(selector)}`)
        }
      }
      // Bulk text is a deliberate act, unlike a composition preedit: this is the
      // `插入` path and the agent's own `type`, and both mean "put this in the box
      // and submit it". An empty insert is not an act at all.
      if (text !== '') this.noteUserInput()
      await client.send('Input.insertText', { text }, tab.sessionId)
    })
  }

  /**
   * Press one key by its KeyboardEvent key name (e.g. `Enter`, `Tab`, `Escape`).
   *
   * Synthesizes a keyDown/keyUp pair so page-level key handlers fire, matching a
   * real key press. This is how you submit a form or trigger a search after
   * typing.
   * @param key - the KeyboardEvent key value.
   * @param tabId - optional explicit tab id.
   * @returns void.
   * @throws {BrowserError} when the key is empty.
   */
  async pressKey(key: string, tabId?: string, modifiers = 0): Promise<void> {
    if (key.trim() === '') throw new BrowserError('bad-key', 'key must not be empty')
    await this.withLiveTab(tabId, async tab => {
      const client = await this.requireClient()
      // Stamped here as well as in `dispatchKey`, because this path does not go
      // through it and pressing Enter to submit a form is exactly the act whose
      // handler opens a window.
      if (!MODIFIER_KEYS.has(key)) this.noteUserInput()
      // `modifiers` is the CDP bitmask (Alt 1, Ctrl 2, Meta 4, Shift 8). It is the
      // whole of a chord like Ctrl+A: the page sees one key event that says "A with
      // Ctrl held", which is what both page-level handlers and browser shortcuts
      // read, and it costs one field rather than a press/release protocol.
      const params = { key, code: key, windowsVirtualKeyCode: virtualKeyCode(key), nativeVirtualKeyCode: virtualKeyCode(key) }
      const chord = modifiers === 0 ? {} : { modifiers }
      await client.send('Input.dispatchKeyEvent', { type: 'keyDown', ...params, ...chord }, tab.sessionId)
      await client.send('Input.dispatchKeyEvent', { type: 'keyUp', ...params, ...chord }, tab.sessionId)
    })
  }

  /**
   * Scroll the page (or a focused element) by a signed pixel amount.
   * @param deltaY - vertical scroll delta in pixels (positive scrolls down).
   * @param tabId - optional explicit tab id.
   * @returns void.
   */
  async scroll(deltaY: number, tabId?: string): Promise<void> {
    await this.withLiveTab(tabId, async tab => {
      const client = await this.requireClient()
      await client.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 0, y: 0, deltaX: 0, deltaY }, tab.sessionId)
      // Raised here as well as in `dispatchMouse`: an explicit scroll the agent
      // asked for leaves the compositor mid-raster exactly like a wheel the user
      // turned, so a live view that only watched the panel would show the band
      // to a user watching the model drive.
      this.noteUserScroll()
    })
  }

  /**
   * Scroll one element into view, without moving the page by a guessed amount.
   *
   * `scroll` takes pixels, which a caller has to guess from a text extraction
   * that says nothing about layout. "Put this element on screen" is the question
   * a caller actually has, and it is one round trip either way.
   * @param selector - the element to bring into view.
   * @param tabId - optional explicit tab id.
   * @returns void.
   * @throws {BrowserError} when the selector matches nothing.
   */
  async scrollIntoView(selector: string, tabId?: string): Promise<void> {
    await this.withLiveTab(tabId, async tab => {
      const client = await this.requireClient()
      const found = await this.evaluate(client, tab.sessionId, SCROLL_INTO_VIEW_EXPRESSION, [selector])
      if (found !== true) throw new BrowserError('selector-not-found', `no element matched selector ${JSON.stringify(selector)}`)
      this.noteUserScroll()
    })
  }

  /**
   * Focus an element without clicking it or typing into it.
   *
   * Distinct from `type` with a selector, because focusing is how a page reveals
   * things (a dropdown opening on focus, a validation message) and because a
   * caller that wants to type into the already-focused element must be able to
   * do so without re-focusing something else.
   * @param selector - the element to focus.
   * @param tabId - optional explicit tab id.
   * @returns void.
   * @throws {BrowserError} when the selector matches nothing or the element refuses focus.
   */
  async focusElement(selector: string, tabId?: string): Promise<void> {
    await this.withLiveTab(tabId, async tab => {
      const client = await this.requireClient()
      const focused = await this.evaluate(client, tab.sessionId, FOCUS_ONLY_EXPRESSION, [selector])
      if (focused !== true) throw new BrowserError('selector-not-found', `could not focus an element matching ${JSON.stringify(selector)}`)
    })
  }

  /**
   * Empty a text field, as a user selecting all and deleting would.
   *
   * `type` appends: it inserts text at the caret. A caller that wants to REPLACE
   * a field's contents therefore needs a way to clear it first, and doing that
   * by clicking and pressing Backspace N times requires knowing N.
   * @param selector - the field to clear.
   * @param tabId - optional explicit tab id.
   * @returns void.
   * @throws {BrowserError} when the selector matches nothing or the element is not editable.
   */
  async clearField(selector: string, tabId?: string): Promise<void> {
    await this.withLiveTab(tabId, async tab => {
      const client = await this.requireClient()
      const cleared = await this.evaluate(client, tab.sessionId, CLEAR_FIELD_EXPRESSION, [selector])
      if (cleared !== true) throw new BrowserError('selector-not-found', `could not clear an editable element matching ${JSON.stringify(selector)}`)
      // The clearing fires `input` and `change`, which is what a page's own
      // "is this field empty now" logic listens to; nothing else is needed.
      this.noteUserInput()
    })
  }

  /**
   * Choose options in a `<select>`, by value or by visible label.
   *
   * A native select cannot be operated by clicking: the popup is OS-drawn and
   * never appears in the page or in a screenshot. Setting `selected` on the
   * option and dispatching `input`/`change` is what the page observes when a
   * user picks from that popup, so this is the real path, not a shortcut.
   * @param selector - the select element.
   * @param values - values or labels to select; multiple only with a `multiple` select.
   * @param tabId - optional explicit tab id.
   * @returns the labels that were selected.
   * @throws {BrowserError} when the selector matches nothing, is not a select, or a value matches no option.
   */
  async selectOptions(selector: string, values: readonly string[], tabId?: string): Promise<string[]> {
    if (values.length === 0) throw new BrowserError('bad-select', 'select needs at least one value')
    return await this.withLiveTab(tabId, async tab => {
      const client = await this.requireClient()
      const result = await this.evaluate(client, tab.sessionId, SELECT_OPTIONS_EXPRESSION, [selector, [...values]])
      if (typeof result !== 'object' || result === null) throw new BrowserError('selector-not-found', `no element matched selector ${JSON.stringify(selector)}`)
      const answer = result as { missing?: unknown, notSelect?: unknown, unmatched?: unknown, selected?: unknown }
      if (answer.missing === true) throw new BrowserError('selector-not-found', `no element matched selector ${JSON.stringify(selector)}`)
      if (answer.notSelect === true) throw new BrowserError('bad-select', `the element matching ${JSON.stringify(selector)} is not a <select>`)
      if (typeof answer.unmatched === 'string') throw new BrowserError('option-not-found', `no option in ${JSON.stringify(selector)} has the value or label ${JSON.stringify(answer.unmatched)}`)
      this.noteUserInput()
      return Array.isArray(answer.selected) ? answer.selected.map(value => String(value)) : []
    })
  }

  /**
   * Set a checkbox or radio to a known state.
   *
   * Clicking a checkbox toggles it, so a caller that wants "checked" has to know
   * the current state first — and a page that re-renders can flip it between the
   * read and the click. Setting `checked` and dispatching the events is
   * idempotent, which is the property a caller actually needs.
   * @param selector - the checkbox or radio.
   * @param checked - the state to leave it in.
   * @param tabId - optional explicit tab id.
   * @returns the resulting checked state.
   * @throws {BrowserError} when the selector matches nothing or the element is not checkable.
   */
  async setChecked(selector: string, checked: boolean, tabId?: string): Promise<boolean> {
    return await this.withLiveTab(tabId, async tab => {
      const client = await this.requireClient()
      const result = await this.evaluate(client, tab.sessionId, SET_CHECKED_EXPRESSION, [selector, checked])
      if (typeof result !== 'object' || result === null) throw new BrowserError('selector-not-found', `no element matched selector ${JSON.stringify(selector)}`)
      const answer = result as { missing?: unknown, notCheckable?: unknown, checked?: unknown }
      if (answer.missing === true) throw new BrowserError('selector-not-found', `no element matched selector ${JSON.stringify(selector)}`)
      if (answer.notCheckable === true) throw new BrowserError('not-checkable', `the element matching ${JSON.stringify(selector)} is not a checkbox or radio`)
      this.noteUserInput()
      return answer.checked === true
    })
  }

  /**
   * Point a file input at files on the host.
   *
   * The only way to fill an `<input type=file>` from outside the page: the
   * browser's own file picker is an OS dialog that no page and no screenshot can
   * reach. CDP's `DOM.setFileInputFiles` writes into the input the same way the
   * picker would, and the page's `change` event then fires as usual.
   *
   * The caller is responsible for having decided that these paths are allowed;
   * this method only refuses paths that do not exist. The allow-list lives above
   * this layer because the driver has no configuration of its own.
   * @param selector - the file input (or any element inside it).
   * @param files - absolute host paths, already validated by the caller.
   * @param tabId - optional explicit tab id.
   * @returns how many files were attached.
   * @throws {BrowserError} when the selector matches nothing or Chrome refuses the files.
   */
  async setFileInputFiles(selector: string, files: readonly string[], tabId?: string): Promise<number> {
    if (files.length === 0) throw new BrowserError('bad-upload', 'upload needs at least one file path')
    return await this.withLiveTab(tabId, async tab => {
      const client = await this.requireClient()
      // The object id comes from the page, and it is the only handle
      // `DOM.setFileInputFiles` accepts. Asking the page for its own element is
      // the same constructed-expression mechanism every other helper here uses;
      // the paths travel as a CDP parameter, never as script.
      const objectId = await this.elementObjectId(client, tab.sessionId, selector)
      if (objectId === undefined) {
        throw new BrowserError('selector-not-found', `no element matched selector ${JSON.stringify(selector)}`)
      }
      try {
        await client.send('DOM.setFileInputFiles', { files: [...files], objectId }, tab.sessionId)
      } catch (error) {
        if (isDeadSessionError(error)) throw error
        throw new BrowserError('upload-failed', messageOf(error))
      }
      this.noteUserInput()
      return files.length
    })
  }

  /**
   * Wait until the page satisfies a condition, or until the budget runs out.
   *
   * A caller that clicks a link and reads immediately reads the page it was
   * leaving. The alternative — sleeping for a guessed duration — is both slower
   * and less reliable, and it is what a caller does when there is no wait verb.
   * @param options - what to wait for and how long; see {@link WaitOptions}.
   * @param tabId - optional explicit tab id.
   * @returns whether the condition held before the deadline.
   * @throws {BrowserError} when no page is open.
   */
  async waitFor(options: WaitOptions = {}, tabId?: string): Promise<{ waited: boolean, elapsedMs: number, title: string, url: string }> {
    const timeout = Math.min(Math.max(Math.trunc(options.timeoutMs ?? DEFAULT_WAIT_MS), 0), MAX_WAIT_MS)
    return await this.withLiveTab(tabId, async tab => {
      const client = await this.requireClient()
      const started = Date.now()
      const deadline = started + timeout
      const selector = typeof options.selector === 'string' && options.selector !== '' ? options.selector : ''
      const text = typeof options.text === 'string' && options.text !== '' ? options.text : ''
      for (;;) {
        // One evaluation per poll answers every condition at once, so a caller
        // waiting for a selector and a caller waiting for text cost the same.
        const state = await this.evaluate(client, tab.sessionId, WAIT_STATE_EXPRESSION, [selector, text]).catch(() => undefined)
        const seen = typeof state === 'object' && state !== null ? state as { ready?: unknown, selector?: unknown, text?: unknown, title?: unknown, url?: unknown } : undefined
        const ready = options.readyState !== false && seen?.ready === true
        const selectorOk = selector === '' || seen?.selector === true
        const textOk = text === '' || seen?.text === true
        if ((selector === '' && text === '') ? ready : (ready && selectorOk && textOk)) {
          return {
            waited: true,
            elapsedMs: Date.now() - started,
            title: typeof seen?.title === 'string' ? seen.title : tab.title,
            url: typeof seen?.url === 'string' ? seen.url : tab.url,
          }
        }
        if (Date.now() >= deadline) {
          return {
            waited: false,
            elapsedMs: Date.now() - started,
            title: typeof seen?.title === 'string' ? seen.title : tab.title,
            url: typeof seen?.url === 'string' ? seen.url : tab.url,
          }
        }
        await new Promise(resolve => setTimeout(resolve, WAIT_POLL_MS))
      }
    })
  }

  /**
   * Capture just one element, framed on it, rather than the whole page.
   *
   * The reason a caller reaches for a screenshot at all is usually "I need to
   * see THIS thing" — a chart, a canvas, a QR code. A full-page capture of a
   * long page is both enormous and mostly irrelevant, and it is the case where
   * the model is most likely to be told to look at pixels instead of text.
   * @param selector - the element to capture.
   * @param scale - downsample factor; 1 captures at natural size.
   * @param tabId - optional explicit tab id.
   * @returns the base64 PNG data.
   * @throws {BrowserError} when the selector matches nothing visible.
   */
  async captureElement(selector: string, scale = 1, tabId?: string): Promise<string> {
    return await this.withLiveTab(tabId, async tab => {
      const client = await this.requireClient()
      const box = await this.evaluate(client, tab.sessionId, ELEMENT_BOX_EXPRESSION, [selector])
      if (typeof box !== 'object' || box === null) throw new BrowserError('selector-not-found', `no element matched selector ${JSON.stringify(selector)}`)
      const rect = box as { x?: unknown, y?: unknown, width?: unknown, height?: unknown }
      const { x, y, width, height } = rect
      if (typeof x !== 'number' || typeof y !== 'number' || typeof width !== 'number' || typeof height !== 'number' || width <= 0 || height <= 0) {
        throw new BrowserError('selector-not-found', `the element matching ${JSON.stringify(selector)} has no visible box`)
      }
      const result = await client.sendObject('Page.captureScreenshot', {
        format: 'png',
        fromSurface: true,
        // A named element is usually below the fold, so this is exactly the case
        // the flag exists for: Chrome rasterises the region even though the
        // compositor is not holding it.
        captureBeyondViewport: true,
        clip: { x, y, width, height, scale: scale > 0 ? scale : 1 },
      }, tab.sessionId)
      return requireFrameData(result)
    })
  }

  /**
   * The bounding box of one element, in document coordinates.
   *
   * Returned rather than kept private because "how big is this thing" is a
   * question a caller asks before deciding to capture or click it, and a text
   * extraction cannot answer it.
   * @param selector - the element to measure.
   * @param tabId - optional explicit tab id.
   * @returns the box and whether it is currently on screen.
   * @throws {BrowserError} when the selector matches nothing.
   */
  async elementBox(selector: string, tabId?: string): Promise<{ x: number, y: number, width: number, height: number, visible: boolean }> {
    return await this.withLiveTab(tabId, async tab => {
      const client = await this.requireClient()
      const box = await this.evaluate(client, tab.sessionId, ELEMENT_BOX_EXPRESSION, [selector])
      if (typeof box !== 'object' || box === null) throw new BrowserError('selector-not-found', `no element matched selector ${JSON.stringify(selector)}`)
      const rect = box as { x?: unknown, y?: unknown, width?: unknown, height?: unknown, visible?: unknown }
      return {
        x: typeof rect.x === 'number' ? rect.x : 0,
        y: typeof rect.y === 'number' ? rect.y : 0,
        width: typeof rect.width === 'number' ? rect.width : 0,
        height: typeof rect.height === 'number' ? rect.height : 0,
        visible: rect.visible === true,
      }
    })
  }

  /**
   * Record that real input just reached a page.
   *
   * Called by every path that delivers synthesized input, because any of them can
   * be what a page responds to by opening a window: a click on a `target=_blank`
   * link, a keystroke that submits a form whose handler calls `window.open`, a
   * composition commit in a search box that opens a results window.
   *
   * Only the *fact* and the *time* are kept, never what kind of input it was. The
   * question {@link BrowserDriver.refreshTargets} has to answer is "did anything
   * the user did plausibly cause this tab", and the kind of gesture does not
   * narrow that: every one of them can open a window.
   *
   * What is NOT stamped matters as much as what is, and each exclusion has the same
   * shape — it is input a page receives continuously while the user is merely
   * looking at it, so counting it would hold the window open permanently and let a
   * popup on a timer pass as user-caused:
   *
   * - pointer moves and hover (they arrive many times a second, and the live view
   *   mirrors every one of them)
   * - scroll wheels (an ordinary ad trigger, and a wheel does not navigate)
   * - `keyUp` (the deliberate half already arrived as `keyDown`)
   * - modifier keys on their own (see {@link MODIFIER_KEYS})
   * - an in-progress composition, which is still the IME's to change
   *
   * Nothing here is a security boundary and nothing depends on it: a page that
   * opens a window is adopted either way, and this decides only which tab the
   * picture is showing.
   */
  private noteUserInput(): void {
    this.lastUserInputAt = Date.now()
  }

  /**
   * Tell every scroll listener that a gesture reached a page.
   *
   * One listener throwing must not cost the others the signal, for the same
   * reason a selection listener's throw is contained: this runs on the input
   * path, and by the time it runs the input has already been delivered, so a
   * failure here is a diagnostic rather than something the caller can act on.
   */
  private noteUserScroll(): void {
    for (const listener of [...this.userScrollListeners]) {
      try {
        listener()
      } catch (error) {
        console.warn('[dsh-sidebrowser] a scroll listener threw:', error)
      }
    }
  }

  /**
   * Whether a tab that just appeared is plausibly one the user asked for.
   *
   * See {@link USER_GESTURE_WINDOW_MS} for why the window is wide, and
   * {@link BrowserDriver.lastUserInputAt} for what this is approximating.
   * @returns true when synthesized input landed recently enough to be the cause.
   */
  private userInputIsRecent(): boolean {
    if (this.lastUserInputAt === 0) return false
    return Date.now() - this.lastUserInputAt <= USER_GESTURE_WINDOW_MS
  }

  /**
   * Send one raw `Input.dispatchMouseEvent` at a viewport position.
   *
   * `click` and `scroll` exist for the agent's convenience, but an interactive
   * live view needs what a user's hand actually does: move the pointer, hover,
   * drag with `buttons` held, right-click, double-click, and scroll a tab the
   * pointer is over rather than at the origin. Those gestures are exactly the
   * single CDP events this exposes, and refusing to compose them would leave
   * the sidebar's live view second-class next to a real window.
   *
   * Coordinates are CSS pixels of the page viewport, the same space
   * {@link BrowserDriver.click} reports an element's centre in.
   *
   * A dead session is deliberately NOT swallowed here, for the same reason
   * `captureOnTab` re-throws it: "the session is gone" is not a lost pointer
   * move, and letting it pass as a generic input failure would hide it from the
   * healing path in {@link withLiveTab}.
   * @param params - the CDP mouse event fields; see {@link MouseDispatchParams}.
   * @param tabId - optional explicit tab id.
   * @returns void.
   * @throws {BrowserError} when no page is open, the tab id is unknown, or the tab's session is gone.
   */
  async dispatchMouse(params: MouseDispatchParams, tabId?: string): Promise<string | undefined> {
    return await this.withLiveTab(tabId, async tab => {
      const client = await this.requireClient()
      // Only a press or a release is the user ASKING for anything. This method
      // also carries every pointer move the live view mirrors, and stamping those
      // would keep the gesture window permanently warm while the user merely
      // hovers — which would restore the other bug in full, because a page that
      // opens a popup on a timer would then always look user-caused. A wheel is
      // deliberate too, but scroll-triggered popups are an ordinary ad pattern and
      // a wheel does not navigate, so it is left out for the same reason.
      if (params.type === 'mousePressed' || params.type === 'mouseReleased') this.noteUserInput()
      // A wheel asks a different question here, which is why it is raised on its
      // own signal rather than on the stamp above: not "did the user cause a
      // window" (it is excluded from that on purpose) but "is the compositor
      // about to be mid-raster", which a scroll and only a scroll causes.
      if (params.type === 'mouseWheel') this.noteUserScroll()
      await client.send('Input.dispatchMouseEvent', {
        type: params.type,
        x: params.x,
        y: params.y,
        ...(params.button === undefined ? {} : { button: params.button }),
        ...(params.buttons === undefined ? {} : { buttons: params.buttons }),
        ...(params.clickCount === undefined ? {} : { clickCount: params.clickCount }),
        ...(params.deltaX === undefined ? {} : { deltaX: params.deltaX }),
        ...(params.deltaY === undefined ? {} : { deltaY: params.deltaY }),
        ...(params.modifiers === undefined ? {} : { modifiers: params.modifiers }),
      }, tab.sessionId)
      // Only a move can change the answer, and only a move that actually landed
      // somewhere new is worth a round trip; see {@link BrowserDriver.cursorAt}.
      if (params.type !== 'mouseMoved') return undefined
      return await this.cursorForMove(client, tab, params.x, params.y)
    })
  }

  /**
   * The CSS cursor the page wants under a viewport point, for the mirrored panel.
   *
   * The panel draws a picture of a page, so the pointer over that picture belongs
   * to the panel and cannot be the page's own cursor — which is why a user sees
   * an arrow where the page says "this is a link". This is the one query that
   * turns that picture back into something that feels like the real window.
   *
   * Asked on real pointer movement, not on a timer and not per frame: the client
   * already coalesces moves, so this costs one round trip per move the user
   * actually made, and a round trip on loopback is about a millisecond.
   * Measured against a page animating at 240fps: 30 queries a second left it at
   * 240.1fps, and so did 60. The alternative — `DOM.getNodeForLocation` plus
   * `CSS.getComputedStyleForNode`, which needs no script in the page — costs
   * three round trips and 2-3ms, so the script path wins on both counts.
   *
   * Nothing is injected: this is a constructed expression called against the
   * page's global object with the coordinates as serialised arguments, the same
   * mechanism every other page helper here uses.
   * @param client - the CDP client.
   * @param tab - the tab whose page is being mirrored.
   * @param x - viewport x coordinate.
   * @param y - viewport y coordinate.
   * @returns a CSS cursor keyword, or undefined when this move was not worth asking about.
   */
  private async cursorForMove(client: CdpClient, tab: BrowserTabInfo, x: number, y: number): Promise<string | undefined> {
    const now = Date.now()
    const last = this.lastCursorQuery
    // Two guards, because they answer different questions: "is this the same
    // spot I just asked about" (a jittery pointer inside one element) and "am I
    // asking too often" (a fast sweep across the screen).
    if (last !== undefined && last.x === x && last.y === y && now - last.at < CURSOR_SAME_SPOT_MS) return undefined
    if (last !== undefined && now - last.at < CURSOR_MIN_INTERVAL_MS) return undefined
    this.lastCursorQuery = { x, y, at: now }
    const value = await this.evaluate(client, tab.sessionId, CURSOR_AT_EXPRESSION, [x, y]).catch(() => undefined)
    return typeof value === 'string' ? normalizeCursor(value) : undefined
  }

  /**
   * Send one raw `Input.dispatchKeyEvent`.
   *
   * `pressKey` sends a whole keyDown/keyUp pair for one key name; an interactive
   * live view needs the individual events instead — a held key (keyDown with no
   * keyUp), the `char` a text field expects between them, and modifier keys
   * that are never released. Chrome also needs the numeric virtual key code for
   * the page's handlers to recognise the key at all, so it is derived from `key`
   * exactly as in {@link pressKey} when the caller omits it.
   *
   * A dead session is deliberately NOT swallowed; see {@link dispatchMouse}.
   * @param params - the CDP key event fields; see {@link KeyDispatchParams}.
   * @param tabId - optional explicit tab id.
   * @returns void.
   * @throws {BrowserError} when no page is open, the tab id is unknown, or the tab's session is gone.
   */
  async dispatchKey(params: KeyDispatchParams, tabId?: string): Promise<void> {
    if (params.key.trim() === '') throw new BrowserError('bad-key', 'key must not be empty')
    await this.withLiveTab(tabId, async tab => {
      const client = await this.requireClient()
      const derived = virtualKeyCode(params.key)
      // A keyDown is a deliberate act; the matching keyUp is not a second one, and
      // counting it would double the window for a single press. Modifier keys are
      // excluded because Ctrl/Shift/Alt going down is not a request for anything —
      // they are held through other input, which stamps the window itself.
      if (params.type === 'keyDown' && !MODIFIER_KEYS.has(params.key)) this.noteUserInput()
      await client.send('Input.dispatchKeyEvent', {
        type: params.type,
        key: params.key,
        code: params.code ?? params.key,
        ...(params.text === undefined ? {} : { text: params.text }),
        windowsVirtualKeyCode: params.windowsVirtualKeyCode ?? derived,
        nativeVirtualKeyCode: params.nativeVirtualKeyCode ?? derived,
        ...(params.modifiers === undefined ? {} : { modifiers: params.modifiers }),
        ...(params.commands === undefined ? {} : { commands: [...params.commands] }),
      }, tab.sessionId)
    })
  }

  /**
   * Drive the page's input-method composition: compose, commit or cancel.
   *
   * This is what makes typing Chinese (or Japanese, Korean, or anything else that
   * composes) work at all through a mirrored view. Without it a user's IME still
   * opens its candidate window — that window belongs to the OS and cannot be
   * mirrored — but the text being composed never reaches the page, so the user
   * picks a candidate and nothing appears in the box. `Input.dispatchKeyEvent`
   * cannot express this: composition is not a keystroke.
   *
   * The three CDP sequences below were each measured against this project's
   * Chrome, on a page recording every composition and input event, and each is
   * the one that actually produced the right events:
   *
   * - **update** — `Input.imeSetComposition`: the page receives
   *   `compositionstart` then `compositionupdate`/`input` per call, with the
   *   composed text visible in the field.
   * - **commit** — an empty `imeSetComposition` followed by `Input.insertText`:
   *   the page receives `compositionend`, then a final non-composing `input`
   *   carrying the chosen text, and the field holds it.
   * - **cancel** — an empty `imeSetComposition` and nothing after it: the page
   *   receives `compositionend` and the composed text is discarded.
   *
   * The client mirrors what the page renders, so the composed text appears in the
   * live picture; the candidate list itself stays on the OS screen above the
   * window, which is a property of input methods rather than something this
   * plugin can fix.
   *
   * A dead session is deliberately NOT swallowed; see {@link dispatchMouse}.
   * @param params - what the IME is doing; see {@link CompositionParams}.
   * @param tabId - optional explicit tab id.
   * @returns void.
   * @throws {BrowserError} when no page is open, the tab id is unknown, or the tab's session is gone.
   */
  /**
 * Measure what the page thinks its own geometry is.
 *
 * Two sources, because neither knows everything: CDP reports the layout viewport
 * (the width the page lays out in, which excludes the scrollbar gutter the frame
 * still shows), and the page reports how wide it wants to be
 * (`documentElement.scrollWidth`). A frame's own dimensions answer neither — they
 * are `innerWidth`, which includes the scrollbar, and they say nothing at all
 * about a page that overflows horizontally.
 *
 * Reported as numbers only. What to DO about a page that needs 960px in a 526px
 * layout viewport is the client's decision, and the Host deliberately does not
 * widen anything itself: two places deciding that would end in a fight.
 * @param tabId - optional explicit tab id.
 * @returns the page's geometry, or undefined when the page could not be asked.
 * @throws {BrowserError} when no page is open or the tab id is unknown.
 */
async measureViewport(tabId?: string): Promise<PageViewportFacts | undefined> {
  return await this.withLiveTab(tabId, async tab => {
    const client = await this.requireClient()
    const metrics = await client.sendObject('Page.getLayoutMetrics', {}, tab.sessionId).catch((error: unknown) => {
      // A dead session must not be mistaken for a missing measurement; metrics are
      // best-effort in general but this one is how the healing path stays honest.
      if (isDeadSessionError(error)) throw error
      return undefined
    })
    const layout = (metrics as { cssLayoutViewport?: { clientWidth?: unknown, clientHeight?: unknown } } | undefined)?.cssLayoutViewport
    const layoutWidth = typeof layout?.clientWidth === 'number' && Number.isFinite(layout.clientWidth) ? layout.clientWidth : undefined
    const layoutHeight = typeof layout?.clientHeight === 'number' && Number.isFinite(layout.clientHeight) ? layout.clientHeight : undefined
    const raw = await this.evaluate(client, tab.sessionId, PAGE_VIEWPORT_EXPRESSION, []).catch(() => undefined) as { clientWidth?: unknown, contentWidth?: unknown } | undefined
    const clientWidth = typeof raw?.clientWidth === 'number' && Number.isFinite(raw.clientWidth) ? raw.clientWidth : layoutWidth
    const contentWidth = typeof raw?.contentWidth === 'number' && Number.isFinite(raw.contentWidth) ? raw.contentWidth : clientWidth
    // Both halves are needed: without the layout viewport there is no frame-wide
    // geometry to report at all, and a content width with no layout width would be
    // a number the client cannot place.
    if (layoutWidth === undefined || clientWidth === undefined) return undefined
    return {
      layoutWidth,
      layoutHeight: layoutHeight ?? 0,
      clientWidth,
      contentWidth: contentWidth ?? clientWidth,
    }
  })
}

async setComposition(params: CompositionParams, tabId?: string): Promise<void> {
    await this.withLiveTab(tabId, async tab => {
      const client = await this.requireClient()
      // Typed text is input like any other, and a form's submit handler is a
      // perfectly ordinary place for a `window.open`. Only a commit counts:
      // an in-progress composition is not yet the user's decision.
      if (params.action === 'commit') this.noteUserInput()
      // Offsets are clamped to the composed text rather than trusted: Chrome
      // asserts on an out-of-range selection, and a bad caret from a client
      // message should not take the page down.
      const text = params.text ?? ''
      const start = clampCompositionOffset(params.selectionStart, text.length)
      // The END is clamped against the text, not against the start: a forward
      // selection legitimately ends after it begins, and clamping it to the
      // start would silently turn "select these two characters" into a caret.
      const end = params.selectionEnd === undefined ? start : clampCompositionOffset(params.selectionEnd, text.length)
      if (params.action === 'commit') {
        await client.send('Input.imeSetComposition', { text: '', selectionStart: 0, selectionEnd: 0 }, tab.sessionId)
        // An empty commit would otherwise insert an empty string; skipping it
        // keeps "the user picked nothing" from costing a spurious input event.
        if (text === '') return
        await client.send('Input.insertText', { text }, tab.sessionId)
        return
      }
      const cancelled = params.action === 'cancel'
      await client.send('Input.imeSetComposition', {
        text: cancelled ? '' : text,
        selectionStart: cancelled ? 0 : start,
        selectionEnd: cancelled ? 0 : end,
      }, tab.sessionId)
    })
  }

  /**
   * Override the tab's device metrics, or clear the override when given nothing.
   *
   * A screencast frame is capped in PIXELS, so the only way to stop Chrome
   * encoding a 2560x1440 page for a 320-pixel-wide sidebar is to make the page
   * itself that small: the live view resizes the viewport it mirrors rather than
   * resizing the picture afterwards, which is why this is a driver operation and
   * not something the transport layer can fake.
   *
   * The request is clamped into {@link clampViewportSize} before it reaches
   * Chrome, because this value arrives from a client message: an unbounded one
   * either renders an unusable page or is rejected outright, and the live view
   * would lose every frame with no clue why.
   *
   * A failure is reported, never swallowed: it surfaces as a {@link BrowserError}
   * (with the dead-session case re-thrown untouched so {@link withLiveTab} can
   * heal it) and it is never fatal to a screencast that is already running —
   * an emulation refusal costs resolution, not the picture.
   * @param size - the viewport to force, or undefined to clear the override.
   * @param tabId - optional explicit tab id.
   * @returns void.
   * @throws {BrowserError} when no page is open or Chrome refuses the emulation command.
   */
  async setDeviceMetrics(size: { width: number, height: number, deviceScaleFactor?: number } | undefined, tabId?: string): Promise<void> {
    await this.withLiveTab(tabId, async tab => {
      const client = await this.requireClient()
      if (size === undefined) {
        // Scrollbars first, then the override. The two are cleared together
        // because they were applied together, and leaving the bars hidden on a
        // page the user is about to look at in their own window would be this
        // plugin quietly changing a browser that is no longer being mirrored.
        await this.sendEmulation(client, tab.sessionId, 'Emulation.setScrollbarsHidden', { hidden: false }).catch(() => undefined)
        await this.sendEmulation(client, tab.sessionId, 'Emulation.clearDeviceMetricsOverride', {})
        this.emulatedMetrics.delete(tab.sessionId)
        return
      }
      const clamped = clampViewportSize(size)
      // The page's scrollbars are hidden, and this must be sent BEFORE the
      // metrics override — measured: applying it after an override already in
      // force has no effect at all (the gutter stayed at 15px), while applying it
      // first removes it cleanly, and any later override picks the setting up.
      //
      // Two user-visible defects go away with the gutter, and both are the same
      // 15 pixels.
      //
      // **The bars appearing and disappearing.** A scrollbar is a WINDOW widget;
      // a mirrored picture is not a window. Measured on this Chrome with a
      // 100vw-wide element — which is what most sites have — the vertical bar
      // takes 15px out of the viewport, which makes the 100vw element 15px wider
      // than the space left for it, which produces a HORIZONTAL bar, which
      // consumes another 15px. Whether that second bar is painted flips on a
      // one-pixel change of the emulated width, so dragging the sidebar made the
      // bars blink in and out with no rule the user could see.
      //
      // **The 15px of layout the picture spends on nothing.** The panel is
      // scrolled with the wheel, which the surface forwards itself, so a
      // scrollbar in the mirrored page is furniture nobody can use: it cannot be
      // dragged (the panel would have to synthesise a drag on it and the Host
      // would have to keep up), and it takes its width away from the page.
      //
      // What this does NOT break: a page that is genuinely wider than the
      // viewport still reports its overflow, so the mirror's widening feature
      // still fires. Measured with the bars hidden: a 1400px document in a 564px
      // viewport reported 836px of overflow, against a 24px report threshold.
      await this.sendEmulation(client, tab.sessionId, 'Emulation.setScrollbarsHidden', { hidden: true })
      await this.sendEmulation(client, tab.sessionId, 'Emulation.setDeviceMetricsOverride', {
        width: clamped.width,
        height: clamped.height,
        deviceScaleFactor: clamped.deviceScaleFactor,
        // Mobile is deliberately false: the sidebar mirrors a desktop window, and
        // a mobile override would rewrite the page's viewport meta and reflow
        // every modern site into its phone layout.
        mobile: false,
      })
      // Recorded AFTER Chrome accepted it, so a refused override cannot leave the
      // driver sizing frame caps against a page that is not emulated at all.
      this.emulatedMetrics.set(tab.sessionId, clamped)
    })
  }

  /**
   * Send one Emulation command, translating a refusal into a reportable error.
   * @param client - the CDP client.
   * @param sessionId - the tab's flat-mode session id.
   * @param method - the Emulation command to send.
   * @param params - the command's parameters.
   * @throws {BrowserError} when Chrome refuses, unless the session is dead (re-thrown for healing).
   */
  private async sendEmulation(client: CdpClient, sessionId: string, method: string, params: Record<string, unknown>): Promise<void> {
    try {
      await client.send(method, params, sessionId)
    } catch (error) {
      // Same rule as `captureOnTab`: a dead session is not a refused override,
      // and converting it into one hides it from the healing path.
      if (isDeadSessionError(error)) throw error
      throw new BrowserError('emulation-failed', messageOf(error))
    }
  }

  /**
   * Extract the page's readable text, optionally with a structure inventory.
   *
   * Uses the rendered `innerText` (visible text) rather than `textContent`, so
   * script/style noise is excluded. The extraction runs as a constructed
   * expression with serialized arguments — neither the cap nor the selector is
   * ever concatenated into the expression, so a page cannot turn a selector into
   * code.
   *
   * ## Why the windowing exists
   *
   * A caller that needs more of a long page has exactly one lever without this:
   * raise `maxChars`. That lever is the model transcript, so the cost is paid on
   * every later turn of the conversation, not once. `offset`/`nextOffset` turn a
   * long page into a sequence of deliberate reads, and `find` answers "is the
   * thing I need on this page at all" without moving any text at all.
   * @param options - cap, offset/selector/find narrowing, and inventory toggle.
   * @param tabId - optional explicit tab id.
   * @returns the extracted title, url, text window, paging info, and optional inventory/matches.
   * @throws {BrowserError} when no page is open or the selector matches nothing.
   */
  async extractText(options: ExtractTextOptions = {}, tabId?: string): Promise<ExtractedText> {
    const cap = Math.min(Math.max(options.maxChars ?? DEFAULT_MAX_CHARS, 200), MAX_TEXT_CEILING)
    const offset = Math.max(Math.trunc(options.offset ?? 0), 0)
    const selector = typeof options.selector === 'string' && options.selector.trim() !== '' ? options.selector.trim() : ''
    const find = typeof options.find === 'string' && options.find !== '' ? options.find : ''
    return await this.withLiveTab(tabId, async tab => {
      const client = await this.requireClient()
      const raw = await this.evaluate(client, tab.sessionId, EXTRACT_TEXT_EXPRESSION, [cap, options.includeInventory === true, options.fromEnd === true, offset, selector, find])
      if (typeof raw !== 'object' || raw === null) throw new BrowserError('extract-failed', 'the page returned an unreadable text extraction')
      const extracted = raw as {
        missing?: unknown
        title?: unknown
        url?: unknown
        text?: unknown
        truncated?: unknown
        total?: unknown
        offset?: unknown
        nextOffset?: unknown
        matches?: unknown
        inventory?: unknown
      }
      if (extracted.missing === true) throw new BrowserError('selector-not-found', `no element matches ${JSON.stringify(selector)}`)
      const text = typeof extracted.text === 'string' ? extracted.text : ''
      const total = typeof extracted.total === 'number' ? extracted.total : text.length
      const start = typeof extracted.offset === 'number' ? extracted.offset : 0
      const nextOffset = typeof extracted.nextOffset === 'number' ? extracted.nextOffset : undefined
      return {
        title: typeof extracted.title === 'string' ? extracted.title : '',
        url: typeof extracted.url === 'string' ? extracted.url : tab.url,
        text,
        truncated: extracted.truncated === true,
        total,
        offset: start,
        ...(nextOffset !== undefined ? { nextOffset } : {}),
        ...(typeof extracted.matches === 'object' && extracted.matches !== null ? { matches: extracted.matches as TextMatches } : {}),
        ...(typeof extracted.inventory === 'object' && extracted.inventory !== null ? { inventory: extracted.inventory as PageInventory } : {}),
      }
    })
  }

  /**
   * Capture the current page as a base64 PNG.
   *
   * A screenshot is how the client half shows the browser, and how the agent
   * gets a visual when text extraction is not enough (a canvas, a video frame).
   *
   * `scale` exists because a modern page's viewport is often 2000×1200 or
   * larger, and an unscaled PNG of that is several megabytes — far too much to
   * move through a poll loop. CDP's `clip.scale` downsamples during capture, so
   * the Host never materialises the full-size bitmap at all, which is the whole
   * point: the alternative (capture then resize) would need an image codec.
   * @param fullPage - capture beyond the viewport (default false; cheaper).
   * @param tabId - optional explicit tab id.
   * @param scale - downsample factor; 1 captures at natural size.
   * @returns the base64 PNG data (no `data:` prefix).
   * @throws {BrowserError} when no page is open or capture returns nothing.
   */
  async captureScreenshot(fullPage = false, tabId?: string, scale = 1): Promise<string> {
    return await this.withLiveTab(tabId, async tab => this.captureOnTab(tab, fullPage, scale))
  }

  /**
   * Capture one tab's page, assuming its session is alive.
   * @param tab - the resolved tab.
   * @param fullPage - capture beyond the viewport.
   * @param scale - downsample factor.
   * @returns the base64 PNG data.
   */
  private async captureOnTab(tab: BrowserTabInfo, fullPage: boolean, scale: number): Promise<string> {
    const client = await this.requireClient()
    if (!fullPage) return await this.captureViewportOnTab(client, tab, scale)
    return await this.captureDocumentOnTab(client, tab, scale)
  }

  /**
   * Capture what the compositor is showing, by naming NOTHING.
   *
   * ## Why there is no clip here
   *
   * This used to measure `cssVisualViewport.pageX/pageY` and then pass that rect as
   * `clip`. Two CDP round trips, and the page is free to scroll in between: when it
   * does, the clip names a region now higher than what the compositor holds, and the
   * top of the picture is a strip with nothing in it. Measured on a page scrolling
   * 90 px every 70 ms, the shipped shape put a band at the top in 3 of 10 captures,
   * each exactly one scroll step tall (rows 0-89, 0-94). The same shape with a LIVE
   * rect measured 5.4% blank - the page's own margins - and 24.0% with a stale one.
   *
   * `captureBeyondViewport: true` hid that for a while, at a cost that could not be
   * kept: it makes Chrome rasterise the document to serve the rect, and the
   * screencast then hands the panel the half-drawn surface, once a second, with no
   * gesture anywhere (16 of 32 delivered frames half-rendered with the flag on, 0 of
   * 16 with it off). Narrowing the flag to full-page shots is what made this
   * race visible again, so the rect itself has to go.
   *
   * With no clip Chrome returns the compositor's own viewport. There is no rect, so
   * there is nothing to go stale, and the size is the layout size by construction.
   * Downscaling then happens on the finished picture (see {@link scalePng}) instead
   * of through `clip.scale`, which is only reachable by naming a region.
   *
   * The old shape is still reachable through {@link BrowserDriver.captureFrame} for
   * anyone who needs to measure the difference.
   * @param client - the live CDP client.
   * @param tab - the tab to capture.
   * @param scale - downsample factor applied to the finished picture.
   * @returns the base64 PNG data.
   */
  private async captureViewportOnTab(client: CdpClient, tab: BrowserTabInfo, scale: number): Promise<string> {
    // No `Page.getLayoutMetrics` on this path at all: nothing here needs to know
    // where the page is scrolled to, and asking would put a round trip back in
    // front of the capture with nothing to show for it.
    const result = await client.sendObject('Page.captureScreenshot', {
      format: 'png',
      fromSurface: true,
      // Both flags off, and both are load-bearing:
      //
      // `captureBeyondViewport` would make Chrome rasterise the document for a
      // region it does not need to build - the flag is for asking past the viewport,
      // and this asks for exactly the viewport.
      //
      // `clip` is the defect itself: any named region is a region that was measured
      // at some earlier moment, and a page that scrolls between the measurement and
      // the capture is a page whose top strip is unpainted.
      captureBeyondViewport: false,
    }, tab.sessionId)
    const data = requireFrameData(result)
    if (!(scale > 0) || scale >= 1) return data
    // A screenshot that is merely too large beats one that is missing, so a picture
    // this code cannot decode is handed over at full size rather than refused.
    try {
      return scalePng(data, scale)
    } catch (error) {
      console.warn('[dsh-sidebrowser] could not downscale a screenshot, returning it at full size:', error)
      return data
    }
  }

  /**
   * Capture the whole document, verifying that the page held still while it happened.
   *
   * A full-page rect is measured and then used, exactly like the viewport one used to
   * be, so it can be stale in the same way - and the document can also grow while the
   * capture is in flight (an infinite feed appending rows), which makes the picture
   * shorter than the page. Neither is fixable by not naming a region, because the
   * whole document IS a region; what is fixable is not delivering a picture that the
   * page has already contradicted. The scroll offset is read again afterwards, and a
   * mismatch means the answer is thrown away and taken once more.
   * @param client - the live CDP client.
   * @param tab - the tab to capture.
   * @param scale - downsample factor, applied by the compositor through `clip.scale`.
   * @returns the base64 PNG data.
   */
  private async captureDocumentOnTab(client: CdpClient, tab: BrowserTabInfo, scale: number): Promise<string> {
    let last: string | undefined
    for (let attempt = 1; attempt <= CAPTURE_ATTEMPTS; attempt += 1) {
      const measured = await this.measureDocumentClip(client, tab)
      const result = await client.sendObject('Page.captureScreenshot', {
        format: 'png',
        fromSurface: true,
        // A full-page shot asks for a region larger than the compositor holds, which
        // is exactly what this flag is for. The flashing it causes is why it is
        // scoped here rather than used for viewport captures.
        captureBeyondViewport: true,
        clip: { ...measured.clip, scale },
      }, tab.sessionId)
      last = requireFrameData(result)
      const after = readVisualViewport(await this.readMetrics(client, tab))
      // Best effort on the reading side: a page that will not report where it is
      // cannot be shown to have moved, and re-taking the shot would be a guess.
      if (after === undefined || after.pageY === measured.pageY) return last
    }
    return last ?? ''
  }

  /**
   * Read layout metrics, letting a dead session through and swallowing other failures.
   * @param client - the live CDP client.
   * @param tab - the tab to read.
   * @returns whatever Chrome answered, or undefined.
   */
  private async readMetrics(client: CdpClient, tab: BrowserTabInfo): Promise<unknown> {
    return await client.sendObject('Page.getLayoutMetrics', {}, tab.sessionId).catch((error: unknown) => {
      if (isDeadSessionError(error)) throw error
      return undefined
    })
  }

  /**
   * Measure the rect that covers the whole document, and where the page sits.
   * @param client - the live CDP client.
   * @param tab - the tab to measure.
   * @returns the clip and the scroll offset it was measured at.
   * @throws {BrowserError} when the page reports no size to capture.
   */
  private async measureDocumentClip(client: CdpClient, tab: BrowserTabInfo): Promise<{
    clip: { x: number, y: number, width: number, height: number }
    pageY: number
  }> {
    const metrics = await this.readMetrics(client, tab)
    const content = (metrics as { cssContentSize?: { width?: number, height?: number } } | undefined)?.cssContentSize
    const width = content?.width
    const height = content?.height
    if (width === undefined || height === undefined || width <= 0 || height <= 0) {
      throw new BrowserError('capture-failed', 'the page reported no size to capture')
    }
    // The document's own origin, deliberately: a full-page shot is of the document,
    // not of wherever the user happens to have scrolled to.
    return { clip: { x: 0, y: 0, width, height }, pageY: readVisualViewport(metrics)?.pageY ?? 0 }
  }

  /**
   * Measure the clip that captures what the page is showing right now.
   *
   * One round trip answers both halves — where the page is scrolled to, and how
   * much of it is on screen — because `cssVisualViewport` carries the offset
   * alongside the size. `scale` is 1: measured, that is what makes the captured
   * pixels the same size as the screencast's for the same viewport, and a
   * different scale here would resize the picture the moment a gesture began.
   * @param client - the CDP client.
   * @param tab - the tab to measure.
   * @returns the clip, in page coordinates.
   * @throws {BrowserError} when the page reports no viewport to capture.
   */
  private async measureViewportClip(client: CdpClient, tab: BrowserTabInfo): Promise<FrameCaptureRequest['clip']> {
    const metrics = await client.sendObject('Page.getLayoutMetrics', {}, tab.sessionId)
    const visual = readVisualViewport(metrics)
    if (visual === undefined) {
      throw new BrowserError('capture-failed', 'the page reported no viewport to capture')
    }
    return { x: visual.pageX, y: visual.pageY, width: visual.clientWidth, height: visual.clientHeight, scale: 1 }
  }

  /**
   * Capture one frame of an explicit region, encoded for the live view.
   *
   * This exists for the scroll fallback. While the user is scrolling, a
   * screencast presents whatever the compositor last presented, and that frame
   * can be a partially rasterised surface: a band of the page's own background
   * where content has not been drawn yet, sometimes with two scroll positions
   * visible at once. `Page.captureScreenshot` makes Chrome produce a frame
   * instead of handing over the last one, which is why it is correct at the very
   * moment the screencast is not.
   *
   * A viewport shot through {@link BrowserDriver.captureScreenshot} no longer names a
   * region at all, for the reason given on captureViewportOnTab: a rect measured one
   * round trip before the capture is a rect the page may already have scrolled past.
   *
   * It differs from {@link BrowserDriver.captureScreenshot} in three ways, each
   * for the live path's sake: it defaults to JPEG (a live frame is a picture,
   * and the callers clamp its quality for legibility), a clip is optional, and
   * the fallback's shape - no clip, no beyond-viewport - is the one measured not
   * to disturb the page.
   *
   * **`clip` is in page coordinates, not viewport coordinates.** Measured on a
   * page scrolled to 1200: `clip.x/y = scrollX/scrollY` matches the screencast
   * frame row for row (mean row difference 0.9), while `0,0` returns the viewport
   * outside the document — a blank picture — and only renders the document's
   * first band when `captureBeyondViewport` is also set. A caller that hard-codes
   * `0,0` therefore looks correct on any page that happens to be at rest and
   * silently captures nothing once it is scrolled.
   *
   * Omit `clip` to capture what the page is showing. The pixels then come from the
   * compositor's own viewport, which is the point: the same gesture measured 0 of
   * 8 banded frames and 0.00 `resize` events per capture, against 0 of 8 banded
   * and 1.09 resizes when the clip was named with beyond-viewport on. The size
   * still comes out right because the live view keeps an `Emulation`
   * device-metrics override in force (see {@link BrowserDriver.setDeviceMetrics}),
   * so the compositor's viewport is the panel's own 804x1136.
   *
   * `clip.scale` multiplies the device pixel ratio rather than replacing it:
   * measured, a 536 CSS px viewport at `--force-device-scale-factor=1.5` produces
   * 804 pixels at scale 1 and 1206 at scale 1.5. The live view wants 1, which is
   * what makes its frames the same size as the screencast's, exactly (0x0
   * difference at 804x900).
   * @param request - the region to capture and the encoder to use.
   * @param tabId - optional explicit tab id.
   * @returns the base64 image data (no `data:` prefix).
   * @throws {BrowserError} when no page is open, the clip is malformed, the page reports no viewport, or the capture returns nothing.
   */
  async captureFrame(request: FrameCaptureRequest = {}, tabId?: string): Promise<string> {
    // Validated before anything else, and before any round trip: Chrome rejects a
    // nonsense clip, and a rejected capture in the middle of a gesture would
    // replace a partially drawn picture with no picture at all - the failure this
    // fallback exists to prevent, arriving by another route.
    if (request.clip !== undefined) assertClip(request.clip)
    const format = request.format ?? 'jpeg'
    return await this.withLiveTab(tabId, async tab => {
      const client = await this.requireClient()
      // A named region and a beyond-viewport capture go together, and a bare
      // capture takes neither. The two defaults answer the same question - what
      // does Chrome hand back - and they answer it oppositely because the two
      // shapes ask for different things; the interface docstring carries the
      // measurements. Only an explicit `captureBeyondViewport: true` with no clip
      // still measures one, which is the shape this method shipped with.
      const beyond = request.captureBeyondViewport ?? (request.clip !== undefined)
      const clip = request.clip ?? (beyond ? await this.measureViewportClip(client, tab) : undefined)
      const result = await client.sendObject('Page.captureScreenshot', {        format,
        // JPEG only. `quality` beside `format: 'png'` is at best ignored, and
        // this class already carries one measurement of a stray encoder
        // parameter aborting the whole command.
        ...(format === 'jpeg' && typeof request.quality === 'number' ? { quality: request.quality } : {}),
        // Through the compositor, always - the same measured requirement as the
        // other `Page.captureScreenshot` call site: the renderer path excludes
        // GPU-composited layers and every SPA arrives blank.
        fromSurface: true,
        // Both of these follow from whether the caller named a region, and the
        // measurements behind that rule live on the interface field. In short:
        // with a clip, beyond-viewport is what stops Chrome serving a strip it
        // has not drawn (7 of 8 frames banded without it, 0 of 8 with); with no
        // clip it is the thing that makes Chrome re-lay-out the page at 1x1 to
        // build a rect nobody asked for (1.04-1.09 `resize` events per capture,
        // against 0.00), and the compositor's own viewport cannot band. Cost is
        // the same either way (median 32 ms against 32 ms).
        captureBeyondViewport: beyond,
        ...(clip === undefined ? {} : { clip }),
      }, tab.sessionId)
      return requireFrameData(result)
    })
  }

  /**
   * Begin pushing screencast frames for one tab.
   *
   * This is what makes the sidebar's live view cheap. The alternative the
   * plugin used to ship — capture a full-resolution PNG on a timer and compare
   * the bytes — pays on every tick whether or not anything moved, and a modern
   * page's PNG is megabytes. CDP's screencast inverts that: Chrome encodes a
   * frame only when the page actually changes, and it pushes it as JPEG; the
   * Host acknowledges each frame, which is what tells Chrome to produce the
   * next one. An idle page therefore costs nothing at all, and a busy one costs
   * exactly what it is worth showing.
   *
   * One screencast is held at a time, per tab. Calling this twice for the same
   * tab restarts Chrome's encoder instead of stacking: the tab's entry is a
   * single map value and the CDP subscription is made once, so a caller that
   * restarts on a tab switch cannot end up delivering each frame twice.
   *
   * Frames are delivered to listeners registered with
   * {@link BrowserDriver.onScreencastFrame}; this method only starts the flow.
   *
   * `maxWidth`/`maxHeight` are treated as a request with a floor, not a command:
   * when the tab is emulated, any cap below the page's DEVICE size is raised to
   * it, because such a cap makes Chrome downsample the very picture the device
   * ratio exists to sharpen. See {@link screencastSizeFloor}.
   *
   * Calling this on a tab that is already streaming stops that stream first, so
   * the method reads as "make this the stream that is running" rather than
   * "open one". Chrome rejects the second stream outright, and a caller that hit
   * that rejection could not tell it apart from a stream that never started —
   * see the measurement in the body.
   * @param options - encoder format and bounds; JPEG by default.
   * @param tabId - optional explicit tab id, defaulting to the selected tab.
   * @returns void.
   * @throws {BrowserError} when no page is open or Chrome refuses to start the screencast.
   */
  async startScreencast(options: ScreencastOptions = {}, tabId?: string): Promise<void> {
    await this.withLiveTab(tabId, async tab => {
      const client = await this.requireClient()
      // One stream per session, enforced here rather than trusted to callers.
      //
      // Chrome refuses a second one — `Page.startScreencast` answers
      // `-32000 Screencast is already active` — and this is not defensive
      // tidiness: it was the cause of a flicker the user reported as the page
      // changing by itself, twice a second, with no input at all.
      //
      // Measured on cn.bing.com: a caller that asked for new caps over a running
      // stream got `-32000` on **16 of 17** attempts, at 1.9 attempts a second,
      // for as long as it was watched. The failing call is the one that would
      // have recorded the stream as running, so the caller's own bookkeeping
      // stayed empty and it tried again on every tick. Each attempt disturbed the
      // live stream and made Chrome emit a fresh frame of whatever the compositor
      // held at that instant, which on a page that is still painting is a
      // half-drawn picture: the panel alternated between two frame contents 36
      // times in 20 s, one of them the page's background with its content
      // missing.
      //
      // Stop-then-start, rather than "stop only when the parameters differ": the
      // parameters are precisely what a caller may be changing, so a comparison
      // here would have to be kept in step with `screencastParams` and would
      // silently skip the case it was written for.
      if (this.screencastTabs.get(tab.id) === tab.sessionId) {
        await client.send('Page.stopScreencast', {}, tab.sessionId).catch(() => undefined)
        // The release and re-subscribe below are the existing invariant — the
        // frame subscription is held for as long as some tab is streaming — and
        // the window between them is empty: nothing is streaming in it.
        this.releaseScreencast(tab.id)
      }
      // Subscribe BEFORE the command is answered: Chrome is allowed to push the
      // first frame immediately, and a frame that arrives with no listener is a
      // frame the transport will never see again (the ack flow moves on).
      this.subscribeScreencastFrames(client)
      const floor = screencastSizeFloor(this.emulatedMetrics.get(tab.sessionId), this.effectiveDeviceScaleFactor())
      await client.send('Page.startScreencast', screencastParams(options, floor), tab.sessionId)
      this.screencastTabs.set(tab.id, tab.sessionId)
    })
  }

  /**
   * Stop the screencast on one tab and release its share of the subscription.
   *
   * Local bookkeeping is released FIRST, so a command that cannot be answered
   * still leaves the driver believing nothing is streaming: a driver that kept
   * believing otherwise would never re-arm the CDP subscription for the next tab.
   *
   * Deliberately NOT routed through {@link withLiveTab}: healing would retry the
   * stop against whatever tab became live, i.e. stop *that* page's screencast in
   * response to a request about a different one. There is nothing to heal here —
   * a dead session takes its screencast with it — so a dead session is reported
   * as-is instead.
   * @param tabId - optional explicit tab id, defaulting to the selected tab.
   * @returns void.
   * @throws {BrowserError} when no page is open or the tab id is unknown.
   */
  async stopScreencast(tabId?: string): Promise<void> {
    await this.withOrderedStop(tabId)
  }

  /**
   * Stop one tab's screencast, dispatching the command before yielding.
   *
   * ORDERING IS THE POINT, and it is why this is separate from the ordinary
   * await-friendly path. A gateway that swaps screencast sources stops the
   * outgoing one and starts the replacement without awaiting either, so a stop
   * that waits for anything before it reaches the socket can be overtaken: the
   * replacement's `Page.startScreencast` is written first, and the outgoing
   * source's `Page.stopScreencast` then cancels the stream the replacement just
   * opened. The symptom is a live view that receives nothing at all, with no
   * error anywhere - the commands all succeeded, in the wrong order.
   *
   * So everything before `client.send` here is synchronous: the tab lookup, the
   * local release, and the connection check. `CdpClient.send` writes to the
   * socket in the same tick, and Chrome processes commands per session in the
   * order it receives them, which makes "stop first, then start" true by
   * construction rather than by timing.
   * @param tabId - optional explicit tab id, defaulting to the selected tab.
   * @returns a promise for Chrome's acknowledgement; the command has already been
   * written by the time this is returned.
   * @throws {BrowserError} when no page is open, the tab id is unknown, or the browser is not attached.
   */
  async withOrderedStop(tabId?: string): Promise<void> {
    const tab = this.resolveTabNow(tabId)
    if (tab === undefined) throw new BrowserError('no-tab', 'there is no page open; open one first')
    this.releaseScreencast(tab.id)
    const client = this.client
    if (client === undefined || !client.isOpen) throw new BrowserError('not-attached', 'the side browser is not connected to Chrome')
    await client.send('Page.stopScreencast', {}, tab.sessionId)
  }

  /**
   * Subscribe to every pushed frame, from any tab, tagged with that tab's id.
   *
   * The registration is a plain listener set rather than a replacement for the
   * CDP client's own `on`: several independent consumers can watch the live view
   * (the WebSocket transport, the agent's "what does the user see" probe), and
   * one of them unsubscribing must not blind the others. A frame for a tab that
   * is not streaming is not delivered at all, so a late push from a page the
   * user has moved on from cannot overwrite what they are looking at.
   * @param listener - called for each frame with the tab it came from.
   * @returns a disposer removing this listener; safe to call more than once.
   */
  onScreencastFrame(listener: ScreencastFrameListener): () => void {
    this.screencastListeners.add(listener)
    return () => {
      this.screencastListeners.delete(listener)
    }
  }

  /**
   * Make sure exactly one CDP `Page.screencastFrame` subscription exists.
   *
   * The handler is bound to the client that installed it, because the ack has to
   * go back over the same connection the frame arrived on; a driver that
   * reattached to a new browser therefore re-subscribes, which is why the
   * `launch`/`shutdownBrowser` paths clear this.
   * @param client - the attached client to subscribe on.
   */
  private subscribeScreencastFrames(client: CdpClient): void {
    if (this.unsubscribeScreencast !== undefined) return
    const bound = client
    this.unsubscribeScreencast = client.on('Page.screencastFrame', event => {
      this.handleScreencastFrame(bound, event)
    })
  }

  /**
   * Acknowledge one pushed frame and fan it out to the listeners.
   *
   * The ack is issued first and NOT awaited. Chrome stops producing frames until
   * the previous one is acknowledged, so the ack is what keeps the stream
   * flowing — but waiting for the round trip before delivering the frame would
   * put every consumer's work in the critical path of the next frame, which is
   * the opposite of what a push-based transport is for.
   *
   * Every frame is acknowledged, including one for a tab that has stopped
   * streaming: an unacknowledged frame leaves Chrome's encoder wedged, and
   * answering a stray frame costs nothing.
   * @param client - the client the frame arrived on.
   * @param event - the `Page.screencastFrame` event envelope.
   */
  private handleScreencastFrame(client: CdpClient, event: CdpEvent): void {
    const params = event.params as { data?: unknown, sessionId?: unknown, metadata?: unknown }
    // Chrome's frame id is a NUMBER and lives in `params`; the flat-mode session
    // id is a STRING on the envelope. Reading the wrong one acks a session that
    // does not exist, which stalls Chrome's encoder permanently.
    const frameId = typeof params.sessionId === 'number' ? params.sessionId : undefined
    if (frameId !== undefined) {
      // Fire and forget: a failed ack is reported by Chrome as a stalled stream
      // on the NEXT start, and retrying it here would delay this frame for every
      // consumer to accommodate a failure that self-recovers.
      void client.send('Page.screencastFrameAck', { sessionId: frameId }, event.sessionId).catch(() => undefined)
    }
    if (event.sessionId === undefined) return
    const tab = this.findBySessionId(event.sessionId)
    if (tab === undefined || this.screencastTabs.get(tab.id) !== event.sessionId) return
    if (typeof params.data !== 'string' || params.data === '') return
    const frame: ScreencastFrameEvent = { data: params.data, sessionId: frameId ?? 0, metadata: readScreencastMetadata(params.metadata) }
    for (const listener of [...this.screencastListeners]) {
      try {
        listener(frame, tab.id)
      } catch (error) {
        // One consumer's failure must not stop the others from seeing this
        // frame, nor leave the ack above undone for the next one.
        console.warn('[dsh-sidebrowser] a screencast listener threw:', error)
      }
    }
  }

  /**
   * Forget one tab's screencast, and the shared subscription once the last one goes.
   *
   * Bookkeeping only — the caller has already asked Chrome to stop, or the tab
   * is gone and there is nothing left to address a command at.
   * @param tabId - the tab to forget.
   */
  private releaseScreencast(tabId: string): void {
    this.screencastTabs.delete(tabId)
    if (this.screencastTabs.size > 0) return
    this.unsubscribeScreencast?.()
    this.unsubscribeScreencast = undefined
  }

  /**
   * Drop every screencast, including the CDP subscription.
   *
   * Called wherever the CDP connection itself is replaced or closed: the
   * subscription belongs to a socket that is going away, and the tabs it described
   * were cleared with it.
   */
  private resetScreencasts(): void {
    this.unsubscribeScreencast?.()
    this.unsubscribeScreencast = undefined
    this.screencastTabs.clear()
  }

  /**
   * Find a tracked tab by its flat-mode CDP session id.
   *
   * Frames arrive addressed at a session, and the plugin addresses tabs by id;
   * this is the only place that translation happens, so a frame is attributed to
   * exactly one tab by exactly one rule.
   * @param sessionId - the flat-mode session id from the event envelope.
   * @returns the tracked tab, or undefined when that session is not tracked.
   */
  private findBySessionId(sessionId: string): BrowserTabInfo | undefined {
    for (const tab of this.tabs.values()) if (tab.sessionId === sessionId) return tab
    return undefined
  }

  /**
   * Resolve a target tab, erroring clearly when the browser has no page.
   * @param tabId - optional explicit tab id.
   * @returns a live tab.
   * @throws {BrowserError} when there is no tab to act on.
   */
  private async requireTab(tabId?: string): Promise<BrowserTabInfo> {
    const tab = await this.resolveTab(tabId)
    if (tab === undefined) throw new BrowserError('no-tab', 'there is no page open; open one first')
    return tab
  }

  /**
   * Persist a screenshot PNG to disk and return its path.
   *
   * The agent-facing screenshot tool returns a path/handle rather than inlining
   * megabytes of base64 into the transcript: a transcript is a scarce, persisted
   * resource, and a base64 PNG there would bloat every future context window
   * that carries the session. Writing the PNG to a temp file and returning the
   * path lets the agent (or the user) open/view it without polluting the log.
   * @param tabId - optional explicit tab id.
   * @param fullPage - capture beyond the viewport.
   * @param scale - downsample factor; the agent view defaults to half size.
   * @returns the absolute path of the written PNG.
   */
  async captureScreenshotToFile(tabId?: string, fullPage = false, scale = 1): Promise<string> {
    // The file exists so the agent can open it in a later turn, so it cannot be
    // deleted on return. Without a sweep the temp directory grows by one PNG per
    // screenshot for the life of the machine; anything older than the retention
    // window is past every plausible read, so it goes here.
    await this.pruneScreenshotFiles()
    const data = await this.captureScreenshot(fullPage, tabId, scale)
    return await this.writeScreenshotFile(data)
  }

  /**
   * Crop one element's box into a PNG on disk and return its path.
   *
   * The element-level sibling of {@link captureScreenshotToFile}: same contract
   * (a path, never inline base64) so an agent that can already read a full-page
   * shot can read this one with no new skill. The box is captured with
   * `captureBeyondViewport`, so an element scrolled out of the viewport still
   * comes back whole instead of clipped at the fold.
   * @param selector - CSS selector for the element to capture.
   * @param scale - downsample factor applied to the crop.
   * @param tabId - optional explicit tab id.
   * @returns the absolute path of the written PNG.
   */
  async captureElementToFile(selector: string, scale = 1, tabId?: string): Promise<string> {
    await this.pruneScreenshotFiles()
    const data = await this.captureElement(selector, scale, tabId)
    return await this.writeScreenshotFile(data)
  }

  /**
   * Write a base64 PNG into the temp directory under this plugin's prefix.
   *
   * Shared by the page-level and element-level capture paths so their naming,
   * and therefore the prune sweep that recognises them, cannot drift apart.
   * @param data - base64 PNG bytes.
   * @returns the absolute path of the written file.
   */
  private async writeScreenshotFile(data: string): Promise<string> {
    const path = join(tmpdir(), `${SCREENSHOT_PREFIX}${Date.now()}-${Math.floor(Math.random() * 1e6)}.png`)
    await writeFile(path, Buffer.from(data, 'base64'))
    return path
  }

  /**
   * Delete this plugin's screenshot files older than the retention window.
   *
   * Only files carrying this plugin's own prefix are considered, and only after
   * their mtime; a failure here (locked file, temp dir in use) is ignored because
   * housekeeping must never break a capture.
   * @returns void; resolves even when nothing could be pruned.
   */
  private async pruneScreenshotFiles(): Promise<void> {
    const cutoff = Date.now() - SCREENSHOT_RETENTION_MS
    let entries: string[]
    try {
      entries = await readdir(tmpdir())
    } catch {
      return
    }
    for (const name of entries) {
      if (!name.startsWith(SCREENSHOT_PREFIX) || !name.endsWith('.png')) continue
      const path = join(tmpdir(), name)
      try {
        const info = await stat(path)
        if (info.mtimeMs < cutoff) await unlink(path)
      } catch {
        // Vanished or unreadable between listing and stat; nothing to do.
      }
    }
  }

  /**
   * Best-effort removal of a previously written screenshot file.
   * @param path - the PNG path to delete.
   * @returns void; a missing file is ignored.
   */
  async deleteScreenshotFile(path: string): Promise<void> {
    await unlink(path).catch(() => undefined)
  }

  /**
   * Stop the browser and drop everything it owned, without retiring the driver.
   *
   * Shared by {@link dispose} and by the window toggle, which needs the same
   * teardown but must keep working afterwards. Chrome's session lives in the
   * profile directory, not in the process, so relaunching loses no sign-in.
   * @returns void; killing an already-dead process is fine.
   */
  private async shutdownBrowser(): Promise<void> {
    this.tabModelEpoch++
    const client = this.client
    this.client = undefined
    const child = this.process
    this.process = undefined
    this.tabs.clear()
    this.tabCreationOrder.clear()
    this.globalObjectIds.clear()
    this.emulatedMetrics.clear()
    this.selectedTabId = undefined
    this.resetScreencasts()
    this.issues.dispose()
    try {
      if (child === undefined || child.exitCode !== null || child.signalCode != null) return
      // A normal Chrome shutdown flushes persistent cookies and profile writes.
      // The CDP socket may close before the command replies; wait for the child
      // itself, not the reply. Never send Browser.close to an adopted process.
      if (client?.isOpen === true) {
        const graceful = this.waitForProcessExit(child, 1_500)
        void client.send('Browser.close').catch(() => undefined)
        if (await graceful) return
      }
      const terminated = this.waitForProcessExit(child, 1_500)
      child.kill()
      if (!(await terminated)) {
        this.process ??= child
        throw new BrowserError('shutdown-timeout', 'Chrome did not exit; close the Side Browser window before retrying')
      }
    } finally {
      client?.dispose()
    }
  }

  private waitForProcessExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
    if (child.exitCode !== null || child.signalCode != null) return Promise.resolve(true)
    return new Promise(resolve => {
      const finish = (exited: boolean): void => {
        clearTimeout(timer)
        child.removeListener('exit', onExit)
        resolve(exited)
      }
      const onExit = (): void => finish(true)
      const timer = setTimeout(() => finish(false), timeoutMs)
      child.once('exit', onExit)
    })
  }

  /**
   * Dispose the driver: close tabs' CDP session, close owned Chrome, clear state.
   *
   * Killing Chrome is intentional — it is a process this driver spawned into a
   * dedicated profile, and leaving it running after the Host unloads the plugin
   * would strand an invisible debug-enabled browser. Idempotent.
   */
  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    await this.shutdownBrowser().catch(error => {
      console.warn('[dsh-sidebrowser] Chrome shutdown failed:', error)
    })
    // Settle the level before dropping the listeners. A restart can still be in
    // flight when the plugin is switched off, and its `finally` may not run for
    // the rest of the launch budget - which would leave a state route reporting
    // "adjusting resolution" for a browser that no longer exists. The browser is
    // gone, so nothing is restarting: false is the truth here, not a convenience.
    if (this.restarting) {
      this.restarting = false
      for (const listener of [...this.restartListeners]) this.notifyRestart(listener, false)
    }
    // Consumers are dropped with the driver, unlike the frame listeners (which
    // belong to a tab): there is nothing left to report a restart about, and a
    // retained callback would hold whatever is watching it alive.
    this.restartListeners.clear()
  }
}

/**
 * Resolve a navigation target to an absolute http(s) URL, rejecting everything else.
 *
 * A bare keyword maps through {@link BROWSER_SHORTCUTS}; anything else must parse
 * as an http/https URL. Restricting the scheme keeps the driver from being
 * steered at `file:`/`javascript:` targets, which would turn a browsing helper
 * into a local-file-read or script-injection primitive.
 * @param target - a {@link BROWSER_SHORTCUTS} key or a URL string.
 * @returns the absolute URL.
 * @throws {BrowserError} when the target is not a known shortcut or a valid http(s) URL.
 */
function resolveNavigationTarget(target: string): string {
  const shortcut = BROWSER_SHORTCUTS[target]
  if (shortcut !== undefined) return shortcut
  const trimmed = target.trim()
  if (trimmed === '') throw new BrowserError('bad-url', 'a url or a known shortcut is required')
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    throw new BrowserError('bad-url', `${JSON.stringify(target)} is not a valid URL or a known shortcut`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new BrowserError('bad-url', `only http and https URLs are allowed, got ${url.protocol}`)
  }
  return url.toString()
}

/**
 * A constructed page function returning the page's title, url, and load state.
 * Takes no arguments, so it is the cheapest of the page helpers and is used for
 * every snapshot.
 */
const PAGE_META_EXPRESSION = `function () {
  return { title: document.title, url: location.href, ready: document.readyState };
}`

/**
 * A constructed page function returning an element's viewport center for
 * clicking. It receives the selector as a serialized positional argument, so the
 * caller's selector is data, not code.
 */
const CLICK_HELPER_EXPRESSION = `function (selector) {
  const el = document.querySelector(selector);
  if (!el) return null;
  const r = el.getBoundingClientRect();
  if (r.width === 0 || r.height === 0) return null;
  el.scrollIntoView({ block: 'center', inline: 'center' });
  const r2 = el.getBoundingClientRect();
  return { x: r2.left + r2.width / 2, y: r2.top + r2.height / 2 };
}`

/**
 * A constructed page function that focuses (and clicks) an element by a
 * serialized selector argument, returning whether it succeeded.
 */
const FOCUS_HELPER_EXPRESSION = `function (selector) {
  const el = document.querySelector(selector);
  if (!el) return false;
  el.focus();
  if (typeof el.click === 'function') el.click();
  return document.activeElement === el;
}`

/**
 * A constructed page function that focuses an element WITHOUT clicking it.
 *
 * Separate from {@link FOCUS_HELPER_EXPRESSION}, which clicks as part of
 * focusing: clicking is how a page decides to open a dropdown or run a
 * handler, and a caller that only wants the caret in a field should not be
 * made to fire those.
 */
const FOCUS_ONLY_EXPRESSION = `function (selector) {
  const el = document.querySelector(selector);
  if (!el) return false;
  if (typeof el.focus !== 'function') return false;
  el.focus({ preventScroll: false });
  return document.activeElement === el;
}`

/** A constructed page function bringing an element on screen; the selector arrives as data. */
const SCROLL_INTO_VIEW_EXPRESSION = `function (selector) {
  const el = document.querySelector(selector);
  if (!el) return false;
  el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  return true;
}`

/**
 * A constructed page function emptying an editable element.
 *
 * Three mechanisms because there are three kinds of editable thing: an
 * `<input>`/`<textarea>` holds a value, a contenteditable holds text nodes, and
 * a framework-controlled input may hold its state elsewhere and only look empty.
 * Setting the value and dispatching `input` is what makes the last case work:
 * the page's own listener reads the new value back out of the element.
 */
const CLEAR_FIELD_EXPRESSION = `function (selector) {
  const el = document.querySelector(selector);
  if (!el) return false;
  el.focus();
  if ('value' in el && typeof el.value === 'string') {
    el.value = '';
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }
  if (el.isContentEditable) {
    el.textContent = '';
    el.dispatchEvent(new InputEvent('input', { bubbles: true }));
    return true;
  }
  return false;
}`

/**
 * A constructed page function choosing options in a `<select>`.
 *
 * Matching is by value first, then by trimmed visible label, because a caller
 * reading a page sees labels and a caller driving a form usually has values —
 * and refusing one of the two would make half the selects unreachable.
 */
const SELECT_OPTIONS_EXPRESSION = `function (selector, wanted) {
  const el = document.querySelector(selector);
  if (!el) return { missing: true };
  if (el.tagName !== 'SELECT') return { notSelect: true };
  const options = Array.from(el.options);
  const selected = [];
  for (const want of wanted) {
    const match = options.find(o => o.value === want) || options.find(o => (o.text || '').trim() === want);
    if (!match) return { unmatched: want };
    match.selected = true;
    selected.push((match.text || '').trim() || match.value);
  }
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return { selected };
}`

/**
 * A constructed page function setting a checkbox/radio's state.
 *
 * Idempotent on purpose: `click()` toggles, so a caller that wants "checked"
 * would have to read the state first and race a re-render in between.
 */
const SET_CHECKED_EXPRESSION = `function (selector, checked) {
  const el = document.querySelector(selector);
  if (!el) return { missing: true };
  const type = (el.type || '').toLowerCase();
  if (type !== 'checkbox' && type !== 'radio') return { notCheckable: true };
  if (el.checked !== checked) {
    el.click();
    if (el.checked !== checked) {
      el.checked = checked;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }
  }
  return { checked: el.checked === true };
}`

/**
 * A constructed page function returning an element, or null.
 *
 * `DOM.setFileInputFiles` needs a remote object id, not a selector, so this is
 * the one page query whose answer is deliberately NOT serialized by value: the
 * caller reads `result.objectId` out of the protocol reply. It is still a
 * constructed expression with the selector arriving as data, so nothing about
 * the caller's string is ever parsed as code.
 */
const RESOLVE_ELEMENT_EXPRESSION = `function (selector) {
  return document.querySelector(selector);
}`

/**
 * A constructed page function reporting every wait condition at once.
 *
 * One evaluation per poll rather than one per condition: a caller waiting for a
 * selector and a caller waiting for text then cost the same, and the poll never
 * has to choose which of them to ask about first.
 */
const WAIT_STATE_EXPRESSION = `function (selector, text) {
  const ready = document.readyState === 'complete';
  const selectorOk = selector === '' ? true : document.querySelector(selector) !== null;
  let textOk = true;
  if (text !== '') {
    const body = document.body;
    textOk = (body ? body.innerText : '').includes(text);
  }
  return { ready, selector: selectorOk, text: textOk, title: document.title, url: location.href };
}`

/**
 * A constructed page function returning an element's box, in DOCUMENT
 * coordinates, plus whether it is currently on screen.
 *
 * Document coordinates (not viewport ones) because the capture that consumes
 * this box is a full-document capture: a clip is interpreted against the
 * document, so a below-the-fold element needs its page-space position.
 */
const ELEMENT_BOX_EXPRESSION = `function (selector) {
  const el = document.querySelector(selector);
  if (!el) return null;
  const r = el.getBoundingClientRect();
  const x = r.left + window.scrollX;
  const y = r.top + window.scrollY;
  const visible = r.width > 0 && r.height > 0 && r.bottom > 0 && r.right > 0
    && r.top < (window.innerHeight || document.documentElement.clientHeight)
    && r.left < (window.innerWidth || document.documentElement.clientWidth);
  return { x, y, width: r.width, height: r.height, visible };
}`

/**
 * A constructed page function extracting rendered text and an optional
 * structure inventory. `cap`, `includeInventory`, `fromEnd`, `offset`,
 * `selector` and `find` arrive as serialized positional arguments.
 *
 * `selector` narrows the read to one element, because most of a real page is
 * navigation, banners and footers. `offset` plus `nextOffset` let a caller walk
 * a long page in windows instead of paying for it in one transcript-sized lump.
 * `find` answers "is this on the page, and where" without returning the page.
 */
const EXTRACT_TEXT_EXPRESSION = `function (cap, includeInventory, fromEnd, offset, selector, find) {
  const scope = selector ? document.querySelector(selector) : document.body;
  if (selector && !scope) return { missing: true, title: document.title, url: location.href };
  const full = scope ? scope.innerText : '';
  const total = full.length;
  // fromEnd wins over offset when both are present: it is the "newest content"
  // flag, and a caller asking for the tail has no useful offset to give.
  const begin = fromEnd ? Math.max(total - cap, 0) : Math.min(Math.max(offset | 0, 0), total);
  const truncated = begin + cap < total;
  // Which end survives the cap is not cosmetic. \`innerText\` is in document
  // order, so cutting the tail off a chat page keeps the greeting and drops the
  // message that was just sent — and every reader of this text (the panel's own
  // send verification, the DeepSeek bridge looking for the newest turn) is
  // asking about the BOTTOM of the page. \`fromEnd\` is how a caller that is
  // asking about the newest content says so.
  const text = full.slice(begin, begin + cap);
  const result = { title: document.title, url: location.href, text, truncated, total, offset: begin };
  if (truncated) result.nextOffset = begin + cap;
  if (typeof find === 'string' && find !== '') {
    const snippets = [];
    let count = 0;
    let first = -1;
    let at = full.indexOf(find);
    while (at !== -1) {
      if (first === -1) first = at;
      count += 1;
      // Three windows is enough to orient a caller ("the answer is in the
      // third section"); past that it is cheaper to read a window by offset.
      if (snippets.length < 3) {
        snippets.push({ offset: at, text: full.slice(Math.max(at - 120, 0), Math.min(at + find.length + 120, total)) });
      }
      at = full.indexOf(find, at + find.length);
    }
    result.matches = { count, firstOffset: first, snippets };
  }
  if (includeInventory) {
    const headings = Array.from(document.querySelectorAll('h1,h2,h3')).slice(0, 20).map(h => (h.innerText || '').trim()).filter(Boolean);
    const links = Array.from(document.querySelectorAll('a[href]')).slice(0, 40)
      .map(a => ({ text: (a.innerText || '').trim().slice(0, 80), href: a.href }))
      .filter(l => l.text !== '');
    const fields = Array.from(document.querySelectorAll('input,textarea,select,button,[contenteditable="true"]')).slice(0, 40)
      .map(el => {
        const selector = el.id ? '#' + CSS.escape(el.id) : el.tagName.toLowerCase() + (el.getAttribute('name') ? '[name="' + el.getAttribute('name') + '"]' : '');
        const out = { selector, tag: el.tagName.toLowerCase() };
        if (el.type) out.type = el.type;
        if (el.placeholder) out.placeholder = el.placeholder;
        return out;
      });
    result.inventory = { headings, links, fields };
  }
  return result;
}`

/**
 * Normalise a page's computed cursor into something a panel can apply directly.
 *
 * `auto` is the one that matters: the browser decides it per element (text over
 * selectable text, a resize handle over a splitter, the default arrow elsewhere),
 * and a panel that received the literal `auto` would hand it straight to CSS,
 * where it means "let the panel decide" — so the panel's own arrow would win over
 * the page's, which is the thing this query exists to fix. An empty or missing
 * value is the same case.
 * @param value - the computed value.
 * @returns a CSS cursor keyword safe to apply on the panel.
 */
function normalizeCursor(value: string): string {
  const trimmed = value.trim()
  if (trimmed === '' || trimmed === 'auto') return 'default'
  return trimmed
}

/**
 * How many elements the content-width measurement may look at.
 *
 * The measurement walks the page's painted boxes, because box ink is the only
 * thing that sees geometry `documentElement.scrollWidth` cannot account for. The
 * page that reported the defect is the example: cn.bing.com reports 768 for the
 * document's scroll width while its search area reaches past 900, so the page
 * looked like it fit the panel, the panel never widened it, and the right half of
 * the search box was simply not there.
 *
 * The walk is capped because it runs on every frame measurement: a page must never
 * be able to make the mirror stutter by being big. The cap counts elements in
 * document order, and overflow comes from containers rather than from the deepest
 * leaf, so the widest box of a real page is found long before the budget runs out.
 */
export const VIEWPORT_INK_NODE_BUDGET = 4000

/**
 * A constructed page function reporting how wide the page wants to be.
 *
 * Three numbers, because each is blind to something the others see. `clientWidth`
 * is what the page has; `scrollWidth` is how far the page's own scroll area
 * reaches; and the walked ink is where its content actually ends, which is the
 * only one of the three that sees a `position: fixed` box — fixed boxes are laid
 * out against the viewport rather than inside the document scroller, so their
 * width never reaches the document's scroll width. The layout viewport comes from
 * CDP instead, because only the protocol knows it: the page cannot see the part of
 * itself its own scrollbar took.
 *
 * The walk is deliberately not "the furthest right edge of anything". Ink an
 * ancestor has already clipped away is not on screen and must not widen the panel,
 * or an `overflow: hidden` carousel — 5000px of slides in a 400px window — would
 * report 5000 and widen the panel to its ceiling on most of the web. A subtree
 * under a clipping ancestor is therefore skipped, with one exception: a
 * `position: fixed` box takes its containing block from the viewport and escapes
 * that clipping, which is precisely the ink this walk exists to find.
 */
export const PAGE_VIEWPORT_EXPRESSION = `function () {
  const root = document.documentElement;
  const clientWidth = root.clientWidth;
  let contentWidth = Math.max(root.scrollWidth, clientWidth);
  const body = document.body;
  if (body === null) return { clientWidth: clientWidth, contentWidth: contentWidth };
  if (body.scrollWidth > contentWidth) contentWidth = body.scrollWidth;
  const all = body.querySelectorAll('*');
  const budget = Math.min(all.length, ${VIEWPORT_INK_NODE_BUDGET});
  const states = new Map();
  for (let i = 0; i < budget; i += 1) {
    const element = all[i];
    const parent = element.parentElement;
    const inherited = parent === null || parent === body ? 0 : (states.get(parent) || 0);
    const style = getComputedStyle(element);
    const fixed = style.position === 'fixed';
    const clipped = (inherited & 1) !== 0 && fixed === false;
    if (clipped === false) {
      const rect = element.getBoundingClientRect();
      if (rect.width > 0 && rect.right > contentWidth) contentWidth = rect.right;
    }
    const overflowX = style.overflowX;
    const clips = overflowX === 'hidden' || overflowX === 'clip' || overflowX === 'auto' || overflowX === 'scroll';
    const pinned = fixed || (inherited & 2) !== 0;
    states.set(element, (pinned ? 2 : 0) + (clipped || clips ? 1 : 0));
  }
  return { clientWidth: clientWidth, contentWidth: contentWidth };
}
`

/**
 * A constructed page function returning the CSS cursor under a viewport point.
 *
 * `elementFromPoint` rather than anything that follows the pointer: the panel
 * mirrors a picture, so the question is "what would the page show if the pointer
 * were here", which is exactly what hit-testing the page answers. The coordinates
 * arrive as serialised positional arguments, so no caller value is ever source.
 */
const CURSOR_AT_EXPRESSION = `function (x, y) {
  const el = document.elementFromPoint(x, y);
  if (!el) return 'default';
  const value = getComputedStyle(el).cursor;
  return typeof value === 'string' ? value : 'default';
}`

/**
 * Clamp a composition caret offset into the composed text.
 *
 * A missing offset means "the end of what has been composed", which is what an
 * IME reports while the user is still typing; an out-of-range one is clamped
 * rather than refused, because it is a caret derived from a client message and
 * refusing it would drop the whole composition.
 * @param offset - the requested offset, if any.
 * @param length - the composed text's length.
 * @returns a usable offset.
 */
function clampCompositionOffset(offset: number | undefined, length: number): number {
  if (offset === undefined || !Number.isFinite(offset)) return length
  return Math.min(Math.max(Math.round(offset), 0), length)
}

/**
 * Map a key name to a Windows virtual key code for `Input.dispatchKeyEvent`.
 * CDP needs the numeric code for the page's key handlers to recognise the key.
 * Only the keys this plugin actually sends are mapped; anything else falls back
 * to a benign code that still delivers the `key` string.
 * @param key - the KeyboardEvent key value.
 * @returns the virtual key code.
 */
function virtualKeyCode(key: string): number {
  const map: Record<string, number> = {
    Enter: 13,
    Tab: 9,
    Escape: 27,
    Backspace: 8,
    Delete: 46,
    ArrowUp: 38,
    ArrowDown: 40,
    ArrowLeft: 37,
    ArrowRight: 39,
    Home: 36,
    End: 35,
    PageUp: 33,
    PageDown: 34,
    Space: 32,
  }
  return map[key] ?? 0
}



