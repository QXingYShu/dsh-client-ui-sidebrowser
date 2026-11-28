/**
 * Typed client for this plugin's Host control routes.
 *
 * The Host half owns a real Chrome window driven over CDP. DeepSeek, Bing,
 * Baidu and Youdao all refuse to be framed cross-origin, so a literal in-GUI
 * webview cannot show them and this client drives the host window instead. That
 * is also what lets the agent's `browser_*` tools and the user's own clicking
 * act on the same page.
 *
 * ## The wire contract
 *
 * Every route answers a **flat** envelope: `{ ok: true, ...fields }` on success
 * and `{ ok: false, code, error }` with a real HTTP status on failure. There is
 * no `value` wrapper, so unwrapping is "check `ok`, then take the whole body".
 * Every route is fenced (loopback socket, loopback `Host`, origin equality, a
 * browser same-origin marker), which is why the URLs here are **relative**:
 * a cross-site fetch is refused with 403 before any handler runs, and only a
 * same-origin request from the GUI itself gets through.
 *
 * ## The never-throw discipline
 *
 * Every method resolves to a {@link SideBrowserResult}. Network failures,
 * aborts, HTML error pages from a proxy, and non-`ok` envelopes all land in the
 * `ok: false` branch carrying a message the UI can show verbatim. No caller
 * needs a try/catch, and no unhandled rejection can escape from a poll loop.
 *
 * @module
 */

/** One tab the Host is tracking, as `GET /tabs` reports it. */
export interface BrowserTab {
  /** Driver-assigned stable id, distinct from the CDP target id. */
  id: string
  /** CDP target id backing this tab. */
  targetId: string
  /** CDP session id used to issue page commands. */
  sessionId: string
  /** Current URL. */
  url: string
  /** Current page title. */
  title: string
  /** Whether this is the tab commands act on. Note: the flag is `selected`. */
  selected: boolean
  /**
   * Stable, human-readable handle the Host allocated for this tab (`bing-com`,
   * `tab-2`), and the text the tab strip shows.
   *
   * Guaranteed non-empty even against a Host that has not started reporting one:
   * the id stands in, so no caller renders an empty chip or invents a label.
   */
  name: string
  /**
   * The session that opened this tab, or absent for a tab the user opened.
   *
   * Ownership is what decides who may drive it: a tab is private to its owner
   * unless it is {@link BrowserTab.shared}.
   */
  owner?: string
  /** Whether sessions other than the owner may see and drive this tab. */
  shared?: boolean
}

/** The Host browser's lifecycle, as this client derives it from `/state`. */
export type HostBrowserPhase =
  /** The driver has no browser attached; nothing can be driven. */
  | 'unavailable'
  /** A browser is attached but the page is still loading. */
  | 'starting'
  /** A browser is attached and the page is settled. */
  | 'ready'

/**
 * The derived view of the browser the panel renders from.
 *
 * The Host's `/state` route reports a *snapshot* (`attached`, `loading`,
 * `title`, `url`, `tab`) rather than a phase, so this client derives the phase
 * once, here, and every surface renders the same three-way answer.
 */
export interface HostBrowserState {
  /** Where the browser is, derived from `attached` + `loading`. */
  phase: HostBrowserPhase
  /** Whether the Host has a browser attached at all. */
  attached: boolean
  /** Whether the page still reports itself loading. */
  loading: boolean
  /** The command target's title. */
  title: string
  /** The command target's URL. */
  url: string
  /** The command target, or undefined when no tab is open. */
  tab: BrowserTab | undefined
  /**
   * Shortcut names the Host accepts for `navigate`/`tabs/open` (for example
   * `bing`, `baidu`), which is how the panel offers a search without building
   * a URL itself.
   */
  shortcuts: readonly string[]
  /**
   * Whether the Host is relaunching the browser right now.
   *
   * Matching the Host's device scale factor is a launch-flag change, so a panel
   * that connects to an already-running browser on a non-1× display costs one
   * relaunch of a couple of seconds. The panel is blank for that whole time, and
   * a blank panel with no explanation is indistinguishable from a crash — so the
   * Host reports it and the panel says so. Absent on an older Host, which reads
   * as false rather than as an unknown the panel has to handle.
   */
  restarting?: boolean
  /** Real desktop window state; absent on an older Host. */
  windowVisible?: boolean
  /** Whether the plugin owns Chrome and may relaunch it. */
  windowOwned?: boolean
}

/** One captured frame, as the screenshot stream shapes it. */
export interface HostBrowserFrame {
  /** Monotonic frame id, stable while the view is unchanged. */
  id: number
  /** Base64 PNG **without** a `data:` prefix. */
  data: string
  /** Page title at capture time. */
  title: string
  /** Page URL at capture time. */
  url: string
  /** Capture time as an ISO timestamp. */
  capturedAt: string
}

/** One tab's extracted text, mirroring the driver's `ExtractedText`. */
export interface HostPageText {
  /** Page title. */
  title: string
  /** Page URL. */
  url: string
  /** Readable text, truncated to the requested cap. */
  text: string
  /** True when the text was cut off by the cap. */
  truncated: boolean
  /** Optional structure map, present only when `includeInventory` was asked for. */
  inventory: HostPageInventory | undefined
}

