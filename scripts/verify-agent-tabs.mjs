/**
 * Acceptance gate: tab naming and ownership, driven through the agent tools.
 *
 * ## What this proves that a jsdom test cannot
 *
 * tests/agent-tab-ownership.test.ts drives the same six tools against a fake
 * driver, so it can only prove that the tool layer asks the right question. This
 * file mounts the shipped tools (buildSidebrowserTools) on the shipped
 * BrowserDriver in front of a real headless Chrome, so the questions are answered
 * by a real tab model: a tab another conversation actually opened, in a browser
 * that actually holds it, and a rename, a share or a close that either happened
 * or did not. A fake driver answers "closed" whether or not a target was
 * destroyed; only the real one can be asked afterwards whether the tab is gone.
 *
 * ## What it asserts
 *
 * Naming: an explicit name is stored and reported, a derived name is the host
 * plus the tail of the path, spaces and punctuation collapse to one hyphen, a
 * name longer than the cap is cut rather than refused, a second tab asking for a
 * taken name gets a suffix, and a tab is addressable by its name
 * case-insensitively.
 *
 * Ownership: another conversation's private tab is absent from the listing (not
 * merely refused), reading / acting / renaming / sharing / selecting / closing /
 * navigating it are each refused with the code and the wording that tells the
 * model what to do instead, and a refusal leaves the tab exactly as it was.
 * Sharing opens read and act and nothing destructive. A tab opened through the
 * panel route carries no owner, is readable by any conversation, is not closeable
 * by one, and is claimed by the rename that names it.
 *
 * The cap: it is exercised with tabCap 2 so the eviction is one tab, and the
 * assertions cover the two halves that matter - the oldest tab OF THE CALLER is
 * closed, and older tabs belonging to another conversation and to the user are
 * not, which is what a filter that forgot whose tabs it was reading would break.
 *
 * close-mine: an unattributable call is refused instead of closing everything,
 * the bulk close reaches only the caller's own tabs, and the keep-one form leaves
 * exactly the tab it was told to keep.
 *
 * ## What is production code here
 *
 * Everything except the pages and the adjudication: buildSidebrowserTools, the
 * shipped BrowserDriver, the shipped ScreenshotStream, and the shipped
 * makeSidebrowserRoutes mounted on this file's own loopback port. The tool calls
 * are made exactly as the Host makes them, with an exec whose agent.sessionId is
 * the conversation - which is the whole basis of the ownership rule.
 *
 * ## Hard rules this file obeys
 *
 * - Headless, always. headless: true is passed unconditionally and is not read
 *   from the environment, so no run of this gate can put a window on screen.
 * - Its own temporary profile, deleted on the way out, with the removal retried.
 * - No dependency on the running GUI. The only port this file knows is the one it
 *   just bound itself, and it fails the run if that port is ever the Host's.
 * - One line per assertion, and the run stops at the first failure with a
 *   non-zero exit code.
 *
 * ## Running it
 *
 *   node --experimental-transform-types scripts/verify-agent-tabs.mjs
 *
 * Optional environment:
 *   SIDEBROWSER_CHROME   path to a Chrome/Chromium/Edge executable
 *
 * @module scripts/verify-agent-tabs
 */
import { createServer } from 'node:http'
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BrowserDriver } from '../src/browser/driver.ts'
import { ScreenshotStream } from '../src/browser/screenshot-stream.ts'
import { buildSidebrowserTools, SIDEBROWSER_TOOL_NAMES } from '../src/host/agent-tools.ts'
import { makeSidebrowserRoutes, SIDEBROWSER_API_PREFIX } from '../src/host/routes.ts'

/** Chrome to drive; the machine default, overridable for another install. */
const EXECUTABLE = process.env.SIDEBROWSER_CHROME
  ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe'

/** The port the GUI's own Host holds. This file must never build a URL for it. */
const RUNNING_HOST_PORT = 19387

/** Prefix of the throwaway profile, so a leaked one is recognizable. */
const PROFILE_PREFIX = 'dsh-sidebrowser-agent-tabs-'

/** Conversation ids the tool calls are attributed to. */
const SESSION_A = 'session-a'
const SESSION_B = 'session-b'
const SESSION_C = 'session-c'

