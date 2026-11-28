/**
 * Who may do what to which tab, for a browser shared by several conversations.
 *
 * @module dsh-sidebrowser/host/tab-policy
 *
 * ## Why this exists
 *
 * One Chrome window is one browsing session, and the sidebar shows it to whoever
 * is looking. That is the feature: the user opens a page and every conversation
 * can help with it. It is also the hazard, because the same window is where two
 * agents work at once, and the naive reading of "shared" - anything visible is
 * fair game - lets conversation A read what conversation B is looking at, close
 * B's tab mid-form, or navigate B's tab away. None of those is a bug the user can
 * see coming; the first two are silent.
 *
 * So a tab records the conversation that opened it (`owner`), and the rule is
 * one of ownership rather than of visibility:
 *
 * - **Own tabs** are fully the agent's: read, act, navigate, rename, close, share.
 * - **Unowned tabs** were opened by the user or by a page, and belong to the
 *   person looking at the screen: any conversation may read and act on them,
 *   which is what makes "help me with this page" work. Navigation, sharing and
 *   closing stay with the user; renaming one deliberately claims it.
 * - **Another conversation's tab** is invisible by default: not listed, not
 *   readable, not closable. Its owner can publish it with `shared`, and then
 *   other conversations may read and act on it - reading and clicking is
 *   collaboration - while navigating and closing stay refused even when shared,
 *   because those are destruction and a shared tab is still someone else's work
 *   in progress.
 *
 * ## Why refusals carry no title or url
 *
 * A refusal for a private tab is answered to a conversation that must not learn
 * what is on it. Echoing the title back would leak exactly the thing the rule
 * exists to protect, so the message names the rule and the remedy and nothing
 * about the page.
 *
 * ## Why an unattributed caller is treated as a stranger
 *
 * `actorOf` returns undefined when the Host cannot name the conversation (no
 * agent on the execution, an older bridge). Treating that as "matches any owner"
 * would hand an unidentified caller every tab in the window, so it matches none:
 * it keeps the user's own tabs and shared tabs, and is refused the rest.
 */

import type { ToolRunContext } from '@deepseek-ai/dsh-tools'

/** What a caller is asking to do with a tab. */
export type TabPermission = 'read' | 'act' | 'navigate' | 'close' | 'rename' | 'share'

/** The parts of a tab this module needs to judge a request. */
export interface TabTarget {
  /** Session id of the conversation that opened it; absent for user-opened tabs. */
  owner?: string
  /** Whether the owner has published it to other conversations. */
  shared?: boolean
}

/** A refusal the caller turns into an `ok: false` tool result. */
export interface TabRefusal {
  /** Stable code, `tab-not-yours`, so a model can branch on it. */
  code: string
  /** Explanation that names the rule and the remedy, and never the page. */
  message: string
}

/** Message for a tab another conversation owns and has not shared. */
const PRIVATE = 'this tab belongs to another conversation and is not shared, so its content is not available here; that conversation can publish it with browser_tabs {action:"share"}'

/** Message for a destructive verb aimed at a tab the caller does not own. */
function destructive(permission: TabPermission): TabRefusal {
  return {
    code: 'tab-not-yours',
    message: `${permission} is only allowed on a tab you opened; this one belongs to another conversation. Open your own tab for that page instead of taking theirs.`,
  }
}

/**
 * Read the conversation id an execution belongs to, when the Host can name it.
 *
 * ## Why three property names
 *
 * `exec.agent` is the `Agent` handle from the agent loop, and which property on
 * it carries the conversation identity is not something a plugin can settle by
 * looking at its own source: the `Agent` interface is a type-only import from a
 * package this plugin does not ship, and the deployed Host decides what the
 * runtime object actually has. Two spellings are in use across the ecosystem -
 * `sessionId`, which is what the session package brands and what a `resume` is
 * keyed by, and `id`, which is what the third-party shared-browser plugin reads
 * for its own per-task scoping. A handle may carry either, or both, or neither.
 *
 * So all three candidates are tried in order and the first non-empty string wins.
 * Reading only one of them is the failure mode worth avoiding: the value decides
 * which tabs a conversation may see, and a miss there does not throw - it
 * silently degrades to "unattributed", which {@link refusalFor} treats as a
 * stranger.
 *
 * Read structurally and defensively, and inside a `try`: an optional field on a
 * type-only import is exactly the shape that a getter can throw from, and a tool
 * must never fail because of bookkeeping.
 * @param exec - the tool execution context.
 * @returns the session id, or undefined when it cannot be read.
 */
export function actorOf(exec: ToolRunContext): string | undefined {
  try {
    const agent = (exec as { agent?: Record<string, unknown> }).agent
    if (agent === undefined || agent === null) return undefined
    for (const key of ['sessionId', 'id', 'agentId'] as const) {
      const value = agent[key]
      if (typeof value === 'string' && value !== '') return value
    }
    return undefined
  } catch {
    return undefined
  }
}

/**
 * Whether a caller is the tab's owner.
 * @param actor - the caller's conversation id, when known.
 * @param tab - the tab being asked about.
 * @returns true when the tab is the caller's own.
 */
function owns(actor: string | undefined, tab: TabTarget): boolean {
  return actor !== undefined && tab.owner === actor
}

/**
 * Whether a tab was opened by the user rather than by a conversation.
 * @param tab - the tab.
 * @returns true when no conversation owns it.
 */
function unowned(tab: TabTarget): boolean {
  return tab.owner === undefined || tab.owner === ''
}

/**
 * Judge one request.
 * @param actor - the caller's conversation id, when known.
 * @param tab - the tab being asked about.
 * @param permission - what the caller wants to do.
 * @returns the refusal, or undefined when the request is allowed.
 */
export function refusalFor(actor: string | undefined, tab: TabTarget, permission: TabPermission): TabRefusal | undefined {
  if (owns(actor, tab)) return undefined
  if (unowned(tab)) {
    if (permission === 'read' || permission === 'act') return undefined
    if (permission === 'rename') return undefined
    return {
      code: 'tab-not-yours',
      message: `this tab was opened by the user, so ${permission} is not allowed on it; open your own tab for that page instead`,
    }
  }
  const shared = tab.shared === true
  if (permission === 'read' || permission === 'act') {
    return shared ? undefined : { code: 'tab-not-yours', message: PRIVATE }
  }
  if (permission === 'share') {
    return { code: 'tab-not-yours', message: 'only the conversation that opened a tab can change its sharing; this one belongs to another conversation' }
  }
  return destructive(permission)
}

/**
 * Whether a tab may appear in a listing for this caller.
 *
 * Another conversation's private tab is not merely refused on use, it is absent:
 * a listing that names it would already tell the model it exists, and a model
 * that knows a tab exists will keep asking.
 * @param actor - the caller's conversation id, when known.
 * @param tab - the tab.
 * @returns true when the tab may be listed.
 */
export function visibleTo(actor: string | undefined, tab: TabTarget): boolean {
  return owns(actor, tab) || unowned(tab) || tab.shared === true
}

/**
 * Whether this caller may close a tab without asking anyone.
 * @param actor - the caller's conversation id, when known.
 * @param tab - the tab.
 * @returns true when the tab is the caller's own.
 */
export function closeableBy(actor: string | undefined, tab: TabTarget): boolean {
  return owns(actor, tab)
}