/** A compact map of a page's structure, so a reader can aim instead of guess. */
export interface HostPageInventory {
  /** Headings in document order. */
  headings: readonly string[]
  /** Links as `text -> href`. */
  links: ReadonlyArray<{ text: string; href: string }>
  /** Interactive elements with a stable selector. */
  fields: ReadonlyArray<{ selector: string; tag: string; type?: string; placeholder?: string }>
}

/** The result of every call: a discriminated envelope, never a throw. */
export type SideBrowserResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string }

/** Route path prefix every Host route shares. */
const ROUTE = '/api/sidebrowser'

/**
 * How long one route call may take before the client gives up on it.
 *
 * This is deliberately ABOVE the CDP layer's own per-command ceiling
 * (`src/browser/cdp-client.ts`, 30 s), and that ordering is the whole point.
 * Every route that awaits a CDP command can legitimately take up to that
 * ceiling — a navigation to a page that loads slowly really does stall the
 * tab's renderer for 30 s, at which point the Host gives up and says so in its
 * own words ("Page.navigate timed out after 30000ms").
 *
 * With the client's deadline *below* that ceiling the client always loses the
 * race: it reports "the host did not answer" at 20 s while the Host keeps
 * working for another 10 s and, for an action, really does carry it out. That
 * is exactly the reported "I sent it, but it says I did not send it" — the
 * action succeeded and the user was told it failed. The Host's own 30 s error
 * is more useful than the client's guess, so the client waits for it.
 *
 * The extra few seconds matter for the restart path too, which is budgeted far
 * above the three seconds its own message advertises.
 */
const DEFAULT_TIMEOUT_MS = 35_000

/**
 * Ask for a signal that fires after `ms`.
 *
 * A screenshot of a slow page can take seconds, and a Host that has died hangs
 * forever otherwise; a panel stuck on a spinner is worse than an error.
 * @param ms - timeout in milliseconds.
 * @returns an abort signal that fires after `ms`.
 */
function deadline(ms: number): AbortSignal {
  if (typeof AbortSignal.timeout === 'function') return AbortSignal.timeout(ms)
  const controller = new AbortController()
  setTimeout(() => { controller.abort() }, ms)
  return controller.signal
}

/** Per-call options. */
interface CallOptions {
  /** Abort deadline for this call. */
  timeoutMs?: number
}

/**
 * Turn an HTTP failure into the readable sentence the panel shows.
 *
 * A Host that has not mounted this plugin answers 404 on the whole prefix, and
 * a refused cross-site request answers 403 — both are materially different from
 * a browser that declined a command, so each gets its own message.
 * @param status - the HTTP status code.
 * @param body - the response body, when it is short enough to be informative.
 * @returns the message.
 */
function describeStatus(status: number, body: string): string {
  if (status === 404) {
    return 'The host did not mount the side-browser routes (is this plugin installed and enabled in this DSH instance?)'
  }
  if (status === 403) {
    return 'The host refused this request as cross-site; the side browser only answers the GUI on this machine'
  }
  if (status === 401) {
    return 'The host rejected this request as unauthenticated; reload the page and retry'
  }
  const detail = body.trim().slice(0, 200)
  return detail === ''
    ? `The host answered HTTP ${status}`
    : `The host answered HTTP ${status}: ${detail}`
}

/** The part of `window.location` the live-endpoint derivation reads. */
export interface SocketOriginLike {
  /** The page's scheme, colon included, as `location.protocol` reports it. */
  protocol: string
  /** Host and port, as `location.host` reports it. */
  host: string
}

/**
 * Derive the absolute WebSocket URL of the live view.
 *
 * The live socket has to carry the GUI's own credentials, which means it has
 * to be same-origin — so the URL is built from the page it is running in, not
 * from a hardcoded host.
 *
 * Two shells serve that page, and they disagree about what a socket URL even
 * looks like:
 *
 * - The **Web GUI** serves the page over http(s), so `ws:` (or `wss:` on an
 *   https page) against `location.host` is exactly right.
 * - The **DSH Desktop shell** serves the GUI from the custom scheme
 *   `dsh-app://app/`. `location.protocol` there is neither http nor https, so
 *   the mechanical `"http" → "ws"` substitution people reach for produces a
 *   `dsh-app:` URL that no socket can open. The only other thing the page
 *   knows is `document.baseURI`, so that is what this falls back to — and if
 *   it does not resolve to a real ws/wss origin either, the honest answer is
 *   `undefined` and the caller stays on its existing path rather than opening
 *   a socket that cannot work.
 *
 * Note what the base-URI branch deliberately does *not* do: it does not map
 * http/https onto ws/wss the way the first branch does. The relative fetches
 * this client already makes go through that same base URI, so anything it
 * resolves to is by definition a page scheme the shell forwards for the GUI
 * itself — and guessing a socket origin for it would be inventing one.
 *
 * @param basePath - the route prefix, normally {@link ROUTE}.
 * @param locationLike - the page's own location, or undefined when there is none.
 * @param baseURI - the document's base URI, the only other origin the page knows.
 * @returns an absolute `ws:`/`wss:` URL, or undefined when none can be derived.
 */
