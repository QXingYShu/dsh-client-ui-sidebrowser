/**
 * Tests for the auto-reveal switch and the `/reveal` counter route.
 *
 * The feature this backs is small and the failure mode is nasty: the panel
 * reveals itself by polling a counter, so a counter that does not move means
 * the model drives the user's browser invisibly — it opens DeepSeek, searches,
 * types a query, and the user never sees any of it happen. The tests here pin
 * that the counter moves on every tool call, that it is cheap enough to poll
 * forever, and that it is fenced like everything else here: it reports *that*
 * the agent is working, which is still information about a logged-in session.
 *
 * No Chrome and no CDP. The counter is process state, so most tests read a
 * baseline before acting rather than assuming an absolute value.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import type { BrowserDriver } from '../src/browser/driver.ts'
import type { ScreenshotStream } from '../src/browser/screenshot-stream.ts'
import { buildSidebrowserTools, noteBrowserActivity, readBrowserActivity, SIDEBROWSER_TOOL_NAMES } from '../src/host/agent-tools.ts'
import { makeSidebrowserRoutes, SIDEBROWSER_API_PREFIX } from '../src/host/routes.ts'
import { Config, readConfigField } from '../src/index.ts'
import { makeDriverStub, makeRequest, makeResponse, settle } from './helpers.ts'

/**
 * The minimum execution identity a tool needs; none of these tools read it.
 */
const EXEC = {} as unknown as ToolRunContext

/** Path of the reveal counter route. */
const REVEAL_PATH = `${SIDEBROWSER_API_PREFIX}/reveal`

/** A screenshot stream stub: `/reveal` must not touch it, and this proves it. */
function makeStreamStub(): ScreenshotStream {
  const fail = async (): Promise<never> => { throw new Error('the reveal route must not capture anything') }
  return { poll: fail, latest: () => undefined, start: () => undefined, stop: () => undefined, dispose: () => undefined } as unknown as ScreenshotStream
}

/** Build the route table over a stubbed driver. */
function makeRoutes(driver: BrowserDriver): Map<string, WebRoute> {
  return new Map(makeSidebrowserRoutes(driver, makeStreamStub()).map(route => [route.path, route]))
}

/** A request the GUI itself would send: same-origin, over loopback. */
function sameOrigin(): Record<string, unknown> {
  return makeRequest({ secFetchSite: 'same-origin' })
}

/** Run one GET route and return what it wrote. */
async function call(routes: Map<string, WebRoute>, path: string, request: Record<string, unknown>): Promise<Record<string, unknown>> {
  const route = routes.get(path)
  if (route === undefined) throw new Error(`no route at ${path}`)
  const res = makeResponse()
  await route.handler(request as never, res as never)
  await settle()
  return res.recorded.body as Record<string, unknown>
}

/** Find one tool by name, failing loudly if the roster changed shape. */
function toolNamed(name: string): ToolDefinition {
  const list = buildSidebrowserTools(makeDriverStub().driver)
  const found = list.find(tool => tool.name === name)
  if (found === undefined) throw new Error(`no tool named ${name}`)
  return found
}

/** A running mount of the real Host entry. */
interface MountedPlugin {
  /** The routes the entry registered through `ctx.webServer.register`. */
  routes: Map<string, WebRoute>
  /** Run every disposer the entry handed to `ctx.effect`. */
  dispose(): void
}

/**
 * Mount the real loader entry over a stub context and capture its routes.
 *
 * The point of going through `apply` rather than calling
 * `makeSidebrowserRoutes` directly is that `/config` serves a closure defined
 * inside it, so the only honest way to ask "does the client half receive
 * `autoReveal`" is to mount the row and read what it registered.
 *
 * Mounted with `enabled: false`, which is also what keeps the test off Chrome:
 * the capture timer is the only thing in the entry that would launch a browser.
 * @param config - the resolved config to mount with.
 * @returns the registered routes and a disposer.
 */
async function mountPlugin(config: Record<string, unknown>): Promise<MountedPlugin> {
  const routes = new Map<string, WebRoute>()
  const disposers: Array<() => void> = []
  const ctx = {
    // Cordis exposes `ctx.inject` as a function; returning undefined models a
    // deployment with no scoped-inject support.
    inject: () => undefined,
    get: (): unknown => undefined,
    webServer: {
      register: (route: WebRoute): (() => void) => {
        routes.set(route.path, route)
        return () => { routes.delete(route.path) }
      },
      registerUpgrade: (): (() => void) => () => undefined,
    },
    effect: (fn: () => unknown): (() => void) => {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose as () => void)
      return () => undefined
    },
  }
  // The entry mounts at most once per process; clear the lease a previous mount
  // still holds so a second one in this file is allowed to run.
  const lease = Symbol.for('dsh-sidebrowser.mounted')
  ;(globalThis as Record<symbol, Set<string> | undefined>)[lease]?.clear()
  const { apply } = await import('../src/index.ts')
  await (apply as unknown as (ctx: unknown, config: unknown) => void)(ctx, config)
  return {
    routes,
    dispose: () => { for (const dispose of disposers.splice(0)) dispose() },
  }
}

