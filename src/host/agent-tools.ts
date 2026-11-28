/**
 * Agent tools for the sidebar browser: the DSH-native counterpart of the panel.
 *
 * Every tool drives the same {@link BrowserDriver} the sidebar drives, so a page
 * the user opened by hand is a page the agent can read, and a page the agent
 * opened appears in the user's sidebar. That shared state is the whole point of
 * the feature: the user keeps looking at DeepSeek web in a real Chrome window,
 * and the agent operates exactly that window.
 *
 * ## Three rules this layer enforces, none of which the driver can
 *
 * The driver knows tabs; it does not know who is asking. Every call that could
 * destroy another conversation's work is therefore resolved here first:
 *
 * 1. **A tab has an owner.** `browser_open` stamps the calling conversation onto
 *    the tab it creates, so "mine" is a fact rather than a guess.
 * 2. **Reading and pointing are shared, navigating and closing are not.** Two
 *    agents looking at the same page is collaboration; one of them navigating it
 *    out from under the other is a lost workspace. {@link refusalFor} holds the
 *    whole matrix in one table instead of scattering `if`s through the branches.
 * 3. **A tab has a name.** `tab-3` is an address; `deepseek` is something a model
 *    can reason about, and every `tabId` parameter accepts either.
 *
 * Domain refusals come back as `ok: false` values the model can read and react
 * to, rather than as thrown tool errors: "this page needs a login" is something
 * the model should report to the user, not an internal fault to retry.
 *
 * Deliberately absent: a raw `eval` tool. Exposing arbitrary JavaScript
 * execution inside the user's logged-in browser would let any page-rendered
 * content become an injection vector. The tools below cover navigation, reading,
 * clicking, typing, keys, scrolling and tabs — everything a browsing assistant
 * legitimately needs, and nothing that is a code-execution primitive.
 *
 * @module dsh-sidebrowser/host/agent-tools
 */

import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { defineTool, type ToolDefinition, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import { BrowserError, type BrowserDriver, type BrowserTabInfo, type PageSnapshot } from '../browser/driver.ts'
import { actorOf, refusalFor, visibleTo, type TabPermission } from './tab-policy.ts'
import { checkUploadPath, parseUploadRoots } from './upload-guard.ts'

/** Unconstrained JSON value the tools return (their output schema is the JSON node). */
type Json = null | boolean | number | string | Json[] | { [key: string]: Json }

/** Registered tool names, in registration order. */
export const SIDEBROWSER_TOOL_NAMES = [
  'browser_open',
  'browser_read',
  'browser_act',
  'browser_tabs',
  'browser_screenshot',
  'browser_window',
] as const

/**
 * How many times the agent has driven the browser since the Host started.
 *
 * Monotonic and in memory, which is the whole design: the sidebar polls this
 * once every couple of seconds to decide whether to reveal itself, and a
 * monotonic integer answers "did anything happen since I last looked?" without
 * the panel ever having to ask the browser. The panel is collapsed in exactly
 * the case where it cannot know this for itself — when the agent drives the page
 * while the user is looking at the conversation.
 */
let browserActivitySeq = 0

/**
 * The conversation the newest browser activity belongs to, when it can be named.
 *
 * ## Why the counter alone was not enough
 *
 * Every panel in the app polls the same monotonic counter, and every panel that
 * sees it advance reveals its own column. That is right while there is one
 * conversation on screen and wrong the moment there are two: a `browser_open`
 * issued from conversation A revealed the side browser in conversation B as well,
 * dragging B's column open under a user who was typing in it. The activity is a
 * fact about ONE conversation, so a panel that can tell which one it is must be
 * able to ask.
 *
 * ## What it is
 *
 * The session id of the agent that made the call, read from the tool execution
 * context (`exec.agent.sessionId`), which the agent loop sets for every call. It
 * is a plain string on the wire because the client half must not depend on the
 * session package's types.
 *
 * `undefined` when the call cannot be attributed — a Host with no agent on the
 * execution, an older ACP bridge, a future caller that has no session. Absence is
 * deliberately NOT "belongs to nobody": it means "unknown", and an unknown
 * activity reveals every panel, because refusing to reveal would turn a
 * bookkeeping gap into a feature that silently does nothing.
 */
let browserActivitySession: string | undefined

/**
 * Note that the agent is about to drive the browser.
 *
 * Called on tool ENTRY rather than on success, because the panel reveals itself
 * the moment the agent starts working, and a `browser_open` that then fails is
 * still something that moved: the user needs to see the refusal, which is often
 * "install Chrome" or "log in".
 *
 * `reason` exists as a parameter even though only `'tool'` is a source today. It
 * is one word to add a second one later; changing this signature would touch
 * every call site and every test for no benefit until that day comes.
 * @param reason - what caused the activity; currently always `'tool'`.
 * @param sessionId - the conversation that caused it, when it can be named.
 */
export function noteBrowserActivity(reason: string, sessionId?: string): void {
  // Read for its documentation value: a lint that flags unused parameters is the
  // reason this assignment exists.
  void reason
  browserActivitySeq += 1
  browserActivitySession = sessionId
}

/**
 * Read the activity counter and the conversation it belongs to.
 *
 * Exported for the `/reveal` route, which is the only reader: it must be able to
 * answer in constant time without touching the driver, because it is polled every
 * couple of seconds even while nothing is happening.
 *
 * The session is reported beside the counter rather than instead of it, so a
 * caller that cannot name its own conversation keeps the old behaviour: it sees
 * the counter move and reveals. Only a caller that KNOWS it is a different
 * conversation from the one that acted can decide not to.
 * @returns the number of {@link noteBrowserActivity} calls so far, and who made the newest.
 */
export function readBrowserActivity(): { seq: number, sessionId?: string } {
  return browserActivitySession === undefined
    ? { seq: browserActivitySeq }
    : { seq: browserActivitySeq, sessionId: browserActivitySession }
}

/**
 * Count every call to the given tools as browser activity.
 *
 * Wrapping once here rather than bumping inside each `execute` is what keeps the
 * five tools free of bookkeeping: a sixth tool added later is counted the moment
 * it is registered, with no chance of being forgotten.
 * @param tools - the definitions to wrap.
 * @returns the same tools, counting on entry.
 */
function countActivity(tools: ToolDefinition[]): ToolDefinition[] {
  return tools.map(tool => ({
    ...tool,
    async execute(args: unknown, exec: ToolRunContext): Promise<unknown> {
      noteBrowserActivity('tool', actorOf(exec))
      return await tool.execute(args, exec)
    },
  }))
}

/** Model-facing JSON rendering shared by every tool. */
function renderJson(_args: unknown, value: unknown): ContentBlock[] {
  return [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }]
}

