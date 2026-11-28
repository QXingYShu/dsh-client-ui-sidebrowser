/**
 * The ownership table, as the five agent tools apply it.
 *
 * `tab-policy.test.ts` pins the matrix as a pure function; this file pins the
 * wiring — that each tool asks the question before it touches the browser, that
 * the question is asked about the tab it is about to act on rather than some
 * other one, and that a refusal arrives as a value the model can read rather
 * than as a thrown tool error.
 *
 * Two failure modes are worth naming because they are the ones that stay
 * invisible in a passing run. First, a tool that checks permission but then acts
 * on a freshly resolved tab: resolution is id-then-name-then-selected, so any
 * drift between "the tab I judged" and "the tab I drove" lands on somebody
 * else's page. Second, a tool that refuses politely but has already issued the
 * CDP command: the model reads a refusal and believes nothing happened.
 * Both are pinned here by asserting on the driver spies, not only on the answer.
 *
 * @module
 */

import { afterAll, describe, expect, it } from 'vitest'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { buildSidebrowserTools } from '../src/host/agent-tools.ts'
import { makeDriverStub, makeExtracted, makeTab } from './helpers.ts'
import type { BrowserTabInfo } from '../src/browser/driver.ts'

/** This conversation. */
const ME = 'CHAT-MINE'

/** A different conversation, whose tabs are off limits. */
const THEM = 'CHAT-THEIRS'

/**
 * An execution identity naming one conversation.
 *
 * Built structurally rather than from a real `Agent` because the only field the
 * tools read is `sessionId`; anything richer would be a fiction this suite would
 * have to keep up to date.
 * @param sessionId - the conversation to attribute the call to.
 * @returns the context a tool's `execute` expects.
 */
function execFor(sessionId: string): ToolRunContext {
  return { agent: { sessionId } } as unknown as ToolRunContext
}

/** An execution with no conversation on it, the shape a bare Host produces. */
const ANONYMOUS = {} as unknown as ToolRunContext

/** Every tool, built against a driver stub with the given policy. */
function toolsWith(
  driver: ReturnType<typeof makeDriverStub>['driver'],
  options: Parameters<typeof buildSidebrowserTools>[1] = {},
): ToolDefinition[] {
  return buildSidebrowserTools(driver, options)
}

/** Find one tool, failing the test when the roster changed shape. */
function toolNamed(name: string, list: ToolDefinition[]): ToolDefinition {
  const found = list.find(tool => tool.name === name)
  if (found === undefined) throw new Error(`no tool named ${name}`)
  return found
}

/** Run one tool as one conversation and return its JSON value. */
function run(
  tool: ToolDefinition,
  args: Record<string, unknown>,
  exec: ToolRunContext = execFor(ME),
): Promise<Record<string, unknown>> {
  return tool.execute(args, exec) as Promise<Record<string, unknown>>
}

/** A temporary directory used by the upload cases, removed afterwards. */
let uploadRoot = ''

afterAll(async () => {
  if (uploadRoot !== '') await rm(uploadRoot, { recursive: true, force: true })
})