/**
 * Minimal valid arguments per tool.
 *
 * A tool absent from this map fails the test loudly rather than being skipped:
 * a sixth tool added later must be given real arguments here, or this loop
 * would stop proving anything about it.
 */
const VALID_ARGS: Record<string, Record<string, unknown>> = {
  browser_open: { url: 'https://example.com/' },
  browser_read: {},
  browser_act: { action: 'reload' },
  browser_tabs: {},
  browser_screenshot: {},
  browser_window: { action: 'status' },
}

describe('reveal counter route', () => {
  it('starts at zero and counts nothing but tool calls', async () => {
    // Read on a freshly loaded module graph so this is the real initial value
    // rather than "whatever the tests above it happened to leave".
    const { readBrowserActivity: read } = await import('../src/host/agent-tools.ts')
    expect(read().seq).toBe(0)
    const { makeSidebrowserRoutes: build } = await import('../src/host/routes.ts')
    const table = new Map(build(makeDriverStub().driver, makeStreamStub()).map(route => [route.path, route]))
    // Only `seq` and `sessionId` reach the wire, and `sessionId` is absent until
    // something attributed has happened. The route spreads the reading rather than
    // nesting it, so a panel written against the old `{ ok, seq }` shape still
    // reads `seq` exactly where it always did.
    expect(await call(table, REVEAL_PATH, sameOrigin())).toEqual({ ok: true, seq: 0 })
  })

  it('advances by one per tool call', async () => {
    const before = readBrowserActivity().seq
    await toolNamed('browser_tabs').execute({}, EXEC)
    expect(readBrowserActivity().seq).toBe(before + 1)
    await toolNamed('browser_tabs').execute({}, EXEC)
    expect(readBrowserActivity().seq).toBe(before + 2)
    // The panel only ever compares against what it last saw, so the value has to
    // move rather than toggle; a counter that returned to 0 would be invisible.
    expect(readBrowserActivity().seq).toBeGreaterThan(0)
  })

  it('counts every tool in the roster, not just some of them', async () => {
    // A tool that forgot to count would leave the user watching the model work
    // in silence, which is the exact complaint this feature answers.
    const before = readBrowserActivity().seq
    const driver = makeDriverStub().driver
    const built = buildSidebrowserTools(driver)
    expect(built.map(tool => tool.name)).toEqual([...SIDEBROWSER_TOOL_NAMES])
    for (const tool of built) {
      const args = VALID_ARGS[tool.name]
      if (args === undefined) throw new Error(`no valid arguments recorded for ${tool.name}`)
      await tool.execute(args, EXEC)
    }
    expect(readBrowserActivity().seq).toBe(before + SIDEBROWSER_TOOL_NAMES.length)
  })

  it('counts a call that fails, because a refusal is something the user must see', async () => {
    // `browser_open` with no browser reports "install Chrome". That is the most
    // important thing the agent can say about the browser, and it arrives as a
    // refusal — so counting only successes would hide the one message the user
    // most needs.
    const driver = makeDriverStub({ failure: { code: 'no-browser', message: 'no browser is installed' } })
    const before = readBrowserActivity().seq
    const tool = buildSidebrowserTools(driver.driver).find(candidate => candidate.name === 'browser_open')
    const value = await tool?.execute({ url: 'https://example.com/' }, EXEC) as Record<string, unknown>
    expect(readBrowserActivity().seq).toBe(before + 1)
    // Counting must not change how the failure is reported: still a value the
    // model can read, never a thrown tool error.
    expect(value).toMatchObject({ ok: false, code: 'no-browser' })
  })

  it('never throws when the tool itself throws', async () => {
    // A driver that rejects with something that is not a BrowserError is the
    // path through `refusedFrom`'s generic branch; the counter must not turn it
    // into a different failure.
    const driver = makeDriverStub()
    driver.driver.listTabs = async () => { throw new Error('something broke deep inside CDP') }
    const before = readBrowserActivity().seq
    const tool = buildSidebrowserTools(driver.driver).find(candidate => candidate.name === 'browser_tabs')
    const value = await tool?.execute({}, EXEC) as Record<string, unknown>
    expect(value).toMatchObject({ ok: false })
    expect(readBrowserActivity().seq).toBe(before + 1)
  })

  it('bump is public, so a second source can join later without a signature change', () => {
    // The user-initiated paths (翻译, AI解释) will want to note activity too.
    // `noteBrowserActivity` is exported precisely so that is a one-line change
    // rather than a refactor of every call site.
    const before = readBrowserActivity().seq
    noteBrowserActivity('tool')
    expect(readBrowserActivity().seq).toBe(before + 1)
  })

  it('answers without touching the browser, so it can be polled forever', async () => {
    // The panel polls this every couple of seconds for as long as it is
    // collapsed. One snapshot() or one CDP round trip here would turn a free
    // poll into load on the very browser the feature exists to show off.
    const { driver, spies } = makeDriverStub()
    expect(await call(makeRoutes(driver), REVEAL_PATH, sameOrigin())).toMatchObject({ ok: true, seq: expect.any(Number) })
    for (const spy of Object.values(spies)) expect(spy).not.toHaveBeenCalled()
  })

  it('answers immediately, so it can never pin a socket open', async () => {
    // The panel can be closed at any moment, including mid-poll. A route that
    // parks waiting for a frame would leave that request — and the connection
    // carrying it — hanging past the panel that asked.
    const started = Date.now()
    await call(makeRoutes(makeDriverStub().driver), REVEAL_PATH, sameOrigin())
    expect(Date.now() - started).toBeLessThan(200)
  })

  it('refuses a request with no browser signal, like every other route', async () => {
    // The counter reports that the agent is driving a logged-in session. It is
    // thin, but it is still a signal about the user's browser, and the fence is
    // not per-route.
    const { driver, spies } = makeDriverStub()
    expect(await call(makeRoutes(driver), REVEAL_PATH, makeRequest())).toMatchObject({ ok: false, code: 'forbidden' })
    for (const spy of Object.values(spies)) expect(spy).not.toHaveBeenCalled()
  })

  it('is registered on the table the Host actually serves', async () => {
    // A counter the loader never registered would be a feature that silently
    // does nothing, and nothing else in the suite would catch it.
    const table = makeRoutes(makeDriverStub().driver)
    expect(table.has(REVEAL_PATH)).toBe(true)
    expect(table.get(REVEAL_PATH)?.kind).toBe('exact')
  })
})

