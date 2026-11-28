/**
 * Tests for the driver's input validation, exercised without a browser.
 *
 * The validation in `driver.ts` is the plugin's security boundary, not just its
 * tidiness: the driver is driven by model output, so anything it accepts
 * verbatim becomes a capability. Restricting navigation to `http(s)` keeps a
 * browsing helper from becoming a local-file-read or script-injection primitive,
 * and rejecting an ambiguous click keeps it from guessing where the user's
 * mouse goes.
 *
 * No Chrome is ever launched. `resolveExecutable` prepends the configured path to
 * the standard candidate list rather than replacing it, so the executable
 * lookup's `access` probe is the one place that decides whether a browser
 * process could start — mocking it to always report "not found" makes every
 * launch attempt fail with `no-browser` deterministically. That is what makes
 * these tests hermetic: a test that reaches `no-browser` has proven it passed
 * validation and stopped at the launch boundary, and a test that reaches
 * `bad-url`/`bad-click` has proven the validation runs before any CDP work.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrowserError } from '../src/browser/driver.ts'

// The executable probe is the only path from "a tool call arrived" to "a Chrome
// process starts". Making it fail turns every launch into a deterministic
// `no-browser` refusal instead of a real browser on the maintainer's desktop.
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    access: vi.fn(async () => {
      throw new Error('ENOENT: no such file or directory (blocked by test)')
    }),
  }
})

// Imported after the mock is registered, so the driver picks up the blocked
// filesystem probe. `BrowserError` is imported as a type and as a value: the
// class is both, and `expect(...).toBeInstanceOf` needs the value while the
// return type of the assertion helper needs the type.
const { BrowserDriver, BrowserError: BrowserErrorClass, BROWSER_SHORTCUTS } = await import('../src/browser/driver.ts')
type Driver = InstanceType<typeof BrowserDriver>

/** Every driver created by these tests, torn down after each case. */
const created: Driver[] = []

/**
 * Build a driver whose launch can only ever fail with `no-browser`.
 * @param options - launch options to override.
 * @returns the driver, registered for disposal.
 */
function makeDriver(options: Record<string, unknown> = {}): Driver {
  const driver = new BrowserDriver({ executablePath: '/definitely/not/a/browser', ...options })
  created.push(driver)
  return driver
}

/**
 * Seed one tracked tab so an operation can get past tab resolution.
 *
 * `click` resolves a tab before checking its arguments, so without a tab the
 * driver would fail with `no-tab` and the `bad-click` path would never run. The
 * tab is inserted in exactly the shape a real launch produces; no browser is
 * involved and no CDP command is issued.
 * @param driver - the driver to seed.
 * @returns the seeded tab id.
 */
function seedTab(driver: Driver): string {
  const internals = driver as unknown as {
    tabs: Map<string, unknown>
    selectedTabId: string | undefined
    syncSelectionFlag: () => void
  }
  internals.tabs.set('tab-1', {
    id: 'tab-1',
    name: 'example',
    targetId: 'TARGET-1',
    sessionId: 'SESSION-1',
    url: 'https://example.com/',
    title: 'Example Domain',
    selected: true,
  })
  internals.selectedTabId = 'tab-1'
  internals.syncSelectionFlag()
  return 'tab-1'
}

/**
 * Assert that an operation rejects with a {@link BrowserError} of one code.
 *
 * Asserting the code rather than only "it threw" is the point: routes and tools
 * branch on it, and a bare `Error` would render as an internal fault.
 * @param operation - a thunk producing the promise, so a synchronous throw is
 *   captured here instead of escaping before the assertion runs.
 * @param code - the expected stable failure code.
 * @returns the rejection, for further assertions.
 */
async function expectBrowserError(operation: () => Promise<unknown>, code: string): Promise<BrowserError> {
  const error = await (async () => {
    try {
      await operation()
    } catch (reason) {
      return reason
    }
    return undefined
  })()
  if (error === undefined) throw new Error(`expected the call to reject with ${code}, but it resolved`)
  // The class identity, the stable code, and the name are each asserted: the
  // route layer checks `instanceof` for the status mapping while the tool layer
  // branches on `code`, so a plain `Error` must not slip through either path.
  expect(error).toBeInstanceOf(BrowserErrorClass)
  expect((error as BrowserError).code).toBe(code)
  expect((error as BrowserError).name).toBe('BrowserError')
  return error as BrowserError
}

beforeEach(() => {
  vi.clearAllMocks()
})

afterEach(async () => {
  for (const driver of created.splice(0)) await driver.dispose()
})