let checks = 0
let failures = 0

/** Thrown by check() so the run stops at the first failing assertion. */
class GateFailure extends Error {}

/** Record one assertion and print one line for it. */
function record(label, ok, detail) {
  checks += 1
  if (!ok) failures += 1
  const tail = detail === undefined || detail === '' ? '' : ' -> ' + String(detail).slice(0, 200)
  console.log((ok ? 'PASS  ' : 'FAIL  ') + label + tail)
}

/** Record an assertion and stop the run when it fails. */
function check(label, ok, detail) {
  record(label, ok, detail)
  if (!ok) throw new GateFailure(label)
}

/** Report a whole group. */
function section(title) {
  console.log('')
  console.log('=== ' + title + ' ===')
}

/** Wait. */
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/**
 * Poll a predicate until it yields something, then give up.
 *
 * It never decides a pass or a fail on its own: the caller asserts on what it
 * returned, so a timeout reads as the check it belongs to.
 */
async function waitFor(read, timeoutMs, intervalMs = 100) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await read()
    if (value) return value
    if (Date.now() >= deadline) return undefined
    await sleep(intervalMs)
  }
}

/** One page the gate serves; the title is what browser_open reports. */
function html(title, marker) {
  return '<!doctype html><html><head><meta charset="utf-8"><title>' + title + '</title></head>'
    + '<body><h1>' + title + '</h1><p id="marker">' + marker + '</p>'
    + '<p>this page exists so a tab has a real document to load</p></body></html>'
}

/** The pages this run serves, by path. */
const PAGES = {
  '/one': html('one', 'one marker'),
  '/two': html('two', 'two marker'),
  '/three': html('three', 'three marker'),
  '/home': html('home', 'home marker'),
}

// --- the harness: its own Chrome, its own tabs model, its own port -----------

const profile = mkdtempSync(join(tmpdir(), PROFILE_PREFIX))

const driver = new BrowserDriver({
  executablePath: EXECUTABLE,
  // Unconditional, and deliberately not read from the environment: this gate must
  // never be the run that puts a window on somebody's screen.
  headless: true,
  userDataDir: profile,
})

/** The stream the routes are built around; never started, /frame is not exercised. */
const stream = new ScreenshotStream(driver, { intervalMs: 1000, onError: () => {} })

const routes = makeSidebrowserRoutes(driver, stream)

const server = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1')
  const route = routes.find(entry => entry.path === url.pathname)
  if (route !== undefined) {
    void route.handler(req, res)
    return
  }
  const body = PAGES[url.pathname]
  if (body === undefined) {
    res.statusCode = 404
    res.setHeader('content-type', 'text/plain; charset=utf-8')
    res.end('not found')
    return
  }
  res.statusCode = 200
  res.setHeader('content-type', 'text/html; charset=utf-8')
  res.end(body)
})

/** Delete the throwaway profile, retrying while Chrome lets go of its files. */
function removeProfile(dir) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
    } catch {
      // retried below
    }
    if (!existsSync(dir)) return
  }
}

/** Build one tool set from the shipped factory, addressed by name. */
function toolset(options) {
  const list = buildSidebrowserTools(driver, options)
  return { list, map: new Map(list.map(tool => [tool.name, tool])) }
}

/** The fabricated exec the tools read their actor from. */
function exec(sessionId) {
  return sessionId === undefined ? { agent: undefined } : { agent: { sessionId } }
}

const AS_A = exec(SESSION_A)
const AS_B = exec(SESSION_B)
const AS_C = exec(SESSION_C)
const AS_NOBODY = exec(undefined)

/**
 * Run one tool the way the Host runs it.
 * @param set - the tool set.
 * @param name - the tool name.
 * @param args - the arguments.
 * @param context - the exec carrying the conversation.
 * @returns the tool's result object.
 */
async function invoke(set, name, args, context) {
  const tool = set.map.get(name)
  if (tool === undefined) throw new Error('no tool named ' + name)
  return await tool.execute(args, context)
}

/** Look a tab up without throwing when it is gone. */
async function tabById(id) {
  return await driver.findTab(id).catch(() => undefined)
}

let origin = ''