describe('what a conversation sees in the tab list', () => {
  it('translates ownership into words and hides another conversation\'s private tabs', async () => {
    // Three shapes at once, because the point is how they differ: a model that
    // saw raw session ids could not tell its own tab from a stranger's, and one
    // that saw a private tab at all would try to read it.
    const { driver } = makeDriverStub({
      overrides: {
        listTabs: async () => [
          makeTab({ id: 'tab-1', name: 'mine', owner: ME }),
          makeTab({ id: 'tab-2', name: 'yours', title: 'User tab' }),
          makeTab({ id: 'tab-3', name: 'theirs', owner: THEM, shared: true }),
          makeTab({ id: 'tab-4', name: 'secret', owner: THEM }),
        ],
      },
    })
    const tool = toolNamed('browser_tabs', toolsWith(driver))
    const value = await run(tool, { action: 'list' })
    expect(value).toEqual({
      ok: true,
      count: 3,
      hidden: 1,
      tabs: [
        { id: 'tab-1', name: 'mine', owner: 'you', mine: true, title: 'Example Domain', url: 'https://example.com/', selected: true },
        { id: 'tab-2', name: 'yours', owner: 'user', mine: false, title: 'User tab', url: 'https://example.com/', selected: true },
        { id: 'tab-3', name: 'theirs', owner: 'other', mine: false, shared: true, title: 'Example Domain', url: 'https://example.com/', selected: true },
      ],
    })
  })

  it('says nothing about hidden tabs when every tab is visible', async () => {
    // A `hidden: 0` field would be a question the model has to answer before it
    // can read the list; absence is the ordinary case.
    const { driver } = makeDriverStub({ overrides: { listTabs: async () => [makeTab({ owner: ME })] } })
    const tool = toolNamed('browser_tabs', toolsWith(driver))
    const value = await run(tool, { action: 'list' })
    expect(Object.hasOwn(value, 'hidden')).toBe(false)
  })
})

describe('reading', () => {
  it("refuses another conversation's private tab without reading it", async () => {
    // The privacy default. The refusal must arrive as a value and the page must
    // not be read: a refusal followed by an extraction would be a leak with a
    // polite sentence in front of it.
    const { driver, spies } = makeDriverStub({
      overrides: { findTab: async () => makeTab({ id: 'tab-9', owner: THEM }) },
    })
    const tool = toolNamed('browser_read', toolsWith(driver))
    const value = await run(tool, { tabId: 'tab-9' })
    expect(value).toMatchObject({ ok: false, code: 'tab-not-yours' })
    expect(spies.extractText).not.toHaveBeenCalled()
  })

  it("reads another conversation's shared tab", async () => {
    // Sharing is the opt-in that makes collaboration possible without making it
    // the default, so the shared case has to actually work.
    const { driver, spies } = makeDriverStub({
      overrides: { findTab: async () => makeTab({ id: 'tab-9', owner: THEM, shared: true }) },
    })
    const tool = toolNamed('browser_read', toolsWith(driver))
    const value = await run(tool, { tabId: 'tab-9' })
    expect(value).toMatchObject({ ok: true, text: expect.stringContaining('Example Domain') })
    expect(spies.extractText).toHaveBeenCalledTimes(1)
  })

  it("reads a tab the user opened, because the person's own page is not a secret", async () => {
    const { driver, spies } = makeDriverStub({ overrides: { findTab: async () => makeTab({ id: 'tab-2' }) } })
    const tool = toolNamed('browser_read', toolsWith(driver))
    await expect(run(tool, {})).resolves.toMatchObject({ ok: true })
    expect(spies.extractText).toHaveBeenCalledTimes(1)
  })

  it('forwards paging and scoping, and reports the cursor for the next read', async () => {
    // The read tool's job is to be cheaper than a screenshot, and paging is what
    // makes that true on a long page: the model must receive the cursor or it
    // will re-read the same first page forever.
    const { driver, spies } = makeDriverStub({
      overrides: {
        extractText: async () => makeExtracted({
          text: 'second page',
          total: 40,
          offset: 20,
          truncated: true,
          nextOffset: 31,
          matches: { count: 2, firstOffset: 21, snippets: [{ offset: 21, text: 'page' }] },
        }),
      },
    })
    const tool = toolNamed('browser_read', toolsWith(driver))
    const value = await run(tool, { tabId: 'tab-2', offset: 20, selector: 'main', find: 'page' })
    expect(spies.extractText).toHaveBeenCalledWith(
      { offset: 20, selector: 'main', find: 'page', includeInventory: false },
      'tab-2',
    )
    expect(value).toMatchObject({ ok: true, total: 40, offset: 20, nextOffset: 31, truncated: true })
    expect(value.matches).toEqual({ count: 2, firstOffset: 21, snippets: [{ offset: 21, text: 'page' }] })
  })
})