describe('navigation target validation', () => {
  it('rejects a file: url before touching the browser', async () => {
    // `file:///C:/Users/.../id_rsa` through a model-driven tool would be a local
    // file-read primitive; the scheme check is the only thing standing between a
    // browsing sidebar and the user's filesystem.
    const driver = makeDriver()
    await expectBrowserError(() => driver.open('file:///etc/passwd'), 'bad-url')
  })

  it('rejects a javascript: url before touching the browser', async () => {
    // A `javascript:` target would execute in the page context — inside the
    // user's logged-in DeepSeek session, which is the whole reason this
    // browser exists.
    const driver = makeDriver()
    await expectBrowserError(() => driver.open('javascript:fetch("http://evil.test")'), 'bad-url')
  })

  it('rejects other non-web schemes, because the rule is http(s) only', async () => {
    // An allow-list, not a deny-list: a scheme nobody has thought of yet is
    // refused by default rather than waiting to be added to a blocklist.
    const driver = makeDriver()
    await expectBrowserError(() => driver.open('data:text/html,<h1>x</h1>'), 'bad-url')
    await expectBrowserError(() => driver.open('chrome://settings'), 'bad-url')
    await expectBrowserError(() => driver.open('ftp://example.com/file'), 'bad-url')
  })

  it('rejects an empty or whitespace-only target', async () => {
    // `new URL('')` throws an opaque `TypeError` the sidebar would render as an
    // internal fault; the driver turns it into a code the model can act on.
    const driver = makeDriver()
    await expectBrowserError(() => driver.open(''), 'bad-url')
    await expectBrowserError(() => driver.open('   '), 'bad-url')
  })

  it('rejects a bare word that is not a known shortcut', async () => {
    // The model is told it may pass a shortcut name; a name it invented must be
    // refused rather than searched for, or it would navigate somewhere unknown.
    const driver = makeDriver()
    await expectBrowserError(() => driver.open('definitely not a shortcut'), 'bad-url')
  })

  it('rejects the same targets through navigate, not just open', async () => {
    // `navigate` is the tool the model calls most often, so the guard has to sit
    // on the shared target resolution rather than on one entry point.
    const driver = makeDriver()
    await expectBrowserError(() => driver.navigate('file:///etc/passwd'), 'bad-url')
    await expectBrowserError(() => driver.navigate('javascript:alert(1)'), 'bad-url')
  })

  it('names the offending scheme so the model can correct itself in one retry', async () => {
    // The message is read by the model: "only http and https URLs are allowed,
    // got file:" tells it exactly what to change, where a generic failure costs
    // a wasted attempt.
    const driver = makeDriver()
    const error = await expectBrowserError(() => driver.open('file:///x'), 'bad-url')
    expect(error.message).toContain('file:')
  })

  it('resolves every documented shortcut to a real https origin', () => {
    // These names are what the model is told to use; if one stopped resolving,
    // the fallback would be a confusing `bad-url` rather than a clear failure.
    for (const [name, url] of Object.entries(BROWSER_SHORTCUTS)) {
      expect(url, name).toMatch(/^https:\/\//)
    }
    expect(BROWSER_SHORTCUTS.deepseek).toBe('https://chat.deepseek.com/')
    expect(BROWSER_SHORTCUTS.youdao).toBe('https://fanyi.youdao.com/')
    // The aliases exist so a model that guesses the longer name still works.
    expect(BROWSER_SHORTCUTS.deepseekWeb).toBe(BROWSER_SHORTCUTS.deepseek)
    expect(BROWSER_SHORTCUTS.youdaoTranslate).toBe(BROWSER_SHORTCUTS.youdao)
  })

  it('lets a valid shortcut past validation and fails only at launch', async () => {
    // `no-browser` rather than `bad-url` proves the name resolved to a URL and
    // the refusal came from the launch boundary, not from the name check.
    const driver = makeDriver()
    await expectBrowserError(() => driver.open('deepseek'), 'no-browser')
  })

  it('lets a plain https url past validation and fails only at launch', async () => {
    // The mirror of the rejection cases: valid input must not be turned away.
    const driver = makeDriver()
    await expectBrowserError(() => driver.open('https://example.com/'), 'no-browser')
  })
})

describe('click argument validation', () => {
  /**
   * Build a driver that has a tab and an attached CDP client.
   *
   * `click` resolves a tab, then a client, and only then checks its arguments,
   * so reaching the `bad-click` throw requires both to be present. The client is
   * a stub that answers only the round trips a successful click needs; every
   * other command raises, so a test cannot accidentally depend on protocol
   * behaviour it never meant to exercise.
   */
  function makeAttachedDriver(): Driver {
    const driver = makeDriver()
    seedTab(driver)
    const internals = driver as unknown as {
      client: unknown
      tabs: Map<string, unknown>
      selectedTabId: string | undefined
      syncSelectionFlag: () => void
    }
    // Only the round trips a successful click genuinely needs are modelled:
    // resolving the page global, asking the page where the element is, and the
    // three synthesized input events. Anything else is a bug in the test and
    // says so loudly rather than being answered with a plausible value that
    // could hide it. Both `send` and `sendObject` are backed by one table
    // because the driver reaches for either depending on the call.
    const answers: Record<string, Record<string, unknown>> = {
      'Runtime.evaluate': { result: { objectId: 'GLOBAL-1' } },
      'Runtime.callFunctionOn': { result: { value: { x: 55, y: 66 } } },
      'Input.dispatchMouseEvent': {},
    }
    const answer = async (method: string): Promise<Record<string, unknown>> => {
      const value = answers[method]
      if (value === undefined) throw new Error(`the test reached ${method}, which this case does not need`)
      return value
    }
    const send = vi.fn(answer)
    internals.client = {
      isOpen: true,
      send,
      sendObject: vi.fn(answer),
      on: vi.fn(() => () => undefined),
      dispose: vi.fn(() => undefined),
    }
    return driver
  }

  it('rejects a click with neither a selector nor coordinates', async () => {
    // With nothing to aim at, any fallback would be a guess at where the user's
    // mouse is — on a real page, inside a logged-in session.
    await expectBrowserError(() => makeAttachedDriver().click({}), 'bad-click')
  })

  it('rejects a click given both a selector and coordinates', async () => {
    // Both modes at once is ambiguous: the model believes two different elements
    // are the target, one of them is wrong, and silently picking one would click
    // something the model never intended.
    await expectBrowserError(() => makeAttachedDriver().click({ selector: '#go', x: 10, y: 20 }), 'bad-click')
  })

  it('rejects a click with only one of x and y', async () => {
    // Half a coordinate pair is not a point; treating x as y would send the
    // click to (10, 0), the top-left corner of the page.
    await expectBrowserError(() => makeAttachedDriver().click({ x: 10 }), 'bad-click')
    await expectBrowserError(() => makeAttachedDriver().click({ y: 20 }), 'bad-click')
  })

  it('rejects an empty selector string as no selector at all', async () => {
    // A model that sends `selector: ""` meant "no target"; `querySelector("")`
    // is a syntax error, not a click.
    await expectBrowserError(() => makeAttachedDriver().click({ selector: '' }), 'bad-click')
  })

  it('explains both accepted forms in the refusal message', async () => {
    // The model reads this message and retries; naming the two accepted shapes
    // is what turns one refusal into one successful retry.
    const error = await expectBrowserError(() => makeAttachedDriver().click({}), 'bad-click')
    expect(error.message).toContain('selector')
    expect(error.message).toContain('coordinates')
  })

  it('rejects an empty selector even when coordinates are absent entirely', async () => {
    // `selector: ""` and a missing selector both mean "no target"; the two must
    // not diverge, or one of them would fall through to a coordinate default.
    await expectBrowserError(() => makeAttachedDriver().click({ selector: '' }), 'bad-click')
  })

  it('accepts a selector and dispatches a synthesized press and release', async () => {
    // The positive case: valid arguments must reach the input synthesis, which
    // is what makes a real page's click handlers fire instead of a `.click()`
    // being swallowed. Move, press, release is the whole gesture.
    const driver = makeAttachedDriver()
    const client = (driver as unknown as { client: { send: ReturnType<typeof vi.fn> } }).client
    await driver.click({ selector: '#go' })
    expect(client.send.mock.calls.map(call => call[0])).toEqual([
      'Input.dispatchMouseEvent',
      'Input.dispatchMouseEvent',
      'Input.dispatchMouseEvent',
    ])
  })

  it('accepts a full coordinate pair without asking the page where the element is', async () => {
    // Coordinate clicks are how the agent clicks something it saw in a
    // screenshot: the driver must go straight to input synthesis rather than
    // querying a selector it was not given.
    const driver = makeAttachedDriver()
    const client = (driver as unknown as { client: { send: ReturnType<typeof vi.fn> } }).client
    await driver.click({ x: 120, y: 240 })
    const dispatched = client.send.mock.calls
      .filter(call => call[0] === 'Input.dispatchMouseEvent')
      .map(call => (call[1] as { x: number, y: number, type: string }))
    expect(dispatched).toHaveLength(3)
    for (const event of dispatched) {
      expect(event.x).toBe(120)
      expect(event.y).toBe(240)
    }
  })

  it('passes the caller selector as a serialized argument, never as page source', async () => {
    // The injection boundary of the whole plugin: a selector containing quotes
    // or script must arrive as a data value, or a model-supplied selector would
    // be arbitrary JavaScript executed in the user's logged-in browser.
    const driver = makeAttachedDriver()
    const client = (driver as unknown as { client: { sendObject: ReturnType<typeof vi.fn> } }).client
    const hostile = `a"; alert(document.cookie); //`
    await driver.click({ selector: hostile })
    const call = client.sendObject.mock.calls.find(entry => entry[0] === 'Runtime.callFunctionOn')
    const params = call?.[1] as { functionDeclaration: string, arguments: Array<{ value: unknown }> }
    // The expression is a literal this module owns, and the hostile selector is
    // an argument value beside it.
    expect(params.functionDeclaration).not.toContain('alert(document.cookie)')
    expect(params.arguments).toEqual([{ value: hostile }])
  })

  it('reports an unknown tab id instead of clicking the selected tab', async () => {
    // A tab the driver never tracked means the model acted on a page that no
    // longer exists; falling back to the selected tab would click the wrong page.
    const driver = makeAttachedDriver()
    await expectBrowserError(() => driver.click({ selector: '#go', tabId: 'tab-99' }), 'tab-not-found')
  })

  it('reports a missing browser before even looking at the click arguments', async () => {
    // `click` resolves a client before validating its arguments, so a browser
    // that is not up yet is reported as `no-browser`. That ordering is what lets
    // the sidebar tell the user "no Chrome is running" instead of blaming their
    // click.
    const driver = makeDriver()
    seedTab(driver)
    await expectBrowserError(() => driver.click({}), 'no-browser')
  })
})

describe('adopting targets the driver is still opening', () => {
  /**
   * A driver wired to a fake CDP client, with the attach deliberately slow.
   *
   * The race lives in that delay: `open()` cannot publish its record until
   * `attachSession` answers, and a snapshot landing in between sees a target no
   * record claims. Making the delay an awaitable gate lets a test put a refresh
   * inside the window instead of hoping to hit it.
   */
  function racingDriver(): {
    driver: Driver
    releaseAttach: () => void
    snapshot: () => Promise<void>
  } {
    const driver = makeDriver()
    let openGate: (() => void) | undefined
    const gate = new Promise<void>(resolve => { openGate = resolve })
    const internals = driver as unknown as Record<string, unknown>
    internals.client = {
      isOpen: true,
      send: async () => ({}),
      sendObject: async (method: string) => {
        if (method === 'Target.createTarget') return { targetId: 'TARGET-NEW' }
        if (method === 'Target.attachToTarget') {
          // The window: everything a concurrent refresh does happens in here.
          await gate
          return { sessionId: 'SESSION-NEW' }
        }
        return {}
      },
      on: () => {},
      dispose: () => {},
    }
    // A snapshot that offers exactly the target `open()` created and has not yet
    // published.
    internals.requireClient = async () => internals.client
    internals.waitForLoad = async () => undefined
    internals.attachSession = async () => {
      await gate
      return 'SESSION-NEW'
    }
    return {
      driver,
      releaseAttach: () => { openGate?.() },
      snapshot: async () => {
        internals.requireClient = async () => ({
          isOpen: true,
          send: async () => ({}),
          sendObject: async (method: string) => {
            if (method === 'Target.getTargets') {
              return { targetInfos: [{ targetId: 'TARGET-NEW', type: 'page', url: 'https://example.com/', title: 'Example' }] }
            }
            if (method === 'Target.attachToTarget') return { sessionId: 'SESSION-GHOST' }
            return {}
          },
          on: () => {},
          dispose: () => {},
        })
        await (internals.refreshTargets as () => Promise<void>).call(driver)
      },
    }
  }

  it('does not adopt a target that an in-flight open has already claimed', async () => {
    // The duplicate-chip bug, and the reason the user sees several tabs showing
    // one page. Measured live: one `/tabs/open` with ten concurrent `/tabs`
    // polls produced six Host tabs across a single Chrome target, because each
    // poll's snapshot found the target before `open()` had inserted its record.
    const { driver, releaseAttach, snapshot } = racingDriver()
    const opening = driver.open('https://example.com/')
    // A poll lands squarely inside the attach window.
    await snapshot()
    releaseAttach()
    const tab = await opening

    const tabs = await (driver as unknown as { tabs: Map<string, unknown> }).tabs
    expect(tabs.size).toBe(1)
    expect([...tabs.values()].map(entry => (entry as { id: string }).id)).toEqual([tab.id])
  })

  it('lets a later refresh adopt the target once open has finished', async () => {
    // The reservation is released on every path. If it leaked, the tab would be
    // permanently invisible to every later resync — strictly worse than the
    // duplicate it prevents, because the user could never get rid of it.
    const { driver, releaseAttach, snapshot } = racingDriver()
    const opening = driver.open('https://example.com/')
    await snapshot()
    releaseAttach()
    await opening
    // A second snapshot after the open settled must still match the tab it
    // published rather than adopting a second copy of the same target.
    await snapshot()
    const tabs = await (driver as unknown as { tabs: Map<string, unknown> }).tabs
    expect(tabs.size).toBe(1)
  })
})

describe('key validation', () => {
  it('rejects an empty key name before touching the browser', async () => {
    // An empty key would be dispatched as a synthetic event with no key, which
    // pages handle unpredictably; the model almost always sent nothing by
    // mistake.
    const driver = makeDriver()
    await expectBrowserError(() => driver.pressKey('   '), 'bad-key')
  })

  it('reports the key problem rather than a missing page', async () => {
    // The key is validated before tab resolution, so a typo in the key name is
    // reported as the key problem even when no tab is open.
    const driver = makeDriver()
    await expectBrowserError(() => driver.pressKey(''), 'bad-key')
  })
})

describe('disposal', () => {
  it('rejects every operation after dispose with the disposed code', async () => {
    // The Host effect cleanup disposes the driver on plugin unload. A tool call
    // racing that cleanup must report `disposed` rather than silently relaunching
    // a Chrome window nobody will ever close.
    const driver = makeDriver()
    await driver.dispose()
    await expectBrowserError(() => driver.navigate('https://example.com/'), 'disposed')
    await expectBrowserError(() => driver.open('deepseek'), 'disposed')
  })

  it('is idempotent, because cleanup may run twice', async () => {
    // A double dispose must not throw out of the Host's cleanup path, where it
    // would mask the real error that triggered the teardown.
    const driver = makeDriver()
    await driver.dispose()
    await expect(driver.dispose()).resolves.toBeUndefined()
  })
})
/**
 * Selecting a tab must also tell CHROME, not only this driver.
 *
 * Chrome paints the tab that is in front and stops compositing the others, so a page
 * streamed from a background tab returns a frozen surface for ever — the reported black
 * screen, measured as a frame that is one flat colour across 100% of its pixels and is
 * byte-identical at every scroll position. The driver's own `selectedTabId` is bookkeeping
 * and changes nothing in the browser, so the gap between the two is exactly the bug.
 *
 * Asserted on the CDP traffic rather than on a rendered frame, because whether Chrome
 * chooses to composite is not observable from here at all: the only thing this code can
 * get wrong is failing to ask.
 */
describe('selecting a tab tells Chrome which one is in front', () => {
  /** A driver with two tracked tabs and a client that records every CDP call. */
  function driverWithTwoTabs(): { driver: Driver, calls: { method: string, params: unknown }[] } {
    const driver = makeDriver()
    const calls: { method: string, params: unknown }[] = []
    const internals = driver as unknown as {
      client: unknown
      tabs: Map<string, unknown>
      resolveTab: (id: string) => Promise<unknown>
      syncSelectionFlag: () => void
    }
    internals.client = {
      isOpen: true,
      send: async (method: string, params: unknown) => {
        calls.push({ method, params })
        return {}
      },
      sendObject: async (method: string, params: unknown) => {
        calls.push({ method, params })
        return {}
      },
      on: () => {},
      dispose: () => {},
    }
    internals.tabs = new Map([
      ['tab-1', { id: 'tab-1', targetId: 'TARGET-1', sessionId: 'S1', url: 'https://a.example/', title: 'A', selected: false }],
      ['tab-2', { id: 'tab-2', targetId: 'TARGET-2', sessionId: 'S2', url: 'https://b.example/', title: 'B', selected: false }],
    ])
    internals.syncSelectionFlag = () => {}
    return { driver, calls }
  }

  it('activates the target in the browser when a tab is selected', async () => {
    const { driver, calls } = driverWithTwoTabs()
    await driver.selectTab('tab-2')
    // The activation is deliberately not awaited by the selection, so it lands a
    // microtask later. One turn is enough for the fake client, which never blocks.
    await new Promise(resolve => setTimeout(resolve, 0))
    const activations = calls.filter(call => call.method === 'Target.activateTarget')
    expect(activations).toHaveLength(1)
    expect(activations[0]?.params).toEqual({ targetId: 'TARGET-2' })
  })

  it('activates the SECOND tab, not merely some tab', async () => {
    // A test that only counted calls would pass with the wrong target, and the whole
    // point is that Chrome is looking at the tab the driver is streaming.
    const { driver, calls } = driverWithTwoTabs()
    await driver.selectTab('tab-1')
    await new Promise(resolve => setTimeout(resolve, 0))
    const activation = calls.find(call => call.method === 'Target.activateTarget')
    expect(activation?.params).toEqual({ targetId: 'TARGET-1' })
  })

  it('does not re-activate when the same tab is selected again', async () => {
    // `setSelectedTab` stays silent on a no-op selection so the screencast bridge is
    // not told to re-sync for nothing; the activation inherits that, which keeps a
    // poll loop from sending a CDP call per poll.
    const { driver, calls } = driverWithTwoTabs()
    await driver.selectTab('tab-2')
    await new Promise(resolve => setTimeout(resolve, 0))
    await driver.selectTab('tab-2')
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(calls.filter(call => call.method === 'Target.activateTarget')).toHaveLength(1)
  })

  it('survives a browser that refuses the activation', async () => {
    // A liveness improvement must never turn a selection change into a failure: a
    // detached browser or a tab Chrome has already closed would otherwise make the
    // panel unusable rather than merely stale.
    const { driver } = driverWithTwoTabs()
    const internals = driver as unknown as { client: { send: unknown } }
    internals.client.send = async () => { throw new Error('Target.activateTarget failed (-32001)') }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await expect(driver.selectTab('tab-2')).resolves.toBeTruthy()
    await new Promise(resolve => setTimeout(resolve, 0))
    warn.mockRestore()
  })
})

/**
 * The activation is a standing guarantee, not a one-shot effect of a change.
 *
 * Measured cause of the reported black screen: the plugin streamed cn.bing.com while
 * Chrome reported that page `hidden` and a different page `visible`, and every frame was
 * 6484 bytes of pure rgb(56,56,56) with a full-screen DOM overlay failing to reach the
 * capture. Activating the page restored it (6724B -> 137861B in one step).
 *
 * The activation originally sat after an early return, so it only ran when the selection
 * CHANGED. Chrome's front tab can move without this driver being told, and nothing then
 * put it back: re-selecting the same tab returned early and never asked. These cases pin
 * the standing behaviour, which is the part a revert would silently remove.
 */
describe('the front tab is re-asserted, not only changed', () => {
  /** A driver with two tracked tabs and a client that records every CDP call. */
  function driverWithTwoTabs(): { driver: Driver, calls: { method: string, params: unknown }[] } {
    const driver = makeDriver()
    const calls: { method: string, params: unknown }[] = []
    const internals = driver as unknown as {
      client: unknown
      tabs: Map<string, unknown>
      syncSelectionFlag: () => void
    }
    internals.client = {
      isOpen: true,
      send: async (method: string, params: unknown) => {
        calls.push({ method, params })
        return {}
      },
      sendObject: async (method: string, params: unknown) => {
        calls.push({ method, params })
        return {}
      },
      on: () => {},
      dispose: () => {},
    }
    internals.tabs = new Map([
      ['tab-1', { id: 'tab-1', targetId: 'TARGET-1', sessionId: 'S1', url: 'https://a.example/', title: 'A', selected: false }],
      ['tab-2', { id: 'tab-2', targetId: 'TARGET-2', sessionId: 'S2', url: 'https://b.example/', title: 'B', selected: false }],
    ])
    internals.syncSelectionFlag = () => {}
    return { driver, calls }
  }

  it('re-asks Chrome when the SAME tab is selected again', async () => {
    // The regression itself. Chrome can move the front tab behind this driver's back, so
    // a selection call is the only evidence-gathering point the driver has — and an early
    // return here is what left the streamed tab hidden for ever.
    const { driver, calls } = driverWithTwoTabs()
    await driver.selectTab('tab-2')
    await new Promise(resolve => setTimeout(resolve, 0))
    const afterFirst = calls.filter(call => call.method === 'Target.activateTarget').length
    expect(afterFirst).toBe(1)
    // Forget the cache the way a real drift would: Chrome is no longer in front on us.
    const internals = driver as unknown as { frontTargetId: string | undefined, frontTargetClient: unknown }
    internals.frontTargetId = undefined
    internals.frontTargetClient = undefined
    await driver.selectTab('tab-2')
    await new Promise(resolve => setTimeout(resolve, 0))
    const afterSecond = calls.filter(call => call.method === 'Target.activateTarget').length
    // A re-selection of the tab that is already selected used to return before reaching
    // the activation at all, so this stayed at one.
    expect(afterSecond).toBe(2)
  })

  it('does not spend a CDP command per call when nothing has drifted', async () => {
    // The other half of the contract: re-asking must not become a command on every poll,
    // which is why the activation is cached per target and per connection.
    const { driver, calls } = driverWithTwoTabs()
    await driver.selectTab('tab-2')
    await new Promise(resolve => setTimeout(resolve, 0))
    for (let i = 0; i < 5; i += 1) await driver.selectTab('tab-2')
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(calls.filter(call => call.method === 'Target.activateTarget')).toHaveLength(1)
  })

  it('re-asks after the browser connection is replaced', async () => {
    // A relaunched browser has its own idea of the front tab, so the cache is keyed on the
    // connection as well as the target rather than on the target alone.
    const { driver, calls } = driverWithTwoTabs()
    await driver.selectTab('tab-2')
    await new Promise(resolve => setTimeout(resolve, 0))
    const internals = driver as unknown as { client: unknown }
    internals.client = {
      isOpen: true,
      send: async (method: string, params: unknown) => { calls.push({ method, params }); return {} },
      sendObject: async () => ({}),
      on: () => {},
      dispose: () => {},
    }
    await driver.selectTab('tab-2')
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(calls.filter(call => call.method === 'Target.activateTarget').length).toBe(2)
  })
})

describe('capturing one frame of an explicit region', () => {
  /**
   * What a page scrolled 1200px down answers.
   *
   * The offsets are the point: `cssVisualViewport.pageX/pageY` are the scroll
   * position in page coordinates, which is the frame of reference `clip` uses.
   */
  const SCROLLED_METRICS = {
    cssLayoutViewport: { clientWidth: 536, clientHeight: 757 },
    cssVisualViewport: { pageX: 0, pageY: 1200, clientWidth: 536, clientHeight: 757 },
    cssContentSize: { width: 536, height: 3200 },
  }

  /**
   * Build a driver with a tab and a client that answers only the capture.
   *
   * `captureFrame` resolves a tab and a client before it builds the command, so
   * both have to be present for a parameter assertion to mean anything. Every
   * other CDP method raises rather than returning a plausible value, so a case
   * cannot quietly depend on protocol behaviour it never meant to exercise.
   * @param data - the base64 payload the fake capture answers with.
   * @param metrics - the answer `Page.getLayoutMetrics` gives, for a case that
   *   asks the driver to measure the viewport instead of naming a clip.
   * @returns the driver and the spies the assertions read.
   */
  function attachedDriver(data = 'BASE64-JPEG', metrics: Record<string, unknown> = SCROLLED_METRICS): {
    driver: Driver
    sendObject: ReturnType<typeof vi.fn>
  } {
    const driver = makeDriver()
    seedTab(driver)
    const answers: Record<string, Record<string, unknown>> = {
      'Page.captureScreenshot': { data },
      'Page.getLayoutMetrics': metrics,
    }
    const sendObject = vi.fn(async (method: string) => {
      const answer = answers[method]
      if (answer === undefined) throw new Error(`the test reached ${method}, which this case does not need`)
      return answer
    })
    const internals = driver as unknown as { client: unknown }
    internals.client = {
      isOpen: true,
      send: vi.fn(async (method: string) => {
        throw new Error(`the test reached ${method}, which this case does not need`)
      }),
      sendObject,
      on: vi.fn(() => () => undefined),
      dispose: vi.fn(() => undefined),
    }
    return { driver, sendObject }
  }

  /** The parameters of the one capture a case produced. */
  function captureParams(sendObject: ReturnType<typeof vi.fn>): Record<string, unknown> {
    const call = sendObject.mock.calls.find(entry => entry[0] === 'Page.captureScreenshot')
    expect(call).toBeDefined()
    return call?.[1] as Record<string, unknown>
  }

  it('sends the caller clip verbatim, in page coordinates', async () => {
    // The clip is the whole contract of this method: the live view's picture has
    // to be the panel's box, and the caller is the only party that knows which
    // metrics are in force. A scrolled page is drawn at visualViewport.pageX/Y,
    // so silently rewriting x/y to zero would capture the document's top and
    // look correct on any page that happened to be at rest.
    const { driver, sendObject } = attachedDriver()
    await driver.captureFrame({ clip: { x: 0, y: 1200, width: 536, height: 757, scale: 1.5 } })
    expect(captureParams(sendObject).clip).toEqual({ x: 0, y: 1200, width: 536, height: 757, scale: 1.5 })
  })

  it('defaults to JPEG and carries the requested quality', async () => {
    // A live frame is a picture, not a document, and the caller clamps quality
    // for legibility; the default has to be the encoder the live path wants so a
    // caller that forgets cannot quietly ship PNG-sized frames per gesture.
    const { driver, sendObject } = attachedDriver()
    await driver.captureFrame({ clip: { x: 0, y: 0, width: 10, height: 10, scale: 1 }, quality: 85 })
    const params = captureParams(sendObject)
    expect(params.format).toBe('jpeg')
    expect(params.quality).toBe(85)
  })

  it('omits quality when the caller asks for PNG', async () => {
    // `quality` beside `format: 'png'` is at best ignored, and this codebase
    // already carries one measurement of a stray encoder parameter aborting the
    // whole command instead of being dropped.
    const { driver, sendObject } = attachedDriver()
    await driver.captureFrame({ clip: { x: 0, y: 0, width: 10, height: 10, scale: 1 }, format: 'png', quality: 85 })
    const params = captureParams(sendObject)
    expect(params.format).toBe('png')
    expect('quality' in params).toBe(false)
  })

  it('always captures through the compositor', async () => {
    // Measured on a real SPA: the renderer path excludes GPU-composited layers
    // and returns a blank image. `fromSurface` is what makes the picture the
    // page, so it is pinned here rather than left to a caller's good intentions.
    const { driver, sendObject } = attachedDriver()
    await driver.captureFrame({ clip: { x: 0, y: 0, width: 10, height: 10, scale: 1 } })
    expect(captureParams(sendObject).fromSurface).toBe(true)
  })

  it('captures beyond the viewport when the caller names a clip, which is what makes the picture finished', async () => {
    // This test used to assert the opposite, and that assertion was pinning the
    // defect. With `captureBeyondViewport` off, Chrome serves the named region out
    // of the surface the compositor already has, and during a scroll that surface
    // is partly unrasterised: measured interleaved through one gesture, 7 of 8
    // frames carried a white band up to 18.3% of the picture with it off and 0 of 8
    // with it on, at the same cost. A named clip is exactly the shape that needs
    // it, and the clip still decides the picture's size and place.
    const { driver, sendObject } = attachedDriver()
    await driver.captureFrame({ clip: { x: 0, y: 0, width: 10, height: 10, scale: 1 } })
    expect(captureParams(sendObject).captureBeyondViewport).toBe(true)
  })

  it('still lets a caller turn the beyond-viewport capture off', async () => {
    // Kept reachable so the difference can be measured rather than argued about:
    // the probe that established the default needs both settings from one caller.
    const { driver, sendObject } = attachedDriver()
    await driver.captureFrame({ clip: { x: 0, y: 0, width: 10, height: 10, scale: 1 }, captureBeyondViewport: false })
    expect(captureParams(sendObject).captureBeyondViewport).toBe(false)
  })

  it('captures the compositor viewport, with no clip and no reflow, when the caller names no clip', async () => {
    // The reflow this pins: with no clip there is nothing for beyond-viewport to
    // fix, and asking for it makes Chrome re-lay-out the page at 1x1 to build the
    // requested rect. Measured on one gesture, the page's own JS saw `innerWidth
    // === 1` 1.04-1.09 times per capture with the flag on and 0.00 times with it
    // off, at the same 804x1136 picture and the same median 32 ms - so a responsive
    // page stayed deformed through the whole scroll while every frame looked fine.
    // Reading the layout metrics would be harmless on its own, and the assertion
    // below pins that nothing reads it, because measuring is how the clip got there.
    const { driver, sendObject } = attachedDriver()
    await driver.captureFrame({})
    const params = captureParams(sendObject)
    expect(params.captureBeyondViewport).toBe(false)
    expect('clip' in params).toBe(false)
    expect(sendObject.mock.calls.map(call => call[0])).toEqual(['Page.captureScreenshot'])
  })

  it('returns the base64 payload without re-wrapping it', async () => {
    // The frame travels to the panel and is written into the long-poll packet
    // as base64, so a `data:` prefix added here would be base64 inside base64
    // and the panel would decode a picture that is not a picture.
    const { driver } = attachedDriver('ABC123')
    await expect(driver.captureFrame({ clip: { x: 0, y: 0, width: 10, height: 10, scale: 1 } })).resolves.toBe('ABC123')
  })

  it('refuses a clip that is not a set of finite numbers', async () => {
    // Chrome rejects a nonsense clip, and a rejected capture mid-gesture would
    // replace a partially drawn picture with no picture at all - so the refusal
    // has to happen here, before the CDP command, and with a code the routes
    // already translate.
    const { driver, sendObject } = attachedDriver()
    await expectBrowserError(
      () => driver.captureFrame({ clip: { x: 0, y: Number.NaN, width: 10, height: 10, scale: 1 } }),
      'capture-failed',
    )
    expect(sendObject).not.toHaveBeenCalled()
  })

  it('refuses a clip with no area', async () => {
    // A zero or negative extent is a legal number and an illegal region; letting
    // it through would spend a round trip to learn what the caller already knew.
    const { driver, sendObject } = attachedDriver()
    await expectBrowserError(
      () => driver.captureFrame({ clip: { x: 0, y: 0, width: 0, height: 10, scale: 1 } }),
      'capture-failed',
    )
    await expectBrowserError(
      () => driver.captureFrame({ clip: { x: 0, y: 0, width: 10, height: 10, scale: 0 } }),
      'capture-failed',
    )
    expect(sendObject).not.toHaveBeenCalled()
  })

  it('measures the viewport when the caller asks for beyond-viewport without a clip', async () => {
    // Beyond-viewport has no meaning without a region, so a caller that asks for it
    // and names none gets the region measured for it - the shape this method
    // shipped with, kept reachable for the same reason the off switch is. A bare
    // `captureFrame({})` does neither (see the case above): it hands back the
    // compositor's own viewport, which is what the scroll fallback wants.
    const { driver, sendObject } = attachedDriver()
    await driver.captureFrame({ captureBeyondViewport: true })
    expect(sendObject.mock.calls.map(call => call[0])).toEqual(['Page.getLayoutMetrics', 'Page.captureScreenshot'])
    expect(captureParams(sendObject).clip).toEqual({ x: 0, y: 1200, width: 536, height: 757, scale: 1 })
  })

  it('names no region at all for a viewport capture', async () => {
    // This test used to assert the clip was the scroll offset the page was at when
    // it was measured, and so it pinned the defect: measuring that offset and then
    // capturing are two round trips, and a page that scrolls in between leaves the
    // clip naming a region higher than the compositor holds, so the top of the
    // picture is a strip with nothing in it. Measured on a page scrolling 90 px
    // every 70 ms: 3 of 10 captures banded at the top, each exactly one step tall
    // (rows 0-89, 0-94), against 5.4% blank for a live rect and 24.0% for a stale one.
    //
    // With no clip there is nothing to go stale, and Chrome returns the compositor's
    // own viewport - which is the screen, and the layout size by construction.
    const { driver, sendObject } = attachedDriver()
    await driver.captureScreenshot()
    const params = captureParams(sendObject)
    expect(params.clip).toBeUndefined()
    // Nothing to measure, so nothing is asked: one round trip, not two.
    expect(sendObject.mock.calls.map(call => call[0])).toEqual(['Page.captureScreenshot'])
  })

  it('downscales a viewport capture without naming a region to do it', async () => {
    // `clip.scale` was the only way to get a smaller picture, and it is only
    // reachable by naming a region - which is the thing being removed. So the scale
    // travels as an argument and is applied to the finished picture instead. The
    // PNG here is deliberately not decodable: a picture this code cannot shrink is
    // still a picture, and handing it over at full size beats refusing it.
    const { driver, sendObject } = attachedDriver('BASE64-JPEG')
    await expect(driver.captureScreenshot(false, undefined, 0.5)).resolves.toBe('BASE64-JPEG')
    expect(captureParams(sendObject).clip).toBeUndefined()
  })

  it('does not ask the compositor to reach past a viewport it already fits', async () => {
    // The panel flashed between the real page and blank cards, once a second,
    // with no gesture anywhere. Cause: this capture runs at 1 Hz whether or not
    // anyone is watching, and `captureBeyondViewport: true` beside a viewport
    // clip makes Chrome rasterise the document to serve that rect - then the
    // screencast hands the panel the half-drawn surface it left behind.
    //
    // Measured against a real Chrome on an idle page: 16 of 32 delivered frames
    // were half-rendered with the flag on, 0 of 16 with it off. The picture is
    // not part of the trade - byte-identical PNGs at every scroll offset and
    // through a moving wheel (9 of 12 mid-gesture pairs identical, top band
    // never worse: mean 2.93% vs 3.00%). Clip alone reflows nothing, beyond
    // alone reflows nothing; only the pair does.
    const { driver, sendObject } = attachedDriver()
    await driver.captureScreenshot()
    expect(captureParams(sendObject).captureBeyondViewport).toBe(false)
  })

  it('keeps the document origin for a full-page capture', async () => {
    // The other half of the same rule: a full-page shot is of the document, so it
    // starts at the document's origin rather than at wherever the user scrolled to.
    const { driver, sendObject } = attachedDriver()
    await driver.captureScreenshot(true)
    expect(captureParams(sendObject).clip).toEqual({ x: 0, y: 0, width: 536, height: 3200, scale: 1 })
  })

  it('retakes a full-page capture when the page moved while it was being taken', async () => {
    // A full-page rect has to be measured and then used, exactly like the viewport
    // one did, and the document can also grow while the capture is in flight. The
    // difference is that the document IS a region, so the rect cannot be dropped -
    // what can be dropped is the picture the page has already contradicted.
    const { driver, sendObject } = attachedDriver()
    const offsets = [1200, 1260, 1260]
    let reads = 0
    sendObject.mockImplementation(async (method: string) => {
      if (method === 'Page.getLayoutMetrics') {
        const pageY = offsets[Math.min(reads, offsets.length - 1)] ?? 0
        reads += 1
        return { cssVisualViewport: { pageX: 0, pageY, clientWidth: 536, clientHeight: 757 }, cssContentSize: { width: 536, height: 3200 } }
      }
      return { data: 'PNG-' + reads }
    })
    const data = await driver.captureScreenshot(true)
    // Measured at 1200, captured, re-read at 1260: the page moved, so that picture is
    // thrown away. The second attempt starts and ends at 1260 and is delivered.
    expect(sendObject.mock.calls.filter(call => call[0] === 'Page.captureScreenshot')).toHaveLength(2)
    expect(data).toBe('PNG-3')
  })

  it('gives up after two attempts rather than looping on a page that keeps moving', async () => {
    // A page scrolling continuously will not settle for a third try either, and a
    // screenshot that never returns is worse than one that is a moment old.
    const { driver, sendObject } = attachedDriver()
    let reads = 0
    sendObject.mockImplementation(async (method: string) => {
      if (method === 'Page.getLayoutMetrics') {
        reads += 1
        return { cssVisualViewport: { pageX: 0, pageY: reads * 100, clientWidth: 536, clientHeight: 757 }, cssContentSize: { width: 536, height: 3200 } }
      }
      return { data: 'PNG-' + reads }
    })
    const data = await driver.captureScreenshot(true)
    expect(sendObject.mock.calls.filter(call => call[0] === 'Page.captureScreenshot')).toHaveLength(2)
    // The last attempt is delivered rather than nothing: it is the freshest picture
    // that exists, and refusing it would leave a poll with no answer at all.
    expect(data).toBe('PNG-3')
  })

  it('still reaches past the viewport when the capture IS the whole document', async () => {
    // The flag did not go away, it got scoped. A full-page shot asks for a
    // region larger than the compositor holds, which is exactly what the flag
    // is for; turning it off here would be the opposite mistake.
    const { driver, sendObject } = attachedDriver()
    await driver.captureScreenshot(true)
    expect(captureParams(sendObject).captureBeyondViewport).toBe(true)
  })

  it('reports a page that describes no viewport rather than capturing blind', async () => {
    // With no viewport there is no region to name. Guessing one would capture
    // something the caller never asked for and present it as the page. Reached
    // through the beyond-viewport call, which is the shape that measures.
    const { driver, sendObject } = attachedDriver('BASE64-JPEG', { cssLayoutViewport: { clientWidth: 536, clientHeight: 757 } })
    await expectBrowserError(() => driver.captureFrame({ captureBeyondViewport: true }), 'capture-failed')
    expect(sendObject.mock.calls.map(call => call[0])).toEqual(['Page.getLayoutMetrics'])
  })
})

describe('the scroll signal a live view waits on', () => {
  /**
   * Build a driver with a tab and a client that answers only the input dispatch.
   *
   * `dispatchMouse` and `scroll` both resolve a tab and a client first, so both
   * have to be present before a listener assertion means anything. Anything else
   * the driver reaches for raises, which is safe here because the only such call
   * on this path is the cursor query, and that one swallows its own failures by
   * design.
   */
  function attachedDriver(): Driver {
    const driver = makeDriver()
    seedTab(driver)
    const internals = driver as unknown as { client: unknown }
    internals.client = {
      isOpen: true,
      send: vi.fn(async (method: string) => {
        if (method !== 'Input.dispatchMouseEvent') {
          throw new Error(`the test reached ${method}, which this case does not need`)
        }
        return {}
      }),
      sendObject: vi.fn(async (method: string) => {
        throw new Error(`the test reached ${method}, which this case does not need`)
      }),
      on: vi.fn(() => () => undefined),
      dispose: vi.fn(() => undefined),
    }
    return driver
  }

  it('reports a wheel the panel forwarded', async () => {
    // The panel's wheel is the gesture the whole fallback exists for: it is the
    // one the user makes, and the one that leaves the compositor mid-raster.
    const driver = attachedDriver()
    const seen = vi.fn()
    driver.onUserScroll(seen)
    await driver.dispatchMouse({ type: 'mouseWheel', x: 10, y: 20, deltaY: 120 })
    expect(seen).toHaveBeenCalledTimes(1)
  })

  it('stays silent for a pointer move, a press and a release', async () => {
    // Not a detail: pointer moves arrive many times a second while the user only
    // hovers, and a press is a different question entirely. Reporting either
    // would put the live view into its scroll fallback during ordinary use.
    const driver = attachedDriver()
    const seen = vi.fn()
    driver.onUserScroll(seen)
    await driver.dispatchMouse({ type: 'mouseMoved', x: 10, y: 20 })
    await driver.dispatchMouse({ type: 'mousePressed', x: 10, y: 20, button: 'left', clickCount: 1 })
    await driver.dispatchMouse({ type: 'mouseReleased', x: 10, y: 20, button: 'left', clickCount: 1 })
    expect(seen).not.toHaveBeenCalled()
  })

  it('reports a scroll the agent asked for', async () => {
    // An explicit scroll leaves the compositor exactly as mid-raster as a wheel
    // does, and the user watching the model drive would see the same band. A
    // signal wired only to the panel's input path would miss this half.
    const driver = attachedDriver()
    const seen = vi.fn()
    driver.onUserScroll(seen)
    await driver.scroll(400)
    expect(seen).toHaveBeenCalledTimes(1)
  })

  it('stops reporting once the listener is disposed, and disposing twice is safe', async () => {
    // The bridge subscribes for as long as it runs and a stopped source must not
    // keep capturing, so the disposer has to be real - and idempotent, because a
    // caller that tears down on an error path may already have unsubscribed.
    const driver = attachedDriver()
    const seen = vi.fn()
    const dispose = driver.onUserScroll(seen)
    dispose()
    dispose()
    await driver.scroll(400)
    expect(seen).not.toHaveBeenCalled()
  })

  it('keeps the other listeners when one throws', async () => {
    // This runs on the input path, where the input has already been delivered.
    // One broken subscriber must not cost the others the signal, or a failing
    // consumer would silently disable the fallback for everyone.
    const driver = attachedDriver()
    const second = vi.fn()
    driver.onUserScroll(() => { throw new Error('this listener is broken') })
    driver.onUserScroll(second)
    await driver.scroll(400)
    expect(second).toHaveBeenCalledTimes(1)
  })
})

/**
 * Two behaviours a panel user sees as "the picture is wrong", neither of which
 * is observable from a rendered frame.
 *
 * A tab opened in the background that still claims the selection makes the
 * strip draw two current tabs, and the panel streams whichever it reads last.
 * A `type` call that clicks its field first fires the page's own click handler
 * — measured as a `click:<field>` event — which on a combobox opens a dropdown
 * nobody asked for. So both are asserted where the evidence actually is: the
 * driver's own model for the flag, and the CDP traffic for the click.
 */
describe('opening in the background, and typing without clicking', () => {
  /**
   * A driver attached to a fake browser that can create and attach targets.
   *
   * `waitForLoad` is stubbed because no load event ever arrives here: the fake
   * never navigates, and sitting out the driver's 5 s fallback would make every
   * case below take five seconds to assert nothing.
   * @returns the driver, already attached.
   */
  function openingDriver(): Driver {
    const driver = makeDriver()
    const internals = driver as unknown as Record<string, unknown>
    let seq = 0
    internals.client = {
      isOpen: true,
      send: async () => ({}),
      sendObject: async (method: string) => {
        if (method === 'Target.createTarget') {
          seq += 1
          return { targetId: `TARGET-${seq}` }
        }
        if (method === 'Target.attachToTarget') return { sessionId: `SESSION-${seq}` }
        if (method === 'Runtime.evaluate') return { result: { objectId: `GLOBAL-${seq}` } }
        return {}
      },
      on: () => () => undefined,
      dispose: () => undefined,
    }
    internals.waitForLoad = async () => undefined
    return driver
  }

  /** The selected flag as the strip reads it, straight off the tracked model. */
  function selectedIds(driver: Driver): string[] {
    const rows = (driver as unknown as { tabs: Map<string, { id: string, selected: boolean }> }).tabs
    return [...rows.values()].filter(row => row.selected).map(row => row.id)
  }

  it('leaves exactly one tab flagged selected when a tab is opened in the background', async () => {
    // Two flags at once is what the strip draws as two current tabs, and the
    // panel streams whichever one it reads last. The count is the assertion:
    // "the background tab is not selected" passes even while the first tab has
    // been un-flagged, which is the same broken strip from the other side.
    const driver = openingDriver()
    const front = await driver.open('https://a.example/')
    const behind = await driver.open('https://b.example/', { background: true })
    expect(selectedIds(driver)).toEqual([front.id])
    expect(behind.selected).toBe(false)
  })

  it('still selects the very first tab even when it was asked for in the background', async () => {
    // The panel has to stream something, so with nothing else open the flag lands
    // on this tab whatever the caller asked for. This is the branch that keeps
    // "background" from meaning "invisible".
    const driver = openingDriver()
    const only = await driver.open('https://a.example/', { background: true })
    expect(selectedIds(driver)).toEqual([only.id])
  })

  /**
   * A driver that records the page queries a `type` call makes.
   *
   * `answers` is consumed in order by successive focus queries, the last one
   * repeating, so a case can model "focus works", "focus fails and the click
   * helper rescues it", and "neither works" without reaching into the driver.
   * @param answers - what each focus query answers, in order.
   * @returns the driver plus what it asked the page to do.
   */
  function typingDriver(answers: readonly boolean[]): {
    driver: Driver
    declarations: string[]
    inserted: string[]
  } {
    const driver = makeDriver()
    seedTab(driver)
    const declarations: string[] = []
    const inserted: string[] = []
    let asked = 0
    const internals = driver as unknown as { client: unknown }
    internals.client = {
      isOpen: true,
      send: async (method: string, params: Record<string, unknown>) => {
        if (method === 'Input.insertText') inserted.push(String(params.text))
        return {}
      },
      sendObject: async (method: string, params: Record<string, unknown>) => {
        if (method === 'Runtime.evaluate') return { result: { objectId: 'GLOBAL-1' } }
        if (method === 'Runtime.callFunctionOn') {
          declarations.push(String(params.functionDeclaration))
          const answer = answers[Math.min(asked, answers.length - 1)]
          asked += 1
          return { result: { value: answer } }
        }
        return {}
      },
      on: () => () => undefined,
      dispose: () => undefined,
    }
    return { driver, declarations, inserted }
  }

  it('focuses the field for typing without clicking it', async () => {
    // The click is the defect: a real run recorded the page receiving
    // `click:<field>` from a `type` call. One query, and it must be the
    // focus-only helper — the clicking one contains `.click(`, which is what
    // separates the two on the wire.
    const { driver, declarations, inserted } = typingDriver([true])
    await driver.typeText('hello', '#q')
    expect(declarations).toHaveLength(1)
    expect(declarations[0]).toContain('focus(')
    expect(declarations[0]).not.toContain('.click(')
    expect(inserted).toEqual(['hello'])
  })

  it('falls back to clicking an element focus cannot reach', async () => {
    // A plain div acting as a text host has no tabindex, so focus() leaves the
    // caret where it was. The click is the only way to move it, which is why the
    // helper is kept rather than deleted — and why the fallback needs its own
    // case instead of being assumed dead.
    const { driver, declarations, inserted } = typingDriver([false, true])
    await driver.typeText('hello', '#q')
    expect(declarations).toHaveLength(2)
    expect(declarations[1]).toContain('.click(')
    expect(inserted).toEqual(['hello'])
  })

  it('reports a selector that is neither focusable nor clickable, and types nothing', async () => {
    // Half a type call is worse than none: text inserted into whatever had focus
    // lands in a box the caller never named.
    const { driver, inserted } = typingDriver([false, false])
    await expectBrowserError(() => driver.typeText('hello', '#nope'), 'selector-not-found')
    expect(inserted).toEqual([])
  })
})
