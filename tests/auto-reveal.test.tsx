// @vitest-environment jsdom
/**
 * Tests for the auto-reveal feature: the switch beside the footer button, the
 * two triggers that consult it, and the watcher that notices the agent driving
 * the browser.
 *
 * The feature exists because of a specific complaint — the sidebar never came
 * out on its own — so what is asserted here is the behaviour that complaint
 * names, and the one trap that ships with it: a switch whose own click opens the
 * very column the user is trying to stop.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { maybeRevealSideBrowser, setRevealHandler } from '../src/client/selection-popup.tsx'
import { createRevealWatcher, hasRealPage, shouldNavigateOnMount, SideBrowserFooterButton } from '../src/client/surfaces.tsx'
import {
  bindSettingsFace,
  clearOverride,
  createSettingsSubscription,
  DEFAULT_SETTINGS,
  effectiveSettings,
  readEffectiveSettings,
  releaseSettingsFace,
  writeSetting,
  type ConfigFormFace,
  type EffectiveSettings,
  type RemoteSettingsWriter,
  type SideBrowserSettings,
  type SettingsSubscription,
} from '../src/client/settings-card.tsx'

/**
 * A form that reports itself unavailable and refuses every write.
 *
 * This is the real deployment: `ctx.configForms` is served by no published DSH
 * package, so `bindSettingsForm` returns exactly this. It is the object the dead
 * switch was writing through.
 */
function unavailableForm(writes: Array<{ field: string; value: unknown }>): ConfigFormFace<SideBrowserSettings> {
  return {
    getSnapshot: () => ({ status: 'unavailable', value: undefined, writable: false }),
    subscribe: () => () => {},
    set: async () => false,
    unset: async () => false,
    mutate: async ops => {
      writes.push(...ops.map(op => ({ field: op.field, value: op.value })))
      return false
    },
  }
}

/** The same thing, for cases that only need the refusal and not the recording. */
function unavailableFeed(): ConfigFormFace<SideBrowserSettings> {
  return unavailableForm([])
}

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/** The feed a real deployment has when `configForms` is served by nothing. */
function noFormFeed(settings: SideBrowserSettings = {}): SettingsSubscription {
  return {
    read: () => settings,
    // No publisher. The Host's `/config` is read once at apply time, which is
    // exactly the shape that let the dead switch look alive.
    subscribe: () => () => {},
  }
}
/**
 * A feed whose value a test can move the way `/config` moves: on every
 * `set`, it publishes, which is the Host announcing it re-read its document.
 */
function movableFeed(initial: SideBrowserSettings = {}): SettingsSubscription & { set: (next: SideBrowserSettings) => void } {
  let current = initial
  const listeners = new Set<(settings: EffectiveSettings) => void>()
  return {
    read: () => current,
    subscribe: listener => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    set: next => {
      current = next
      for (const listener of [...listeners]) listener(effectiveSettings(current))
    },
  }
}

// The override store is deliberately global, so every test starts from empty:
// a leftover override from one case would win over the next case's feed and
// turn a passing assertion into a mystery.
beforeEach(() => { localStorage.clear() })
afterEach(() => { releaseSettingsFace(); setRevealHandler(undefined) })

/** A form that records writes and lets a test republish a value. */
function fakeForm(initial: SideBrowserSettings = {}): {
  form: ConfigFormFace<SideBrowserSettings>
  writes: Array<{ field: string; value: unknown }>
  publish: (next: SideBrowserSettings) => void
} {
  let value = initial
  let revision = 1
  const listeners = new Set<() => void>()
  const recorded: Array<{ field: string; value: unknown }> = []
  const form: ConfigFormFace<SideBrowserSettings> = {
    getSnapshot: () => ({ status: 'ready', value, writable: true, revision }),
    subscribe: listener => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    set: async () => true,
    unset: async () => true,
    mutate: async ops => {
      revision += 1
      value = { ...value }
      recorded.push(...ops.map(op => ({ field: op.field, value: op.value })))
      for (const op of ops) {
        if (op.op === 'set') value = { ...value, [op.field]: op.value }
      }
      for (const listener of [...listeners]) listener()
      return true
    },
  }
  return {
    form,
    get writes() { return recorded },
    publish: next => {
      value = next
      for (const listener of [...listeners]) listener()
    },
  }
}