export function deriveLiveSocketUrl(
  basePath: string,
  locationLike: SocketOriginLike | undefined,
  baseURI: string | undefined,
): string | undefined {
  const path = `${basePath.replace(/\/+$/, '')}/live`
  if (locationLike !== undefined && (locationLike.protocol === 'http:' || locationLike.protocol === 'https:')) {
    return `${locationLike.protocol === 'https:' ? 'wss:' : 'ws:'}//${locationLike.host}${path}`
  }
  if (baseURI === undefined || baseURI === '') return undefined
  let resolved: URL
  try {
    resolved = new URL(path, baseURI)
  } catch {
    return undefined
  }
  return resolved.protocol === 'ws:' || resolved.protocol === 'wss:' ? resolved.toString() : undefined
}

/** The page identity one live response carries in its headers. */
export interface LiveResponseMeta {
  /** Host-side frame id, echoed back as `since` so the next poll can answer 204. */
  frameId: number
  /** Current page URL, percent-decoded. */
  url: string
  /** Current page title, percent-decoded. */
  title: string
  /** The viewport the Host actually applied, for diagnostics. */
  viewport: string
  /**
   * Which path produced the frame the Host is describing.
   *
   * The two paths are not equivalent: a screencast presents whatever the
   * compositor last presented, which during a scroll can be a partially
   * rasterised surface, while a capture makes Chrome produce a frame. Reported so
   * the diagnostics line can say which one a picture came from — a fallback that
   * silently never engaged is otherwise indistinguishable from one that did.
   */
  source: LiveFrameSource
}

/** The two ways a live frame can be produced. See {@link LiveResponseMeta.source}. */
export type LiveFrameSource = 'screencast' | 'capture'

// The input event shapes live next to the transport that builds them, in
// `panel/use-live-frame.ts`. This is a type-only import, so it is erased at
// compile time and the two modules do not depend on each other at runtime.
import type { CompositionUpdate, LiveInputEvent } from './panel/use-live-frame.ts'

/**
 * Percent-decode a header value without ever throwing.
 *
 * The Host encodes `x-dsh-url` and `x-dsh-title` because a page title can hold
 * any character a site likes, including a lone `%` that `decodeURIComponent`
 * throws on. A diagnostic header must never be able to take down the view it
 * describes.
 * @param value - the raw header value, or null when absent.
 * @returns the decoded value, or the raw one when it will not decode.
 */