describe('closing and navigating', () => {
  it('refuses to close a tab the user opened, and says whose it is', async () => {
    // Closing the person's tab is destructive and unrecoverable; the refusal has
    // to point at the sidebar rather than leave the model guessing.
    const { driver, spies } = makeDriverStub({ overrides: { findTab: async () => makeTab({ id: 'tab-2' }) } })
    const tool = toolNamed('browser_tabs', toolsWith(driver))
    const value = await run(tool, { action: 'close', tabId: 'tab-2' })
    expect(value).toMatchObject({ ok: false, code: 'tab-not-yours' })
    expect(String(value.message)).toContain('user')
    expect(spies.closeTab).not.toHaveBeenCalled()
  })

  it("refuses to close another conversation's shared tab", async () => {
    // Reading and clicking are collaboration; closing is not, even for a tab
    // that was deliberately published.
    const { driver, spies } = makeDriverStub({
      overrides: { findTab: async () => makeTab({ id: 'tab-9', owner: THEM, shared: true }) },
    })
    const tool = toolNamed('browser_tabs', toolsWith(driver))
    await expect(run(tool, { action: 'close', tabId: 'tab-9' })).resolves.toMatchObject({ ok: false, code: 'tab-not-yours' })
    expect(spies.closeTab).not.toHaveBeenCalled()
  })

  it('closes a tab this conversation opened', async () => {
    // The rule has to permit the ordinary case, or the cap and every tidy-up
    // instruction in the prompt become impossible to follow.
    const { driver, spies } = makeDriverStub({
      overrides: { findTab: async () => makeTab({ id: 'tab-1', name: 'mine', owner: ME }) },
    })
    const tool = toolNamed('browser_tabs', toolsWith(driver))
    await expect(run(tool, { action: 'close', tabId: 'mine' })).resolves.toMatchObject({ ok: true, name: 'mine' })
    expect(spies.closeTab).toHaveBeenCalledWith('mine')
  })

  it("refuses to navigate another conversation's tab, shared or not", async () => {
    // Navigation destroys the page the other conversation is working on. It is
    // the one thing sharing never grants.
    for (const shared of [false, true]) {
      const { driver, spies } = makeDriverStub({
        overrides: { findTab: async () => makeTab({ id: 'tab-9', owner: THEM, shared }) },
      })
      const tool = toolNamed('browser_act', toolsWith(driver))
      await expect(run(tool, { action: 'navigate', url: 'https://example.com/', tabId: 'tab-9' }))
        .resolves.toMatchObject({ ok: false, code: 'tab-not-yours' })
      expect(spies.navigate).not.toHaveBeenCalled()
    }
  })

  it('refuses back and reload on a tab that is not mine, before touching history', async () => {
    // The three history actions share one guard; a fourth added later is the one
    // that would forget it, so all three are pinned.
    for (const action of ['back', 'forward', 'reload']) {
      const { driver, spies } = makeDriverStub({
        overrides: { findTab: async () => makeTab({ id: 'tab-9', owner: THEM }) },
      })
      const tool = toolNamed('browser_act', toolsWith(driver))
      await expect(run(tool, { action, tabId: 'tab-9' })).resolves.toMatchObject({ ok: false, code: 'tab-not-yours' })
      expect(spies[action as 'back' | 'forward' | 'reload']).not.toHaveBeenCalled()
    }
  })
})