/** Mark an already JSON-safe projection as the tool's canonical value. */
function json(value: unknown): Json {
  return value as Json
}

/** A domain refusal the model is expected to read and act on. */
function refused(code: string, message: string): Json {
  return json({ ok: false, code, message })
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Translate a driver failure into a stable code the model can branch on.
 *
 * The two codes that matter to a model are `no-browser` (the user must install
 * Chrome or point the plugin at one) and `selector-not-found` (the model's
 * assumption about the page was wrong and it should re-read the page).
 * @param error - the thrown value.
 * @returns the tool's refusal envelope.
 */
function refusedFrom(error: unknown): Json {
  if (error instanceof BrowserError) {
    return refused(error.code, error.message)
  }
  return refused('browser-failed', messageOf(error))
}

/**
 * How a tab looks to the model, with its ownership flattened into one word.
 *
 * `owner` is a session id on the wire, which is useless to a model deciding what
 * it may touch and mildly identifying for no benefit, so it is translated here:
 * `you` means full control, `user` means the person's own tab (readable and
 * clickable, but theirs to close), `other` means another conversation and only
 * ever appears for a tab that conversation published.
 * @param tab - the tab as the driver knows it.
 * @param actor - the calling conversation, or undefined when unattributable.
 * @returns the model-facing projection.
 */
function tabView(tab: BrowserTabInfo, actor: string | undefined): Record<string, unknown> {
  const mine = actor !== undefined && tab.owner === actor
  const owner = mine ? 'you' : tab.owner === undefined || tab.owner === '' ? 'user' : 'other'
  return {
    id: tab.id,
    name: tab.name,
    owner,
    mine,
    // Only ever true for someone else's tab: a shared label on your own tab is
    // noise, and absence is the common case the model should not have to read past.
    ...(owner === 'other' && tab.shared === true ? { shared: true } : {}),
    title: tab.title,
    url: tab.url,
    selected: tab.selected,
  }
}

/**
 * Project a page snapshot for the model, without the protocol plumbing.
 *
 * `PageSnapshot` carries the raw `tab` record, whose `targetId` and
 * `sessionId` are CDP handles. Spreading it straight into a tool envelope
 * invites the model to pass them back as a `tabId`, which can never resolve —
 * and now that a tab has an owner, it would also hand another conversation's
 * session id to whoever can see a shared tab. Both are answered by projecting
 * the tab the same way the list does.
 * @param snapshot - what the driver saw on the page.
 * @param actor - the calling conversation.
 * @returns the model-facing projection.
 */
function pageView(snapshot: PageSnapshot, actor: string | undefined): Record<string, unknown> {
  return {
    attached: snapshot.attached,
    loading: snapshot.loading,
    title: snapshot.title,
    url: snapshot.url,
    ...(snapshot.tab === undefined ? {} : { tab: tabView(snapshot.tab, actor) }),
  }
}

/**
 * Attach "what the page did wrong" to an otherwise successful answer.
 *
 * ## Why this belongs on the answer, not in a tool of its own
 *
 * A model that clicked 上传 and saw nothing happen has no way to ask the right
 * question — it does not know a request failed, so it would not think to look.
 * Putting the evidence on the answer for the action that caused it is the only
 * placement that costs zero extra calls and needs no new vocabulary.
 *
 * The whole projection is one optional key that is ABSENT when the page behaved.
 * Absence rather than `pageIssues: {}` matters: an empty object still costs the
 * tokens of its own key in every answer, and the common case is a page with
 * nothing to report.
 *
 * Never throws. This is an annotation on a decision already made; failing the
 * call because the annotation could not be built would turn a working click into
 * a broken tool.
 * @param driver - the browser controller, which holds the collected issues.
 * @param tabId - the tab the answer describes, or undefined for the selected one.
 * @param payload - the answer as the action built it.
 * @returns the answer, with `pageIssues` when there is anything to say.
 */
async function withPageIssues(driver: BrowserDriver, tabId: string | undefined, payload: Record<string, unknown>): Promise<Json> {
  try {
    const issues = await driver.takePageIssues(tabId)
    return issues === undefined ? json(payload) : json({ ...payload, pageIssues: issues as unknown as Json })
  } catch {
    return json(payload)
  }
}

/**
 * Refuse a call that the ownership table forbids, before anything is touched.
 *
 * Returns a value rather than throwing because a refusal is a thing the model is
 * meant to read and route around ("open your own tab for that page"), not an
 * internal fault.
 * @param actor - the calling conversation.
 * @param tab - the tab the call would act on, when one was resolved.
 * @param permission - what the call is about to do.
 * @returns a refusal envelope, or undefined when the call may proceed.
 */
function guard(actor: string | undefined, tab: BrowserTabInfo | undefined, permission: TabPermission): Json | undefined {
  if (tab === undefined) return undefined
  const refusal = refusalFor(actor, tab, permission)
  return refusal === undefined ? undefined : refused(refusal.code, refusal.message)
}

/**
 * Modifier names to the CDP bitmask the input domain expects.
 *
 * Strings rather than an array of enum values: a model writes "ctrl+shift"
 * naturally, and one parser here beats a schema shape the runtime has to accept.
 */
const MODIFIER_BITS: Record<string, number> = {
  alt: 1,
  option: 1,
  ctrl: 2,
  control: 2,
  meta: 4,
  cmd: 4,
  command: 4,
  win: 4,
  shift: 8,
}

/**
 * Parse a modifier chord into the CDP bitmask.
 * @param raw - a chord such as `ctrl+shift` or `cmd alt`; undefined or empty means none.
 * @returns the bitmask, 0 when no modifiers were given.
 * @throws {BrowserError} when a word is not a modifier name, so a typo is not silently a plain key.
 */
function modifierMask(raw: string | undefined): number {
  if (raw === undefined) return 0
  const words = raw.toLowerCase().split(/[+\s,]+/).filter(word => word !== '')
  let mask = 0
  for (const word of words) {
    const bit = MODIFIER_BITS[word]
    if (bit === undefined) {
      throw new BrowserError('bad-modifiers', `"${word}" is not a modifier; use some of alt, ctrl, meta, shift`)
    }
    mask |= bit
  }
  return mask
}

/**
 * Close this conversation's oldest tabs until it is back under its cap.
 *
 * A Host cannot observe the end of a conversation, so it cannot reclaim tabs when
 * one finishes; without a cap an agent that opens a tab per search leaks the
 * user's whole browser. Eviction only ever touches tabs the caller OWNS, because
 * the alternative — closing whatever looks stale — is exactly the cross-agent
 * damage the ownership table exists to prevent.
 * @param driver - the browser controller.
 * @param actor - the calling conversation.
 * @param keepId - the tab that was just opened and must survive.
 * @param cap - maximum tabs per conversation; 0 disables the cap.
 * @returns the ids of the tabs that were closed, oldest first.
 */
async function enforceTabCap(
  driver: BrowserDriver,
  actor: string | undefined,
  keepId: string,
  cap: number,
): Promise<string[]> {
  if (actor === undefined || cap <= 0) return []
  const mine = (await driver.listTabs()).filter(tab => tab.owner === actor && tab.id !== keepId)
  const overflow = mine.length + 1 - cap
  if (overflow <= 0) return []
  const oldest = mine
    .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))
    .slice(0, overflow)
  const closed: string[] = []
  for (const tab of oldest) {
    try {
      await driver.closeTab(tab.id)
      closed.push(tab.id)
    } catch {
      // A tab that vanished on its own is already the outcome we wanted.
    }
  }
  return closed
}

