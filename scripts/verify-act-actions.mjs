/**
 * The act verbs, driven through the real tool layer against a real Chrome.
 *
 * WHAT A FAKE DRIVER CANNOT PROVE
 * Every assertion here is about something that exists only once a real browser has
 * interpreted a real input event. A stub driver that records its own calls proves
 * that browser_act passed the word 'doubleClick' to something. It cannot prove that
 * the page saw ONE click whose detail is 2 instead of two clicks; that a context menu
 * opened carrying button 2; that a drag held the left button across exactly the
 * requested number of intermediate moves and released on the other element; that
 * document.activeElement moved without a click; that scrollY actually changed; that
 * back() returned to the previous document; or that a reload discarded the page
 * state. Each of those is how a shipped regression would look from the user's side,
 * and each of them passes silently through a mock.
 *
 * WHAT IS ASSERTED
 *   1. pointer verbs leave distinct page-visible effects: hover (mouseover, no click,
 *      no focus), click (button 0, buttons mask 1 then 0, detail 1), doubleClick
 *      (one click with detail 2 plus one dblclick), rightClick (contextmenu with
 *      button 2), middle button (button 1, mask 4, no click, no menu).
 *   2. drag: selector to selector and point to point both press on the source with
 *      the left button held and release on the destination, and the number of
 *      button-held mousemoves equals the requested step count.
 *   3. focus moves activeElement without clicking; clear empties a prefilled field
 *      through an input event the page script observes; type enters text, reports
 *      the character count, and submits with Enter only when asked.
 *   4. history: navigate loads the other layout, back and forward return to the
 *      previous and next document, and reload discards the page state (the delayed
 *      markers and the event log are gone, so the document really reloaded rather
 *      than being left in place).
 *   5. scroll moves scrollY on a document that can move and leaves a pinned
 *      document at 0; scrollIntoView brings an element inside the viewport.
 *   6. wait polls: text that appears 400ms later and an element created 700ms later
 *      are both observed, a wait that times out answers ok with waited:false, and a
 *      wait with no argument answers immediately.
 *   7. the permission matrix: a private tab of another conversation refuses all
 *      nineteen act verbs with tab-not-yours and its page is byte-identical
 *      afterwards, and argument validation runs before the ownership check.
 *   8. a shared tab accepts interaction verbs from another conversation but still
 *      refuses navigate, back, forward and reload.
 *
 * WHAT THIS GATE DOES NOT RE-PROVE
 * select, setChecked, upload (inside the upload root and refused outside it), key
 * with modifiers, hover by point, element-level screenshot and the whole tab
 * lifecycle (open, read, rename, share, close, ownership of reads) are covered by
 * scripts/verify-agent-tabs.mjs and by the tool smoke run during development. The
 * budget here goes to the paths nothing had exercised, listed above.
 *
 * PRODUCTION CODE UNDER TEST
 *   src/host/agent-tools.ts   the browser_act dispatch, guard(), modifierMask(), historyAction()
 *   src/browser/driver.ts     the CDP input, history, scroll and wait implementations
 *   src/host/tab-policy.ts    the ownership rules the matrix and the shared-tab block assert
 *
 * HARD RULES
 *   - headless always; a visible window would take the user's focus
 *   - own temporary Chrome profile and own temporary upload root, both removed at the
 *     end (removal is retried: Chrome can still hold a handle for a moment)
 *   - own loopback HTTP server on an ephemeral port; never the running Host's 19387
 *   - one line per assertion, and the run stops at the first failure
 *   - exit code 1 if anything failed, so this can be a gate
 *
 * ASSERTIONS STATED AS BOUNDS (the claim is not weakened; the exact value is
 * scheduled by the browser rather than by our code, so a bound is the honest form)
 *   - clear's change count is >= 1 rather than === 1: change is emitted on blur.
 *     Its input count is === 1, which is the event the page script can observe.
 *   - a drag with steps:0 is asserted to emit at least one move, not exactly one:
 *     the claim is that zero steps does not mean a teleport with no move at all.
 *   - wait elapsed times are lower bounds (>= 250ms, >= 100ms, >= 400ms). A wait
 *     that returned without polling would report 0-5ms, so the bound is exactly what
 *     separates polling from not polling. Measured: 520ms, 264ms, 792ms.
 *
 * RUN
 *   node --experimental-transform-types scripts/verify-act-actions.mjs
 *   SIDEBROWSER_CHROME overrides the executable path.
 *
 * @module scripts/verify-act-actions
 */