describe('renaming and sharing', () => {
  it('claims a tab the user opened, so the name becomes the handle and the ownership follows', async () => {
    // Renaming is the only door an agent has into a user tab's lifecycle, and it
    // must move both fields in one call: a rename that left the tab unowned would
    // be re-claimable by the next conversation that noticed it.
    const { driver, spies } = makeDriverStub({
      overrides: {
        findTab: async () => makeTab({ id: 'tab-2' }),
        renameTab: async (tabId: string, name: string) => makeTab({ id: tabId, name }),
        // The real driver answers a claim with the tab as it now stands, so the
        // renamed handle has to survive the step; a stub that dropped it would
        // let a claim silently undo the rename the same call made.
        claimTab: async (tabId: string, owner: string) => makeTab({ id: tabId, name: 'pricing', owner }),
      },
    })
    const tool = toolNamed('browser_tabs', toolsWith(driver))
    const value = await run(tool, { action: 'rename', tabId: 'tab-2', name: 'pricing' })
    expect(value).toMatchObject({ ok: true, tab: { name: 'pricing', owner: 'you', mine: true } })
    expect(spies.renameTab).toHaveBeenCalledWith('tab-2', 'pricing')
    expect(spies.claimTab).toHaveBeenCalledWith('tab-2', ME)
  })

  it("never renames another conversation's tab", async () => {
    // A rename would rewrite the handle the other conversation is using, which is
    // indistinguishable from deleting its bookkeeping.
    const { driver, spies } = makeDriverStub({
      overrides: { findTab: async () => makeTab({ id: 'tab-9', owner: THEM, shared: true }) },
    })
    const tool = toolNamed('browser_tabs', toolsWith(driver))
    await expect(run(tool, { action: 'rename', tabId: 'tab-9', name: 'hijack' }))
      .resolves.toMatchObject({ ok: false, code: 'tab-not-yours' })
    expect(spies.renameTab).not.toHaveBeenCalled()
  })

  it("never changes the share flag on another conversation's tab", async () => {
    // Publishing someone else's page is exactly the decision their conversation
    // is entitled to make, and the only one an outsider must not make for them.
    const { driver, spies } = makeDriverStub({
      overrides: { findTab: async () => makeTab({ id: 'tab-9', owner: THEM }) },
    })
    const tool = toolNamed('browser_tabs', toolsWith(driver))
    await expect(run(tool, { action: 'share', tabId: 'tab-9', shared: true }))
      .resolves.toMatchObject({ ok: false, code: 'tab-not-yours' })
    expect(spies.shareTab).not.toHaveBeenCalled()
  })

  it('shares and unshares a tab of my own', async () => {
    const { driver, spies } = makeDriverStub({
      overrides: {
        findTab: async () => makeTab({ id: 'tab-1', owner: ME }),
        shareTab: async (tabId: string, shared: boolean) => makeTab({ id: tabId, owner: ME, ...(shared ? { shared: true } : {}) }),
      },
    })
    const tool = toolNamed('browser_tabs', toolsWith(driver))
    await expect(run(tool, { action: 'share', tabId: 'tab-1', shared: true })).resolves.toMatchObject({ ok: true })
    expect(spies.shareTab).toHaveBeenCalledWith('tab-1', true)
    await run(tool, { action: 'share', tabId: 'tab-1', shared: false })
    expect(spies.shareTab).toHaveBeenLastCalledWith('tab-1', false)
  })
})

describe('opening', () => {
  it('stamps the owner and a name, so the tab is addressable and attributable', async () => {
    // Without the owner every tab an agent opens looks like a user tab, which
    // would make it both uncloseable and visible to everyone.
    const { driver, spies } = makeDriverStub({
      overrides: { open: async () => makeTab({ id: 'tab-5', name: 'zhihu-search', owner: ME }) },
    })
    const tool = toolNamed('browser_open', toolsWith(driver))
    const value = await run(tool, { url: 'https://www.zhihu.com/', name: 'zhihu-search' })
    expect(spies.open).toHaveBeenCalledWith('https://www.zhihu.com/', { name: 'zhihu-search', owner: ME })
    expect(value).toMatchObject({ ok: true, tabId: 'tab-5', name: 'zhihu-search', owner: 'you' })
  })

  it('leaves the tab unowned when the call cannot be attributed to a conversation', async () => {
    // Better an unowned tab than one stamped with a made-up identity: the latter
    // would be unreachable by the very conversation that opened it.
    const { driver, spies } = makeDriverStub()
    const tool = toolNamed('browser_open', toolsWith(driver))
    const value = await run(tool, { url: 'https://example.com/' }, ANONYMOUS)
    expect(spies.open).toHaveBeenCalledWith('https://example.com/', {})
    // The answer says "user", not "you": this tab will answer tab-not-yours to a
    // close from this very conversation, and a reply that claimed otherwise would
    // be the model's only warning that its own tab is not its own.
    expect(value).toMatchObject({ ok: true, owner: 'user' })
  })

  it('publishes the tab when the plugin setting says tabs are shared by default', async () => {
    // The setting is a read-at-use knob, so it is passed as a reader here rather
    // than a value; that shape is what the plugin itself uses.
    const { driver, spies } = makeDriverStub()
    let shared = false
    const tool = toolNamed('browser_open', toolsWith(driver, { shareByDefault: () => shared }))
    await run(tool, { url: 'https://example.com/' })
    expect(spies.open).toHaveBeenLastCalledWith('https://example.com/', { owner: ME })
    shared = true
    await run(tool, { url: 'https://example.com/' })
    expect(spies.open).toHaveBeenLastCalledWith('https://example.com/', { owner: ME, shared: true })
  })
})