/**
 * Knobs the tools need but the driver does not own.
 *
 * Each may be a plain value or a *reader*, and the reader form is the one the
 * plugin itself uses. Everything here comes from a volatile config field, which
 * the Host commits in place: reading it once at registration time would pin the
 * policy to whatever the user had set when the Host started, and a settings
 * change would appear to do nothing. Reading at use time costs one getter call
 * per tool call and makes the settings card truthful.
 */
export interface SidebrowserToolOptions {
  /** Maximum tabs one conversation may hold; 0 disables the cap. Default 8. */
  tabCap?: number | (() => number)
  /** Semicolon/comma/newline separated allowlist for `upload`; empty disables upload. */
  uploadRoots?: string | (() => string)
  /** Whether a tab an agent opens is published to other conversations by default. */
  shareByDefault?: boolean | (() => boolean)
}

/** Read a knob that may be a value or a reader. */
function knob<T>(value: T | (() => T) | undefined, fallback: T): T {
  if (value === undefined) return fallback
  return typeof value === 'function' ? (value as () => T)() : value
}

/**
 * Build every side-browser agent tool.
 *
 * @param driver - the browser controller the tools drive.
 * @param options - ownership and upload policy; defaults are the conservative ones.
 * @returns the tool definitions, in {@link SIDEBROWSER_TOOL_NAMES} order.
 */
export function buildSidebrowserTools(driver: BrowserDriver, options: SidebrowserToolOptions = {}): ToolDefinition[] {
  const policy: ToolPolicy = {
    tabCap: () => knob(options.tabCap, 8),
    uploadRoots: () => parseUploadRoots(knob(options.uploadRoots, '')),
    shareByDefault: () => knob(options.shareByDefault, false) === true,
  }
  return countActivity([
    buildOpenTool(driver, policy),
    buildReadTool(driver),
    buildActTool(driver, policy),
    buildTabsTool(driver, policy),
    buildScreenshotTool(driver),
    buildWindowTool(driver),
  ])
}

/** Resolved policy shared by the tools; every field is read per call. */
interface ToolPolicy {
  tabCap: () => number
  uploadRoots: () => string[]
  shareByDefault: () => boolean
}


function buildOpenTool(driver: BrowserDriver, policy: ToolPolicy): ToolDefinition {
  return defineTool({
    name: 'browser_open',
    description: [
      'Open a URL in the sidebar browser and return the new tab, with both its id and its name.',
      'Pass a full http(s) url, or one of the built-in shortcuts: deepseek (the DeepSeek web chat), bing, baidu, youdao (有道翻译), google, googleTranslate.',
      'Give the tab a name (name: "zhihu-search") so you can address it later without remembering a number; without one it is named after the site. Every tabId parameter accepts either the id or the name.',
      'You own the tabs you open: they are private to this conversation unless you pass shared: true, and they are closed for you once you hold more than the cap. Close one with browser_tabs {action:"close"} when you are done with it — a tab left open keeps a page alive in the user\'s browser.',
      'The browser is a real Chrome window on the user\'s desktop with its own persistent profile, so the user stays signed in to DeepSeek and you are driving the same window they are looking at; if the page shows a sign-in wall, ask the user to log in there rather than trying to authenticate for them.',
      'Triggers: 打开网页, open url, 上网页, 浏览网页, browser, side browser, 侧边栏浏览器, deepseek 网页版, 百度, bing, 有道翻译.',
    ].join(' '),
    parameters: {
      url: { type: 'string', required: true, description: 'A full http(s) url, or a shortcut name (deepseek, bing, baidu, youdao, google, googleTranslate).' },
      name: { type: 'string', description: 'A short readable handle for the tab, at most 24 characters (letters, digits, - and _). Defaults to the site name.' },
      shared: { type: 'boolean', description: 'Publish this tab to other conversations for reading and clicking. Defaults to private.' },
      background: { type: 'boolean', description: 'Open without switching the sidebar to the new tab (default false).' },
    },
    output: { schema: { type: 'json' }, render: renderJson },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const actor = actorOf(exec)
      try {
        const tab = await driver.open(args.url, {
          ...(args.name === undefined || args.name === '' ? {} : { name: args.name }),
          ...(actor === undefined ? {} : { owner: actor }),
          ...(args.shared ?? policy.shareByDefault() ? { shared: true } : {}),
          ...(args.background === true ? { background: true } : {}),
        })
        const closed = await enforceTabCap(driver, actor, tab.id, policy.tabCap())
        // A freshly created target has no title until its first paint, so the
        // snapshot is taken after the fact rather than reporting an empty one.
        const snapshot = await driver.snapshot(tab.id).catch(() => undefined)
        // Derived rather than asserted: an unattributable call leaves the tab
        // unowned, and reporting "you" there would promise an ownership the close
        // check will refuse a moment later.
        const view = tabView(tab, actor)
        return json({
          ok: true,
          tabId: tab.id,
          name: tab.name,
          owner: view.owner,
          title: snapshot?.title !== undefined && snapshot.title !== '' ? snapshot.title : tab.title,
          url: snapshot?.url !== undefined && snapshot.url !== '' ? snapshot.url : tab.url,
          selected: tab.selected,
          ...(closed.length === 0 ? {} : { closedOldest: closed }),
        })
      } catch (error) {
        return refusedFrom(error)
      }
    },
  })
}

