/**
 * What the page did wrong while the agent was not looking.
 *
 * ## The problem this solves
 *
 * Every tool answer used to describe the page's `title` and `url` and nothing
 * else, so a click that triggered `POST /upload` -> `500 {"code":244001}` looked
 * exactly like a click that did nothing at all. A model in that position has two
 * moves: retry, or take a screenshot and squint at the pixels. Neither reads the
 * status code, and the wrong conclusion ("the headless browser is being
 * blocked") is a conclusion the page had already disproved in a response body
 * the agent never saw.
 *
 * So the driver listens to what Chrome reports about a page and hands the
 * interesting part back with the next tool answer:
 *
 * - a request that finished with `status >= 400`, with its body when it can be
 *   read (a JSON error body is the single most useful thing here),
 * - a request that never finished at all — CORS, an extension, a dropped
 *   connection — which has no status code and is therefore invisible to the
 *   rule above,
 * - `console.error` / `console.warn` and uncaught exceptions, which is where
 *   single-page apps put the reason the button did nothing,
 * - a JavaScript dialog, which is not a message but a HANG: see {@link PageIssueLog.enable}.
 *
 * ## Why one log per CDP session
 *
 * The key is the flat-mode `sessionId`, not the driver's `tab-N` handle. A
 * session is what CDP actually scopes events to, and the driver's tab row can be
 * dropped and re-adopted with a new session while the number stays the same.
 * Keying on the tab id would attribute one page's failures to another.
 *
 * @module dsh-sidebrowser/browser/page-issues
 */

import type { CdpClient, CdpEvent } from './cdp-client.ts'

/** One request the page made that did not succeed. */
export interface PageIssueRequest {
  /** HTTP method, upper case. */
  method: string
  /** Absolute URL. */
  url: string
  /**
   * Status code, when the request got far enough to have one.
   *
   * Absent for a request that failed before a response existed — a CORS
   * rejection, a blocked resource, a closed connection. That absence is the
   * information, so it is not defaulted to 0.
   */
  status?: number
  /** Why the request failed when Chrome said so in words. */
  errorText?: string
  /** Chrome's blocked reason (`cors`, `inspector`, `other`), when it gave one. */
  blockedReason?: string
  /** Milliseconds from request start to settle, when both ends were observed. */
  durationMs?: number
  /** Body text of a failed response, truncated; absent when it could not be read. */
  body?: string
  /** True when {@link body} was cut short, so a model knows there is more. */
  bodyTruncated?: boolean
}

/** One console message the page produced at error or warning level. */
export interface PageIssueConsole {
  /** Which of the two levels. */
  level: 'error' | 'warning'
  /** The joined argument text, truncated. */
  text: string
  /** Source URL, when Chrome reported one. */
  url?: string
}

/** One JavaScript dialog the page opened. */
export interface PageIssueDialog {
  /** `alert`, `confirm`, `prompt` or `beforeunload`. */
  type: string
  /** The text the page asked about. */
  message: string
  /**
   * Whether this log accepted it on the page's behalf.
   *
   * Always true for a dialog recorded here, and stated rather than implied: an
   * agent that caused a `confirm` should know the question was answered "yes"
   * without a person seeing it.
   */
  autoAccepted: boolean
}

/** Everything the page did wrong since the last answer. */
export interface PageIssues {
  /** Failed requests, oldest first. */
  requests?: PageIssueRequest[]
  /** Error and warning console output, oldest first. */
  console?: PageIssueConsole[]
  /** Dialogs that were opened and dismissed, oldest first. */
  dialogs?: PageIssueDialog[]
}

/** Per-session retention limits. Oldest entries are dropped first. */
export const ISSUE_LIMITS = {
  /** Failed requests kept per session. */
  requests: 12,
  /** Console lines kept per session. */
  console: 6,
  /** Dialogs kept per session. */
  dialogs: 3,
  /** Request ids tracked before a response arrives. */
  pending: 32,
  /** Bodies fetched per drain: the first few failures explain the rest. */
  bodies: 3,
  /** Bytes of a response body that survive truncation. */
  bodyChars: 2048,
  /** Characters of one console line that survive truncation. */
  consoleChars: 300,
  /**
   * How long a drain waits for response bodies still on the wire.
   *
   * A body read is a round trip to the renderer, and the answer it belongs to may
   * be built before it returns — measured on a real 412, where one run of three
   * delivered the status without the body and therefore without the business
   * error code that explains it. Waiting is what makes the body part of the
   * answer rather than a future maybe; the budget is what stops a page that
   * never answers from turning a click into a hang.
   */
  bodyWaitMs: 250,
} as const