/** Call one production route the way the panel calls it. */
async function call(method, path, body) {
  const headers = { origin, 'sec-fetch-site': 'same-origin' }
  const init = { method, headers }
  if (body !== undefined) {
    headers['content-type'] = 'application/json'
    init.body = JSON.stringify(body)
  }
  const response = await fetch(origin + SIDEBROWSER_API_PREFIX + path, init)
  const payload = await response.json().catch(() => undefined)
  return { status: response.status, body: payload }
}

/** Short one-line view of a result, for a failure detail. */
function show(value) {
  const text = JSON.stringify(value)
  return text === undefined ? String(value) : text
}

async function main() {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  origin = 'http://127.0.0.1:' + port

  console.log('chrome:  ' + EXECUTABLE)
  console.log('profile: ' + profile)
  console.log('host:    ' + origin + ' (the GUI Host holds ' + RUNNING_HOST_PORT + ', never contacted)')
  console.log('mode:    headless, always')
  if (process.env.SIDEBROWSER_HEADLESS !== undefined) {
    console.log('note:    SIDEBROWSER_HEADLESS is set in the environment and is ignored; this gate is headless')
  }

  const wide = toolset({ tabCap: 50 })
  const narrow = toolset({ tabCap: 2 })

  section('the tools under test')
  check('the gate bound its own loopback port, not the running Host port', port !== RUNNING_HOST_PORT && port > 0, port)
  check(
    'buildSidebrowserTools returns the six shipped tools, in their shipped order',
    wide.list.length === SIDEBROWSER_TOOL_NAMES.length
      && wide.list.map(tool => tool.name).join(',') === SIDEBROWSER_TOOL_NAMES.join(','),
    wide.list.map(tool => tool.name).join(','),
  )
  const windowStatus = await invoke(wide, 'browser_window', { action: 'status' }, AS_A)
  check('browser_window status does not launch a cold browser', windowStatus.ok === true && windowStatus.visible === false && windowStatus.running === false && windowStatus.owned === false, show(windowStatus))
  const startTabs = await driver.listTabs()
  check('a fresh profile starts with no tracked tab', startTabs.length === 0, String(startTabs.length))

  section('naming: what a tab is called and how you reach it')
  const alpha = await invoke(wide, 'browser_open', { url: origin + '/one', name: 'alpha' }, AS_A)
  check('browser_open with a name opens a tab and reports the name it stored', alpha.ok === true && alpha.name === 'alpha', show(alpha))
  check('...the tab id stays the machine handle the rest of the API indexes by', typeof alpha.tabId === 'string' && alpha.tabId.startsWith('tab-') && Number.isFinite(Number(alpha.tabId.slice(4))), alpha.tabId)
  check('...the caller is told it owns the tab', alpha.owner === 'you', String(alpha.owner))
  check('...and the title came from the page, not from an empty record', alpha.title === 'one', String(alpha.title))
  const alphaId = alpha.tabId
  const activeWindow = await invoke(wide, 'browser_window', { action: 'status' }, AS_A)
  check('an open tab has a running, owned, headless browser', activeWindow.ok === true && activeWindow.running === true && activeWindow.owned === true && activeWindow.visible === false, show(activeWindow))

  const derived = await invoke(wide, 'browser_open', { url: origin + '/two' }, AS_A)
  check('browser_open without a name derives one from the site and the path', derived.ok === true && derived.name === '127-0-0-1-two', derived.ok === true ? derived.name : show(derived))

  const messy = await invoke(wide, 'browser_open', { url: origin + '/three', name: '  My   Tab!!  ' }, AS_A)
  check('a name with spaces and punctuation collapses to one hyphen-joined handle', messy.ok === true && messy.name === 'My-Tab', messy.ok === true ? messy.name : show(messy))

  const longName = 'n'.repeat(40)
  const capped = await invoke(wide, 'browser_open', { url: origin + '/home', name: longName }, AS_A)
  check(
    'a name past the 24-character cap is cut to the cap rather than refused',
    capped.ok === true && capped.name === 'n'.repeat(24) && capped.name.length === 24,
    capped.ok === true ? capped.name + ' (' + capped.name.length + ')' : show(capped),
  )

  const twin = await invoke(wide, 'browser_open', { url: origin + '/one', name: 'alpha' }, AS_A)
  check('a second tab asking for a taken name gets a suffix instead of a collision', twin.ok === true && twin.name === 'alpha-2', twin.ok === true ? twin.name : show(twin))

  const byName = await invoke(wide, 'browser_read', { tabId: 'my-tab' }, AS_A)
  check('a tab is addressable by its name, case-insensitively', byName.ok === true && byName.text.includes('three marker'), byName.ok === true ? byName.title : show(byName))

  const named = await invoke(wide, 'browser_tabs', { action: 'list' }, AS_A)
  const nameList = named.tabs.map(tab => String(tab.name).toLowerCase())
  check('every live tab carries a distinct name', new Set(nameList).size === nameList.length, nameList.join(','))

  section('ownership: another conversation private tab')
  const beta = await invoke(wide, 'browser_open', { url: origin + '/two', name: 'beta' }, AS_B)
  check('a second conversation opens, and owns, its own tab', beta.ok === true && beta.owner === 'you' && beta.name === 'beta', show(beta))
  const betaId = beta.tabId

  const userOpen = await call('POST', '/tabs/open', { url: origin + '/one', name: 'theirs' })
  check('the panel route opens a tab with no owner, so it stays the user', userOpen.body !== undefined && userOpen.body.ok === true && userOpen.body.tab.owner === undefined, show(userOpen.body))
  const theirsId = userOpen.body.tab.id

  const aList = await invoke(wide, 'browser_tabs', {}, AS_A)
  check('listing as A hides the other conversation private tab entirely', aList.ok === true && aList.tabs.every(tab => tab.id !== betaId), show(aList.tabs.map(tab => tab.name)))
  check('...and says how many tabs it hid', aList.hidden === 1, String(aList.hidden))
  check(
    '...while the user own tab is listed and labelled "user"',
    aList.tabs.some(tab => tab.id === theirsId && tab.owner === 'user' && tab.mine === false),
    show(aList.tabs.filter(tab => tab.id === theirsId)),
  )
  check(
    '...and A own tabs are all labelled "you"',
    aList.tabs.filter(tab => tab.owner === 'you').every(tab => tab.mine === true)
      && aList.tabs.filter(tab => tab.owner === 'you').length === 5,
    show(aList.tabs.filter(tab => tab.owner === 'you').length),
  )

  const readBeta = await invoke(wide, 'browser_read', { tabId: betaId }, AS_A)
  check('reading another conversation private tab is refused', readBeta.ok === false && readBeta.code === 'tab-not-yours', String(readBeta.code))
  check(
    '...the refusal names sharing as the way in, not as an error to retry',
    typeof readBeta.message === 'string' && readBeta.message.includes('not shared') && readBeta.message.includes('browser_tabs'),
    readBeta.message,
  )

  const actBeta = await invoke(wide, 'browser_act', { action: 'click', selector: 'h1', tabId: betaId }, AS_A)
  check('acting in it is refused for the same reason', actBeta.ok === false && actBeta.code === 'tab-not-yours', String(actBeta.code))

  const closeBeta = await invoke(wide, 'browser_tabs', { action: 'close', tabId: betaId }, AS_A)
  check('closing it is refused', closeBeta.ok === false && closeBeta.code === 'tab-not-yours', String(closeBeta.code))
  check(
    '...and the refusal tells the caller to open its own tab instead of taking theirs',
    typeof closeBeta.message === 'string' && closeBeta.message.includes('only allowed on a tab you opened'),
    closeBeta.message,
  )

  const renameBeta = await invoke(wide, 'browser_tabs', { action: 'rename', tabId: betaId, name: 'hijacked' }, AS_A)
  check('renaming it is refused', renameBeta.ok === false && renameBeta.code === 'tab-not-yours', String(renameBeta.code))

  const shareBeta = await invoke(wide, 'browser_tabs', { action: 'share', tabId: betaId, shared: true }, AS_A)
  check(
    'publishing it is refused: only the conversation that opened a tab can share it',
    shareBeta.ok === false && shareBeta.code === 'tab-not-yours' && String(shareBeta.message).includes('only the conversation that opened a tab can change its sharing'),
    String(shareBeta.message),
  )

  const selectBeta = await invoke(wide, 'browser_tabs', { action: 'select', tabId: betaId }, AS_A)
  check('putting it on the user screen is refused too', selectBeta.ok === false && selectBeta.code === 'tab-not-yours', String(selectBeta.code))

  const navBeta = await invoke(wide, 'browser_act', { action: 'navigate', url: origin + '/three', tabId: betaId }, AS_A)
  check('navigating it away is refused', navBeta.ok === false && navBeta.code === 'tab-not-yours', String(navBeta.code))

  const betaAfter = await tabById(betaId)
  check('none of those refusals touched the tab: its name and url are unchanged', betaAfter !== undefined && betaAfter.name === 'beta' && betaAfter.url === origin + '/two', betaAfter === undefined ? 'the tab is gone' : betaAfter.name + ' ' + betaAfter.url)

  section('sharing: a read-and-act door, not a key')
  const shared = await invoke(wide, 'browser_tabs', { action: 'share', tabId: betaId, shared: true }, AS_B)
  check('the owner can publish its own tab', shared.ok === true && shared.action === 'share', show(shared))
  const aListShared = await invoke(wide, 'browser_tabs', {}, AS_A)
  const seen = aListShared.tabs.find(tab => tab.id === betaId)
  check('another conversation now sees it, labelled "other" and flagged shared', seen !== undefined && seen.owner === 'other' && seen.shared === true && seen.mine === false, show(seen))
  const readShared = await invoke(wide, 'browser_read', { tabId: betaId }, AS_A)
  check('...and may read it', readShared.ok === true && readShared.text.includes('two marker'), readShared.ok === true ? readShared.title : show(readShared))
  const actShared = await invoke(wide, 'browser_act', { action: 'click', selector: 'h1', tabId: betaId }, AS_A)
  check('...and may act in it', actShared.ok === true && actShared.action === 'click', show(actShared).slice(0, 160))
  const closeShared = await invoke(wide, 'browser_tabs', { action: 'close', tabId: betaId }, AS_A)
  check('...but sharing does not hand over the close button', closeShared.ok === false && closeShared.code === 'tab-not-yours', String(closeShared.code))
  const renameShared = await invoke(wide, 'browser_tabs', { action: 'rename', tabId: betaId, name: 'mine-now' }, AS_A)
  check('...nor the rename button', renameShared.ok === false && renameShared.code === 'tab-not-yours', String(renameShared.code))
  const unshareByOther = await invoke(wide, 'browser_tabs', { action: 'share', tabId: betaId, shared: false }, AS_A)
  check('...but another conversation cannot withdraw the owner share', unshareByOther.ok === false && unshareByOther.code === 'tab-not-yours', String(unshareByOther.code))
  const unshared = await invoke(wide, 'browser_tabs', { action: 'share', tabId: betaId, shared: false }, AS_B)
  check('the owner can take the tab back', unshared.ok === true, show(unshared).slice(0, 120))
  const readAgain = await invoke(wide, 'browser_read', { tabId: betaId }, AS_A)
  check('...and the door is shut again', readAgain.ok === false && readAgain.code === 'tab-not-yours', String(readAgain.code))

  section('the user own tab')
  const readTheirs = await invoke(wide, 'browser_read', { tabId: theirsId }, AS_A)
  check('a tab the user opened is readable by any conversation', readTheirs.ok === true && readTheirs.text.includes('one marker'), readTheirs.ok === true ? readTheirs.title : show(readTheirs))
  const navigateTheirs = await invoke(wide, 'browser_act', { action: 'navigate', url: origin + '/three', tabId: theirsId }, AS_A)
  check('but no conversation may navigate it away', navigateTheirs.ok === false && navigateTheirs.code === 'tab-not-yours', String(navigateTheirs.code))
  const shareTheirs = await invoke(wide, 'browser_tabs', { action: 'share', tabId: theirsId, shared: true }, AS_A)
  check('...or change its sharing without claiming it', shareTheirs.ok === false && shareTheirs.code === 'tab-not-yours', String(shareTheirs.code))
  const closeTheirs = await invoke(wide, 'browser_tabs', { action: 'close', tabId: theirsId }, AS_A)
  check('but no conversation may close it', closeTheirs.ok === false && closeTheirs.code === 'tab-not-yours', String(closeTheirs.code))
  check(
    '...and the refusal says it is the user to close, not yours',
    typeof closeTheirs.message === 'string' && closeTheirs.message.includes('opened by the user'),
    closeTheirs.message,
  )
  const adopted = await invoke(wide, 'browser_tabs', { action: 'rename', tabId: theirsId, name: 'adopted' }, AS_A)
  check(
    'renaming a user tab claims it in the same call, and says so',
    adopted.ok === true && adopted.tab.name === 'adopted' && adopted.tab.owner === 'you' && adopted.tab.mine === true,
    show(adopted.tab),
  )
  const adoptedOnDriver = await tabById(theirsId)
  check('...the driver records the new owner, so the next call is not a rename-again', adoptedOnDriver !== undefined && adoptedOnDriver.owner === SESSION_A, adoptedOnDriver === undefined ? 'the tab is gone' : String(adoptedOnDriver.owner))
  const closeAdopted = await invoke(wide, 'browser_tabs', { action: 'close', tabId: theirsId }, AS_A)
  check('...and after the claim it is A to close', closeAdopted.ok === true && (await tabById(theirsId)) === undefined, show(closeAdopted).slice(0, 120))

  section('the tab cap: the oldest of MY tabs, and nobody else')
  const keepOpen = await call('POST', '/tabs/open', { url: origin + '/home', name: 'kept-by-user' })
  check('a user tab is opened immediately before the cap is exercised', keepOpen.body !== undefined && keepOpen.body.ok === true && keepOpen.body.tab.owner === undefined, show(keepOpen.body).slice(0, 160))
  const keepId = keepOpen.body.tab.id

  const c1 = await invoke(narrow, 'browser_open', { url: origin + '/one', name: 'c-one' }, AS_C)
  check('the first tab inside a cap of 2 is kept, and no eviction is reported', c1.ok === true && c1.closedOldest === undefined, show(c1).slice(0, 200))
  const c2 = await invoke(narrow, 'browser_open', { url: origin + '/two', name: 'c-two' }, AS_C)
  check('the second is kept too', c2.ok === true && c2.closedOldest === undefined, show(c2).slice(0, 200))
  const c3 = await invoke(narrow, 'browser_open', { url: origin + '/three', name: 'c-three' }, AS_C)
  check(
    'the third trips the cap and names the tab it closed, oldest first',
    c3.ok === true && Array.isArray(c3.closedOldest) && c3.closedOldest.length === 1 && c3.closedOldest[0] === c1.tabId,
    show(c3.closedOldest),
  )
  check('...that tab is really gone from the browser, not just from the list', (await tabById(c1.tabId)) === undefined, String(c1.tabId))
  check('...and the two newer tabs of the caller are still there', (await tabById(c2.tabId)) !== undefined && (await tabById(c3.tabId)) !== undefined, String(c2.tabId) + ' ' + String(c3.tabId))
  check(
    'an older tab belonging to another conversation survived the eviction',
    (await tabById(alphaId)) !== undefined && (await tabById(betaId)) !== undefined,
    'alpha ' + String(alphaId) + ', beta ' + String(betaId),
  )
  check('...as did older tabs the user opened', (await tabById(keepId)) !== undefined, String(keepId))
  const cList = await invoke(narrow, 'browser_tabs', {}, AS_C)
  check(
    'the cap counts only the caller own tabs',
    cList.ok === true && cList.tabs.filter(tab => tab.owner === 'you').length === 2,
    show(cList.tabs.map(tab => tab.owner + ':' + tab.name)),
  )

  section('close-mine: a bulk close that reaches only me')
  const nobody = await invoke(wide, 'browser_tabs', { action: 'close-mine' }, AS_NOBODY)
  check('an unattributable call is refused instead of closing every tab', nobody.ok === false && nobody.code === 'no-actor', String(nobody.code))
  check(
    '...and nothing was closed by that refusal',
    (await driver.listTabs()).length > 0,
    String((await driver.listTabs()).length),
  )
  const aBefore = (await driver.listTabs()).filter(tab => tab.owner === SESSION_A).map(tab => tab.id)
  const bBefore = (await driver.listTabs()).filter(tab => tab.owner === SESSION_B).map(tab => tab.id)
  const userBefore = (await driver.listTabs()).filter(tab => tab.owner === undefined).map(tab => tab.id)
  const bClosed = await invoke(wide, 'browser_tabs', { action: 'close-mine' }, AS_B)
  check(
    'B closes exactly the tabs B opened',
    bClosed.ok === true && bClosed.action === 'close-mine' && bClosed.closed.length === bBefore.length
      && bBefore.every(id => bClosed.closed.some(tab => tab.id === id)),
    show(bClosed.closed.map(tab => tab.name)),
  )
  check('...A tabs are untouched', aBefore.every(id => true) && (await Promise.all(aBefore.map(tabById))).every(tab => tab !== undefined), String(aBefore.length))
  check('...and the user tabs are untouched', (await Promise.all(userBefore.map(tabById))).every(tab => tab !== undefined), String(userBefore.length))

  const keepOne = await invoke(wide, 'browser_open', { url: origin + '/one', name: 'a-keep-one' }, AS_A)
  const keepTwo = await invoke(wide, 'browser_open', { url: origin + '/two', name: 'a-keep-two' }, AS_A)
  check('two more tabs are opened by A', keepOne.ok === true && keepTwo.ok === true, keepOne.name + ' ' + keepTwo.name)
  const aKeepBefore = (await driver.listTabs()).filter(tab => tab.owner === SESSION_A).map(tab => tab.id)
  const expectedClosed = aKeepBefore.filter(id => id !== keepTwo.tabId)
  const kept = await invoke(wide, 'browser_tabs', { action: 'close-mine', tabId: keepTwo.tabId }, AS_A)
  check(
    'close-mine with a tabId closes every other tab of mine and keeps that one',
    kept.ok === true && (await tabById(keepTwo.tabId)) !== undefined
      && expectedClosed.length === kept.closed.length
      && expectedClosed.every(id => kept.closed.some(tab => tab.id === id)),
    show(kept.closed.map(tab => tab.name)),
  )
  check(
    '...and reports each closed tab rather than a bare count',
    kept.closed.every(tab => typeof tab.id === 'string' && typeof tab.name === 'string' && tab.owner === 'you'),
    show(kept.closed.map(tab => tab.name)),
  )

  section('the panel route and the error the model gets for a bad handle')
  const routeTabs = await call('GET', '/tabs')
  check(
    'GET /tabs answers the same tab model the tools just changed',
    routeTabs.body !== undefined && routeTabs.body.ok === true
      && routeTabs.body.tabs.some(tab => tab.id === keepTwo.tabId && tab.owner === SESSION_A),
    show(routeTabs.body).slice(0, 200),
  )
  const missing = await invoke(wide, 'browser_read', { tabId: 'no-such-name' }, AS_A)
  check(
    'a name that no tab carries is reported as a missing tab, quoting the name',
    missing.ok === false && missing.code === 'tab-not-found' && String(missing.message).includes('no-such-name'),
    String(missing.code) + ' ' + String(missing.message),
  )
  const emptyUrl = await invoke(wide, 'browser_open', { url: '' }, AS_A)
  check('browser_open with an empty url is refused instead of opening a stray tab', emptyUrl.ok === false && emptyUrl.code === 'bad-url', String(emptyUrl.code))
}

try {
  await main()
} catch (error) {
  if (error instanceof GateFailure) {
    console.log('')
    console.log('stopped at the first failing assertion: ' + error.message)
  } else {
    checks += 1
    failures += 1
    console.log('')
    console.log('FAIL  the run threw: ' + (error instanceof Error ? error.stack : String(error)))
  }
} finally {
  for (const tab of await driver.listTabs().catch(() => [])) {
    await driver.closeTab(tab.id).catch(() => {})
  }
  stream.stop()
  await driver.dispose().catch(() => {})
  await new Promise(resolve => server.close(() => resolve(undefined)))
  removeProfile(profile)
  record('the temporary profile is gone', !existsSync(profile), profile)
  console.log('')
  console.log(checks - failures + '/' + checks + ' checks passed')
  process.exit(failures === 0 ? 0 : 1)
}