import { createServer } from 'node:http'
import { readFileSync, mkdtempSync, rmSync, existsSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BrowserDriver } from '../src/browser/driver.ts'
import { buildSidebrowserTools } from '../src/host/agent-tools.ts'

const EXECUTABLE = process.env.SIDEBROWSER_CHROME ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe'
const RUNNING_HOST_PORT = 19387
const PROFILE_PREFIX = 'dsh-verify-act-'
const SESSION_A = 'gate-act-a'
const SESSION_B = 'gate-act-b'
const FIXTURE = readFileSync(new URL('./fixtures/act-actions.html', import.meta.url), 'utf8')

// The two message variants src/host/tab-policy.ts produces. They are different on
// purpose: navigation is refused even on a shared tab, interaction is not.
const NAVIGATE_ONLY = 'navigate is only allowed on a tab you opened'
const PRIVATE_ONLY = 'is not shared'

let checks = 0
let failures = 0

class GateFailure extends Error {}

function record(label, ok, detail) {
  checks += 1
  if (!ok) failures += 1
  const suffix = detail === undefined ? '' : ' -> ' + String(detail).slice(0, 220)
  console.log((ok ? 'PASS  ' : 'FAIL  ') + label + suffix)
}

function check(label, ok, detail) {
  record(label, ok, detail)
  if (!ok) throw new GateFailure(label)
}

function fail(label, detail) {
  record(label, false, detail)
  throw new GateFailure(label)
}

function section(title) {
  console.log('')
  console.log('=== ' + title + ' ===')
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function show(value) {
  try { return JSON.stringify(value) } catch (error) { return String(value) }
}

function last(list) {
  return Array.isArray(list) && list.length > 0 ? list[list.length - 1] : {}
}

async function waitFor(read, accept, timeoutMs = 6000, intervalMs = 60) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await read()
    if (value !== undefined && accept(value)) return value
    if (Date.now() >= deadline) return value
    await sleep(intervalMs)
  }
}

function removeDir(dir) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
    } catch (error) {
      // Chrome can hold a handle on its own profile for a moment after dispose().
    }
    if (!existsSync(dir)) return
  }
}

const profile = mkdtempSync(join(tmpdir(), PROFILE_PREFIX))
const uploadDir = mkdtempSync(join(tmpdir(), PROFILE_PREFIX + 'files-'))
const uploadFile = join(uploadDir, 'one.txt')
writeFileSync(uploadFile, 'gate upload\n', 'utf8')

const driver = new BrowserDriver({ executablePath: EXECUTABLE, headless: true, userDataDir: profile })

// Every request gets the same document; the ?tall=1 query is read by the page script.
const server = createServer((request, response) => {
  response.statusCode = 200
  response.setHeader('content-type', 'text/html; charset=utf-8')
  response.end(FIXTURE)
})

const toolset = (() => {
  // uploadRoots is the SETTING as stored: one semicolon/comma separated string, not an
  // array. Passing an array silently parses to no roots, and every upload is then
  // refused with upload-not-configured before the ownership check ever runs.
  const list = buildSidebrowserTools(driver, { tabCap: 50, uploadRoots: uploadDir })
  return { list, map: new Map(list.map(tool => [tool.name, tool])) }
})()

function exec(sessionId) {
  return sessionId === undefined ? { agent: undefined } : { agent: { sessionId } }
}

function invoke(name, args, sessionId) {
  const tool = toolset.map.get(name)
  if (!tool) throw new GateFailure('the toolset does not expose ' + name)
  return tool.execute(args, exec(sessionId))
}

// #report is the fixture's evidence layer: a fixed, near-invisible <pre> holding the
// page's own account of every event it saw. It is the only window this gate has onto
// the page, and it is read through browser_read, so the read path is exercised too.
async function readReport(tabId, sessionId) {
  const result = await invoke('browser_read', { selector: '#report', maxChars: 20000, tabId }, sessionId)
  if (!result || result.ok !== true || typeof result.text !== 'string') return undefined
  try {
    return JSON.parse(result.text)
  } catch (error) {
    return undefined
  }
}

async function reportWhere(tabId, accept, sessionId = SESSION_A, timeoutMs = 6000) {
  return waitFor(() => readReport(tabId, sessionId), accept, timeoutMs)
}