/**
 * Mount a component and hand back its DOM plus the disposer.
 *
 * `act` rather than a chain of `setTimeout(0)` waits: the switch's state comes
 * from a subscription, so a test that only rendered it would assert a snapshot
 * taken before the form ever answered.
 */
async function mount(node: React.ReactElement): Promise<{ html: () => string; dispose: () => void }> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  await act(async () => { root.render(node) })
  return {
    html: () => container.innerHTML,
    dispose: () => {
      act(() => { root.unmount() })
      container.remove()
    },
  }
}

describe('auto-reveal setting', () => {
  it('defaults to on, so a user has to turn it off rather than on', () => {
    // The complaint was a sidebar that never appeared. Shipping the opposite
    // default would mean every user starts with the old complaint again.
    expect(DEFAULT_SETTINGS.autoReveal).toBe(true)
    expect(effectiveSettings(undefined).autoReveal).toBe(true)
    expect(effectiveSettings({ autoReveal: false }).autoReveal).toBe(false)
  })

  it('persists through the Host settings API when the shell has one', async () => {
    // The real primary path. `ctx.remote.settings.update` is the only one of the
    // three that writes to the profile document, so it is the one a change made
    // here follows the user on with.
    const calls: Array<{ namespace: string; patch: Record<string, unknown> }> = []
    bindSettingsFace(
      noFormFeed({ autoReveal: true }),
      unavailableForm([]),
      {
        update: (namespace, patch) => {
          calls.push({ namespace, patch })
          return Promise.resolve(true)
        },
      },
    )
    expect(await writeSetting('autoReveal', false)).toEqual({ ok: true, where: 'remote' })
    // Addressed by this plugin's profile entry id — the same `cordis.patch.yml`
    // row the registration uses, so the write and the registration cannot drift.
    expect(calls).toEqual([{ namespace: 'ui-sidebrowser', patch: { autoReveal: false } }])
    expect(readEffectiveSettings().autoReveal).toBe(false)
    // A durable write needs no local copy, and having one would quietly make a
    // profile change look machine-local for ever after.
    expect(localStorage.length).toBe(0)
  })

  it('prefers the Host over the form, and never downgrades a durable path', async () => {
    // The order is the whole design: most durable first, so a shell that offers
    // the profile document never quietly drops a setting into this browser.
    const served = fakeForm({ autoReveal: true })
    const calls: string[] = []
    bindSettingsFace(
      createSettingsSubscription(served.form),
      served.form,
      { update: namespace => { calls.push(namespace); return Promise.resolve(undefined) } },
    )
    expect(await writeSetting('autoReveal', false)).toEqual({ ok: true, where: 'remote' })
    // The form was never asked: it is not consulted once the Host accepted.
    expect(calls).toEqual(['ui-sidebrowser'])
    expect(served.form.getSnapshot().value?.autoReveal).toBe(true)
  })

  it('treats a refusing or throwing Host API as a step, not a crash', async () => {
    const refused: string[] = []
    bindSettingsFace(noFormFeed({ autoReveal: true }), unavailableForm([]), {
      update: namespace => { refused.push(namespace); return Promise.resolve(false) },
    })
    expect(await writeSetting('autoReveal', false)).toEqual({ ok: true, where: 'local' })

    releaseSettingsFace()
    bindSettingsFace(noFormFeed({ autoReveal: true }), unavailableForm([]), {
      update: () => Promise.reject(new Error('the settings controller is not ready')),
    })
    // A throwing Host API leaves the switch working rather than breaking it.
    expect(await writeSetting('autoReveal', true)).toEqual({ ok: true, where: 'local' })
    expect(readEffectiveSettings().autoReveal).toBe(true)
    expect(refused).toEqual(['ui-sidebrowser'])
  })

  it('brings the Host path back on a reload, and the local fallback with it', async () => {
    // The incident restated against the real path: the value is in the profile
    // document, so a reload reads it back from there rather than from this GUI.
    // Only the read survives; the pending display cache does not.
    let stored: Record<string, unknown> = {}
    bindSettingsFace(noFormFeed({ autoReveal: true }), unavailableForm([]), {
      update: (_namespace, patch) => {
        stored = { ...stored, ...patch }
        return Promise.resolve(true)
      },
    })
    expect(await writeSetting('autoReveal', false)).toEqual({ ok: true, where: 'remote' })
    expect(readEffectiveSettings().autoReveal).toBe(false)

    // "Restart": the profile document is re-read, and it carries the change.
    releaseSettingsFace()
    expect(readEffectiveSettings().autoReveal).toBe(true)
    bindSettingsFace(noFormFeed(stored as SideBrowserSettings), unavailableForm([]), undefined)
    expect(readEffectiveSettings().autoReveal).toBe(false)
    expect(localStorage.length).toBe(0)
  })

  it('never lets the display cache outlive the truth it was covering', async () => {
    // The cache exists so a save that worked still moves the switch. Its whole
    // justification is the window before the Host re-reads — so the moment the
    // Host announces a fresh read, the cache has to lose.
    const feed = movableFeed({ autoReveal: true })
    bindSettingsFace(feed, unavailableFeed(), { update: () => Promise.resolve(true) })
    expect(await writeSetting('autoReveal', false)).toEqual({ ok: true, where: 'remote' })
    // The switch moved, because the write is real even though `/config` still
    // holds the value from before it. Comparing values here would discard the
    // cache in exactly the moment it is needed.
    expect(readEffectiveSettings().autoReveal).toBe(false)

    // The Host now says otherwise — a settings.yaml edit, another machine, an
    // admin — and says so by publishing, which is what "报上来" means.
    feed.set({ autoReveal: true })
    expect(readEffectiveSettings().autoReveal).toBe(true)
    // And it is gone for good, not merely outvoted this once: a cache that
    // outlived its own justification would be a second source of truth.
    expect(readEffectiveSettings().autoReveal).toBe(true)
  })

  it('keeps the cache across reads, and loses nothing when the Host agrees', async () => {
    const feed = movableFeed({})
    bindSettingsFace(feed, unavailableFeed(), { update: () => Promise.resolve(true) })
    await writeSetting('autoReveal', false)
    // Nothing from the Host yet: the cache is the only thing that knows, and
    // dropping it here would be the dead switch all over again.
    expect(readEffectiveSettings().autoReveal).toBe(false)
    expect(readEffectiveSettings().autoReveal).toBe(false)
    // The Host re-reading and agreeing is not a contradiction; the cache goes,
    // and the value is unchanged either way, so nothing flickers.
    feed.set({ autoReveal: false })
    expect(readEffectiveSettings().autoReveal).toBe(false)
  })

  it('leaves the cache alone when a write fails, so the switch rolls back', async () => {
    vi.stubGlobal('localStorage', {
      getItem: () => { throw new Error('storage disabled') },
      setItem: () => { throw new Error('storage disabled') },
    })
    // Every path refuses: the Host rejects, and local storage throws. A failure
    // must not invent a value to display.
    bindSettingsFace(movableFeed({ autoReveal: true }), unavailableFeed(), { update: () => Promise.resolve(false) })
    const result = await writeSetting('autoReveal', false)
    expect(result.ok).toBe(false)
    expect(readEffectiveSettings().autoReveal).toBe(true)
    vi.unstubAllGlobals()
  })

  it('prefers the durable form when the deployment serves one', async () => {
    const harness = fakeForm({ autoReveal: true })
    bindSettingsFace(noFormFeed({ autoReveal: true }), harness.form)
    // The form is authoritative: it is the path that follows the profile to
    // another machine, so it must be taken whenever it exists.
    expect(await writeSetting('autoReveal', false)).toEqual({ ok: true, where: 'form' })
    expect(harness.form.getSnapshot().value?.autoReveal).toBe(false)
    // And nothing was quietly shadowed locally as well.
    expect(localStorage.length).toBe(0)
  })

  it('persists locally, and says so, when the form refuses', async () => {
    // This is the deployment the user is actually on: no `configForms`, so the
    // form reports itself unavailable and its `mutate` refuses.
    const attempts: Array<{ field: string; value: unknown }> = []
    bindSettingsFace(noFormFeed({ autoReveal: true }), unavailableForm(attempts))
    const result = await writeSetting('autoReveal', false)
    // `where: 'local'` is the whole point: the UI must not claim a deployment
    // write that did not happen, and must not hide that this is machine-local.
    expect(result).toEqual({ ok: true, where: 'local' })
    // A form that says it is unavailable is not even asked — it is a standing
    // "no", and treating it as worth a round trip per click is its own waste.
    expect(attempts).toHaveLength(0)
    expect(readEffectiveSettings().autoReveal).toBe(false)
  })

  it('falls back when a served form refuses without throwing', async () => {
    const readOnly = fakeForm({ autoReveal: true })
    readOnly.form.mutate = async () => false
    bindSettingsFace(noFormFeed({ autoReveal: true }), readOnly.form)
    // A configuration-managed deployment refuses cleanly; refusing is still
    // refusing, and the user gets a working switch rather than a dead one.
    expect(await writeSetting('autoReveal', false)).toEqual({ ok: true, where: 'local' })
    expect(readEffectiveSettings().autoReveal).toBe(false)
  })

  it('reports failure instead of throwing when storage refuses too', async () => {
    releaseSettingsFace()
    vi.stubGlobal('localStorage', {
      getItem: () => { throw new Error('storage disabled') },
      setItem: () => { throw new Error('storage disabled') },
    })
    // Nothing is bound and storage is blocked: the honest answer is that it did
    // not save, not a rejected promise nobody is listening for.
    const result = await writeSetting('autoReveal', false)
    expect(result.ok).toBe(false)
    vi.unstubAllGlobals()
  })

  it('survives a restart with no durable path at all', async () => {
    // The last resort, and still a real answer: no Host API, no form. The value
    // is stored in this GUI and comes back after every module-level piece of
    // state is dropped, because it was never in memory to begin with.
    const unbound = undefined as unknown as ConfigFormFace<SideBrowserSettings>
    bindSettingsFace(noFormFeed({ autoReveal: true }), unbound)
    expect(await writeSetting('autoReveal', false)).toEqual({ ok: true, where: 'local' })

    releaseSettingsFace()
    bindSettingsFace(noFormFeed({ autoReveal: true }), unbound)
    expect(readEffectiveSettings().autoReveal).toBe(false)
    // The Host's own value is untouched, so a deployment still sets the default
    // and this stays a per-machine override rather than a silent global change.
    expect(JSON.parse(localStorage.getItem('dsh-sidebrowser:overrides') ?? '{}')).toEqual({ autoReveal: false })
  })

  it('releases an override so the Host value applies again', async () => {
    bindSettingsFace(noFormFeed({ autoReveal: true }), undefined as unknown as ConfigFormFace<SideBrowserSettings>)
    await writeSetting('autoReveal', false)
    expect(readEffectiveSettings().autoReveal).toBe(false)
    expect(clearOverride('autoReveal')).toBe(true)
    expect(readEffectiveSettings().autoReveal).toBe(true)
  })
})