function buildReadTool(driver: BrowserDriver): ToolDefinition {
  return defineTool({
    name: 'browser_read',
    description: [
      'Read a page of the sidebar browser as text: the visible rendered text plus the title and url, so you can see what the user is looking at.',
      'This is how you read a page — it needs no screenshot. The text is capped (default 8000 characters, ceiling 200000) and reports total and nextOffset, so a long page is paged with offset rather than truncated into uselessness.',
      'Pass selector to read one region instead of the whole page, and find to locate a phrase: it returns the match count and a few snippets with their offsets, which is cheaper than paging to a paragraph you only need to confirm exists.',
      'Pass includeInventory to also get headings, links, and a compact list of form fields with selectors — use it once before clicking or typing so your selectors are real rather than guessed.',
      'For a chat, log, or feed whose newest content is at the bottom, pass fromEnd:true to read the latest window; omit offset when using it.',
      'This reads rendered text, not the DOM, so it sees what a human would see and nothing hidden by CSS.',
      'If the page failed a request, logged an error, or opened a JavaScript dialog since the previous answer, the result also carries pageIssues — so one read tells you both what the page says and what went wrong behind it.',
      'Any tab you can see is readable. A tab another conversation opened privately is not visible here at all.',
      'Triggers: 读取网页, 看看网页, read page, browser read, 网页内容, 页面内容, 侧边栏, side browser, 当前网页.',
    ].join(' '),
    parameters: {
      tabId: { type: 'string', description: 'Which tab to read (id or name); omit for the currently selected one.' },
      maxChars: { type: 'integer', description: 'Cap on returned characters (default 8000, ceiling 200000).' },
      offset: { type: 'integer', description: 'Character offset to start reading at; pass nextOffset from the previous read to continue.' },
      selector: { type: 'string', description: 'Read only the element matching this CSS selector instead of the whole page.' },
      find: { type: 'string', description: 'Also report how often this text occurs, with a few snippets and their offsets.' },
      includeInventory: { type: 'boolean', description: 'Also return headings, links, and form-field selectors (default false).' },
      fromEnd: { type: 'boolean', description: 'Read the end of the text rather than the beginning, useful for chats and logs (default false).' },
    },
    output: { schema: { type: 'json' }, render: renderJson },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const actor = actorOf(exec)
      try {
        const target = await driver.findTab(args.tabId)
        const refusal = guard(actor, target, 'read')
        if (refusal !== undefined) return refusal
        const tabId = target?.id ?? args.tabId
        const result = await driver.extractText({
          ...(args.maxChars === undefined ? {} : { maxChars: args.maxChars }),
          ...(args.offset === undefined ? {} : { offset: args.offset }),
          ...(args.selector === undefined || args.selector === '' ? {} : { selector: args.selector }),
          ...(args.find === undefined || args.find === '' ? {} : { find: args.find }),
          includeInventory: args.includeInventory === true,
          ...(args.fromEnd === true ? { fromEnd: true } : {}),
        }, tabId)
        // A read is the second place a model notices "the click did nothing",
        // so the same annotations ride along here.
        return withPageIssues(driver, tabId, {
          ok: true,
          title: result.title,
          url: result.url,
          text: result.text,
          truncated: result.truncated,
          total: result.total,
          offset: result.offset,
          ...(result.nextOffset === undefined ? {} : { nextOffset: result.nextOffset }),
          ...(result.matches === undefined ? {} : { matches: result.matches }),
          ...(result.inventory === undefined ? {} : { inventory: result.inventory }),
        })
      } catch (error) {
        return refusedFrom(error)
      }
    },
  })
}

/** The full action vocabulary, in the order the description lists them. */
const ACT_ACTIONS = [
  'navigate', 'click', 'doubleClick', 'rightClick', 'hover',
  'type', 'key', 'scroll', 'scrollIntoView', 'focus', 'clear',
  'select', 'setChecked', 'upload', 'drag', 'wait',
  'back', 'forward', 'reload',
] as const