describe('the per-conversation tab cap', () => {
  /** Three of mine and one of theirs, oldest first. */
  const CROWD: BrowserTabInfo[] = [
    makeTab({ id: 'tab-1', name: 'oldest', owner: ME, createdAt: 10 }),
    makeTab({ id: 'tab-2', name: 'middle', owner: ME, createdAt: 20 }),
    makeTab({ id: 'tab-3', name: 'newest', owner: ME, createdAt: 30 }),
    makeTab({ id: 'tab-8', name: 'theirs', owner: THEM, createdAt: 0 }),
    makeTab({ id: 'tab-9', name: 'user-tab', createdAt: 1 }),
  ]

  it('evicts only my own oldest tab, and never a stranger or a user tab', async () => {
    // The cap exists because the Host cannot see a conversation end, so an agent
    // that opens a tab per search leaks the user's browser. Eviction that reached
    // beyond the caller's own tabs would be the cross-agent damage the whole
    // ownership table exists to prevent.
    const { driver, spies } = makeDriverStub({
      overrides: {
        listTabs: async () => CROWD,
        open: async () => makeTab({ id: 'tab-4', name: 'fresh', owner: ME, createdAt: 40 }),
      },
    })
    const tool = toolNamed('browser_open', toolsWith(driver, { tabCap: 3 }))
    const value = await run(tool, { url: 'https://example.com/' })
    expect(value.closedOldest).toEqual(['tab-1'])
    expect(spies.closeTab).toHaveBeenCalledTimes(1)
    expect(spies.closeTab).toHaveBeenCalledWith('tab-1')
  })

  it('closes nothing while the conversation is under its cap', async () => {
    const { driver, spies } = makeDriverStub({
      overrides: {
        listTabs: async () => CROWD,
        open: async () => makeTab({ id: 'tab-4', name: 'fresh', owner: ME, createdAt: 40 }),
      },
    })
    const tool = toolNamed('browser_open', toolsWith(driver, { tabCap: 8 }))
    const value = await run(tool, { url: 'https://example.com/' })
    expect(Object.hasOwn(value, 'closedOldest')).toBe(false)
    expect(spies.closeTab).not.toHaveBeenCalled()
  })

  it('treats a cap of zero as no cap at all', async () => {
    // The escape hatch for a user who wants the old behaviour; it must be a real
    // off switch, not "close everything".
    const { driver, spies } = makeDriverStub({
      overrides: {
        listTabs: async () => CROWD,
        open: async () => makeTab({ id: 'tab-4', name: 'fresh', owner: ME, createdAt: 40 }),
      },
    })
    const tool = toolNamed('browser_open', toolsWith(driver, { tabCap: 0 }))
    await run(tool, { url: 'https://example.com/' })
    expect(spies.closeTab).not.toHaveBeenCalled()
  })

  it('re-reads the cap on every call, so a settings change takes effect without a restart', async () => {
    // Config fields are volatile and committed in place. A cap captured at
    // registration would make the settings card lie about what the plugin does.
    const { driver, spies } = makeDriverStub({
      overrides: {
        listTabs: async () => CROWD,
        open: async () => makeTab({ id: 'tab-4', name: 'fresh', owner: ME, createdAt: 40 }),
      },
    })
    let cap = 8
    const tool = toolNamed('browser_open', toolsWith(driver, { tabCap: () => cap }))
    await run(tool, { url: 'https://example.com/' })
    expect(spies.closeTab).not.toHaveBeenCalled()
    cap = 2
    await run(tool, { url: 'https://example.com/' })
    expect(spies.closeTab).toHaveBeenCalledTimes(2)
  })
})