/** What is remembered about a request between `requestWillBeSent` and its end. */
interface PendingRequest {
  method: string
  url: string
  at: number
}

/** One session's accumulated issues plus its in-flight bookkeeping. */
interface SessionLog {
  requests: PageIssueRequest[]
  console: PageIssueConsole[]
  dialogs: PageIssueDialog[]
  pending: Map<string, PendingRequest>
  /** Bodies already fetched since the last drain. */
  bodiesFetched: number
  /**
   * Body reads in flight, so a drain can wait for them.
   *
   * Without this the log has a race with its own answer: `responseReceived`
   * starts the body fetch, the tool call finishes building its envelope in the
   * meantime, and an answer that should have carried `{"code":244001}` arrives
   * with a status code and nothing to explain it.
   */
  bodyReads: Set<Promise<void>>
  /**
   * Whether this page's dialogs are answered automatically.
   *
   * Per session rather than per log: the flag comes from the driver options and
   * a relaunch can change it, while pages from the previous browser are gone.
   */
  autoDismiss: boolean
}

/** Cut a string to a character budget, reporting whether anything was lost. */
function truncate(text: string, limit: number): { text: string, truncated: boolean } {
  if (text.length <= limit) return { text, truncated: false }
  return { text: text.slice(0, limit), truncated: true }
}