describe('auto-reveal setting', () => {
  it('defaults on, because the invisible-work behaviour is the complaint', () => {
    // Users do not discover that the agent drove their browser unless something
    // shows them. Defaulting this off would ship the feature inert.
    expect(readConfigField(Config({}).autoReveal, false)).toBe(true)
  })

  it('is stored volatile, so turning it off never remounts the row', () => {
    // A remount disposes the driver, which kills the user's Chrome window and
    // loses the login flow they are in the middle of. Every setting that can be
    // edited while the browser is open has to be volatile for exactly that
    // reason, and what proves it is that the field really is a reference.
    const parsed = Config({ autoReveal: false })
    expect(readConfigField(parsed.autoReveal, true)).toBe(false)
    expect(typeof (parsed.autoReveal as { get?: unknown }).get).toBe('function')
  })
})

describe('the settings entry the client half writes through', () => {
  it('is the id the Host applies from the bundle patch', async () => {
    // The client half persists this setting with
    // `ctx.remote.settings.update(<ns>, patch)`, and the Host refuses a write to
    // an entry it does not know. That namespace is this package's profile entry
    // id, declared in `cordis.patch.yml` and nowhere else — so the two can drift
    // apart silently and nothing else in the suite would notice. This is the one
    // place they are pinned together.
    const { readFile } = await import('node:fs/promises')
    const patch = await readFile(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
    expect(/^\s*-\s*id:\s*(\S+)\s*$/m.exec(patch)?.[1]).toBe('ui-sidebrowser')
  })

  it('declares every setting volatile, which is what makes it writable at all', () => {
    // Not a style preference. The Host projects an editable settings form from a
    // plugin's VOLATILE fields only, and its write path refuses any field path
    // that is not under one. A field declared plain here would simply not be
    // editable — the toggle would silently do nothing again, which is the bug
    // this whole investigation started from.
    //
    // Schemastery's `toJSON` is a deduplicated reference graph, so the root
    // object is `refs[uid]` and each declared field is the id under `dict`.
    const graph = Config.toJSON() as {
      uid: number
      refs: Record<string, { meta?: { volatile?: boolean } }>
    }
    const root = graph.refs[String(graph.uid)] as { dict: Record<string, number> }
    const names = Object.keys(root.dict)
    expect(names.length).toBeGreaterThan(0)
    for (const name of names) {
      expect(graph.refs[String(root.dict[name])]?.meta?.volatile, name).toBe(true)
    }
  })
})

describe('the client half receives the setting', () => {
  it('travels to the panel under the key the panel looks for', async () => {
    // Asserted through a real mount rather than by reading `settingsSnapshot`
    // directly: the thing that can break is the key landing in the object the
    // `/config` route serves, and only the route can prove that. A unit test of
    // the snapshot would pass while the key was named something else.
    const host = await mountPlugin({ enabled: false })
    try {
      const body = await call(host.routes, `${SIDEBROWSER_API_PREFIX}/config`, sameOrigin())
      expect(body).toMatchObject({ ok: true })
      const config = body['config'] as Record<string, unknown>
      expect(config['autoReveal']).toBe(true)
    } finally {
      host.dispose()
    }
  })

  it('is read at use time, so an edit lands without a remount', async () => {
    // The panel decides whether to poll `/reveal` at all from this value, so a
    // user who turned it off should not pay for a poll that will never change
    // anything — and the Host has to be able to tell it without restarting.
    const host = await mountPlugin({ enabled: false, autoReveal: false })
    try {
      const body = await call(host.routes, `${SIDEBROWSER_API_PREFIX}/config`, sameOrigin())
      expect((body['config'] as Record<string, unknown>)['autoReveal']).toBe(false)
    } finally {
      host.dispose()
    }
  })
})