function buildActTool(driver: BrowserDriver, policy: ToolPolicy): ToolDefinition {
  return defineTool({
    name: 'browser_act',
    description: [
      'Perform one action in the sidebar browser and return a short confirmation with the resulting url and title.',
      'Pointer and keyboard: click (selector, or x plus y), doubleClick, rightClick, hover, type (text into selector, or into whatever has focus when selector is omitted; pass submit to press Enter afterwards), key (a key name such as Enter or Escape, with optional modifiers like "ctrl+shift"), clear (empty a field), focus.',
      'Forms: select (set a <select> by option value or label, one or more values), setChecked (tick or untick a checkbox or radio), upload (attach Host files to a file input; the paths must be inside the allowlist the user configured, and the refusal says so when they are not).',
      'Page: navigate (url or shortcut), drag (from a selector or point to a selector or point), scroll (deltaY in pixels, default 600), scrollIntoView (bring an element into view before clicking it), wait (until a selector appears, until some text appears, or — with neither — until the document finishes loading; a timeout answers waited:false rather than failing), back, forward, reload.',
      'When the page made a request that failed (status 400 or above, or blocked outright), logged an error, or opened a JavaScript dialog that was auto-accepted, the answer carries pageIssues: the method, the url, the status code, the start of the response body, the console text, and the dialog message. Read it before retrying — a 4xx body explains "nothing happened" better than a screenshot can, and a 244001-style business code is not a browser problem.',
      'To type into a page, call browser_read with includeInventory once to learn the real selectors, then click the field and type; pressing Enter after typing is usually what submits the form or runs the search.',
      'Actions run against the currently selected tab unless you pass a tabId; any tabId here also accepts the tab name.',
      'Triggers: 操作网页, 点击网页, 输入, click page, type in page, scroll page, 网页操作, browser act, 侧边栏, side browser, 刷新网页, 返回, 上传文件.',
    ].join(' '),
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: [...ACT_ACTIONS],
        description: 'The action to perform.',
      },
      url: { type: 'string', description: 'For navigate: a full http(s) url or a shortcut name.' },
      selector: { type: 'string', description: 'For click, doubleClick, rightClick, hover, type, focus, clear, select, setChecked, upload, scrollIntoView, wait and drag (the source): a CSS selector for the target element.' },
      text: { type: 'string', description: 'For type: the literal text to enter. For wait: the text to wait for.' },
      key: { type: 'string', description: 'For key: a key name such as Enter, Tab, Escape, ArrowDown.' },
      modifiers: { type: 'string', description: 'For key, click, doubleClick and rightClick: modifier keys to hold, such as "ctrl" or "ctrl+shift".' },
      button: { type: 'string', description: 'For click: which mouse button, one of left, right, middle (default left).' },
      clickCount: { type: 'integer', description: 'For click: number of clicks (default 1; use doubleClick instead of 2).' },
      x: { type: 'number', description: 'For click, hover and drag: viewport x, used instead of a selector.' },
      y: { type: 'number', description: 'For click, hover and drag: viewport y, used instead of a selector.' },
      toSelector: { type: 'string', description: 'For drag: the CSS selector to drop onto.' },
      toX: { type: 'number', description: 'For drag: the viewport x to drop at, used instead of toSelector.' },
      toY: { type: 'number', description: 'For drag: the viewport y to drop at, used instead of toSelector.' },
      steps: { type: 'integer', description: 'For drag: how many intermediate mouse moves (default 8; more is smoother and slower).' },
      deltaY: { type: 'number', description: 'For scroll: vertical pixels, positive scrolls down (default 600).' },
      options: { type: 'array', items: { type: 'string' }, description: 'For select: the option values or labels to select.' },
      files: { type: 'array', items: { type: 'string' }, description: 'For upload: absolute Host paths of the files to attach.' },
      checked: { type: 'boolean', description: 'For setChecked: true ticks, false unticks.' },
      submit: { type: 'boolean', description: 'For type: press Enter after typing (default false).' },
      timeoutMs: { type: 'integer', description: 'For wait: how long to wait before giving up (default 8000, ceiling 60000).' },
      tabId: { type: 'string', description: 'Which tab to act on (id or name); omit for the currently selected one.' },
    },
    output: { schema: { type: 'json' }, render: renderJson },
    async execute(args, exec) {
      const actor = actorOf(exec)
      let tabId = args.tabId
      // Pin the checked tab before the command or its follow-up metadata. The
      // panel or another conversation may move the global selection at any time.
      const check = async (permission: TabPermission) => {
        const target = await driver.findTab(tabId)
        if (target !== undefined) tabId = target.id
        return guard(actor, target, permission)
      }
      // The dispatch keeps its shape; decorating here instead of at each of the
      // nineteen returns is what stops a verb added later from forgetting it.
      const run = async (): Promise<Json> => {
        try {
          switch (args.action) {
            case 'navigate': {
              if (args.url === undefined || args.url === '') return refused('url-required', 'navigate needs a url or a shortcut name')
              const refusal = await check('navigate')
              if (refusal !== undefined) return refusal
              // The owner travels with a cold-start navigate too, so a tab created by
              // this call is one this conversation owns rather than a stray.
              const snapshot = await driver.navigate(args.url, tabId, actor === undefined ? {} : { owner: actor })
              return json({ ok: true, action: args.action, ...pageView(snapshot, actor) })
            }
            case 'click':
            case 'doubleClick':
            case 'rightClick': {
              const hasSelector = args.selector !== undefined && args.selector !== ''
              const hasPoint = typeof args.x === 'number' && typeof args.y === 'number'
              if (!hasSelector && !hasPoint) {
                return refused('bad-click', args.action + ' needs either a selector or both x and y coordinates')
              }
              if (hasSelector && hasPoint) {
                return refused('bad-click', args.action + ' needs either a selector or both x and y coordinates, not both')
              }
              const refusal = await check('act')
              if (refusal !== undefined) return refusal
              const clickCount = args.action === 'doubleClick'
                ? 2
                : typeof args.clickCount === 'number' ? Math.max(Math.trunc(args.clickCount), 1) : 1
              const button = args.action === 'rightClick' || args.button === 'right'
                ? 'right' as const
                : args.button === 'middle' ? 'middle' as const : 'left' as const
              const modifiers = modifierMask(args.modifiers)
              await driver.click({
                ...(hasSelector ? { selector: args.selector } : {}),
                ...(typeof args.x === 'number' ? { x: args.x } : {}),
                ...(typeof args.y === 'number' ? { y: args.y } : {}),
                button,
                clickCount,
                ...(modifiers === 0 ? {} : { modifiers }),
                ...(tabId === undefined ? {} : { tabId }),
              })
              return json({ ok: true, action: args.action, ...pageView(await driver.snapshot(tabId), actor) })
            }
            case 'hover': {
              const hasSelector = args.selector !== undefined && args.selector !== ''
              const hasPoint = typeof args.x === 'number' && typeof args.y === 'number'
              if (!hasSelector && !hasPoint) return refused('bad-click', 'hover needs either a selector or both x and y coordinates')
              const refusal = await check('act')
              if (refusal !== undefined) return refusal
              await driver.hover({
                ...(hasSelector ? { selector: args.selector } : {}),
                ...(typeof args.x === 'number' ? { x: args.x } : {}),
                ...(typeof args.y === 'number' ? { y: args.y } : {}),
                ...(tabId === undefined ? {} : { tabId }),
              })
              return json({ ok: true, action: args.action, ...pageView(await driver.snapshot(tabId), actor) })
            }
            case 'type': {
              if (args.text === undefined || args.text === '') return refused('text-required', 'type needs the text to enter')
              const refusal = await check('act')
              if (refusal !== undefined) return refusal
              await driver.typeText(args.text, args.selector, tabId)
              // Submitting is the step that actually runs the search, and doing it as
              // a second call costs a whole round trip that the model usually forgets.
              if (args.submit === true) await driver.pressKey('Enter', tabId)
              return json({ ok: true, action: args.action, typed: args.text.length, submitted: args.submit === true, ...pageView(await driver.snapshot(tabId), actor) })
            }
            case 'key': {
              if (args.key === undefined || args.key === '') return refused('key-required', 'key needs a key name such as Enter')
              const modifiers = modifierMask(args.modifiers)
              const refusal = await check('act')
              if (refusal !== undefined) return refusal
              await driver.pressKey(args.key, tabId, modifiers)
              return json({ ok: true, action: args.action, key: args.key, ...pageView(await driver.snapshot(tabId), actor) })
            }
            case 'scroll': {
              const deltaY = typeof args.deltaY === 'number' ? args.deltaY : 600
              const refusal = await check('act')
              if (refusal !== undefined) return refusal
              await driver.scroll(deltaY, tabId)
              return json({ ok: true, action: args.action, deltaY, ...pageView(await driver.snapshot(tabId), actor) })
            }
            case 'scrollIntoView': {
              if (args.selector === undefined || args.selector === '') return refused('selector-required', 'scrollIntoView needs a selector')
              const refusal = await check('act')
              if (refusal !== undefined) return refusal
              await driver.scrollIntoView(args.selector, tabId)
              return json({ ok: true, action: args.action, selector: args.selector, ...pageView(await driver.snapshot(tabId), actor) })
            }
            case 'focus': {
              if (args.selector === undefined || args.selector === '') return refused('selector-required', 'focus needs a selector')
              const refusal = await check('act')
              if (refusal !== undefined) return refusal
              await driver.focusElement(args.selector, tabId)
              return json({ ok: true, action: args.action, selector: args.selector, ...pageView(await driver.snapshot(tabId), actor) })
            }
            case 'clear': {
              if (args.selector === undefined || args.selector === '') return refused('selector-required', 'clear needs a selector')
              const refusal = await check('act')
              if (refusal !== undefined) return refusal
              await driver.clearField(args.selector, tabId)
              return json({ ok: true, action: args.action, selector: args.selector, ...pageView(await driver.snapshot(tabId), actor) })
            }
            case 'select': {
              if (args.selector === undefined || args.selector === '') return refused('selector-required', 'select needs a selector')
              if (args.options === undefined || args.options.length === 0) {
                return refused('options-required', 'select needs options: the option value or label to choose')
              }
              const refusal = await check('act')
              if (refusal !== undefined) return refusal
              const selected = await driver.selectOptions(args.selector, args.options, tabId)
              return json({ ok: true, action: args.action, selector: args.selector, selected, ...pageView(await driver.snapshot(tabId), actor) })
            }
            case 'setChecked': {
              if (args.selector === undefined || args.selector === '') return refused('selector-required', 'setChecked needs a selector')
              if (typeof args.checked !== 'boolean') return refused('checked-required', 'setChecked needs checked: true or false')
              const refusal = await check('act')
              if (refusal !== undefined) return refusal
              const checked = await driver.setChecked(args.selector, args.checked, tabId)
              return json({ ok: true, action: args.action, selector: args.selector, checked, ...pageView(await driver.snapshot(tabId), actor) })
            }
            case 'upload': {
              if (args.selector === undefined || args.selector === '') return refused('selector-required', 'upload needs a selector for the file input')
              if (args.files === undefined || args.files.length === 0) {
                return refused('files-required', 'upload needs files: absolute Host paths of the files to attach')
              }
              const allowed: string[] = []
              for (const candidate of args.files) {
                const decision = await checkUploadPath(candidate, policy.uploadRoots())
                if (decision.path === undefined) {
                  return refused(decision.code ?? 'upload-refused', decision.message ?? 'that path cannot be uploaded')
                }
                allowed.push(decision.path)
              }
              const refusal = await check('act')
              if (refusal !== undefined) return refusal
              const count = await driver.setFileInputFiles(args.selector, allowed, tabId)
              return json({ ok: true, action: args.action, selector: args.selector, files: allowed, count, ...pageView(await driver.snapshot(tabId), actor) })
            }
            case 'drag': {
              const fromSelector = args.selector !== undefined && args.selector !== ''
              const fromPoint = typeof args.x === 'number' && typeof args.y === 'number'
              const toSelector = args.toSelector !== undefined && args.toSelector !== ''
              const toPoint = typeof args.toX === 'number' && typeof args.toY === 'number'
              if (!fromSelector && !fromPoint) return refused('bad-drag', 'drag needs a source: either selector, or both x and y')
              if (!toSelector && !toPoint) return refused('bad-drag', 'drag needs a destination: either toSelector, or both toX and toY')
              const refusal = await check('act')
              if (refusal !== undefined) return refusal
              await driver.drag({
                ...(fromSelector ? { fromSelector: args.selector } : {}),
                ...(typeof args.x === 'number' ? { fromX: args.x } : {}),
                ...(typeof args.y === 'number' ? { fromY: args.y } : {}),
                ...(toSelector ? { toSelector: args.toSelector } : {}),
                ...(typeof args.toX === 'number' ? { toX: args.toX } : {}),
                ...(typeof args.toY === 'number' ? { toY: args.toY } : {}),
                ...(typeof args.steps === 'number' ? { steps: args.steps } : {}),
                ...(tabId === undefined ? {} : { tabId }),
              })
              return json({ ok: true, action: args.action, ...pageView(await driver.snapshot(tabId), actor) })
            }
            case 'wait': {
              const refusal = await check('read')
              if (refusal !== undefined) return refusal
              // A timeout is an answer, not a fault: the model learns the page did not
              // get there and can read it or navigate instead of retrying blind.
              const result = await driver.waitFor({
                ...(args.selector === undefined || args.selector === '' ? {} : { selector: args.selector }),
                ...(args.text === undefined || args.text === '' ? {} : { text: args.text }),
                ...(typeof args.timeoutMs === 'number' ? { timeoutMs: args.timeoutMs } : {}),
              }, tabId)
              return json({ ok: true, action: args.action, ...result })
            }
            case 'back':
            case 'forward':
            case 'reload': {
              const refusal = await check('navigate')
              if (refusal !== undefined) return refusal
              const snapshot = await driver[args.action](tabId)
              return json({ ok: true, action: args.action, ...pageView(snapshot, actor) })
            }
            default:
              return refused('unknown-action', 'unsupported action ' + JSON.stringify(args.action))
          }
        } catch (error) {
          return refusedFrom(error)
        }
      }
      const value = await run()
      // A refusal already explains itself; a network log on top would only
      // dilute the sentence the model needs to read. Every branch of the
      // dispatch builds an object with an `ok` field, so the narrow test is
      // total; the fallback keeps the type sound rather than asserted.
      const record = typeof value === 'object' && value !== null && !Array.isArray(value)
        ? value as Record<string, unknown>
        : undefined
      if (record === undefined || record['ok'] === false) return value
      return withPageIssues(driver, tabId, record)
    },
  })
}