/** Read a string field out of a CDP params bag without asserting its shape. */
function str(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

/** Read a number field out of a CDP params bag. */
function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/**
 * Turn one `Runtime.RemoteObject` into readable text.
 *
 * CDP gives a primitive in `value` and everything else in `description` — an
 * `Error` puts `"Error: boom\n    at ..."` there, an object puts its preview. The
 * stack is deliberately cut at the first line: an agent needs the message, and
 * four frames of a minified bundle is a hundred tokens of noise.
 * @param remote - the remote object from a console call or exception.
 * @returns the text to keep.
 */
function remoteText(remote: unknown): string {
  if (typeof remote !== 'object' || remote === null) return String(remote)
  const record = remote as { value?: unknown, description?: unknown, unserializableValue?: unknown }
  const description = str(record.description)
  if (description !== undefined) return description.split('\n')[0] ?? description
  if (record.value !== undefined) {
    try {
      return typeof record.value === 'string' ? record.value : JSON.stringify(record.value)
    } catch {
      return String(record.value)
    }
  }
  return str(record.unserializableValue) ?? Object.prototype.toString.call(remote)
}

/**
 * The failures attributed to every live page, drained on the way out.
 *
 * One instance lives on the {@link BrowserDriver}. It subscribes to the
 * client's event stream rather than polling, because every fact it keeps is
 * announced by Chrome exactly once and a poll would either miss it or pay for it
 * repeatedly.
 */
export class PageIssueLog {
  /** Logs keyed by flat-mode CDP session id. */
  private readonly sessions = new Map<string, SessionLog>()

  /** Event disposers for the client currently subscribed to, if any. */
  private disposers: (() => void)[] = []

  /** The client the subscriptions belong to; a new one replaces them. */
  private client: CdpClient | undefined

  /**
   * Start collecting issues for one page.
   *
   * ## The dialog subscription is a repair, not a feature
   *
   * A `Page.javascriptDialogOpening` event means the renderer is blocked inside
   * `alert()`/`confirm()`: `Runtime.evaluate` does not return, so every later
   * command on that tab times out and the driver mistakes the silence for a dead
   * session. It was observed as a wedged upload page that could only be killed
   * through `/json/close`. Accepting the dialog immediately is what keeps the
   * page usable; recording it is what tells the agent that a question it did not
   * see was answered "yes".
   *
   * `Network.enable` is the other half: without it Chrome reports nothing about
   * requests, so the whole status-code path is dead. It is issued with
   * `maxTotalBufferSize` left alone on purpose — the log keeps its own bounded
   * copy and does not need Chrome to retain a history.
   *
   * @param client - the attached CDP client.
   * @param sessionId - the page's flat-mode session id.
   * @param options - whether dialogs may be dismissed without a person.
   */
  enable(client: CdpClient, sessionId: string, options: { autoDismissDialogs?: boolean } = {}): void {
    this.sessions.set(sessionId, {
      requests: [],
      console: [],
      dialogs: [],
      pending: new Map(),
      bodiesFetched: 0,
      bodyReads: new Set(),
      autoDismiss: options.autoDismissDialogs !== false,
    })
    if (this.client !== client) {
      this.unsubscribe()
      this.client = client
      this.subscribe(client)
    }
    // Domain enables are per session, so this runs for every page even when the
    // subscriptions above are already in place.
    void client.send('Network.enable', {}, sessionId).catch(() => undefined)
  }

  /**
   * Subscribe to every event the log reads, replacing any earlier subscription.
   * @param client - the client to listen on.
   */
  private subscribe(client: CdpClient): void {
    this.disposers = [
      client.on('Network.requestWillBeSent', event => { this.onRequest(event) }),
      client.on('Network.responseReceived', event => { this.onResponse(client, event) }),
      client.on('Network.loadingFailed', event => { this.onFailed(event) }),
      client.on('Runtime.consoleAPICalled', event => { this.onConsole(event) }),
      client.on('Runtime.exceptionThrown', event => { this.onException(event) }),
      client.on('Page.javascriptDialogOpening', event => { this.onDialog(client, event) }),
    ]
  }

  /** Drop every subscription; safe to call when there is none. */
  private unsubscribe(): void {
    for (const dispose of this.disposers.splice(0)) dispose()
    this.client = undefined
  }

  /**
   * The log for one session, created on demand.
   *
   * On-demand because events can arrive for a session this log never saw
   * enabled — a page that navigated while a subscription was being installed.
   * Dropping those would lose the first failure of exactly the run the agent is
   * watching.
   * @param sessionId - the flat-mode session id.
   * @returns the mutable log.
   */
  private for(sessionId: string | undefined): SessionLog | undefined {
    if (sessionId === undefined) return undefined
    const existing = this.sessions.get(sessionId)
    if (existing !== undefined) return existing
    // Auto-dismiss ON for a session nobody enabled explicitly: the cost of a
    // wedged renderer is every later call timing out, which is strictly worse
    // than answering a confirm the agent did not read.
    const created: SessionLog = { requests: [], console: [], dialogs: [], pending: new Map(), bodiesFetched: 0, bodyReads: new Set(), autoDismiss: true }
    this.sessions.set(sessionId, created)
    return created
  }

  /** Remember a request that just started, bounded. */
  private onRequest(event: CdpEvent): void {
    const log = this.for(event.sessionId)
    if (log === undefined) return
    const params = event.params as { requestId?: unknown, request?: { method?: unknown, url?: unknown } }
    const requestId = str(params.requestId)
    const url = str(params.request?.url)
    if (requestId === undefined || url === undefined) return
    log.pending.set(requestId, { method: str(params.request?.method) ?? 'GET', url, at: Date.now() })
    // A page can fire hundreds of requests; only the most recent ids can still
    // produce a response the agent has not seen.
    while (log.pending.size > ISSUE_LIMITS.pending) {
      const oldest = log.pending.keys().next()
      if (oldest.done === true) break
      log.pending.delete(oldest.value)
    }
  }

  /** Record a response only when it is a failure, then try to read its body. */
  private onResponse(client: CdpClient, event: CdpEvent): void {
    const log = this.for(event.sessionId)
    const sessionId = event.sessionId
    if (log === undefined || sessionId === undefined) return
    const params = event.params as { requestId?: unknown, response?: { status?: unknown, url?: unknown, mimeType?: unknown } }
    const requestId = str(params.requestId)
    const status = num(params.response?.status)
    if (requestId === undefined || status === undefined || status < 400) return
    const pending = log.pending.get(requestId)
    log.pending.delete(requestId)
    const url = str(params.response?.url) ?? pending?.url
    if (url === undefined) return
    const issue: PageIssueRequest = {
      method: pending?.method ?? 'GET',
      url,
      status,
      ...(pending === undefined ? {} : { durationMs: Date.now() - pending.at }),
    }
    log.requests.push(issue)
    this.trim(log)
    // Bodies are fetched for the first few failures only: once three distinct
    // errors are visible, a fourth adds tokens rather than information, and each
    // fetch is a round trip that the tool call would otherwise not wait for.
    if (log.bodiesFetched >= ISSUE_LIMITS.bodies) return
    log.bodiesFetched += 1
    const read = client.send('Network.getResponseBody', { requestId }, sessionId)
      .then((result) => {
        const body = str((result as { body?: unknown } | undefined)?.body)
        if (body === undefined) return
        const cut = truncate(body, ISSUE_LIMITS.bodyChars)
        issue.body = cut.text
        if (cut.truncated) issue.bodyTruncated = true
      })
      .catch(() => {
        // The response body lives in the renderer and is discarded once the page
        // has consumed it, so a late read fails routinely. The status code — the
        // part that identified the failure — is already recorded.
      })
    // Tracked so a drain that happens while this is still on the wire can wait
    // for it instead of shipping the status code alone.
    log.bodyReads.add(read)
    void read.then(() => log.bodyReads.delete(read))
  }

  /** Record a request that died without a response, which has no status code. */
  private onFailed(event: CdpEvent): void {
    const log = this.for(event.sessionId)
    if (log === undefined) return
    const params = event.params as { requestId?: unknown, errorText?: unknown, blockedReason?: unknown, canceled?: unknown }
    const requestId = str(params.requestId)
    if (requestId === undefined) return
    const pending = log.pending.get(requestId)
    log.pending.delete(requestId)
    // A cancel is the page's own doing — an aborted search, a superseded
    // navigation — and reporting it as a failure would teach the agent to chase
    // its own tail.
    if (params.canceled === true) return
    const url = pending?.url
    if (url === undefined) return
    const errorText = str(params.errorText)
    const blockedReason = str(params.blockedReason)
    log.requests.push({
      method: pending?.method ?? 'GET',
      url,
      ...(errorText === undefined ? {} : { errorText }),
      ...(blockedReason === undefined ? {} : { blockedReason }),
      ...(pending === undefined ? {} : { durationMs: Date.now() - pending.at }),
    })
    this.trim(log)
  }

  /** Keep console output at the two levels that mean something went wrong. */
  private onConsole(event: CdpEvent): void {
    const log = this.for(event.sessionId)
    if (log === undefined) return
    const params = event.params as { type?: unknown, args?: unknown, stackTrace?: { callFrames?: { url?: unknown }[] } }
    const type = str(params.type)
    if (type !== 'error' && type !== 'warning') return
    const args = Array.isArray(params.args) ? params.args : []
    const joined = args.map(remoteText).join(' ')
    if (joined === '') return
    const cut = truncate(joined, ISSUE_LIMITS.consoleChars)
    const sourceUrl = str(params.stackTrace?.callFrames?.[0]?.url)
    log.console.push({
      level: type,
      text: cut.text,
      ...(sourceUrl === undefined ? {} : { url: sourceUrl }),
    })
    this.trim(log)
  }

  /** Record an uncaught exception, which is a console error the page did not catch. */
  private onException(event: CdpEvent): void {
    const log = this.for(event.sessionId)
    if (log === undefined) return
    const params = event.params as { exceptionDetails?: { text?: unknown, url?: unknown, exception?: unknown } }
    const detail = str(params.exceptionDetails?.text) ?? remoteText(params.exceptionDetails?.exception)
    if (detail === '') return
    const cut = truncate(detail, ISSUE_LIMITS.consoleChars)
    const sourceUrl = str(params.exceptionDetails?.url)
    log.console.push({
      level: 'error',
      text: cut.text,
      ...(sourceUrl === undefined ? {} : { url: sourceUrl }),
    })
    this.trim(log)
  }

  /**
   * Record a dialog and accept it, so the renderer survives.
   *
   * Accepting is the only choice that keeps the page usable. A `beforeunload`
   * dialog is the case where "yes" is what the agent wanted anyway: it navigated
   * on purpose.
   * @param client - the client to answer on.
   * @param event - the `Page.javascriptDialogOpening` envelope.
   */
  private onDialog(client: CdpClient, event: CdpEvent): void {
    const log = this.for(event.sessionId)
    const sessionId = event.sessionId
    if (log === undefined || sessionId === undefined) return
    const params = event.params as { type?: unknown, message?: unknown }
    log.dialogs.push({
      type: str(params.type) ?? 'alert',
      message: truncate(str(params.message) ?? '', 300).text,
      autoAccepted: log.autoDismiss,
    })
    this.trim(log)
    if (!log.autoDismiss) return
    void client.send('Page.handleJavaScriptDialog', { accept: true }, sessionId).catch(() => undefined)
  }

  /** Enforce the retention limits, oldest out. */
  private trim(log: SessionLog): void {
    if (log.requests.length > ISSUE_LIMITS.requests) log.requests.splice(0, log.requests.length - ISSUE_LIMITS.requests)
    if (log.console.length > ISSUE_LIMITS.console) log.console.splice(0, log.console.length - ISSUE_LIMITS.console)
    if (log.dialogs.length > ISSUE_LIMITS.dialogs) log.dialogs.splice(0, log.dialogs.length - ISSUE_LIMITS.dialogs)
  }

  /**
   * Hand back everything recorded for a page and clear it.
   *
   * Drain rather than read: an agent that retries a click must not be told about
   * the failure from the attempt before it, and a log that never clears would
   * grow a story the agent re-reads on every call.
   * @param sessionId - the flat-mode session id of the page.
   * @returns the issues, or undefined when the page behaved.
   */
  drain(sessionId: string): PageIssues | undefined {
    const log = this.sessions.get(sessionId)
    if (log === undefined) return undefined
    log.bodiesFetched = 0
    const requests = log.requests.splice(0)
    const consoleLines = log.console.splice(0)
    const dialogs = log.dialogs.splice(0)
    // `pending` is deliberately NOT cleared: it holds requests that are still in
    // flight, and a drain does not cancel them. Clearing it would make the next
    // response lose the method and start time of a request the agent is about to
    // ask about — and it is bounded at {@link ISSUE_LIMITS.pending} regardless.
    if (requests.length === 0 && consoleLines.length === 0 && dialogs.length === 0) {
      // A page that keeps its session but no longer has anything to say is the
      // common case, and keeping an empty record for it would leak one entry per
      // tab that ever misbehaved once. A page with requests still in flight is
      // not that case: dropping its record would lose the method and start time
      // of requests whose responses have not arrived yet.
      if (log.pending.size === 0) this.sessions.delete(sessionId)
      return undefined
    }
    const issues: PageIssues = {}
    if (requests.length > 0) issues.requests = requests
    if (consoleLines.length > 0) issues.console = consoleLines
    if (dialogs.length > 0) issues.dialogs = dialogs
    return issues
  }

  /**
   * Drain a page, giving response bodies still on the wire a moment to arrive.
   *
   * ## Why the drain has to wait
   *
   * `responseReceived` is what asks for a body, and the body is what carries a
   * business error code. The tool builds its envelope from a different promise,
   * so without this the two race: measured on a real 412, one run in three
   * delivered `status: 412` with no body, which is the *less* useful half of the
   * evidence the log exists to provide. The wait is bounded, because a page that
   * never answers must not turn a click into a hang.
   *
   * A read that is already done is not waited for twice: the set only holds
   * promise handles that have not settled.
   * @param sessionId - the flat-mode session id of the page.
   * @returns the issues, or undefined when the page behaved.
   */
  async drainSettled(sessionId: string): Promise<PageIssues | undefined> {
    const log = this.sessions.get(sessionId)
    if (log === undefined) return undefined
    if (log.bodyReads.size > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined
      const budget = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ISSUE_LIMITS.bodyWaitMs)
      })
      try {
        await Promise.race([Promise.allSettled([...log.bodyReads]).then(() => undefined), budget])
      } finally {
        if (timer !== undefined) clearTimeout(timer)
      }
    }
    return this.drain(sessionId)
  }

  /**
   * Forget one page completely.
   *
   * Called when the driver drops a tab: its session is gone, so nothing will
   * ever drain these entries and they would sit in memory for the life of the
   * Host.
   * @param sessionId - the flat-mode session id of the page that went away.
   */
  forget(sessionId: string): void {
    this.sessions.delete(sessionId)
  }

  /** Drop every page and every subscription. */
  dispose(): void {
    this.unsubscribe()
    this.sessions.clear()
  }
}