// A read can land while the document is being replaced and come back without a body.
// That is not a failure: wait until the evidence layer answers, then judge it.
async function report(tabId, sessionId = SESSION_A) {
  const value = await reportWhere(tabId, () => true, sessionId)
  if (value === undefined) fail('the #report evidence layer of tab ' + tabId + ' is readable', 'browser_read never returned parsable text')
  return value
}
async function main() {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const origin = 'http://127.0.0.1:' + address.port

  console.log('chrome     ' + EXECUTABLE)
  console.log('profile    ' + profile)
  console.log('upload root ' + uploadDir)
  console.log('host       ' + origin + '  (the running Host is on ' + RUNNING_HOST_PORT + ' and is never touched)')
  console.log('mode       headless, own profile, own loopback server')

  section('the tools under test')
  const names = toolset.list.map(tool => tool.name)
  check('the toolset exposes the six sidebrowser tools', names.length === 6 && ['browser_open', 'browser_read', 'browser_act', 'browser_tabs', 'browser_screenshot', 'browser_window'].every(name => names.includes(name)), show(names))

  // ------------------------------------------------------------------ setup
  section('setup: one tab of my own, pinned layout')
  const opened = await invoke('browser_open', { url: origin + '/act', name: 'act-gate' }, SESSION_A)
  check('browser_open opens the fixture and reports a tab id', opened.ok === true && typeof opened.tabId === 'string', show(opened))
  const tab = opened.tabId
  const first = await reportWhere(tab, value => value.ih > 0)
  check('the fixture renders and publishes its evidence layer', first !== undefined && first.ih > 0, first === undefined ? 'no parsable #report' : show({ ih: first.ih, iw: first.iw, sy: first.sy }))
  check('the pinned layout cannot scroll', first.sy === 0 && first.far.w === 0, show({ sy: first.sy, far: first.far }))
  check('nothing has been clicked yet', Object.keys(first.c).length === 0 && first.cl.length === 0 && first.dc.length === 0 && first.cm.length === 0, show({ c: first.c, cl: first.cl }))

  // -------------------------------------------------------- pointer verbs
  section('pointer verbs leave distinct page-visible effects')
  const hovered = await invoke('browser_act', { action: 'hover', selector: '#hover', tabId: tab }, SESSION_A)
  check('hover answers ok and names the action', hovered.ok === true && hovered.action === 'hover', show(hovered))
  let state = await reportWhere(tab, value => value.c['mouseover:hover'] === 1)
  check('hover fires exactly one mouseover on the target', state.c['mouseover:hover'] === 1, show(state.c))
  check('hover does not click', state.c['click:hover'] === undefined, show(state.c))
  check('hover does not move focus', state.a === 'body', show(state.a))

  const clicked = await invoke('browser_act', { action: 'click', selector: '#btn', tabId: tab }, SESSION_A)
  check('click answers ok and names the action', clicked.ok === true && clicked.action === 'click', show(clicked))
  state = await reportWhere(tab, value => value.cl.length > 0)
  check('click delivers one click with detail 1', state.cl.length === 1 && state.cl[0].on === 'btn' && state.cl[0].detail === 1, show(state.cl))
  check('click presses button 0 with the left-button mask set', last(state.d).on === 'btn' && last(state.d).button === 0 && last(state.d).bs === 1, show(state.d))
  check('click releases button 0 with the mask cleared', last(state.u).on === 'btn' && last(state.u).button === 0 && last(state.u).bs === 0, show(state.u))

  const doubled = await invoke('browser_act', { action: 'doubleClick', selector: '#dbl', tabId: tab }, SESSION_A)
  check('doubleClick answers ok and names the action', doubled.ok === true && doubled.action === 'doubleClick', show(doubled))
  state = await reportWhere(tab, value => value.dc.length > 0)
  check('doubleClick fires a dblclick on the target', state.dc.length === 1 && state.dc[0].on === 'dbl', show(state.dc))
  check('doubleClick reports click detail 2, not two clicks', state.dc[0].detail === 2 && state.cl.filter(entry => entry.on === 'dbl').length === 1, show({ dc: state.dc, cl: state.cl }))
  check('doubleClick counts one click and one dblclick on the page', state.c['click:dbl'] === 1 && state.c['dblclick:dbl'] === 1, show(state.c))

  const right = await invoke('browser_act', { action: 'rightClick', selector: '#ctx', tabId: tab }, SESSION_A)
  check('rightClick answers ok and names the action', right.ok === true && right.action === 'rightClick', show(right))
  state = await reportWhere(tab, value => value.cm.length > 0)
  check('rightClick opens a context menu carrying button 2', state.cm.length === 1 && state.cm[0].on === 'ctx' && state.cm[0].button === 2, show(state.cm))
  check('rightClick presses and releases button 2', last(state.d).button === 2 && last(state.u).button === 2, show({ d: last(state.d), u: last(state.u) }))

  const menuCount = state.c['contextmenu:ctx']
  const ctxClicks = state.c['click:ctx'] === undefined ? 0 : state.c['click:ctx']
  const middle = await invoke('browser_act', { action: 'click', selector: '#ctx', button: 'middle', tabId: tab }, SESSION_A)
  check('the middle button answers ok', middle.ok === true, show(middle))
  state = await reportWhere(tab, value => last(value.d).button === 1)
  check('the middle button presses button 1 with the middle-button mask', last(state.d).on === 'ctx' && last(state.d).button === 1 && last(state.d).bs === 4, show(state.d))
  check('the middle button releases with the mask cleared', last(state.u).button === 1 && last(state.u).bs === 0, show(state.u))
  check('the middle button does not click', (state.c['click:ctx'] === undefined ? 0 : state.c['click:ctx']) === ctxClicks, show(state.c))
  check('the middle button does not open a context menu', state.c['contextmenu:ctx'] === menuCount, show(state.c))

  // ------------------------------------------------------------------ drag
  section('drag presses on the source, moves while held, releases on the destination')
  let dragBase = (await report(tab)).dm
  const dragSelector = await invoke('browser_act', { action: 'drag', selector: '#src', toSelector: '#dst', steps: 8, tabId: tab }, SESSION_A)
  check('drag selector to selector answers ok', dragSelector.ok === true && dragSelector.action === 'drag', show(dragSelector))
  state = await reportWhere(tab, value => value.dm - dragBase === 8)
  check('drag selector to selector moves the pointer 8 times with the left button held', state.dm - dragBase === 8, show({ before: dragBase, after: state.dm }))
  check('drag selector to selector presses on the source element', last(state.d).on === 'src' && last(state.d).button === 0 && last(state.d).bs === 1, show(state.d))
  check('drag selector to selector releases on the destination element', last(state.u).on === 'dst' && last(state.u).button === 0 && last(state.u).bs === 0, show(state.u))

  const geometry = await report(tab)
  const centre = box => ({ x: Math.round(box.x + box.w / 2), y: Math.round(box.y + box.h / 2) })
  const from = centre(geometry.b.src)
  const to = centre(geometry.b.dst)
  dragBase = geometry.dm
  const dragPoint = await invoke('browser_act', { action: 'drag', x: from.x, y: from.y, toX: to.x, toY: to.y, steps: 4, tabId: tab }, SESSION_A)
  check('drag point to point answers ok', dragPoint.ok === true, show(dragPoint))
  state = await reportWhere(tab, value => value.dm - dragBase === 4)
  check('drag point to point moves the pointer 4 times with the left button held', state.dm - dragBase === 4, show({ before: dragBase, after: state.dm }))
  check('drag point to point lands on the same two elements as the selector form', last(state.d).on === 'src' && last(state.u).on === 'dst', show({ d: last(state.d), u: last(state.u) }))

  dragBase = state.dm
  const dragZero = await invoke('browser_act', { action: 'drag', selector: '#src', toSelector: '#dst', steps: 0, tabId: tab }, SESSION_A)
  state = await reportWhere(tab, value => value.dm > dragBase)
  check('drag with steps 0 still emits at least one held-button move', dragZero.ok === true && state.dm - dragBase >= 1, show({ before: dragBase, after: state.dm }))

  const badDrag = await invoke('browser_act', { action: 'drag', selector: '#src', tabId: tab }, SESSION_A)
  check('drag without a destination is refused with bad-drag', badDrag.ok === false && badDrag.code === 'bad-drag', show(badDrag))

  // ------------------------------------------------- focus, clear, type
  section('focus does not click, clear is page-visible, type enters text')
  const beforeFocus = await report(tab)
  const nameClicks = beforeFocus.c['click:name'] === undefined ? 0 : beforeFocus.c['click:name']
  const focused = await invoke('browser_act', { action: 'focus', selector: '#name', tabId: tab }, SESSION_A)
  check('focus answers ok and names the selector', focused.ok === true && focused.selector === '#name', show(focused))
  state = await reportWhere(tab, value => value.a === 'name')
  check('focus moves document.activeElement to the field', state.a === 'name', show(state.a))
  check('focus does not click the field', (state.c['click:name'] === undefined ? 0 : state.c['click:name']) === nameClicks, show(state.c))

  const cleared = await invoke('browser_act', { action: 'clear', selector: '#prefilled', tabId: tab }, SESSION_A)
  check('clear answers ok and names the selector', cleared.ok === true && cleared.selector === '#prefilled', show(cleared))
  state = await reportWhere(tab, value => value.v.prefilled === '')
  check('clear empties the prefilled field', state.v.prefilled === '', show(state.v.prefilled))
  check('clear is observed by the page as an input event', state.c['input:prefilled'] === 1, show(state.c))
  check('clear produces at least one change event', (state.c['change:prefilled'] ?? 0) >= 1, show(state.c))

  const keysBefore = show((await report(tab)).k)
  const typed = await invoke('browser_act', { action: 'type', selector: '#name', text: 'hello', tabId: tab }, SESSION_A)
  check('type reports the character count and does not submit', typed.typed === 5 && typed.submitted === false, show(typed))
  state = await reportWhere(tab, value => value.v.name === 'hello')
  check('type writes the text into the field', state.v.name === 'hello', show(state.v.name))
  check('type is observed by the page as an input event', state.c['input:name'] === 1, show(state.c))
  check('type without submit presses no key', show(state.k) === keysBefore, show(state.k))

  const submitted = await invoke('browser_act', { action: 'type', selector: '#name', text: 'go', submit: true, tabId: tab }, SESSION_A)
  check('type with submit reports both the count and the submission', submitted.typed === 2 && submitted.submitted === true, show(submitted))
  state = await reportWhere(tab, value => value.v.name === 'hellogo')
  check('type with submit appends to the existing text', state.v.name === 'hellogo', show(state.v.name))
  check('type with submit presses exactly Enter with no modifiers', last(state.k).key === 'Enter' && last(state.k).ctrl === false && last(state.k).shift === false && last(state.k).alt === false && last(state.k).meta === false, show(state.k))

  // --------------------------------------------------------------- history
  section('navigate, back, forward and reload move the real document')
  const navigated = await invoke('browser_act', { action: 'navigate', url: origin + '/act?tall=1', tabId: tab }, SESSION_A)
  check('navigate answers ok and reports the url it loaded', navigated.ok === true && navigated.action === 'navigate' && String(navigated.url).endsWith('/act?tall=1'), show(navigated))
  state = await reportWhere(tab, value => value.far.y > 1000)
  check('navigate loads the tall document (the far target is laid out below the fold)', state.far.y > 1000 && state.far.w === 160, show({ far: state.far, ih: state.ih }))

  const backed = await invoke('browser_act', { action: 'back', tabId: tab }, SESSION_A)
  check('back answers ok and reports the previous url', backed.ok === true && backed.action === 'back' && String(backed.url).endsWith('/act'), show(backed))
  state = await reportWhere(tab, value => value.far.w === 0)
  check('back returns to the pinned document', state.far.w === 0 && state.sy === 0, show({ far: state.far, sy: state.sy }))

  const forwarded = await invoke('browser_act', { action: 'forward', tabId: tab }, SESSION_A)
  check('forward answers ok and names the action', forwarded.ok === true && forwarded.action === 'forward', show(forwarded))
  state = await reportWhere(tab, value => value.far.y > 1000)
  check('forward returns to the tall document', state.far.y > 1000 && state.far.w === 160, show(state.far))

  await invoke('browser_act', { action: 'navigate', url: origin + '/act', tabId: tab }, SESSION_A)
  await reportWhere(tab, value => value.far.w === 0)
  await invoke('browser_act', { action: 'click', selector: '#btn', tabId: tab }, SESSION_A)
  state = await reportWhere(tab, value => value.late === true && value.created === true)
  check('the page can be dirtied: the delayed text and the created element both arrive', state.late === true && state.created === true && Object.keys(state.c).length > 0, show({ late: state.late, created: state.created, c: state.c }))

  const reloaded = await invoke('browser_act', { action: 'reload', tabId: tab }, SESSION_A)
  check('reload answers ok and names the action', reloaded.ok === true && reloaded.action === 'reload', show(reloaded))
  state = await reportWhere(tab, value => Object.keys(value.c).length === 0 && value.late === false)
  check('reload discards the page state: the event log is empty again', Object.keys(state.c).length === 0, show(state.c))
  check('reload discards the delayed markers', state.late === false && state.created === false, show({ late: state.late, created: state.created }))
  check('reload leaves the document at the top', state.sy === 0, show(state.sy))

  // ---------------------------------------------------------------- scroll
  section('scroll moves scrollY only where the document can move')
  await invoke('browser_act', { action: 'navigate', url: origin + '/act?tall=1', tabId: tab }, SESSION_A)
  await reportWhere(tab, value => value.far.y > 1000 && value.sy === 0)

  const scrolled = await invoke('browser_act', { action: 'scroll', deltaY: 500, tabId: tab }, SESSION_A)
  check('scroll answers ok, reports the delta it was given, and names the action', scrolled.ok === true && scrolled.action === 'scroll' && scrolled.deltaY === 500, show(scrolled))
  state = await reportWhere(tab, value => value.sy === 500)
  check('scroll moves scrollY by the requested delta', state.sy === 500, show(state.sy))

  const scrolledBack = await invoke('browser_act', { action: 'scroll', deltaY: -200, tabId: tab }, SESSION_A)
  state = await reportWhere(tab, value => value.sy === 300)
  check('a negative delta scrolls back up', scrolledBack.ok === true && state.sy === 300, show({ deltaY: scrolledBack.deltaY, sy: state.sy }))

  const scrolledDefault = await invoke('browser_act', { action: 'scroll', tabId: tab }, SESSION_A)
  check('scroll without a delta defaults to 600', scrolledDefault.deltaY === 600, show(scrolledDefault.deltaY))
  state = await reportWhere(tab, value => value.sy === 900)
  check('the default delta moves scrollY by 600', state.sy === 900, show(state.sy))

  await invoke('browser_act', { action: 'navigate', url: origin + '/act', tabId: tab }, SESSION_A)
  await reportWhere(tab, value => value.far.w === 0)
  const pinnedScroll = await invoke('browser_act', { action: 'scroll', deltaY: 400, tabId: tab }, SESSION_A)
  await sleep(400)
  state = await report(tab)
  check('a scroll on a document that cannot move leaves it at the top', pinnedScroll.ok === true && pinnedScroll.deltaY === 400 && state.sy === 0, show({ deltaY: pinnedScroll.deltaY, sy: state.sy }))

  await invoke('browser_act', { action: 'navigate', url: origin + '/act?tall=1', tabId: tab }, SESSION_A)
  await reportWhere(tab, value => value.far.y > 1000 && value.sy === 0)
  const intoView = await invoke('browser_act', { action: 'scrollIntoView', selector: '#far', tabId: tab }, SESSION_A)
  check('scrollIntoView answers ok and names the selector', intoView.ok === true && intoView.action === 'scrollIntoView', show(intoView))
  state = await reportWhere(tab, value => value.far.y > 0 && value.far.y + value.far.h <= value.ih)
  check('scrollIntoView brings the element fully inside the viewport', state.far.y >= 0 && state.far.y + state.far.h <= state.ih, show({ far: state.far, ih: state.ih }))
  check('scrollIntoView scrolled the document', state.sy > 0, show(state.sy))

  const missingIntoView = await invoke('browser_act', { action: 'scrollIntoView', tabId: tab }, SESSION_A)
  check('scrollIntoView without a selector is refused with selector-required', missingIntoView.ok === false && missingIntoView.code === 'selector-required', show(missingIntoView))
  // ------------------------------------------------------------------ wait
  section('wait polls the page instead of returning on the call')
  await invoke('browser_act', { action: 'navigate', url: origin + '/act', tabId: tab }, SESSION_A)
  await reportWhere(tab, value => value.far.w === 0 && value.late === false)
  await invoke('browser_act', { action: 'click', selector: '#btn', tabId: tab }, SESSION_A)

  // The text only appears 400ms after the click, and the element only exists 700ms
  // after it, so neither wait can be satisfied by looking once.
  const waitedText = await invoke('browser_act', { action: 'wait', text: 'late marker appear', timeoutMs: 4000, tabId: tab }, SESSION_A)
  check('wait for text that appears later answers waited true', waitedText.ok === true && waitedText.action === 'wait' && waitedText.waited === true, show(waitedText))
  check('wait for text took at least the 250ms the page waits before showing it', waitedText.elapsedMs >= 250, show(waitedText.elapsedMs))
  state = await report(tab)
  check('wait for text left the marker visible on the page', state.late === true, show(state.late))

  const waitedSelector = await invoke('browser_act', { action: 'wait', selector: '#created', timeoutMs: 4000, tabId: tab }, SESSION_A)
  check('wait for a selector that only exists later answers waited true', waitedSelector.ok === true && waitedSelector.waited === true, show(waitedSelector))
  check('wait for a selector took measurable time rather than returning at once', waitedSelector.elapsedMs >= 100, show(waitedSelector.elapsedMs))
  state = await report(tab)
  check('wait for a selector left the created element on the page', state.created === true, show(state.created))

  const waitedTimeout = await invoke('browser_act', { action: 'wait', text: 'this text never appears anywhere', timeoutMs: 600, tabId: tab }, SESSION_A)
  check('a wait that times out is an answer, not an error: ok stays true', waitedTimeout.ok === true && waitedTimeout.waited === false, show(waitedTimeout))
  check('a timed-out wait really waited for its timeout', waitedTimeout.elapsedMs >= 400, show(waitedTimeout.elapsedMs))

  const waitedNothing = await invoke('browser_act', { action: 'wait', tabId: tab }, SESSION_A)
  check('a wait with neither a selector nor text answers immediately', waitedNothing.ok === true && waitedNothing.waited === true, show(waitedNothing))

  // ------------------------------------------------------ permission matrix
  section('a private tab of another conversation refuses all nineteen verbs and is left untouched')
  const foreign = await invoke('browser_open', { url: origin + '/act', name: 'foreign-tab' }, SESSION_B)
  check('the other conversation can open its own tab', foreign.ok === true && typeof foreign.tabId === 'string', show(foreign))
  const foreignTab = foreign.tabId
  await reportWhere(foreignTab, value => value.ih > 0, SESSION_B)

  const before = await readReport(foreignTab, SESSION_B)
  check('the owner can read the foreign tab before the matrix runs', before !== undefined && Object.keys(before.c).length === 0, before === undefined ? 'no parsable #report' : show(before.c))

  // Every argument here is complete on purpose. Argument validation runs before the
  // ownership check (asserted further down), so an incomplete argument would be
  // refused for the wrong reason and the matrix would prove nothing.
  const matrix = [
    ['navigate', { url: origin + '/act?tall=1' }, NAVIGATE_ONLY],
    ['click', { selector: '#btn' }, PRIVATE_ONLY],
    ['doubleClick', { selector: '#dbl' }, PRIVATE_ONLY],
    ['rightClick', { selector: '#ctx' }, PRIVATE_ONLY],
    ['hover', { selector: '#hover' }, PRIVATE_ONLY],
    ['type', { selector: '#name', text: 'x' }, PRIVATE_ONLY],
    ['key', { key: 'Enter' }, PRIVATE_ONLY],
    ['scroll', { deltaY: 100 }, PRIVATE_ONLY],
    ['scrollIntoView', { selector: '#far' }, PRIVATE_ONLY],
    ['focus', { selector: '#name' }, PRIVATE_ONLY],
    ['clear', { selector: '#prefilled' }, PRIVATE_ONLY],
    ['select', { selector: '#pick', options: ['Beta'] }, PRIVATE_ONLY],
    ['setChecked', { selector: '#agree', checked: true }, PRIVATE_ONLY],
    ['upload', { selector: '#file', files: [uploadFile] }, PRIVATE_ONLY],
    ['drag', { selector: '#src', toSelector: '#dst' }, PRIVATE_ONLY],
    ['wait', { text: 'late marker appear', timeoutMs: 200 }, PRIVATE_ONLY],
    ['back', {}, NAVIGATE_ONLY],
    ['forward', {}, NAVIGATE_ONLY],
    ['reload', {}, NAVIGATE_ONLY]
  ]
  check('the matrix covers all nineteen act verbs', matrix.length === 19, show(matrix.length))

  const refused = []
  for (const [action, extra, expected] of matrix) {
    const result = await invoke('browser_act', { action, ...extra, tabId: foreignTab }, SESSION_A)
    refused.push({ action, ok: result.ok, code: result.code })
    check('browser_act ' + action + ' on another conversation\'s private tab is refused with tab-not-yours',
      result.ok === false && result.code === 'tab-not-yours' && String(result.message).includes(expected),
      show(result))
  }
  check('all nineteen verbs were refused', refused.every(entry => entry.ok === false && entry.code === 'tab-not-yours'), show(refused))

  // The refusal has to be inert. This is read by the OWNER, so a refusal that moved
  // the page would be visible here even though the refused conversation cannot read it.
  const after = await readReport(foreignTab, SESSION_B)
  check('the refused verbs left the page byte-identical', after !== undefined && show(after) === show(before), after === undefined ? 'no parsable #report' : show({ before: before.c, after: after.c, sy: after.sy }))
  check('the refused verbs left the scroll position alone', after.sy === 0 && after.cl.length === 0 && after.cm.length === 0 && after.dc.length === 0, show({ sy: after.sy, cl: after.cl, cm: after.cm, dc: after.dc }))

  section('argument validation runs before the ownership check')
  const bareClick = await invoke('browser_act', { action: 'click', tabId: foreignTab }, SESSION_A)
  check('a click with no target is refused for its argument, not for ownership', bareClick.ok === false && bareClick.code === 'bad-click', show(bareClick))
  const bareDrag = await invoke('browser_act', { action: 'drag', selector: '#src', tabId: foreignTab }, SESSION_A)
  check('a drag with no destination is refused for its argument, not for ownership', bareDrag.ok === false && bareDrag.code === 'bad-drag', show(bareDrag))

  // ------------------------------------------------------------- shared tab
  section('a shared tab accepts interaction from another conversation but never navigation')
  const sharedResult = await invoke('browser_tabs', { action: 'share', tabId: foreignTab, shared: true }, SESSION_B)
  check('the owner can publish its tab', sharedResult.ok === true, show(sharedResult))

  const sharedRead = await readReport(foreignTab, SESSION_A)
  check('a shared tab becomes readable by the other conversation', sharedRead !== undefined && sharedRead.ih > 0, sharedRead === undefined ? 'no parsable #report' : show({ ih: sharedRead.ih }))

  const sharedDouble = await invoke('browser_act', { action: 'doubleClick', selector: '#dbl', tabId: foreignTab }, SESSION_A)
  check('a shared tab accepts a doubleClick from the other conversation', sharedDouble.ok === true && sharedDouble.action === 'doubleClick', show(sharedDouble))
  state = await reportWhere(foreignTab, value => value.dc.length > 0, SESSION_B)
  check('the doubleClick on the shared tab reached the owner\'s page', state.dc.length === 1 && state.dc[0].on === 'dbl' && state.dc[0].detail === 2, show(state.dc))

  for (const action of ['navigate', 'back', 'forward', 'reload']) {
    const extra = action === 'navigate' ? { url: origin + '/act?tall=1' } : {}
    const result = await invoke('browser_act', { action, ...extra, tabId: foreignTab }, SESSION_A)
    check('sharing does not grant ' + action + ': it is still refused with tab-not-yours',
      result.ok === false && result.code === 'tab-not-yours' && String(result.message).includes(NAVIGATE_ONLY),
      show(result))
  }
  const afterShared = await readReport(foreignTab, SESSION_B)
  check('the refused navigations did not move the shared page', afterShared !== undefined && afterShared.sy === 0 && afterShared.far.w === 0, afterShared === undefined ? 'no parsable #report' : show({ sy: afterShared.sy, far: afterShared.far }))

  // -------------------------------------------------------------- tabId paths
  section('the tabId argument: omitted means the selected tab, unknown means not found')
  const noTabId = await invoke('browser_act', { action: 'click', selector: '#hover' }, SESSION_A)
  check('an act with no tabId acts on the selected tab of this conversation', noTabId.ok === true && noTabId.action === 'click', show(noTabId))
  const unknown = await invoke('browser_act', { action: 'click', selector: '#hover', tabId: 'no-such-tab' }, SESSION_A)
  check('an act on an unknown tab is refused with tab-not-found', unknown.ok === false && unknown.code === 'tab-not-found', show(unknown))
  const byName = await invoke('browser_act', { action: 'click', selector: '#hover', tabId: 'act-gate' }, SESSION_A)
  check('a tab can be addressed by the name browser_open gave it', byName.ok === true, show(byName))

  // ---------------------------------------------------------------- cleanup
  section('cleanup')
  const closedMine = await invoke('browser_tabs', { action: 'close-mine' }, SESSION_A)
  check('close-mine closes this conversation\'s tabs', closedMine.ok === true, show(closedMine))
  const remaining = await driver.listTabs()
  check('only the other conversation\'s tab is left open', remaining.length === 1 && remaining[0].id === foreignTab, show(remaining.map(entry => ({ id: entry.id, name: entry.name }))))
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
    console.log('FAIL  the run threw: ' + (error instanceof Error ? error.stack : String(error)))
  }
} finally {
  for (const tab of await driver.listTabs().catch(() => [])) {
    await driver.closeTab(tab.id).catch(() => {})
  }
  await driver.dispose().catch(() => {})
  await new Promise(resolve => server.close(() => resolve(undefined)))
  removeDir(profile)
  removeDir(uploadDir)
  record('the temporary profile is gone', !existsSync(profile), profile)
  record('the temporary upload root is gone', !existsSync(uploadDir), uploadDir)
  console.log('')
  console.log((checks - failures) + '/' + checks + ' checks passed')
  process.exit(failures === 0 ? 0 : 1)
}