/** Tab actions, in the order the description lists them. */
const TAB_ACTIONS = ['list', 'open', 'close', 'select', 'rename', 'share', 'close-mine'] as const

function buildTabsTool(driver: BrowserDriver, policy: ToolPolicy): ToolDefinition {
  return defineTool({
    name: 'browser_tabs',
    description: [
      'List, open, close, or select tabs in the sidebar browser.',
      'list (the default) returns every tab this conversation can see, with its id, name, owner and which one is selected. Tabs another conversation opened privately are not listed; the response carries a hidden count instead, so you can tell "no tabs" apart from "some tabs you cannot see".',
      'open takes a url or shortcut name, plus an optional name and shared flag; the name is what you should use in later calls, so pick something you can read (a slug is derived from the url when you omit it).',
      'close takes a tabId: id or name. You can close tabs you opened; a tab the user opened, or one another conversation opened, is refused and the refusal says who owns it — do not try to work around that, open your own tab for the page instead.',
      'close-mine closes every tab you opened (pass tabId to keep one), which is the cheap way to leave the sidebar tidy when you are done.',
      'select takes a tabId and makes it the tab later actions act on.',
      'rename takes a tabId and a name; renaming a tab the user opened claims it for this conversation. share takes a tabId and sets shared true or false: a shared tab can be read and clicked by other conversations, but never navigated or closed by them. Share only when the page is genuinely useful to the others.',
      'Triggers: 标签页, tabs, 多标签, 切换标签, switch tab, 关闭标签, side browser, 侧边栏浏览器.',
    ].join(' '),
    parameters: {
      action: {
        type: 'string',
        enum: [...TAB_ACTIONS],
        description: 'What to do with tabs (default list).',
      },
      url: { type: 'string', description: 'For open: a full http(s) url or a shortcut name.' },
      tabId: { type: 'string', description: 'The tab to act on, by id (tab-3) or by name. For close-mine: the one tab to keep.' },
      name: { type: 'string', description: 'For open and rename: a short readable name for the tab, such as "deepseek-chat" or "npm-vitest".' },
      shared: { type: 'boolean', description: 'For open and share: whether other conversations may read and click this tab (default: the plugin setting).' },
      background: { type: 'boolean', description: 'For open: do not switch the sidebar to the new tab (default false).' },
    },
    output: { schema: { type: 'json' }, render: renderJson },
    async execute(args, exec) {
      const actor = actorOf(exec)
      const action = args.action ?? 'list'
      try {
        switch (action) {
          case 'list': {
            const tabs = await driver.listTabs()
            const visible = tabs.filter(tab => visibleTo(actor, tab))
            const hidden = tabs.length - visible.length
            return json({
              ok: true,
              count: visible.length,
              ...(hidden === 0 ? {} : { hidden }),
              tabs: visible.map(tab => tabView(tab, actor)),
            })
          }
          case 'open': {
            if (args.url === undefined || args.url === '') return refused('url-required', 'open needs a url or a shortcut name')
            const tab = await driver.open(args.url, {
              ...(args.name === undefined || args.name === '' ? {} : { name: args.name }),
              ...(actor === undefined ? {} : { owner: actor }),
              ...(args.shared ?? policy.shareByDefault() ? { shared: true } : {}),
              ...(args.background === true ? { background: true } : {}),
            })
            const closed = await enforceTabCap(driver, actor, tab.id, policy.tabCap())
            return json({
              ok: true,
              action,
              tab: tabView(tab, actor),
              ...(closed.length === 0 ? {} : { closedOldest: closed }),
            })
          }
          case 'close': {
            if (args.tabId === undefined || args.tabId === '') return refused('tab-id-required', 'close needs a tabId; use action "close-mine" to close every tab you opened')
            const closing = await driver.findTab(args.tabId)
            const refusal = guard(actor, closing, 'close')
            if (refusal !== undefined) return refusal
            await driver.closeTab(args.tabId)
            const tabs = await driver.listTabs()
            const visible = tabs.filter(tab => visibleTo(actor, tab))
            return json({
              ok: true,
              action,
              tabId: args.tabId,
              ...(closing === undefined ? {} : { name: closing.name }),
              count: visible.length,
              tabs: visible.map(tab => tabView(tab, actor)),
            })
          }
          case 'select': {
            if (args.tabId === undefined || args.tabId === '') return refused('tab-id-required', 'select needs a tabId')
            // Selecting is how the user watches you work, so a tab you cannot read
            // is also a tab you should not be able to put on screen.
            const refusal = guard(actor, await driver.findTab(args.tabId), 'read')
            if (refusal !== undefined) return refusal
            const tab = await driver.selectTab(args.tabId)
            return json({ ok: true, action, tab: tabView(tab, actor) })
          }
          case 'rename': {
            if (args.tabId === undefined || args.tabId === '') return refused('tab-id-required', 'rename needs a tabId')
            if (args.name === undefined || args.name === '') return refused('name-required', 'rename needs a name')
            const target = await driver.findTab(args.tabId)
            const refusal = guard(actor, target, 'rename')
            if (refusal !== undefined) return refusal
            const tab = await driver.renameTab(args.tabId, args.name)
            // Renaming a tab the user opened is the only way an agent can adopt it,
            // so the ownership moves with the name in the same call.
            const claimed = actor !== undefined && target !== undefined && (target.owner === undefined || target.owner === '')
              ? await driver.claimTab(tab.id, actor)
              : undefined
            return json({ ok: true, action, tab: tabView(claimed ?? tab, actor) })
          }
          case 'share': {
            if (args.tabId === undefined || args.tabId === '') return refused('tab-id-required', 'share needs a tabId')
            const refusal = guard(actor, await driver.findTab(args.tabId), 'share')
            if (refusal !== undefined) return refusal
            const tab = await driver.shareTab(args.tabId, args.shared !== false)
            return json({ ok: true, action, tab: tabView(tab, actor) })
          }
          case 'close-mine': {
            if (actor === undefined) return refused('no-actor', 'this call cannot be attributed to a conversation, so it has no tabs of its own to close')
            const closed = await driver.closeTabsByOwner(actor, args.tabId)
            const tabs = await driver.listTabs()
            const visible = tabs.filter(tab => visibleTo(actor, tab))
            return json({
              ok: true,
              action,
              closed: closed.map(tab => tabView(tab, actor)),
              count: visible.length,
              tabs: visible.map(tab => tabView(tab, actor)),
            })
          }
          default:
            return refused('unknown-action', 'unsupported action ' + JSON.stringify(action))
        }
      } catch (error) {
        return refusedFrom(error)
      }
    },
    isConcurrencySafe: () => false,
  })
}

