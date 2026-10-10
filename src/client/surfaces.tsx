/**
 * The plugin's React surfaces and their slot registrations.
 *
 * ## What this file does
 *
 * It registers the plugin's tab type with the right Sidebar's registry (stage
 * one), contributes the tab body, its title and a menu item into the shell's
 * keyed seats (stage two), mounts the selection mini-popup as a document-level
 * host, and contributes a left-sidebar footer row plus a settings card. Both
 * registration stages are the documented public path an out-of-product tab
 * type uses — no shell edits, and nothing registered into the occupied
 * `rightbar` seat.
 *
 * It is a `.tsx` sibling rather than the entry itself because the entry has to
 * stay `index.ts` — the build's declared client entry — while this module needs
 * JSX. `index.ts` re-exports everything below, so the published surface is the
 * same either way.
 *
 * It registers the plugin's tab type with the right Sidebar's registry (stage
 * one), contributes the tab body, its title and a menu item into the shell's
 * keyed seats (stage two), mounts the selection mini-popup as a document-level
 * host, and contributes a left-sidebar footer row plus a settings card. Both
 * registration stages are the documented public path an out-of-product tab
 * type uses — no shell edits, and nothing registered into the occupied
 * `rightbar` seat.
 *
 * ## Why the kind is `sidebrowser-cdp` and not `browser`
 *
 * `@deepseek-ai/dsh-client-ui-sidebar-browser` ships in this deployment and
 * already registers the kind `browser`, with its own package name as the
 * implementation id. That is a **sandboxed iframe** browser: it renders pages
 * inside the app, which is exactly why it cannot show DeepSeek, Bing, Baidu or
 * Youdao — all of them refuse to be framed cross-origin.
 *
 * This plugin is a different thing: a **remote control for a real Chrome window
 * on the host, driven over CDP**, plus `browser_*` agent tools over the same
 * window and the selection mini-popup. It therefore registers its own kind and
 * its own id, and coexists with the shipped type: both tabs can be open at
 * once, neither shadows the other, because they are separate keys under
 * separate implementations. The `cdp` suffix also makes the distinction obvious
 * in a persisted layout.
 *
 * ## Failure policy
 *
 * A client plugin that throws during `apply` takes the whole web shell's boot
 * with it, so every registration here is guarded. A deployment without the
 * right Sidebar leaves this plugin absent; a refused slot registration logs and
 * continues; a Host with no browser attached leaves the panel showing an honest
 * "no browser" line rather than a spinner that never resolves.
 *
 * @module
 */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {
  SidebarRightTabDefinition,
  UseSidebarRightTabInfo,
} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import { useCallback, useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { SideBrowserApi } from './api.ts'
import { en, setRuntimeTranslate, t, zh, type SideBrowserKey } from './locales.ts'
import { parseShortcuts } from './shortcuts.ts'
import { SideBrowserPanel, resolveAddress } from './panel.tsx'
import { SelectionHost } from './selection-host.tsx'
import { setRevealHandler } from './selection-popup.tsx'
import { TRANSLATION_ENGINES } from './deepseek-web.ts'
import {
  bindSettingsFace,
  createSettingsSubscription,
  DEFAULT_SETTINGS,
  effectiveSettings,
  readCurrentSettings,
  readEffectiveSettings,
  releaseSettingsFace,
  SETTINGS_ENTRY_IDS,
  SETTINGS_NAMESPACE,
  SideBrowserSettingsCard,
  bindSettingsForm,
  subscribeSettings,
  useLiveSettings,
  writeSetting,
  type EffectiveSettings,
  type RemoteSettingsWriter,
  type SettingsSubscription,
  type SideBrowserSettings,
} from './settings-card.tsx'
import css from './sidebrowser.module.css'

declare module '@deepseek-ai/dsh-client-ui-sidebar-right/client' {
  interface SidebarRightTabParamsMap {
    /**
     * The side-browser page's navigation parameters.
     *
     * Declared so `openTab('sidebrowser-cdp', { params: { url } })` typechecks
     * for any caller. A body narrows `navigation.params` by its own address,
     * exactly as the shipped Browser page narrows its `{ url?: string }`.
     */
    'sidebrowser-cdp': {
      /** URL the tab should open when it appears. */
      readonly url?: string
    }
  }
}

/** Locale namespace this plugin owns. */
const NS = 'sidebrowser'

/**
 * This implementation's identity in the tab system: unique across every
 * registration, and the key the body and title register under.
 *
 * A package name is the natural value and the one the shipped Browser type
 * uses, so this follows that convention while staying distinct from it.
 */
export const SIDEBROWSER_TAB_ID = '@dsh-external/dsh-client-ui-sidebrowser'

/**
 * This implementation's tab kind — what `openTab` names and the shell dispatches
 * by. Deliberately not `browser`, which the shipped iframe tab already owns.
 */
export const SIDEBROWSER_TAB_KIND = 'sidebrowser-cdp'

/**
 * How long a popup waits for a DeepSeek answer before giving up.
 *
 * DeepSeek reasons before it answers, so this is generous; the popup reports a
 * timeout as its own outcome rather than leaving the user watching a spinner.
 */
const ANSWER_TIMEOUT_MS = 90_000

/** The one route client every surface shares, so remounts do not restart polls. */
const api = new SideBrowserApi()

/**
 * Services this half consumes.
 *
 * These are **not** the `dsh.client.inject` profile entry ids; that array names
 * the plugin entries to load before this half and is owned by `package.json`.
 * The entry ids this half needs there are the right Sidebar (which declares the
 * seats and provides `sidebarRight`/`sidebarRightTabs`), the layout plugin, the
 * locale service and the slot framework's renderer.
 */
export const inject = ['slots', 'locale', 'sidebarRight', 'sidebarRightTabs', 'layout']

/** The structural slice of the slot registry this half uses. */
interface SlotRegistry {
  /** Register a contribution once the named seat is declared. */
  inject(key: string, callback: () => () => void): () => void
  /** Contribute one entry to a declared seat. */
  register(options: Record<string, unknown>, component: unknown): () => void
}

/**
 * Read one service, tolerating its absence.
 *
 * An absent service is the "this deployment does not ship that plugin" case
 * rather than a failure, so every read here is guarded and the plugin degrades.
 * Cordis returns `undefined` for an unserved service (verified against
 * @deepseek-ai/cordis 4.0.4) rather than throwing, but a client context can also
 * be a plain object without `get` at all, and a throwing stub must not take the
 * whole apply down — hence the shape check and the catch together.
 * @param ctx - the client context.
 * @param name - the service name.
 * @returns the service, or undefined when it is absent.
 */
function optionalService<T>(ctx: ClientContext | undefined, name: string): T | undefined {
  if (ctx === undefined) return undefined
  try {
    const get = (ctx as unknown as { get?: (key: string) => unknown }).get
    if (typeof get !== 'function') return undefined
    return get.call(ctx, name) as T | undefined
  } catch {
    return undefined
  }
}

/**
 * Read the slot registry, tolerating a shell that does not serve it.
 * @param ctx - the client context.
 * @returns the registry, or undefined when the shell has none.
 */
function slotRegistry(ctx: ClientContext): SlotRegistry | undefined {
  const service = (ctx as unknown as { slots?: unknown }).slots ?? optionalService<unknown>(ctx, 'slots')
  const candidate = service as Partial<SlotRegistry> | undefined
  if (typeof candidate?.inject !== 'function' || typeof candidate?.register !== 'function') return undefined
  return candidate as SlotRegistry
}

/** Live settings, readable by every surface and updated on each change. */
/**
 * The settings feed the surfaces read is owned by `settings-card.tsx`, which
 * binds it in {@link bindSettingsFace}. It is empty until `apply` runs, and
 * every reader resolves `undefined` against {@link DEFAULT_SETTINGS}, so a body
 * that somehow renders first still works.
 */

/**
 * The Host's settings, held for every surface to read.
 *
 * This is what makes the plugin's configuration real. The `configForms` client
 * service the settings used to be bound through is not served by any shipped
 * DSH package, so `bindSettingsForm` always produced an unavailable form and
 * the client silently ran on its compiled-in defaults - which is why a chosen
 * translation site, capture interval or target language never took effect.
 * Reading `/api/sidebrowser/config` uses the channel that actually exists: the
 * Host owns the schema and the volatile fields.
 *
 * The feed object is created once and never replaced, so a surface that
 * subscribed before the first fetch is still notified when values arrive.
 */
let hostSettings: Record<string, unknown> = {}
const settingsListeners = new Set<() => void>()

/** Publish new settings to every mounted surface. */
function publishHostSettings(next: Record<string, unknown>): void {
  hostSettings = next
  for (const listener of [...settingsListeners]) listener()
}

/** The stable feed: reads the latest Host settings, notifies on change. */
const hostSettingsFeed: SettingsSubscription = {
  read: () => effectiveSettings(hostSettings),
  subscribe: (listener: (settings: EffectiveSettings) => void): (() => void) => {
    const wrapped = (): void => listener(effectiveSettings(hostSettings))
    settingsListeners.add(wrapped)
    return () => { settingsListeners.delete(wrapped) }
  },
}

/**
 * Ask the Host for its settings and publish them.
 * @param api - the route client.
 * @returns nothing; a failed read leaves the compiled-in defaults in place.
 */
async function loadHostSettings(api: SideBrowserApi): Promise<void> {
  const result = await api.config()
  if (!result.ok) return
  publishHostSettings(result.value)
}

/**
 * The client context, captured for components that receive no props.
 *
 * The footer row and the menu item are registered as bare components with no
 * injected props, so they cannot close over the context through props. Holding
 * it here — once, at apply time — is what lets them reach `ctx.sidebarRight`.
 */
let clientContext: ClientContext | undefined

/**
 * The tab type this plugin contributes.
 *
 * A **page** type: it declares no `patterns`, because it recognizes no resource
 * address and is opened by kind. It sets no `priority`, because the default band
 * is `extension` — the correct one for a type from outside the product, and the
 * band that may take over a builtin's kind were that ever wanted.
 *
 * `multiple` is on because two side-browser tabs over one host window are not
 * obviously useful, but deduplication is a decision this plugin's users should
 * make rather than one the shell imposes. `keepMounted` is off: a browser view is
 * cheap to rebuild (one state read plus a frame poll) and holding a poll loop
 * alive for a hidden tab would waste a capture cycle per second.
 * @returns the definition to register.
 */
function sideBrowserDefinition(): SidebarRightTabDefinition {
  return {
    id: SIDEBROWSER_TAB_ID,
    kind: SIDEBROWSER_TAB_KIND,
    multiple: true,
    keepMounted: false,
    title: () => t('panel.title'),
    guide: [
      {
        id: 'open',
        order: 40,
        title: () => t('panel.title'),
        description: () => t('panel.windowOnDesktopShort'),
      },
    ],
  }
}

/**
 * Pick a translation engine by id, or undefined to let the selection decide.
 *
 * `auto` (the default) hands the choice to `engineForSelection`, which sends a
 * single word to 有道 and a sentence to Bing — a word is an explanation request
 * and a sentence is a translation request, and 有道's URL form only answers the
 * first. Any other id is an explicit pin and is honoured as written.
 * @param id - the configured engine id.
 * @returns the pinned engine, or undefined when the setting is `auto`.
 */
function engineFor(id: string | undefined): (typeof TRANSLATION_ENGINES)[number] | undefined {
  if (id === undefined || id === '' || id === 'auto') return undefined
  return TRANSLATION_ENGINES.find(engine => engine.id === id)
}

/**
 * The tab body, rendered by the shell for every side-browser tab.
 * @param props - the shell's injected props.
 * @returns the panel.
 */
function SideBrowserTabBody(props: Record<string, unknown>): React.ReactElement | null {
  // The slot framework exposes an injected hook as `use<Name>`, and the seat
  // declares its factory under the key `tabInfo` — so the prop the shell
  // actually passes is `useTabInfo`, not `useSidebarRightTabInfo` (which is only
  // the TypeScript type's name). Reading the type name here renders null
  // forever, which is a tab that opens to a blank pane with no error anywhere.
  const useTabInfo = props.useTabInfo as UseSidebarRightTabInfo | undefined
  if (useTabInfo === undefined) return null
  return <SideBrowserTabBodyInner useTabInfo={useTabInfo} />
}

/**
 * The body as a component, so React can subscribe through the injected hook.
 * @param props - the tab-information reader.
 * @returns the panel.
 */
function SideBrowserTabBodyInner(props: {
  useTabInfo: UseSidebarRightTabInfo
}): React.ReactElement {
  const info = props.useTabInfo()
  const navigation = info.tab.navigation
  const settings = useLiveSettings()
  // Command binding is a method on the tab's own action bag, not a second prop:
  // `bindCommands` returns a disposer that must not drop a newer registration,
  // so it is rebound whenever the shell hands this body a different action bag.
  const actions = info.tab.actions
  const bind = useCallback<(commands: { refresh?: () => void }) => () => void>(
    commands => actions.bindCommands(commands),
    [actions],
  )

  // A caller may open this tab with a URL (`openTab('sidebrowser-cdp', {
  // params: { url } })`). Honour it once per navigation revision, then leave the
  // URL to the user — re-navigating on every render would throw away their
  // typing and fight their own back button.
  //
  // And when the open carried **no** address, only fill a browser that has
  // nothing in it. Revealing the sidebar mounts this body, so navigating here on
  // mount turned the translation popup's auto-reveal into a navigation that
  // overtook the page it was revealing the sidebar to show; see
  // `shouldNavigateOnMount`.
  const appliedRevision = useRef<number>(-1)
  const requestedUrl = navigation.params !== undefined && 'url' in navigation.params
    ? (navigation.params as { url?: string }).url
    : undefined
  useEffect(() => {
    if (navigation.revision === appliedRevision.current) return
    appliedRevision.current = navigation.revision
    // Revision 0 is a seeded record nobody opened by address; navigating then
    // would fight the user every time the shell restores a tab from a layout.
    if (navigation.revision <= 0) return
    // An effect rather than the render body: this issues a request, and a body
    // that navigated during render also re-navigated under StrictMode's double
    // invocation.
    let cancelled = false
    void (async (): Promise<void> => {
      const currentUrl = requestedUrl === undefined || requestedUrl === ''
        ? await readCurrentUrl(api)
        : undefined
      if (cancelled) return
      if (!shouldNavigateOnMount({ requestedUrl, currentUrl })) return
      const target = resolveAddress(requestedUrl ?? settings.defaultUrl ?? DEFAULT_SETTINGS.defaultUrl)
      if (target === '') return
      await api.navigate(target)
    })().catch(() => undefined)
    return () => { cancelled = true }
  }, [api, navigation.revision, requestedUrl, settings.defaultUrl])

  return (
    <SideBrowserPanel
      api={api}
      pollIntervalSeconds={settings.pollIntervalSeconds}
      extraShortcuts={parseShortcuts(settings.shortcuts ?? '')}
      visible={info.tab.visible}
      signal={info.tab.signal}
      bindCommands={bind}
    />
  )
}

/**
 * The tab's chip title: the live host page title.
 *
 * A live title is worth contributing because the chip is what a user reads when
 * several tabs are open, and a chip that always says "侧边浏览器" tells them
 * nothing about which page is where.
 * @returns the title text.
 */
function SideBrowserTabTitle(): React.ReactElement {
  const [title, setTitle] = useState('')
  useEffect(() => {
    let alive = true
    const read = async (): Promise<void> => {
      const result = await api.state()
      if (alive && result.ok && result.value.title !== '') setTitle(result.value.title)
    }
    void read()
    const handle = setInterval(() => { void read() }, 3_000)
    return () => {
      alive = false
      clearInterval(handle)
    }
  }, [])
  return <span>{title === '' ? t('panel.title') : title}</span>
}

/**
 * Open this plugin's tab in the right Sidebar.
 *
 * The single navigation entry point, shared by the footer row and by the guide
 * entry the shell renders. Failures are logged rather than thrown: the shell
 * calls this from a click handler, and a throw there would surface as an
 * unhandled rejection in someone else's plugin.
 */
function openSideBrowserTab(): void {
  try {
    optionalService<{ openTab(kind: string): void }>(clientContext, 'sidebarRight')
      ?.openTab(SIDEBROWSER_TAB_KIND)
  } catch (error) {
    console.error('[dsh-sidebrowser] could not open the side-browser tab:', error)
  }
}

/* --- Revealing the column when the agent drives the browser ---------------- */

/** How often the watcher asks the Host whether the agent has driven the page. */
export const REVEAL_POLL_MS = 2_000

/** The longest a failing watcher waits before trying again. */
const REVEAL_BACKOFF_MAX_MS = 30_000

/** The slice of the right-Sidebar service the watcher reads. */
interface SidebarRightFace {
  /** Whether the column is currently showing its panel. */
  isExpanded(): boolean
  /**
   * The conversation currently on screen, as a live snapshot.
   *
   * Structural and optional because a shell that does not serve it is a valid
   * deployment, not an error: the watcher then treats attribution as unknown and
   * keeps the old "any activity reveals" behaviour.
   */
  mounted?: { getSnapshot?: () => unknown } | undefined
}

/**
 * Read the conversation the sidebar is currently showing.
 *
 * Read through a `get()` call rather than off a property because the snapshot is
 * a store, and a store read outside a subscription is a point-in-time value —
 * which is exactly what this wants: the question is "where is the user NOW", and
 * a cached answer would judge a job against the conversation the user has since
 * left.
 * @param right - the right-Sidebar service, when present.
 * @returns the session id, or undefined when it cannot be established.
 */
/**
 * Whether the user is typing into something a reveal would take the caret from.
 *
 * ## The bug this answers
 *
 * Expanding the sidebar moves focus into it. When the user clicks the sidebar's
 * own tab that is exactly what they asked for. When the AGENT opens a page, the
 * reveal is not a user action at all, and a reveal that lands while the user is
 * halfway through a prompt pulls the caret out of the message box: reported as
 * "if I am typing a prompt, the cursor position gets stolen".
 *
 * ## How it is decided
 *
 * By reading the document's focused element, which is the only thing that actually
 * knows. A text input or a contenteditable is a person mid-sentence; anything else
 * — a button, the conversation body, nothing at all — is not. Deliberately NOT
 * "any element is focused": the conversation column itself is focusable, and
 * treating that as busy would hold every reveal forever.
 *
 * A textarea's own `value` is checked for emptiness, and that is not a
 * micro-optimisation: an empty focused composer with no text in it has nothing to
 * lose, and holding the reveal would make the feature feel slow for the common
 * case of a user who clicked the box and has not started typing. A composition in
 * progress counts as non-empty even before it commits, because `value` carries the
 * in-flight text on every engine that supports IME events at all.
 * @returns whether a reveal should be held.
 */
function userIsTyping(): boolean {
  const active = document.activeElement
  if (active === null) return false
  const tag = active.tagName
  if (tag === 'TEXTAREA') {
    const value = (active as HTMLTextAreaElement).value
    return typeof value === 'string' && value.length > 0
  }
  if (tag === 'INPUT') {
    // Checkboxes, radios and buttons are inputs that hold no text; the types that
    // do are the ones worth protecting.
    const type = (active as HTMLInputElement).type
    const textual = type === '' || type === 'text' || type === 'search' || type === 'url' || type === 'email' || type === 'password'
    if (!textual) return false
    const value = (active as HTMLInputElement).value
    return typeof value === 'string' && value.length > 0
  }
  return (active as HTMLElement).isContentEditable === true
}

/**
 * Call back whenever the user's typing state may have changed.
 *
 * Wired to the document's focus events rather than to any specific input, because
 * the plugin must not know which box the shell's conversation uses — that is the
 * shell's business, and a plugin reaching into its DOM would break on any redesign.
 * `focusin`/`focusout` on the document cover every element, including ones that do
 * not exist yet.
 *
 * Capture phase, so a handler that stops propagation cannot hide the change from
 * this: the reveal's correctness must not depend on the shell's event discipline.
 * @param listener - called on every focus change.
 * @returns the unsubscribe.
 */
function onUserFocusChange(listener: () => void): () => void {
  document.addEventListener('focusin', listener, true)
  document.addEventListener('focusout', listener, true)
  return () => {
    document.removeEventListener('focusin', listener, true)
    document.removeEventListener('focusout', listener, true)
  }
}

function readMountedSession(right: SidebarRightFace | undefined): string | undefined {
  try {
    // `getSnapshot()`, which is the store engine's own reader — the same one the
    // shell's React bindings call. Read outside a subscription on purpose: this is
    // a point-in-time question ("where is the user now"), not a value to render.
    const value = right?.mounted?.getSnapshot?.()
    return typeof value === 'string' && value !== '' ? value : undefined
  } catch {
    return undefined
  }
}

/** What one `/reveal` read established. */
export interface RevealReading {
  /** The newest sequence number. */
  seq: number
  /**
   * The conversation that produced it, when the Host can name one.
   *
   * Absent means "unknown", not "nobody": a Host too old to attribute a call, or
   * an execution with no agent on it. An unknown activity is treated as possibly
   * ours, because refusing to reveal on missing bookkeeping would turn a gap into
   * a feature that silently does nothing.
   */
  sessionId?: string
}

/**
 * Read the Host's counter of `browser_*` tool calls.
 *
 * A plain fetch rather than a route method, because this counter is not part of
 * the panel's own contract and belongs to the Host half alone; the panel does
 * not consume it anywhere else. The credentials travel because the Host's fence
 * is the same one every other route here answers behind.
 * @returns the newest reading, or undefined when the Host cannot say.
 */
async function readRevealSeq(): Promise<RevealReading | undefined> {
  try {
    const response = await fetch('/api/sidebrowser/reveal', { credentials: 'same-origin' })
    if (!response.ok) return undefined
    const body = await response.json() as { seq?: unknown, sessionId?: unknown }
    if (typeof body.seq !== 'number' || !Number.isFinite(body.seq)) return undefined
    return {
      seq: body.seq,
      ...(typeof body.sessionId === 'string' && body.sessionId !== '' ? { sessionId: body.sessionId } : {}),
    }
  } catch {
    // A watcher is a background nicety. A network blip, a Host too old to serve
    // the route, or a plugin being disabled mid-flight are all ordinary states,
    // and none of them is worth an error the user cannot act on.
    return undefined
  }
}

/** What the reveal watcher needs from the outside world. */
export interface RevealWatcherOptions {
  /** The Host's newest counter and the conversation it belongs to. */
  read: () => Promise<RevealReading | undefined>
  /** Whether the column is already showing its panel. */
  isExpanded: () => boolean
  /** Whether the user wants the column revealed automatically. */
  enabled: () => boolean
  /** Open this plugin's tab, which also expands the column. */
  open: () => void
  /**
   * The conversation this watcher belongs to, or undefined when it cannot be named.
   *
   * This is what keeps one chat's tool call out of another chat's sidebar. A panel
   * that knows which conversation it is in can ignore activity attributed to a
   * different one; a panel that cannot tell keeps the old behaviour, which is to
   * reveal — a gap in attribution must not silently disable the feature.
   */
  sessionId?: () => string | undefined
  /**
   * Whether the user is in the middle of something the reveal would interrupt.
   *
   * ## Why a reveal has to wait
   *
   * Expanding the column moves focus into it — that is the shell's own behaviour,
   * and it is right when the user asked for the column. It is wrong when the
   * AGENT asked on the user's behalf while the user was typing: the caret left the
   * message box mid-sentence, and the user reported exactly that, as "the cursor
   * position gets stolen".
   *
   * So a due reveal is HELD while this says yes, and performed as soon as it says
   * no. Nothing is lost: the work the agent did is still on screen when the
   * column opens, a moment later. What is avoided is yanking a half-written
   * prompt out from under someone.
   *
   * Absent means "never hold", which is the behaviour of a shell with nothing to
   * protect.
   */
  busy?: () => boolean
  /**
   * Called when a held reveal is still waiting, so the caller can stop holding it.
   *
   * Wired to the document's own focus changes: a user who has just clicked away
   * from the input is done, and waiting out a whole poll interval before showing
   * them the agent's work would be slow for no reason. The interval is the
   * backstop, not the mechanism.
   * @param listener - called when the user's activity state may have changed.
   * @returns the unsubscribe.
   */
  onBusyChange?: (listener: () => void) => () => void
  /** How often to ask, in milliseconds. */
  intervalMs?: number
}

/**
 * Watch for the agent driving the browser, and reveal the column when it does.
 *
 * ## Why it is a class and not a hook
 *
 * A `browser_*` tool call happens on the **Host**, and the only place the client
 * learns of it is a counter. The tab body that would host a hook is not rendered
 * at all while the column is collapsed, so anything hung on it would be watching
 * precisely when it matters. This lives beside the plugin instead, alive for
 * exactly as long as the plugin is.
 *
 * ## Why it does nothing while the column is open
 *
 * There is nothing to reveal. Asking anyway would spend a request every two
 * seconds forever, on a column that is already showing whatever the agent did.
 * The cadence is kept alive — not cancelled — because the column can collapse
 * again, and a watcher that had torn itself down would never notice.
 *
 * ## Why it never throws
 *
 * A failed read is a state, not an error: it backs off and asks again. This runs
 * for the lifetime of the plugin with nobody watching it, so a throw would
 * surface as an unhandled rejection in someone else's console, or — worse —
 * would stop the loop silently and leave the feature looking broken.
 */
export function createRevealWatcher(options: RevealWatcherOptions): { start: () => void; stop: () => void } {
  const interval = options.intervalMs ?? REVEAL_POLL_MS
  let handle: ReturnType<typeof setTimeout> | undefined
  let stopped = false
  let failures = 0
  let seen: number | undefined
  /**
   * Whether a reveal has been earned but not yet performed.
   *
   * The watermark is advanced at the moment the activity is seen, NOT when the
   * reveal finally happens: a second tool call during the hold must not queue a
   * second open, and a user who finishes typing must get exactly one column.
   */
  let owed = false
  let releaseBusy: (() => void) | undefined

  const arm = (delay: number): void => {
    if (stopped) return
    if (handle !== undefined) clearTimeout(handle)
    handle = setTimeout(() => {
      handle = undefined
      // Belt and braces around the catch inside `probe`: a timer callback has no
      // caller to receive a rejection, and one that escapes here would be an
      // unhandled rejection belonging to no one.
      void probe().catch(() => arm(REVEAL_BACKOFF_MAX_MS))
    }, delay)
  }

  const probe = async (): Promise<void> => {
    if (stopped) return
    let reading: RevealReading | undefined
    try {
      if (options.isExpanded()) {
        // The column is already showing; there is nothing to do, but the cadence
        // continues so a later collapse is noticed without a reload.
        arm(interval)
        return
      }
      reading = await options.read()
    } catch {
      // A read that throws is the same state as one that answers nothing, and
      // treating it as anything else would leak a rejection into whatever
      // scheduled this — which is `setTimeout`, so it would surface as an
      // unhandled rejection in someone else's console rather than here.
      reading = undefined
    }
    if (stopped) return
    if (reading === undefined) {
      failures += 1
      arm(Math.min(interval * 2 ** failures, REVEAL_BACKOFF_MAX_MS))
      return
    }
    failures = 0
    const seq = reading.seq
    // Only a *new* counter reveals. The value is repeated on every read until
    // the agent acts again, and re-revealing a column the user has since closed
    // by hand would be the watcher overriding a deliberate choice.
    if (seen === undefined) {
      // The first read seeds the watermark and reveals nothing: it is the state
      // the panel found, not something that just happened.
      seen = seq
    } else if (seq !== seen) {
      seen = seq
      // ...and only when the activity belongs to THIS conversation.
      //
      // ## The bug this prevents
      //
      // Every panel polls the same counter, so before this every panel revealed on
      // every conversation's `browser_*` call: a page the agent opened while
      // working in one chat appeared in the sidebar of whatever other chat the
      // user had open — and because opening a tab focuses the column, it took the
      // caret out of the message box the user was typing in.
      //
      // Absent attribution reveals, deliberately. An unknown activity may well be
      // ours, and a watcher that refused to act on missing bookkeeping would make
      // "the agent opened a page" quietly stop working on any Host that does not
      // set `exec.agent`. The one case suppressed is a POSITIVE statement that the
      // activity belongs to a different conversation.
      const mine = options.sessionId?.()
      const theirs = reading.sessionId
      if (mine === undefined || theirs === undefined || mine === theirs) {
        if (options.enabled()) owed = true
      }
    }
    // A reveal that is due but would interrupt goes out the moment the user is
    // free, so this tick ends here rather than opening a column under a
    // half-written prompt. See `busy`.
    if (owed) {
      if (options.busy?.() === true) {
        // Wait for the user rather than for the clock: `onBusyChange` fires on the
        // focus change that ends their turn, and `arm` below is still running as
        // the backstop for a shell that cannot report one.
        watchBusy()
      } else {
        owed = false
        options.open()
      }
    }
    arm(interval)
  }

  /**
   * Perform a held reveal as soon as the user stops being busy.
   *
   * Subscribed once per hold rather than once per watcher: the subscription is
   * only meaningful while something is waiting, and a permanent listener on the
   * document's focus events would be a cost borne for the whole session to answer
   * a question that is almost always "nothing is pending".
   */
  const watchBusy = (): void => {
    if (releaseBusy !== undefined || stopped) return
    const release = (): void => {
      if (stopped || !owed) return
      // Still busy: a focus event fires for every focus change, including ones
      // that land back inside the same input. Re-asking is the whole check.
      if (options.busy?.() === true) return
      owed = false
      releaseBusy?.()
      releaseBusy = undefined
      options.open()
    }
    releaseBusy = options.onBusyChange?.(release)
    // A shell with no focus events to offer has no way to release early, and the
    // poll interval is still there: leaving `releaseBusy` undefined makes the next
    // tick retry the check, which is the slow path rather than a dead end.
    if (releaseBusy === undefined) return
  }

  return {
    start: () => {
      stopped = false
      arm(0)
    },
    stop: () => {
      stopped = true
      if (handle !== undefined) {
        clearTimeout(handle)
        handle = undefined
      }
      // The hold's subscription outlives the watcher otherwise, and a released
      // reveal would open a column for a plugin that has been unloaded.
      releaseBusy?.()
      releaseBusy = undefined
      owed = false
    },
  }
}

/**
 * The dictionary key describing where a successful write landed.
 *
 * Three destinations and three different promises, so three different sentences:
 * telling a user their choice is saved to the DSH profile when it only reached
 * this browser would be the same lie as the switch that never saved at all, one
 * step further along.
 * @param where - the destination the write reported.
 * @returns the locale key that describes it.
 */
function savedKey(where: 'remote' | 'form' | 'local'): SideBrowserKey {
  if (where === 'remote') return 'panel.autoReveal.savedRemote'
  return where === 'local' ? 'panel.autoReveal.savedLocal' : 'panel.autoReveal.saved'
}

/**
 * The dictionary key naming why a settings write did not land.
 *
 * Takes the reason as a plain string rather than the union so the mapping can
 * be total at runtime: a failure mode added to the type without a sentence here
 * falls back to the generic one instead of rendering a raw key to a user.
 * @param reason - the reported failure.
 * @returns the locale key that explains it.
 */
function reasonKey(reason: string): SideBrowserKey {
  const keys: Record<string, SideBrowserKey> = {
    'no-form': 'panel.autoReveal.reason.noForm',
    unavailable: 'panel.autoReveal.reason.unavailable',
    refused: 'panel.autoReveal.reason.refused',
    failed: 'panel.autoReveal.reason.failed',
  }
  return keys[reason] ?? 'panel.autoReveal.reason.failed'
}

/**
 * Read the Host's own settings writer, or undefined when there is none.
 *
 * `ctx.remote` is optional and nested: the settings controller may be absent,
 * and the `settings` face may be absent even when the service is served, so
 * every level is checked and the result is total. This is what decides whether
 * a setting the user changes is persisted to the profile document or only kept
 * in this GUI, so it is read once at apply and never assumed to be there later.
 *
 * ## Why the read itself is guarded, and not only the service lookup
 *
 * `remote.settings` is a **nested** service, resolved by name rather than by
 * property, and this shell's context proxy answers an unresolvable one by
 * **throwing** (`cannot get property "remote.settings" without inject`) instead
 * of returning `undefined`. A deployment with no settings controller mounted
 * therefore leaves the name declared and unprovided, and the plain property
 * read is a live throw — one that would escape `apply` and take the whole web
 * shell's boot down with it, since a client plugin that throws during apply
 * fails its entry and the shell refuses to start. That is exactly what happened
 * here: the missing controller is a normal deployment, not an error.
 *
 * So a refusal is treated as "this shell serves no writer" and the caller falls
 * through to the next destination, which is what every other read in this file
 * already promises.
 * @param ctx - the client context.
 * @returns a writer, or undefined when no shell path is available.
 */
function remoteSettingsWriter(ctx: ClientContext | undefined): RemoteSettingsWriter | undefined {
  try {
    const remote = optionalService<{ settings?: { update?: RemoteSettingsWriter['update'] } }>(ctx, 'remote')
    const update = remote?.settings?.update
    if (typeof update !== 'function') return undefined
    return { update: (namespace, patch, revision) => update(namespace, patch, revision) }
  } catch {
    return undefined
  }
}

/**
 * Whether an address the browser reports counts as "there is already a page".
 *
 * `about:blank` is what a fresh tab shows and what Chrome reports before its
 * first committed navigation, so it is emptiness rather than a destination.
 */
export function hasRealPage(url: string | undefined): boolean {
  const trimmed = (url ?? '').trim()
  return trimmed !== '' && trimmed !== 'about:blank'
}

/**
 * What a tab body should do about navigation the first time it mounts.
 *
 * ## The bug this exists to prevent
 *
 * The panel used to navigate to `defaultUrl` on mount whenever the navigation
 * revision was above zero. Revealing the sidebar mounts this body, and the
 * translation popup reveals the sidebar before it opens its own page — so
 * pressing 翻译 fired two navigations 60ms apart, and the panel's won. The user
 * pressed Translate and landed on DeepSeek instead of the translation.
 *
 * Auto-reveal, added to make the sidebar *more* useful, was therefore the reason
 * a page changed under the user. The fix is the obvious one once stated: being
 * revealed is not being navigated.
 *
 * ## The rule
 *
 * - **A caller gave an address** (`openTab(kind, { params: { url } })`) — honour
 *   it. That is the caller asking for a page, and second-guessing it would break
 *   the documented behaviour.
 * - **Nobody gave an address** — fill the browser only if it is genuinely empty.
 *   Asking `/state` rather than guessing is the whole point: a guess is what
 *   turned a reveal into a hijack.
 *
 * ## Why a failed read navigates nothing
 *
 * A `/state` that fails is not evidence of an empty browser; it is evidence of
 * not knowing. Navigating on "I could not check" is the same bug wearing a
 * different hat, so an unreadable state leaves the page alone.
 *
 * @param options - the address the open carried, the revision, and the browser's
 *   current URL as an empty string when it could not be read.
 * @returns whether a navigation should be issued.
 */
export function shouldNavigateOnMount(options: {
  /** The address the open carried, or undefined when it carried none. */
  requestedUrl: string | undefined
  /** The browser's current URL, or undefined when `/state` could not answer. */
  currentUrl: string | undefined
}): boolean {
  if (options.requestedUrl !== undefined && options.requestedUrl !== '') return true
  // Unreadable state is not an empty browser.
  if (options.currentUrl === undefined) return false
  return !hasRealPage(options.currentUrl)
}

/**
 * Read the browser's current URL, treating any failure as "unknown".
 *
 * @param api - the route client.
 * @returns the URL, or undefined when the host could not be asked.
 */
async function readCurrentUrl(api: SideBrowserApi): Promise<string | undefined> {
  const result = await api.state().catch(() => undefined)
  if (result === undefined || !result.ok) return undefined
  return result.value.url
}

/**
 * The left-sidebar footer row: the open button, and the switch beside it that
 * says whether the column should reveal itself.
 *
 * The switch reads the live settings through the shared subscription rather than
 * capturing a value at apply time: a switch that showed a stale answer would be
 * worse than no switch, because the user would turn it back and see nothing
 * happen.
 *
 * @param props - the rail's own props; `wide` is false in the 56px rail, where
 *   there is room for the glyph and nothing else.
 * @returns the row.
 *
 * Exported for its own tests: the switch's contract is that its click stops
 * where the button's does not, and that cannot be asserted through the slot
 * framework without standing up the whole rail.
 */
export function SideBrowserFooterButton(props: { wide?: boolean }): React.ReactElement {
  const settings = useLiveSettings()
  const wide = props.wide !== false
  // What the last write did. Held rather than thrown away because a switch that
  // silently does nothing is what shipped the first time: the user clicked,
  // nothing moved, and nothing anywhere said why.
  const [note, setNote] = useState<{ tone: 'ok' | 'bad'; text: string } | undefined>(undefined)
  const noteTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  useEffect(() => () => {
    if (noteTimerRef.current !== undefined) clearTimeout(noteTimerRef.current)
  }, [])

  const flash = useCallback((tone: 'ok' | 'bad', text: string): void => {
    if (noteTimerRef.current !== undefined) clearTimeout(noteTimerRef.current)
    setNote({ tone, text })
    noteTimerRef.current = setTimeout(() => {
      noteTimerRef.current = undefined
      setNote(undefined)
    }, 4_000)
  }, [])

  const toggle = (
    <button
      type="button"
      role="switch"
      aria-checked={settings.autoReveal}
      aria-label={t('panel.autoReveal.label')}
      title={t('panel.autoReveal.hint')}
      className={css.footerToggle}
      data-on={settings.autoReveal ? 'true' : 'false'}
      onPointerDown={event => {
        // The switch and the button are one row and one pointer target. Without
        // this, a user turning auto-reveal *off* — the exact person who cares
        // most about the sidebar staying put — would have the column thrown open
        // by the very click meant to stop that.
        event.stopPropagation()
      }}
      onClick={event => {
        event.stopPropagation()
        void writeSetting('autoReveal', !settings.autoReveal).then(result => {
          // The switch only moves when something is genuinely stored, so what
          // is on screen is always what a reload will show.
          if (result.ok) {
            flash('ok', t(savedKey(result.where)))
            return
          }
          flash('bad', t('panel.autoReveal.failed', { reason: t(reasonKey(result.reason)) }))
        })      }}
    >
      {wide ? t('panel.autoReveal.short') : '⤢'}
    </button>
  )
  return (
    <div className={css.footerRow}>
      <button
        type="button"
        className={css.textButton}
        onClick={openSideBrowserTab}
      >
        {t('panel.title')}
      </button>
      {toggle}
      {note !== undefined && <span className={css.footerNote} data-tone={note.tone}>{note.text}</span>}
    </div>
  )
}

/**
 * An extra item in this tab's actions menu: force an explicit capture.
 *
 * The menu is the kit's and closes only on its own actions, so an item that
 * acts must dismiss it — otherwise it leaves a menu floating over the page the
 * action just revealed.
 * @param props - the tab whose menu is open, and the dismiss callback.
 * @returns the menu item.
 */
function SideBrowserTabMenuItem(props: Record<string, unknown>): React.ReactElement {
  const dismiss = props.dismiss as (() => void) | undefined
  return (
    <button
      type="button"
      className={css.textButton}
      onClick={() => {
        dismiss?.()
        // An explicit capture is what a user pressing this wants: the page as it
        // is now, not as it was on the last poll.
        void api.screenshot()
      }}
    >
      {t('panel.nav.reload')}
    </button>
  )
}

/**
 * Profile entry ids this package's row carries, most likely first.
 *
 * Re-exported from `settings-card.tsx`, which now owns the list: a durable
 * write derives its namespace from the first entry, and a write that named a
 * different id than the registration would land in the wrong profile document
 * with nothing at runtime to say so.
 */
export { SETTINGS_ENTRY_IDS }

/**
 * The settings every surface currently sees.
 *
 * Re-exported from `settings-card.tsx`, where the feed now lives, so this
 * module stays the one place a caller imports the plugin's surfaces from — and
 * so the tests that assert the Host's values reach the browser half keep
 * working against an unchanged import.
 * @returns the stored settings.
 */
export { readCurrentSettings }

/**
 * Register this plugin's dictionaries.
 *
 * `ctx.locale` comes from the locale plugin, whose type merge is not present in
 * every build of this package, so it is reached structurally. A deployment
 * without the locale service is not an error: the module-level
 * document-language fallback in `locales.ts` takes over.
 * @param ctx - the client context.
 * @returns a disposer, or undefined when no locale service is present.
 */
function registerDictionaries(ctx: ClientContext): (() => void) | undefined {
  const locale = (ctx as unknown as {
    locale?: {
      register(ns: string, dictionaries: { zh: unknown; en: unknown }): () => void
      bind(ns: string): (key: string, params?: Record<string, string>) => string
    }
  }).locale
  if (locale === undefined) return undefined
  try {
    const dispose = locale.register(NS, { zh, en })
    // Wire the SDK translate seat so a language change reaches an
    // already-mounted panel with the next render, instead of needing a reload.
    setRuntimeTranslate(locale.bind(NS) as (key: SideBrowserKey, params?: Record<string, string>) => string)
    return dispose
  } catch {
    return undefined
  }
}

/**
 * Mount the side browser.
 *
 * Every registration happens inside `ctx.effect`, so the loader's unload or hot
 * reload removes them together and a rebuilt bundle can claim the same seats
 * again in the same page.
 * @param ctx - the client root context.
 */
export function apply(ctx: ClientContext): void {
  // A duplicated client injection (the module factory running twice in one
  // page) would otherwise mount two tab bodies and two popup hosts. The flag
  // lives on globalThis so independent factory runs still share one guard.
  const globals = globalThis as { __dshSideBrowserApplied?: boolean }
  if (globals.__dshSideBrowserApplied === true) return
  globals.__dshSideBrowserApplied = true
  ctx.effect(() => () => {
    globals.__dshSideBrowserApplied = undefined
  }, 'sidebrowser: apply claim')

  clientContext = ctx

  // The popup's two page-backed actions reveal the column through this, rather
  // than importing the open function from this module — which would be a cycle
  // between the file that renders the popup and the file that renders its host.
  setRevealHandler(openSideBrowserTab)

  // Copy first: every surface below renders through `t`, and a first render
  // before the dictionaries exist would show raw keys to the user.
  ctx.effect(() => registerDictionaries(ctx) ?? (() => {}), 'sidebrowser: dictionaries')

  // Settings come from the Host, which is where they actually live: it owns the
  // schema and the volatile fields, and serves them at
  // `/api/sidebrowser/config`. The settings CARD still binds through
  // `configForms` so a Host that serves it stays editable, but that service is
  // absent from every shipped DSH package today - depending on it alone meant
  // the browser ran on compiled-in defaults no matter what the Host held, which
  // is why a chosen translation site or capture interval never took effect.
  const settingsForm = bindSettingsForm(ctx, SETTINGS_ENTRY_IDS)
  // A Host that serves no configuration form - which is every shipped DSH
  // package today - leaves the form "unavailable", and a subscription to it can
  // only ever yield the client's own defaults. In that case the Host's
  // `/api/sidebrowser/config` is the only source of the real values, so it
  // becomes the feed. When a form IS served, it stays authoritative for editing
  // and the config read only refreshes it.
  const formAvailable = settingsForm.getSnapshot().status !== 'unavailable'
  // Read and write are bound together, so no surface can render a toggle from
  // one source and save it to another. The Host's own settings writer comes
  // first when it exists: it is the only path that persists to the profile
  // document, so a change made here follows the user to another machine.
  bindSettingsFace(
    formAvailable ? createSettingsSubscription(settingsForm) : hostSettingsFeed,
    settingsForm,
    remoteSettingsWriter(ctx),
  )
  const routes = api
  if (routes !== undefined) {
    void loadHostSettings(routes)
  }

  const slots = slotRegistry(ctx)
  if (slots === undefined) {
    // No slot registry means no shell to contribute to. The popup host below
    // still mounts, which is the more useful half on its own.
    console.warn('[dsh-sidebrowser] the slot registry is unavailable; the sidebar tab will not render')
  }

  // --- Stage one: the tab type --------------------------------------------
  const registry = optionalService<{
    register(definition: SidebarRightTabDefinition): () => void
  }>(ctx, 'sidebarRightTabs')
  if (registry !== undefined) {
    try {
      registry.register(sideBrowserDefinition())
    } catch (error) {
      // A kind or id collision with another plugin is a wiring mistake worth
      // surfacing loudly, but it must not stop the popup from mounting.
      console.error('[dsh-sidebrowser] tab type registration failed:', error)
    }
  }

  if (slots !== undefined) {
    // --- Stage two: the tab body, keyed by the definition's own id --------
    // The registry contract is explicit: the `id` is also the key the type's
    // body and title register under. Using the kind here would leave the seat
    // with no occupant and the tab rendering "nothing can view this".
    ctx.effect(() => slots.inject('sidebar.right.pane.tab', () => slots.register({
      name: 'sidebar.right.pane.tab',
      key: SIDEBROWSER_TAB_ID,
      inject: () => ({
        // The framework-injected hook factory turns a tab's record into a live
        // subscription; the body reads it as `useSidebarRightTabInfo`.
        hooks: {
          tabInfo: (_standard: unknown, useTabInfo: UseSidebarRightTabInfo) => useTabInfo,
        },
      }),
    }, SideBrowserTabBody)), 'sidebrowser: tab body')

    ctx.effect(() => slots.inject('sidebar.right.pane.tab.title', () => slots.register({
      name: 'sidebar.right.pane.tab.title',
      key: SIDEBROWSER_TAB_ID,
    }, SideBrowserTabTitle)), 'sidebrowser: tab title')

    // --- The tab's own menu item -----------------------------------------
    // A list seat takes no key, so the entry identifies itself by id and is
    // rendered for every tab; its own label is what the user reads.
    ctx.effect(() => slots.inject('sidebar.right.tab.menu.item', () => slots.register({
      name: 'sidebar.right.tab.menu.item',
      id: 'sidebrowser-capture',
      order: 10,
      label: () => t('panel.nav.reload'),
    }, SideBrowserTabMenuItem)), 'sidebrowser: tab menu item')

    // --- The discoverable trigger ----------------------------------------
    // One row carrying both the open button and the auto-reveal switch, because
    // the switch modifies what the button beside it does and splitting them
    // across two rail entries would make that relationship a guess.
    ctx.effect(() => slots.inject('sidebar.footer.action', () => slots.register({
      name: 'sidebar.footer.action',
      id: 'sidebrowser-open',
      order: 30,
      label: () => t('panel.title'),
    }, SideBrowserFooterButton)), 'sidebrowser: footer row')

    // --- The settings card ------------------------------------------------
    // A contribution, not an assumption: `slots.inject` declares "when a
    // `settings.section` seat exists, fill it", so on a Host whose settings page
    // declares no such seat the callback simply never fires and this costs
    // nothing. It does NOT exist in the shipped client packages as of
    // dsh-client-ui-* 0.2.0-rc.2 — so today the card is unreachable from the
    // settings page, and the plugin is configured through its cordis patch row
    // instead. The registration is kept so the card lights up on the first Host
    // that does declare the seat, rather than needing the whole surface redone.
    ctx.effect(() => slots.inject('settings.section', () => slots.register({
      name: 'settings.section',
      id: 'sidebrowser',
      order: 120,
      label: () => t('settings.title'),
      locale: NS,
      inject: (): Record<string, unknown> => ({ form: settingsForm }),
    }, SideBrowserSettingsCard as never)), 'sidebrowser: settings card')
  }

  ctx.effect(() => () => {
    // Release the module-scoped references so a rebuilt bundle in the same page
    // does not read a form belonging to a dead fiber.
    releaseSettingsFace()
    setRevealHandler(undefined)
    clientContext = undefined
  }, 'sidebrowser: module state')

  // --- The selection mini-popup -------------------------------------------
  // A document-level host of its own: the popup listens for selections across
  // the whole conversation, which no component inside the shell's own tree can
  // do reliably. It is mounted through a dedicated root so its lifetime is
  // exactly this fiber's.
  const host = document.createElement('div')
  host.setAttribute('data-dsh-sidebrowser', '')
  document.body.appendChild(host)
  const root = createRoot(host)
  const renderPopup = (): void => {
    const current = readEffectiveSettings()
    root.render(
      <SelectionHost
        enabled={current.selectionPopup}
        api={api}
        engine={engineFor(current.translationEngine)}
        targetLanguage={current.targetLanguage}
        answerTimeoutMs={ANSWER_TIMEOUT_MS}
      />,
    )
  }
  renderPopup()
  ctx.effect(() => {
    const unsubscribe = subscribeSettings(renderPopup)
    return () => {
      unsubscribe()
      // Unmount before removing the host node: React refuses to unmount from a
      // container that is already detached, and a bare `remove()` would leave
      // the root's listeners attached to an orphaned tree.
      root.unmount()
      host.remove()
    }
  }, 'sidebrowser: selection popup')

  // --- Revealing the column on its own --------------------------------------
  // Lives here, beside the plugin, rather than on a component: the tab body is
  // not rendered at all while the column is collapsed, so a watcher hung on it
  // would be watching exactly when it matters least.
  ctx.effect(() => {
    const right = optionalService<SidebarRightFace>(ctx, 'sidebarRight')
    const watcher = createRevealWatcher({
      read: readRevealSeq,
      isExpanded: () => right?.isExpanded() === true,
      enabled: () => readEffectiveSettings().autoReveal,
      open: openSideBrowserTab,
      // Which conversation the column is showing.
      //
      // `sidebarRight.mounted` is the Session on screen, and it is the right
      // answer rather than the tab record's own session: the question is "is the
      // activity the agent just did visible HERE", and "here" is whatever
      // conversation the user is looking at. Read live rather than captured, so a
      // user who switches conversations between two polls is judged against where
      // they are, not where they were.
      sessionId: () => readMountedSession(right),
      // And do not take the caret out of a prompt the user is writing.
      busy: userIsTyping,
      onBusyChange: onUserFocusChange,
    })
    watcher.start()
    return () => { watcher.stop() }
  }, 'sidebrowser: reveal watcher')
}

export { SideBrowserSettingsCard }
export type { SideBrowserSettings }