describe('maybeRevealSideBrowser', () => {
  it('reveals when the setting is on, and does not when it is off', () => {
    const opened: number[] = []
    setRevealHandler(() => { opened.push(1) })
    maybeRevealSideBrowser(true)
    expect(opened).toHaveLength(1)
    maybeRevealSideBrowser(false)
    expect(opened).toHaveLength(1)
  })

  it('reads the live setting when the caller does not state one', () => {
    const opened: number[] = []
    setRevealHandler(() => { opened.push(1) })
    bindSettingsFace(noFormFeed({ autoReveal: false }), undefined as unknown as ConfigFormFace<SideBrowserSettings>)
    maybeRevealSideBrowser()
    expect(opened).toHaveLength(0)
    // The switch is turned on, which on this deployment means a local write.
    void writeSetting('autoReveal', true)
    maybeRevealSideBrowser(true)
    expect(opened).toHaveLength(1)
  })

  it('is a no-op before anything registered a reveal handler', () => {
    // `apply` installs the handler; a popup mounted before it must not throw.
    setRevealHandler(undefined)
    expect(() => { maybeRevealSideBrowser(true) }).not.toThrow()
  })
})

describe('mount navigation', () => {
  it('leaves a page alone when the tab is only being revealed', () => {
    // The incident. Auto-reveal mounts this body, the body navigated to
    // `defaultUrl`, and that navigation overtook the translation the popup had
    // opened 60ms earlier — so pressing 翻译 landed the user on DeepSeek.
    // Being revealed is not being navigated.
    expect(shouldNavigateOnMount({
      requestedUrl: undefined,
      currentUrl: 'https://fanyi.youdao.com/?text=hello',
    })).toBe(false)
    // And the same for a page that is merely on a different host, a redirect
    // target, or a `chrome://` page: anything with a URL is somebody's page.
    expect(shouldNavigateOnMount({ requestedUrl: undefined, currentUrl: 'https://chat.deepseek.com/' })).toBe(false)
    expect(shouldNavigateOnMount({ requestedUrl: undefined, currentUrl: 'chrome://newtab' })).toBe(false)
  })

  it('fills a browser that is genuinely empty', () => {
    // The feature the navigation was for: open the sidebar on a cold browser and
    // land somewhere.
    expect(shouldNavigateOnMount({ requestedUrl: undefined, currentUrl: '' })).toBe(true)
    expect(shouldNavigateOnMount({ requestedUrl: undefined, currentUrl: 'about:blank' })).toBe(true)
    expect(shouldNavigateOnMount({ requestedUrl: undefined, currentUrl: '   ' })).toBe(true)
  })

  it('treats an unreadable browser as "do not know", not as "empty"', () => {
    // Navigating because a read failed is the same bug in a different hat.
    expect(shouldNavigateOnMount({ requestedUrl: undefined, currentUrl: undefined })).toBe(false)
  })

  it('honours an address the caller asked for, whatever the browser holds', () => {
    // `openTab(kind, { params: { url } })` is a caller asking for a page, and
    // second-guessing it would break the documented behaviour.
    expect(shouldNavigateOnMount({ requestedUrl: 'https://example.com/', currentUrl: '' })).toBe(true)
    expect(shouldNavigateOnMount({ requestedUrl: 'https://example.com/', currentUrl: 'https://other.test/' }))
      .toBe(true)
  })

  it('reads about:blank as emptiness, not as a destination', () => {
    expect(hasRealPage('')).toBe(false)
    expect(hasRealPage(undefined)).toBe(false)
    expect(hasRealPage('about:blank')).toBe(false)
    expect(hasRealPage('https://example.com/')).toBe(true)
    expect(hasRealPage('about:blank#x')).toBe(true)
  })
})