function buildScreenshotTool(driver: BrowserDriver): ToolDefinition {
  return defineTool({
    name: 'browser_screenshot',
    description: [
      'Capture the sidebar browser as a PNG on the Host and return its path.',
      'It returns a file path rather than inline image data on purpose: a base64 PNG is megabytes, and pasting one into the transcript would bloat every later context window that carries this session. Read the file if you actually need to see the pixels.',
      'Use it when rendered text is not enough: a canvas, a chart, a video frame, or a sign-in or CAPTCHA wall you need to describe to the user. For ordinary page content prefer browser_read — it is cheaper, searchable, and returns the text you can quote. Do not screenshot a page just to read it.',
      'Pass selector to capture one element instead of the page, which is the cheapest way to check a component after a click. By default the frame is captured at half scale, which is enough to recognise layout and controls; pass fullPage to capture the whole scrollable page, or scale to choose another factor between 0.2 and 1.',
      'Triggers: 截图, 看看页面长什么样, screenshot, 页面截图, browser screenshot, 侧边栏截图.',
    ].join(' '),
    parameters: {
      tabId: { type: 'string', description: 'Which tab to capture (id or name); omit for the currently selected one.' },
      selector: { type: 'string', description: 'Capture only the element matching this CSS selector instead of the whole page.' },
      fullPage: { type: 'boolean', description: 'Capture the whole scrollable page rather than the viewport (default false).' },
      scale: { type: 'number', description: 'Downsample factor between 0.2 and 1 (default 0.5).' },
    },
    output: { schema: { type: 'json' }, render: renderJson },
    async execute(args, exec) {
      const actor = actorOf(exec)
      const scale = typeof args.scale === 'number' ? Math.min(Math.max(args.scale, 0.2), 1) : 0.5
      try {
        const target = await driver.findTab(args.tabId)
        const refusal = guard(actor, target, 'read')
        if (refusal !== undefined) return refusal
        const tabId = target?.id ?? args.tabId
        const selector = args.selector === undefined || args.selector === '' ? undefined : args.selector
        const path = selector === undefined
          ? await driver.captureScreenshotToFile(tabId, args.fullPage === true, scale)
          : await driver.captureElementToFile(selector, scale, tabId)
        const snapshot = await driver.snapshot(tabId).catch(() => undefined)
        return json({
          ok: true,
          path,
          ...(selector === undefined ? {} : { selector }),
          title: snapshot?.title ?? '',
          url: snapshot?.url ?? '',
          fullPage: selector === undefined && args.fullPage === true,
          scale,
          note: 'The PNG is on the Host filesystem at this path; read it with a file tool if you need the image content.',
        })
      } catch (error) {
        return refusedFrom(error)
      }
    },
    isConcurrencySafe: () => true,
  })
}