describe('close-mine', () => {
  it('closes every tab of mine and keeps the one it was told to keep', async () => {
    // The cheap tidy-up the prompt asks for. The retained tab is passed through
    // the driver rather than filtered here, so the rule lives in one place.
    const { driver, spies } = makeDriverStub({ overrides: { closeTabsByOwner: async () => [] } })
    const tool = toolNamed('browser_tabs', toolsWith(driver))
    await run(tool, { action: 'close-mine', tabId: 'tab-3' })
    expect(spies.closeTabsByOwner).toHaveBeenCalledWith(ME, 'tab-3')
  })

  it('refuses when the call cannot be attributed, instead of closing everything', async () => {
    // With no identity, "my tabs" is undefined. The only safe reading is to
    // refuse; the alternative is a call that could mean any tab in the browser.
    const { driver, spies } = makeDriverStub()
    const tool = toolNamed('browser_tabs', toolsWith(driver))
    await expect(run(tool, { action: 'close-mine' }, ANONYMOUS)).resolves.toMatchObject({ ok: false, code: 'no-actor' })
    expect(spies.closeTabsByOwner).not.toHaveBeenCalled()
  })
})

describe('upload, the one action that reads the disk', () => {
  it('refuses a path outside the configured roots and never reaches the page', async () => {
    // This is the boundary between "the model can drive a browser" and "the model
    // can read the host": a file input plus a path is an exfiltration primitive.
    const { driver, spies } = makeDriverStub()
    const tool = toolNamed('browser_act', toolsWith(driver, { uploadRoots: 'C:\\work\\allowed' }))
    const value = await run(tool, { action: 'upload', selector: '#file', files: ['C:\\Users\\someone\\.ssh\\id_rsa'] })
    expect(value.ok).toBe(false)
    expect(String(value.code)).toMatch(/^upload-/)
    expect(spies.setFileInputFiles).not.toHaveBeenCalled()
  })

  it('refuses every upload when no root is configured', async () => {
    // The default is to have no allowlist at all until the user names one; a
    // missing setting must fail closed, not open.
    const { driver, spies } = makeDriverStub()
    const tool = toolNamed('browser_act', toolsWith(driver))
    const value = await run(tool, { action: 'upload', selector: '#file', files: ['C:\\Windows\\win.ini'] })
    expect(value).toMatchObject({ ok: false, code: 'upload-not-configured' })
    expect(spies.setFileInputFiles).not.toHaveBeenCalled()
  })

  it('attaches a file inside the roots, resolving it before the browser sees it', async () => {
    // The driver is handed the resolved path, not the model's spelling of it, so
    // a link or a `..` segment cannot resolve differently after the check.
    uploadRoot = await mkdtemp(join(tmpdir(), 'dsh-sidebrowser-upload-'))
    const file = join(uploadRoot, 'note.txt')
    await writeFile(file, 'hello')
    const { driver, spies } = makeDriverStub()
    const tool = toolNamed('browser_act', toolsWith(driver, { uploadRoots: uploadRoot }))
    const value = await run(tool, { action: 'upload', selector: '#file', files: [file] })
    expect(value).toMatchObject({ ok: true, action: 'upload', count: 1 })
    expect(spies.setFileInputFiles).toHaveBeenCalledWith('#file', [await realpath(file)], 'tab-1')
  })
})