describe('createRevealWatcher', () => {
  afterEach(() => { vi.useRealTimers() })

  it('reveals once when the counter moves, and not again while it stands still', async () => {
    vi.useFakeTimers()
    const opened: number[] = []
    let calls = 0
    const harness = createRevealWatcher({
      read: async () => { calls += 1; return { seq: calls <= 1 ? 1 : 2 } },
      isExpanded: () => false,
      enabled: () => true,
      open: () => { opened.push(1) },
      intervalMs: 100,
    })
    harness.start()
    // The first read establishes the baseline and must not reveal: nothing has
    // happened yet, and opening the column on load is exactly the bug this
    // watcher was written to avoid.
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(opened).toHaveLength(0)
    // The counter moved: the agent drove the page.
    await act(async () => { await vi.advanceTimersByTimeAsync(100) })
    expect(opened).toHaveLength(1)
    // And again with no movement, several times over.
    for (let tick = 0; tick < 3; tick += 1) {
      await act(async () => { await vi.advanceTimersByTimeAsync(100) })
    }
    expect(opened).toHaveLength(1)
    harness.stop()
  })

  it('does not reveal when the setting is off, but keeps watching', async () => {
    vi.useFakeTimers()
    const opened: number[] = []
    let calls = 0
    const harness = createRevealWatcher({
      read: async () => { calls += 1; return { seq: calls } },
      isExpanded: () => false,
      enabled: () => false,
      open: () => { opened.push(1) },
      intervalMs: 100,
    })
    harness.start()
    for (let tick = 0; tick < 4; tick += 1) {
      await act(async () => { await vi.advanceTimersByTimeAsync(100) })
    }
    expect(opened).toHaveLength(0)
    // The baseline still advanced, so turning the setting on does not produce a
    // reveal for a call that happened while it was off — which is the point.
    expect(calls).toBeGreaterThan(1)
    harness.stop()
  })

  it('asks nothing while the column is already open, and recovers when it closes', async () => {
    vi.useFakeTimers()
    const opened: number[] = []
    let calls = 0
    let expanded = true
    const harness = createRevealWatcher({
      read: async () => { calls += 1; return { seq: calls } },
      isExpanded: () => expanded,
      enabled: () => true,
      open: () => { opened.push(1) },
      intervalMs: 100,
    })
    harness.start()
    await act(async () => { await vi.advanceTimersByTimeAsync(500) })
    // Nothing to reveal, so nothing is spent asking.
    expect(calls).toBe(0)
    expanded = false
    await act(async () => { await vi.advanceTimersByTimeAsync(100) })
    expect(calls).toBe(1)
    harness.stop()
  })

  it('backs off and never throws when the Host cannot answer', async () => {
    vi.useFakeTimers()
    const errors: unknown[] = []
    let calls = 0
    const harness = createRevealWatcher({
      read: async () => {
        calls += 1
        throw new Error('the host is not there')
      },
      isExpanded: () => false,
      enabled: () => true,
      open: () => {},
      intervalMs: 100,
    })
    harness.start()
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
    } catch (error) {
      errors.push(error)
    }
    // Fewer reads than ticks: the delay grows, and it is capped.
    expect(calls).toBeLessThan(10)
    expect(errors).toHaveLength(0)
    harness.stop()
  })

  it('stops asking once stopped, which is what effect cleanup relies on', async () => {
    vi.useFakeTimers()
    let calls = 0
    const harness = createRevealWatcher({
      read: async () => { calls += 1; return { seq: calls } },
      isExpanded: () => false,
      enabled: () => true,
      open: () => {},
      intervalMs: 100,
    })
    harness.start()
    await act(async () => { await vi.advanceTimersByTimeAsync(300) })
    expect(calls).toBeGreaterThan(0)
    harness.stop()
    const after = calls
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000) })
    expect(calls).toBe(after)
  })
})