function decodeHeader(value: string | null | undefined): string {
  if (value === null || value === undefined) return ''
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

/**
 * Read the `x-dsh-*` headers off one live response.
 *
 * A live response is a binary frame carrying its identity in headers rather
 * than in a JSON envelope, because the body has to stay a frame. Taking a
 * reader instead of a `Headers` keeps this pure and unit-testable.
 * @param header - reads a header by lower-case name, as `Headers.get` does.
 * @returns the page identity, with absent fields as empty or zero.
 */
export function readLiveMeta(header: (name: string) => string | null | undefined): LiveResponseMeta {
  const frameId = Number(header('x-dsh-frame-id'))
  return {
    frameId: Number.isFinite(frameId) && frameId > 0 ? Math.round(frameId) : 0,
    url: decodeHeader(header('x-dsh-url')),
    title: decodeHeader(header('x-dsh-title')),
    viewport: decodeHeader(header('x-dsh-viewport')),
    // Anything that is not the fallback is the screencast, including a Host that
    // predates the header entirely: "not the new thing" is the honest default, and
    // a reader that invented `capture` would report a fallback that never ran.
    source: header('x-dsh-frame-source') === 'capture' ? 'capture' : 'screencast',
  }
}

/** The query one `/live/frame` request carries. */
export interface LiveFrameQuery {
  /** The newest frame id this client holds; omitted when zero. */
  since?: number
  /** How long the Host should hold the request open waiting for a frame. */
  waitMs?: number
  /** Viewport width to apply with this request. */
  width?: number
  /** Viewport height to apply with this request. */
  height?: number
  /** Device pixel ratio to apply with this request. */
  dpr?: number
  /** Aborts this one request, which is how a held poll is cut short. */
  signal?: AbortSignal
}

/**
 * Build the path of one long-poll request.
 *
 * The viewport rides on the poll rather than on a round trip of its own: the
 * next request is always already in flight, so a sidebar drag reaches the Host
 * without anything extra having to be sent.
 * @param basePath - the route prefix.
 * @param params - the query to encode.
 * @returns the path, with the query already attached.
 */
export function liveFramePath(basePath: string, params: LiveFrameQuery): string {
  const query = new URLSearchParams()
  const since = Math.round(params.since ?? 0)
  if (since > 0) query.set('since', String(since))
  if (params.waitMs !== undefined) query.set('wait', String(Math.round(params.waitMs)))
  if (params.width !== undefined) query.set('w', String(Math.round(params.width)))
  if (params.height !== undefined) query.set('h', String(Math.round(params.height)))
  if (params.dpr !== undefined) query.set('dpr', String(params.dpr))
  const suffix = query.toString()
  return `${basePath.replace(/\/+$/, '')}/live/frame${suffix === '' ? '' : `?${suffix}`}`
}

/**
 * What one long-poll request answered.
 *
 * `idle` is a real answer and not a failure: the Host held the request open and
 * the page did not change inside that window, which is what an unchanged page
 * looks like on a push transport.
 */
export type LiveFrameResponse =
  | ({
    kind: 'frame'
    meta: LiveResponseMeta
    data: Uint8Array
  } & Partial<Record<'layoutWidth' | 'layoutHeight' | 'contentWidth', number>>)
  | { kind: 'idle'; meta: LiveResponseMeta }

/**
 * Read an error or event reason as a sentence worth showing.
 *
 * An `AbortError` is named rather than stringified because a poll that was cut
 * short on purpose reads very differently in a status line from one that failed
 * to reach the host at all.
 * @param reason - whatever was thrown or rejected.
 * @returns the message.
 */
function reasonText(reason: unknown): string {
  if (reason instanceof Error) {
    return reason.name === 'AbortError' ? 'The request was cancelled' : reason.message
  }
  return String(reason)
}

/** The geometry headers, and the field each one fills. */
const GEOMETRY_HEADERS: readonly (readonly [string, string])[] = [
  ['layoutWidth', 'x-dsh-layout-width'],
  ['layoutHeight', 'x-dsh-layout-height'],
  ['contentWidth', 'x-dsh-content-width'],
]

/**
 * Read the frame headers that say how the page is really laid out.
 *
 * Structural, like the cursor: the Host owns these header names and what they
 * mean, and reading them this way means the plumbing is already in place the
 * moment the route starts sending them, with nothing here to change.
 *
 * `layoutWidth`/`layoutHeight` are the layout viewport — the page's CSS box with
 * the scrollbar **excluded**, and that exclusion is the whole point: the frame is
 * `innerWidth`, which includes the scrollbar strip, so deriving the page's width
 * from the frame addresses the ~16px the scrollbar occupies. Those are the
 * clicks near the right edge.
 *
 * `contentWidth` is absent when the page **fits**, and that is a positive
 * statement — "no widening needed" — not "the measurement did not arrive".
 *
 * They arrive as **headers**, like every other part of the page's identity on
 * this transport, because the body has to stay a frame. That is the whole of
 * this function's job: the three names above are the Host's, and the frame's
 * own size cannot answer either question they do.
 * @param header - reads a header by lower-case name, as `Headers.get` does.
 * @returns whatever the Host reported, with absent fields left absent.
 */
function readGeometry(header: (name: string) => string | null | undefined): Record<string, number> {
  const out: Record<string, number> = {}
  for (const [field, name] of GEOMETRY_HEADERS) {
    // `Number(null)` and `Number('')` are both 0 and a real measurement is never
    // zero, so the single `> 0` test drops "absent" and "nonsense" together —
    // the same rule `pickGeometry` applies on the panel side.
    const value = Number(header(name))
    if (Number.isFinite(value) && value > 0) out[field] = Math.round(value)
  }
  return out
}

/** The typed route client every surface in this plugin shares. */
export class SideBrowserApi {
  /**
   * @param basePath - route prefix, overridable so a future Host can mount the
   *   routes elsewhere without touching callers.
   */
  constructor(private readonly basePath: string = ROUTE) {}

  /**
   * Perform one route call and normalize its outcome.
   *
   * Everything that can go wrong on the wire becomes the `ok: false` branch:
   * a rejected fetch, an aborted deadline, an HTML error page, an envelope
   * without `ok`, and a well-formed `ok: false` with a stable `code`.
   * @param path - route path appended to the prefix.
   * @param init - fetch options; a GET by default.
   * @returns the unwrapped body, or a readable failure.
   */
  private async call<T>(
    path: string,
    init: RequestInit & CallOptions = {},
  ): Promise<SideBrowserResult<T>> {
    const { timeoutMs = DEFAULT_TIMEOUT_MS, ...requestInit } = init
    let response: Response
    try {
      response = await fetch(`${this.basePath}${path}`, {
        // The Host's fence checks origin and the browser marker, so the
        // credentials the GUI already holds must travel with the request.
        credentials: 'same-origin',
        ...requestInit,
        signal: deadline(timeoutMs),
      })
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      return {
        ok: false,
        error: error instanceof DOMException && error.name === 'TimeoutError'
          ? `The host did not answer within ${Math.round(timeoutMs / 1000)} seconds`
          : `Cannot reach the host browser: ${reason}`,
      }
    }

    const raw = await response.text().catch(() => '')
    let body: Record<string, unknown>
    try {
      body = raw === '' ? {} : JSON.parse(raw) as Record<string, unknown>
    } catch {
      return {
        ok: false,
        error: response.ok
          ? 'The host returned a response that is not JSON'
          : describeStatus(response.status, raw),
      }
    }

    if (body.ok === true) {
      // Flat envelope: the whole body is the value. No `value` key exists.
      return { ok: true, value: body as T }
    }
    if (body.ok === false) {
      // A stable `code` is more useful to a caller branching on failure, but
      // the user-facing text is the Host's `error`; prefer it and fall back to
      // the code so a failure without a message is still nameable.
      const message = typeof body.error === 'string' && body.error !== '' ? body.error : undefined
      const code = typeof body.code === 'string' && body.code !== '' ? body.code : undefined
      return { ok: false, error: message ?? code ?? 'The host reported a failure without a reason' }
    }
    return { ok: false, error: describeStatus(response.status, raw) }
  }

  /**
   * The absolute URL of the live socket, or undefined when this shell has none.
   *
   * Unlike every other call on this client this one neither fetches nor fails:
   * it is a derivation, so a deployment that cannot host a WebSocket (the
   * Desktop shell's custom scheme) gets `undefined` and keeps the polled view
   * rather than an error to display.
   * @returns the ws/wss URL of `/live`, or undefined.
   */
  liveSocketUrl(): string | undefined {
    const here: SocketOriginLike | undefined = typeof window === 'undefined'
      ? undefined
      : { protocol: window.location.protocol, host: window.location.host }
    const baseURI = typeof document === 'undefined' ? undefined : document.baseURI
    return deriveLiveSocketUrl(this.basePath, here, baseURI)
  }

  /**
   * One long-poll request for the live view.
   *
   * This is the whole transport for a shell with no WebSocket origin — the
   * Desktop app, where an upgrade request arrives with a `dsh-app:` origin the
   * Host's fence will not accept, and where `fetch` is the one channel
   * demonstrably in use. It answers with the same binary frame the socket
   * pushes, so nothing above it has to know which transport is running.
   *
   * Deliberately not routed through {@link call}: that helper exists to parse a
   * flat JSON envelope, and this response is a body of JPEG bytes with its
   * identity in headers. A `204` is a *successful* answer here — the Host held
   * the request and the page did not change inside the window — so it must not
   * be turned into a failure.
   * @param options - what the client already holds, what it wants, and a deadline.
   * @returns the frame, or proof that the page did not change.
   */
  async liveFrame(options: LiveFrameQuery = {}): Promise<SideBrowserResult<LiveFrameResponse>> {
    let response: Response
    try {
      response = await fetch(liveFramePath(this.basePath, options), {
        // Same fence, same credentials as every other route on this client.
        credentials: 'same-origin',
        signal: options.signal,
      })
    } catch (error) {
      return { ok: false, error: `Cannot reach the host browser: ${reasonText(error)}` }
    }
    const meta = readLiveMeta(name => response.headers.get(name))
    if (response.status === 204) return { ok: true, value: { kind: 'idle', meta } }
    if (!response.ok) {
      const raw = await response.text().catch(() => '')
      return { ok: false, error: describeStatus(response.status, raw) }
    }
    let data: Uint8Array
    try {
      data = new Uint8Array(await response.arrayBuffer())
    } catch (error) {
      return { ok: false, error: `The live frame could not be read: ${reasonText(error)}` }
    }
    // A 200 with no body is the Host's own race between producing a frame and
    // this client giving up on the request; treating it as idle keeps the poll
    // alive instead of spending a retry on it.
    if (data.byteLength === 0) return { ok: true, value: { kind: 'idle', meta } }
    // Read from the response's own headers, which is where the Host puts them:
    // reading them off the object being built here can only ever return nothing.
    return { ok: true, value: { kind: 'frame', meta, data, ...readGeometry(name => response.headers.get(name)) } }
  }

  /**
   * Deliver one input event to the live view.
   *
   * The same body the socket carries, behind the same fence, so one Host
   * implementation can serve both without the client having to know which
   * transport it ended up on.
   * @param event - the pointer, wheel or key event to dispatch in the page.
   */
  async liveInput(event: LiveInputEvent): Promise<SideBrowserResult<null>> {
    return this.post('/live/input', { t: 'in', e: event })
  }

  /**
   * Hand a committed input-method composition to the live view.
   *
   * The `enter` flag is the Host's to act on and deliberately not the client's
   * to emulate: the page submits on Enter's **keydown**, so the text has to be
   * in the field before that key arrives. The Host therefore inserts the text
   * first and only then sends Enter itself — a client that sent its own Enter
   * over the input channel could easily get the two the wrong way round, and the
   * result would be a submit with an empty box, which looks like the page's bug
   * and is not.
   *
   * `phase: 'end'` is the commit; an empty `phase: 'start'` or `'update'` cancels
   * a composition in progress, which is the Host's measured sequence too.
   * @param update - the composition step to commit.
   * @param enter - whether to follow the insert with Enter in the page.
   */
  async liveComposition(update: CompositionUpdate, enter: boolean): Promise<SideBrowserResult<null>> {
    return this.post('/live/composition', { t: 'ime', update, enter })
  }

  /**
   * POST a JSON body to a route.
   *
   * The Host requires `application/json` and refuses anything else with 415,
   * which is deliberate: a form post cannot express these commands, and
   * accepting one would open a simple-request CSRF hole.
   */
  private post<T>(path: string, body: Record<string, unknown>, options: CallOptions = {}): Promise<SideBrowserResult<T>> {
    return this.call<T>(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      ...options,
    })
  }

  /** Read a string field, treating a blank string as absent. */
  private static str(value: unknown): string {
    return typeof value === 'string' ? value : ''
  }

  /** Read a boolean field, defaulting to false. */
  private static bool(value: unknown): boolean {
    return value === true
  }

  /** Read one tab record from the wire, or undefined when it is unusable. */
  private static tab(value: unknown): BrowserTab | undefined {
    if (typeof value !== 'object' || value === null) return undefined
    const raw = value as Record<string, unknown>
    const id = SideBrowserApi.str(raw.id)
    if (id === '') return undefined
    // A blank name is treated as absent and the id stands in. The Host promises
    // a non-empty handle, but a strip of nameless chips is a worse failure than
    // an ugly one, and this is the single place every tab record passes through.
    const name = SideBrowserApi.str(raw.name)
    const owner = SideBrowserApi.str(raw.owner)
    return {
      id,
      targetId: SideBrowserApi.str(raw.targetId),
      sessionId: SideBrowserApi.str(raw.sessionId),
      url: SideBrowserApi.str(raw.url),
      title: SideBrowserApi.str(raw.title),
      selected: SideBrowserApi.bool(raw.selected),
      name: name === '' ? id : name,
      // Absent rather than empty: `owner` decides privacy, and a blank string
      // would read as "owned by nobody in particular" instead of "user-opened".
      ...(owner === '' ? {} : { owner }),
      shared: SideBrowserApi.bool(raw.shared),
    }
  }

  /**
 * Tell the Host what this browser half is actually doing.
 *
 * A blank panel has two indistinguishable causes - the Host never delivered a
 * frame, or the client received one and failed to paint it - and both look
 * identical from outside. Reporting the `<img>`'s own `complete` and
 * `naturalWidth` turns that into something readable, without asking anyone to
 * read a one-pixel font off a screenshot.
 * @param report - the fields to record.
 * @returns whether the Host accepted it.
 */
async reportClient(report: Record<string, unknown>): Promise<boolean> {
  // The outcome is returned rather than discarded. It used to be swallowed over
  // a void return, which made "the panel never reported" and "the panel
  // reported and was refused" indistinguishable from the outside — and this is
  // the one window onto a live view, so its own failure must be the one thing
  // it is allowed to report.
  const result = await this.post('client-report', report).catch(() => undefined)
  return result?.ok === true
}

/**
   * Read the Host's resolved plugin settings.
   *
   * This is the channel the client actually has: the Host holds the
   * authoritative values because it owns the schema and the volatile config
   * fields. The `configForms` client service this used to depend on is not
   * served by any shipped DSH package, which is why every setting silently
   * fell back to the compiled-in defaults.
   * @returns the settings, or an empty object when the Host has none to give.
   */
  async config(): Promise<SideBrowserResult<Record<string, unknown>>> {
    const result = await this.call<Record<string, unknown>>('/config')
    if (!result.ok) return result
    const raw = result.value.config
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { ok: true, value: {} }
    return { ok: true, value: raw as Record<string, unknown> }
  }

  /**
   * Read the browser's snapshot.
   *
   * The Host answers with a `PageSnapshot` plus the shortcut roster; there is no
   * `phase`, no history reachability and no tab list here, so this client
   * derives the phase and leaves the tab list to {@link tabs}.
   * @returns the derived state.
   */
  async state(): Promise<SideBrowserResult<HostBrowserState>> {
    const result = await this.call<Record<string, unknown>>('/state')
    if (!result.ok) return result
    const raw = result.value
    const attached = SideBrowserApi.bool(raw.attached)
    const loading = SideBrowserApi.bool(raw.loading)
    const shortcuts = Array.isArray(raw.shortcuts)
      ? raw.shortcuts.filter((entry): entry is string => typeof entry === 'string')
      : []
    return {
      ok: true,
      value: {
        // The three-way derivation, made once so every surface agrees.
        phase: attached ? (loading ? 'starting' : 'ready') : 'unavailable',
        attached,
        loading,
        title: SideBrowserApi.str(raw.title),
        url: SideBrowserApi.str(raw.url),
        tab: SideBrowserApi.tab(raw.tab),
        shortcuts,
        restarting: raw.restarting === true,
        windowVisible: typeof (raw.window as { visible?: unknown } | undefined)?.visible === 'boolean'
          ? (raw.window as { visible: boolean }).visible
          : undefined,
        windowOwned: typeof (raw.window as { owned?: unknown } | undefined)?.owned === 'boolean'
          ? (raw.window as { owned: boolean }).owned
          : undefined,
      },
    }
  }

  /**
   * Navigate the command target.
   * @param url - an absolute URL, or a shortcut name the Host recognises.
   * @param tabId - the tab to navigate; the selected one by default.
   */
  async navigate(url: string, tabId?: string): Promise<SideBrowserResult<null>> {
    return this.post('/navigate', tabId === undefined ? { url } : { url, tabId })
  }

  /** Show or hide the real Chrome window for manual sign-in or verification. */
  async setWindowVisible(show: boolean): Promise<SideBrowserResult<null>> {
    return this.post('/window', { show })
  }

  /** Go back one entry in a tab's history. */
  async back(tabId?: string): Promise<SideBrowserResult<null>> {
    return this.post('/back', tabId === undefined ? {} : { tabId })
  }

  /** Go forward one entry in a tab's history. */
  async forward(tabId?: string): Promise<SideBrowserResult<null>> {
    return this.post('/forward', tabId === undefined ? {} : { tabId })
  }

  /**
   * Reload a tab.
   * @param tabId - the tab to reload.
   * @param ignoreCache - bypass the HTTP cache, which is what makes a reload
   *   button actually reload after a CDN-served page.
   */
  async reload(tabId?: string, ignoreCache = false): Promise<SideBrowserResult<null>> {
    return this.post('/reload', tabId === undefined ? { ignoreCache } : { tabId, ignoreCache })
  }

  /**
   * List the tabs.
   *
   * `/state` deliberately carries no tab list, so this is the tab strip's one
   * source. Each tab's command-target flag is named `selected` on the wire.
   */
  async tabs(): Promise<SideBrowserResult<{ tabs: readonly BrowserTab[] }>> {
    const result = await this.call<Record<string, unknown>>('/tabs')
    if (!result.ok) return result
    const list = Array.isArray(result.value.tabs) ? result.value.tabs : []
    return {
      ok: true,
      value: {
        tabs: list
          .map(entry => SideBrowserApi.tab(entry))
          .filter((tab): tab is BrowserTab => tab !== undefined),
      },
    }
  }

  /**
   * Open a new tab, and make it the command target.
   *
   * `name` and `shared` are optional and only sent when given, so a caller that
   * wants a plain tab keeps sending the one field the route always took — and a
   * Host that predates the two extras is not handed keys it would reject.
   * @param url - the address, or a shortcut name the Host resolves.
   * @param options - an explicit handle, and whether other sessions may see it.
   * @returns the tab the Host opened.
   */
  async openTab(
    url: string,
    options: { name?: string; shared?: boolean } = {},
  ): Promise<SideBrowserResult<{ tab: BrowserTab | undefined }>> {
    const result = await this.post<Record<string, unknown>>('/tabs/open', {
      url,
      ...(options.name === undefined ? {} : { name: options.name }),
      ...(options.shared === undefined ? {} : { shared: options.shared }),
    })
    if (!result.ok) return result
    return { ok: true, value: { tab: SideBrowserApi.tab(result.value.tab) } }
  }

  /** Close one tab. The Host decides what happens to the command target. */
  async closeTab(tabId: string): Promise<SideBrowserResult<null>> {
    return this.post('/tabs/close', { tabId })
  }

  /** Make one tab the command target. */
  async selectTab(tabId: string): Promise<SideBrowserResult<null>> {
    return this.post('/tabs/select', { tabId })
  }

  /**
   * Give one tab a new handle.
   *
   * The name is the tab's identity in every tool call and in the strip, so the
   * Host answers with the updated record rather than a bare `ok`: a caller that
   * renames then renders has no second read to race.
   * @param tabId - the tab to rename.
   * @param name - the new handle, as the user typed it.
   * @returns the tab as the Host now holds it.
   */
  async renameTab(tabId: string, name: string): Promise<SideBrowserResult<{ tab: BrowserTab | undefined }>> {
    const result = await this.post<Record<string, unknown>>('/tabs/rename', { tabId, name })
    if (!result.ok) return result
    return { ok: true, value: { tab: SideBrowserApi.tab(result.value.tab) } }
  }

  /**
   * Share one tab with other sessions, or take it back.
   *
   * Same shape as {@link renameTab}, and for the same reason: the answer is the
   * tab's new record, so the strip can show the new state without a re-read.
   * @param tabId - the tab to change.
   * @param shared - whether sessions other than the owner may see and drive it.
   * @returns the tab as the Host now holds it.
   */
  async setTabShared(tabId: string, shared: boolean): Promise<SideBrowserResult<{ tab: BrowserTab | undefined }>> {
    const result = await this.post<Record<string, unknown>>('/tabs/share', { tabId, shared })
    if (!result.ok) return result
    return { ok: true, value: { tab: SideBrowserApi.tab(result.value.tab) } }
  }

  /**
   * Capture the command target now.
   *
   * This is the explicit capture; the *live view* polls `GET /frame` instead,
   * which is change detected and therefore affordable at 1–2 Hz. An explicit
   * capture is what the reload and refresh affordances want, because it must
   * show the page as it is now rather than as it was on the last poll.
   * @param options - which tab, the whole scroll height, and a scale factor.
   * @returns the frame.
   */
  async screenshot(options: { tabId?: string; fullPage?: boolean; scale?: number } = {}): Promise<SideBrowserResult<HostBrowserFrame>> {
    const result = await this.post<Record<string, unknown>>('/screenshot', {
      ...(options.tabId === undefined ? {} : { tabId: options.tabId }),
      ...(options.fullPage === true ? { fullPage: true } : {}),
      ...(options.scale === undefined ? {} : { scale: options.scale }),
    })
    if (!result.ok) return result
    const frame = SideBrowserApi.frame(result.value.frame)
    if (frame === undefined) return { ok: false, error: 'The host returned an empty frame' }
    return { ok: true, value: frame }
  }

  /**
   * Poll for the live view.
   *
   * The Host captures on demand and compares the encoded bytes: an unchanged
   * page answers `changed: false` with **no payload**, which is what makes a
   * frequent poll cheap. A caller must therefore paint only on
   * `changed: true` and keep the last frame otherwise — repainting on every
   * poll would decode the same PNG twice a second for nothing.
   *
   * `have` is the frame id this client already holds. Without it, a client that
   * mounts after the Host has already captured a frame polls once, is told
   * "unchanged" about a frame it has never seen, and its panel stays blank for
   * as long as the page does not change.
   *
   * @param have - the newest frame id this client already holds.
   * @returns either a new frame, or proof the view is unchanged.
   */
  async frame(have = 0): Promise<SideBrowserResult<
    { changed: true; frame: HostBrowserFrame } | { changed: false; frameId: number; capturedAt: string }
  >> {
    const result = await this.call<Record<string, unknown>>(`/frame${have > 0 ? `?have=${have}` : ''}`)
    if (!result.ok) return result
    const raw = result.value
    if (SideBrowserApi.bool(raw.changed)) {
      const frame = SideBrowserApi.frame(raw.frame)
      if (frame === undefined) return { ok: false, error: 'The host reported a changed frame but sent no image' }
      return { ok: true, value: { changed: true, frame } }
    }
    return {
      ok: true,
      value: {
        changed: false,
        frameId: typeof raw.frameId === 'number' ? raw.frameId : 0,
        capturedAt: SideBrowserApi.str(raw.capturedAt),
      },
    }
  }

  /** Read one frame record from the wire, or undefined when it is unusable. */
  private static frame(value: unknown): HostBrowserFrame | undefined {
    if (typeof value !== 'object' || value === null) return undefined
    const raw = value as Record<string, unknown>
    const data = SideBrowserApi.str(raw.data)
    if (data === '') return undefined
    return {
      id: typeof raw.id === 'number' ? raw.id : 0,
      data,
      title: SideBrowserApi.str(raw.title),
      url: SideBrowserApi.str(raw.url),
      capturedAt: SideBrowserApi.str(raw.capturedAt),
    }
  }

  /**
   * Read a page's visible text.
   *
   * This is the route the agent itself uses, which is why the panel offers it:
   * a screenshot at sidebar width is unreadable for a dense page, so the text
   * view is what makes a documentation or search page usable from here — and
   * what the user reads and the model reads are then the same content.
   *
   * The route is a POST with no selector parameter: it reads the whole page.
   * @param options - which tab, the character cap, and whether to ask for the
   *   structure inventory.
   */
  async text(options: { tabId?: string; maxChars?: number; includeInventory?: boolean; fromEnd?: boolean } = {}): Promise<SideBrowserResult<HostPageText>> {
    const result = await this.post<Record<string, unknown>>('/text', {
      ...(options.tabId === undefined ? {} : { tabId: options.tabId }),
      ...(options.maxChars === undefined ? {} : { maxChars: options.maxChars }),
      ...(options.includeInventory === true ? { includeInventory: true } : {}),
      ...(options.fromEnd === true ? { fromEnd: true } : {}),
    })
    if (!result.ok) return result
    const raw = result.value
    return {
      ok: true,
      value: {
        title: SideBrowserApi.str(raw.title),
        url: SideBrowserApi.str(raw.url),
        text: SideBrowserApi.str(raw.text),
        truncated: SideBrowserApi.bool(raw.truncated),
        inventory: SideBrowserApi.inventory(raw.inventory),
      },
    }
  }

  /** Narrow the optional structure inventory, or undefined when absent. */
  private static inventory(value: unknown): HostPageInventory | undefined {
    if (typeof value !== 'object' || value === null) return undefined
    const raw = value as Record<string, unknown>
    return {
      headings: Array.isArray(raw.headings) ? raw.headings.filter((h): h is string => typeof h === 'string') : [],
      links: Array.isArray(raw.links)
        ? raw.links.flatMap(entry => {
          if (typeof entry !== 'object' || entry === null) return []
          const link = entry as Record<string, unknown>
          return [{ text: SideBrowserApi.str(link.text), href: SideBrowserApi.str(link.href) }]
        })
        : [],
      fields: Array.isArray(raw.fields)
        ? raw.fields.flatMap(entry => {
          if (typeof entry !== 'object' || entry === null) return []
          const field = entry as Record<string, unknown>
          return [{
            selector: SideBrowserApi.str(field.selector),
            tag: SideBrowserApi.str(field.tag),
            ...(typeof field.type === 'string' ? { type: field.type } : {}),
            ...(typeof field.placeholder === 'string' ? { placeholder: field.placeholder } : {}),
          }]
        })
        : [],
    }
  }

  /**
   * Click an element or a point in the command target.
   *
   * Coordinates are CSS pixels in the page's viewport, the same space the
   * screenshot is captured in, so a click can be aimed at something the user
   * can actually see in the panel.
   * @param target - an element selector, or explicit coordinates.
   * @param tabId - the tab to act on.
   */
  async click(
    target: { selector: string } | { x: number; y: number },
    tabId?: string,
  ): Promise<SideBrowserResult<null>> {
    return this.post('/click', { ...target, ...(tabId === undefined ? {} : { tabId }) })
  }

  /**
   * Type into the page.
   *
   * With a selector the Host focuses that element first; without one it types
   * into whatever is focused. There is no `replace` flag: the driver clears the
   * field itself when a selector is given, which is what makes typing into a
   * React-controlled composer actually register.
   * @param text - the text to enter.
   * @param selector - optional element to focus first.
   * @param tabId - the tab to act on.
   */
  async type(text: string, selector?: string, tabId?: string): Promise<SideBrowserResult<null>> {
    return this.post('/type', {
      text,
      ...(selector === undefined ? {} : { selector }),
      ...(tabId === undefined ? {} : { tabId }),
    })
  }

  /**
   * Send one key to the page.
   * @param key - a key name such as `Enter` or `Escape`.
   * @param tabId - the tab to act on.
   */
  async key(key: string, tabId?: string): Promise<SideBrowserResult<null>> {
    return this.post('/key', { key, ...(tabId === undefined ? {} : { tabId }) })
  }

  /**
   * Scroll the page.
   * @param deltaY - vertical scroll amount in CSS pixels.
   * @param tabId - the tab to act on.
   */
  async scroll(deltaY: number, tabId?: string): Promise<SideBrowserResult<null>> {
    return this.post('/scroll', { deltaY, ...(tabId === undefined ? {} : { tabId }) })
  }
}

/** The shared route client; surfaces take one in rather than each building their own. */
export const sideBrowserApi = new SideBrowserApi()