/** Let the agent hand a login or security check to the person in real Chrome. */
function buildWindowTool(driver: BrowserDriver): ToolDefinition {
  return defineTool({
    name: 'browser_window',
    description: [
      'Inspect, show, or hide the real Chrome desktop window used by the sidebar browser.',
      'Use action:"show" when the user must sign in, complete a CAPTCHA, or finish another security check themselves; tell them to work in that window and say when done. The independent persistent profile keeps the session afterwards.',
      'This does not bypass website security checks. Showing or hiding relaunches Chrome because headless mode is a launch flag: open pages and their logical tab ids are restored, but unsubmitted text can be lost. Ask before doing this while the user is editing a page.',
      'action:"status" starts nothing. action:"hide" returns to the sidebar-only view. An adopted browser is never killed; in that case the tool returns relaunch-refused.',
      'Triggers: 打开浏览器窗口, 人工登录, 安全验证, 验证码, show browser window, browser login, human takeover.',
    ].join(' '),
    parameters: {
      action: { type: 'string', required: true, enum: ['status', 'show', 'hide'], description: 'Read the window state, show it for the user, or return to headless mode.' },
    },
    output: { schema: { type: 'json' }, render: renderJson },
    isConcurrencySafe: () => false,
    async execute(args) {
      try {
        if (args.action === 'show') await driver.setWindowVisible(true)
        else if (args.action === 'hide') await driver.setWindowVisible(false)
        else if (args.action !== 'status') return refused('unknown-action', 'browser_window action must be status, show, or hide')
        return json({
          ok: true,
          action: args.action,
          ...driver.windowStatus(),
          ...(args.action === 'show' ? { message: 'The real Chrome window is ready for the user. Ask them to complete sign-in or the security check there and tell you when finished.' } : {}),
        })
      } catch (error) {
        return refusedFrom(error)
      }
    },
  })
}