describe('the footer row', () => {
  /**
   * Render the row as the user has it: no settings form, and whatever Host
   * settings writer the case supplies.
   *
   * The writer is a parameter because it is the one thing that decides which of
   * the three sentences the row will show after the click.
   */
  async function mountRow(wide: boolean, remote?: RemoteSettingsWriter): Promise<{
    html: () => string
    toggle: () => Element | null
    note: () => string
    click: (selector: string) => Promise<void>
    bubbled: number[]
    dispose: () => void
  }> {
    bindSettingsFace(noFormFeed({ autoReveal: true }), undefined as unknown as ConfigFormFace<SideBrowserSettings>, remote)
    const bubbled: number[] = []
    // A listener on a genuine *ancestor* stands in for the rail's own row
    // activation. It has to be an ancestor and not a sibling on the same node:
    // React delegates to the root container, and stopping propagation does not
    // reach a second listener already queued on that same element.
    const outer = document.createElement('div')
    outer.addEventListener('click', () => { bubbled.push(1) })
    const container = document.createElement('div')
    outer.appendChild(container)
    document.body.appendChild(outer)
    const root = createRoot(container)
    await act(async () => {
      root.render(createElement(SideBrowserFooterButton, { wide }))
    })
    return {
      html: () => container.innerHTML,
      toggle: () => container.querySelector('[role="switch"]'),
      note: () => container.querySelector('[data-tone]')?.textContent ?? '',
      click: async selector => {
        const node = container.querySelector(selector)
        if (node === null) throw new Error(`no element matched ${selector}`)
        await act(async () => {
          node.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
        })
      },
      bubbled,
      dispose: () => {
        act(() => { root.unmount() })
        outer.remove()
      },
    }
  }

  it('carries the open button and the switch together', async () => {
    const row = await mountRow(true)
    expect(row.html()).toContain('role="switch"')
    expect(row.html()).toContain('aria-checked="true"')
    row.dispose()
  })

  it('labels the switch when the rail is wide', async () => {
    const row = await mountRow(true)
    // The short label is what the user reads; the tooltip is what explains it.
    expect(row.toggle()?.textContent).toBe('自动弹出')
    expect(row.toggle()?.getAttribute('title')).toBeTruthy()
    row.dispose()
  })

  it('shows only a glyph in the narrow rail, with the label kept for a11y', async () => {
    const row = await mountRow(false)
    const toggle = row.toggle()
    // The word would either be clipped or would widen the 56px rail, so it is
    // not rendered — but it is still named twice, to a tooltip and to a reader.
    expect(toggle?.textContent).not.toContain('自动弹出')
    expect(toggle?.getAttribute('aria-label')).toBeTruthy()
    expect(toggle?.getAttribute('title')).toBeTruthy()
    row.dispose()
  })

  it('does not open the tab when the switch is clicked', async () => {
    const row = await mountRow(true)
    await row.click('[role="switch"]')
    // The trap this feature ships with: the switch sits beside the button in one
    // row, and without stopping the click the user turning auto-reveal *off*
    // would have the column thrown open by that very click.
    expect(row.bubbled).toHaveLength(0)
    row.dispose()
  })

  it('still lets the open button click through', async () => {
    const row = await mountRow(true)
    await row.click('button:not([role="switch"])')
    // Otherwise "the switch stopped the click" could just as easily be "nothing
    // propagates", which would be a different bug and no evidence at all.
    expect(row.bubbled).toHaveLength(1)
    row.dispose()
  })

  it('says where the value went, and claims nothing it did not do', async () => {
    const row = await mountRow(true)
    await row.click('[role="switch"]')
    // The switch only moves because something was genuinely stored...
    expect(row.toggle()?.getAttribute('aria-checked')).toBe('false')
    // ...and the row names the destination. On this deployment there is no Host
    // write to claim, so saying "saved" unqualified would be a promise the
    // plugin cannot keep across machines.
    expect(row.note()).toContain('只在这台机器')
    expect(readEffectiveSettings().autoReveal).toBe(false)
    row.dispose()
  })

  it('claims the profile when the Host API took the write', async () => {
    const row = await mountRow(true, { update: () => Promise.resolve(true) })
    await row.click('[role="switch"]')
    expect(row.toggle()?.getAttribute('aria-checked')).toBe('false')
    // The stronger claim, because the stronger write happened.
    expect(row.note()).toContain('换机器也带着')
    row.dispose()
  })

  it('says so and does not move when the write cannot land at all', async () => {
    vi.stubGlobal('localStorage', {
      getItem: () => { throw new Error('storage disabled') },
      setItem: () => { throw new Error('storage disabled') },
    })
    const row = await mountRow(true)
    await row.click('[role="switch"]')
    // The rollback is the honest half: the switch keeps showing what is
    // actually in effect, rather than the value the user just asked for.
    expect(row.toggle()?.getAttribute('aria-checked')).toBe('true')
    expect(row.note()).toContain('没保存上')
    vi.unstubAllGlobals()
    row.dispose()
  })

  it('writes through to a served form without shadowing it locally', async () => {
    const harness = fakeForm({ autoReveal: true })
    // A deployment that serves a form is fed by a subscription built from it,
    // so the switch hears the change the form publishes.
    bindSettingsFace(createSettingsSubscription(harness.form), harness.form)
    const container = document.createElement('div')
    const root = createRoot(container)
    await act(async () => { root.render(createElement(SideBrowserFooterButton, { wide: true })) })
    const toggle = container.querySelector('[role="switch"]')
    await act(async () => {
      toggle?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    })
    // One decision, written at once: a switch that needed a Save button is a
    // switch that looks broken.
    expect(harness.form.getSnapshot().value?.autoReveal).toBe(false)
    expect(container.querySelector('[role="switch"]')?.getAttribute('aria-checked')).toBe('false')
    // The form is the durable path, so nothing was also written behind its back
    // to this machine's storage.
    expect(localStorage.length).toBe(0)
    act(() => { root.unmount() })
    container.remove()
  })
})
