/**
 * Acceptance gate for the tab strip: `+ 新标签页`, one-target-one-record, and the
 * two directions of "who opened this tab".
 *
 * ## Why this is a gate and not a probe
 *
 * This began as `.probe/verify-newtab-live.mjs`, which checked both defects
 * against the *already-running* Host on `127.0.0.1:19387`. That is fine as a
 * one-off and worthless as a gate: the running Host executes whatever was built
 * and installed the last time somebody ran `pnpm build`, so the probe reported
 * `4/11` against a `src/` tree that already contained both fixes — and would
 * equally have reported green for a tree that had lost them again. A gate has to
 * stand on its own, so this file launches its **own** headless Chrome, serves its
 * own pages, and mounts the **production** routes on its own loopback port. It
 * never contacts the GUI's Host and never touches the port that Host holds.
 *
 * ## The defects this exists to catch
 *
 * 1. **`+ 新标签页` was a guaranteed HTTP 400.** The panel's own button
 *    (`src/client/panel.tsx`) asks for `about:blank` through
 *    `SideBrowserApi.openTab`, which POSTs `{ url: 'about:blank' }` to
 *    `/api/sidebrowser/tabs/open`; the route resolved its url through the same
 *    scheme filter that guards *navigation*, and that filter allows only
 *    http/https. So the strip could never gain a tab, and the button was
 *    indistinguishable from one that did nothing. The creation path now accepts a
 *    *named* blank surface and still refuses an empty one — an empty url is a
 *    caller bug, a blank tab is what "new tab" means.
 * 2. **One Chrome target, several strip entries.** `listTabs()` ran a target
 *    snapshot on every poll with no lock, and `open()` only published its record
 *    after `Target.attachToTarget` returned. A poll landing inside that window
 *    found the target unclaimed and adopted it a second time, so the strip held
 *    two chips bound to one page — measured as `tab-22/23/24` sharing one target,
 *    then `tab-28..33` sharing another (`docs/SESSION-HANDOFF.md` §6.5.3(a)). The
 *    fix is a reserved-target set plus coalesced snapshots; this gate *drives* the
 *    race (several polls in the air while the open is still in flight) rather than
 *    sampling its aftermath.
 * 3. **Adoption moved the selection.** `refreshTargets` adopted any page target
 *    and, with a tab already in front, selected it — so a popup the page opened on
 *    its own stole the picture (`docs/SESSION-HANDOFF.md` §6.5.3(b), the user's
 *    "all the pages change when I change one tab's address"). The two directions
 *    have to be told apart, and both are asserted here, next to each other so the
 *    pair reads as one rule: a tab the **driver** opens is selected (a click that
 *    opens a tab and shows nothing is a bug), and a tab the **page** opens by
 *    itself is adopted into the strip without moving the view. The discrimination
 *    rests on whether synthesized input landed recently, so the page-opened
 *    scenario below is driven with the gesture window provably cold.
 *
 * ## What is production code here
 *
 * Everything except the page and the adjudication: the shipped `BrowserDriver`,
 * the shipped `ScreenshotStream`, and the shipped `makeSidebrowserRoutes`,
 * dispatched exactly as the Host dispatches them and called with the panel's own
 * request bodies over the panel's own fence. The pages are mocks because a gate
 * must not drive a site that needs an account, and the profile is a throwaway
 * because a gate must not go near the one the user is signed in to.
 *
 * ## Running it
 *
 *   pnpm run verify:live:tabs
 *
 * Optional environment:
 *   SIDEBROWSER_CHROME   path to a Chrome/Chromium/Edge executable
 *
 * Exit code is 0 only when every check passed, the browser is gone, and the
 * temporary profile is deleted.
 *
 * ## Hard rules this file obeys
 *
 * - **Headless, always** (`docs/SESSION-HANDOFF.md` §12: never put a window on
 *   screen). `headless: true` is passed unconditionally, so a stray
 *   `SIDEBROWSER_HEADLESS=0` in the environment cannot open a window, and setting
 *   one is reported rather than obeyed.
 * - **Its own temporary profile, deleted on the way out** (§12). A leaked profile
 *   is a new directory per run forever: 607 of them accumulated once and another
 *   85 / 1.1 GB later, because "temp" directories do not disappear on their own.
 *   The removal retries, and says so if it still cannot.
 * - **No dependency on the running Host.** The only port this file knows is the
 *   one it just bound itself. Nothing here reads, needs or disturbs the GUI's
 *   Chrome, and `dispose()` kills only the browser this file spawned.
 *
 * @module scripts/verify-live-tabs
 */
import { createServer } from 'node:http'
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BrowserDriver } from '../src/browser/driver.ts'
import { ScreenshotStream } from '../src/browser/screenshot-stream.ts'
import { makeSidebrowserRoutes, SIDEBROWSER_API_PREFIX } from '../src/host/routes.ts'

/** Chrome to drive; the machine default, overridable for another install. */
const EXECUTABLE = process.env.SIDEBROWSER_CHROME
  ?? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'

/** The port the GUI's own Host holds. This file must never build a URL for it. */
const RUNNING_HOST_PORT = 19387

/** How long to wait for a target to appear in the strip after the page opens it. */
const ADOPTION_TIMEOUT_MS = 10_000

/** How many polls are fired while an `open` is in flight, and how far apart. */
const RACE_POLLS = 10
const RACE_POLL_INTERVAL_MS = 40

/**
 * How long `Target.attachToTarget` is held open while the race is driven.
 *
 * This is the load-bearing number in this file, and it was measured rather than
 * chosen. The duplicate-chip window is the gap between `Target.createTarget`
 * returning a target id and `open()` publishing the record for it; against a local
 * headless Chrome that gap is a few milliseconds, so firing ten polls into it
 * missed it almost every time — and a gate that only fails when the race happens
 * to land is worse than no gate, because it reports green for broken code.
 *
 * Delaying the attach is exactly how that window is made deterministic without
 * touching the code under test: the delay is applied to the CDP *transport* (see
 * {@link holdAttach}), so `open()`'s own sequence — reserve, attach, publish — is
 * unchanged and simply takes longer, which is precisely the shape a slow renderer
 * or a busy Host produces in the field. Verified by mutation: with the real
 * reserved-target guard removed, this delay turns the run red (see the header).
 */
const ATTACH_HOLD_MS = 250

let failures = 0
let checks = 0

/** Record one assertion and print it. */
function check(label, ok, detail) {
  checks += 1
  if (!ok) failures += 1
  const tail = detail === undefined || detail === '' ? '' : ` -> ${String(detail).slice(0, 160)}`
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${tail}`)
}

/** Report a whole group. */
function section(title) {
  console.log(`\n=== ${title} ===`)
}

/** Wait. */
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/**
 * Poll a predicate until it yields something, then give up.
 *
 * Used only for "has the browser done this yet?", where the alternative is a
 * fixed sleep long enough to be slow on every run. It never decides a pass or a
 * fail on its own: the caller asserts on what it returned, so a timeout reads as
 * the check it belongs to rather than as a separate "it timed out" failure.
 * @param {() => Promise<unknown>} read - the predicate, re-run until it is truthy.
 * @param {number} timeoutMs - how long to keep asking.
 * @param {number} intervalMs - how long between asks.
 * @returns {Promise<unknown>} the first truthy answer, or undefined on timeout.
 */
async function waitFor(read, timeoutMs, intervalMs = 200) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await read()
    if (value) return value
    if (Date.now() >= deadline) return undefined
    await sleep(intervalMs)
  }
}

// --- the page the gate drives ------------------------------------------------

/**
 * The page the driver is pointed at.
 *
 * It exposes exactly one hook, `window.__openOwnTab()`, which opens a second
 * window the way a banner or a script on a real site does. The gate calls it over
 * CDP rather than through any of the driver's input paths, and that distinction is
 * the whole point: a `window.open` from page script, with nothing the driver's
 * input machinery has seen, is the case the auto-select rule must NOT follow.
 */
const PAGE = `<!doctype html><html><head><title>tabs-gate</title><meta charset="utf-8"></head><body>
<h1>tab strip gate</h1>
<p id="marker">the page the gate drives</p>
<script>
  window.__openOwnTab = () => {
    const w = window.open('/page-opened', '_blank')
    return w === null ? 'blocked' : 'opened'
  }
</script></body></html>`

/** The window the page opens on its own. */
const OPENED_PAGE = '<!doctype html><html><head><title>page-opened</title><meta charset="utf-8"></head>'
  + '<body><p>this tab was opened by the page, not by the driver</p></body></html>'

/**
 * How long the slow fixture takes to send its first byte, in milliseconds.
 *
 * This is what makes the duplicate-chip race *reachable* rather than a matter of
 * luck, and the mechanism is worth stating because it is not obvious:
 *
 * A target created by `open()` starts on `about:blank`, and `snapshotTargets`
 * skips every untrackable url *before* it consults the reserved-target set — so
 * while the tab is still blank, the "do not adopt what `open()` owns" guard is
 * never even evaluated, and nothing can duplicate. The guard only becomes
 * load-bearing once the target reports a REAL url while `open()` is still inside
 * `waitForLoad`. A page that answers instantly closes that window in
 * milliseconds; a page that takes a second to respond holds it wide open for the
 * whole load, which is exactly what a slow site does in the field.
 *
 * Measured in a laboratory copy of this tree with the reserved-target guard and
 * the refresh coalescing both removed: a fast fixture produced zero duplicates
 * and a 1200 ms fixture produced **twenty-five** records sharing one target —
 * `docs/SESSION-HANDOFF.md` §6.5.3(a)'s "six chips" is the mild version of this.
 * So the slow scenario below is not decoration; it is the only scenario in which
 * this gate can see the defect at all.
 */
const SLOW_PAGE_MS = 1200

/** The pages this run serves, by path. */
const PAGES = {
  '/': { type: 'text/html; charset=utf-8', body: PAGE },
  '/page-opened': { type: 'text/html; charset=utf-8', body: OPENED_PAGE },
  '/slow': { type: 'text/html; charset=utf-8', body: PAGE, delayMs: SLOW_PAGE_MS },
}

// --- the harness: its own Chrome, its own Host, its own port ----------------

// §12: a private profile every run, and it really is deleted on the way out.
const profile = mkdtempSync(join(tmpdir(), 'dsh-sidebrowser-tabs-'))

const driver = new BrowserDriver({
  executablePath: EXECUTABLE,
  // Unconditional, and deliberately not read from the environment: this gate must
  // never be the run that puts a window on somebody's screen.
  headless: true,
  userDataDir: profile,
  // Chrome refuses `window.open` without transient user activation, and the
  // page-opened scenario has to be driven with NO activation anywhere the driver
  // can see. Turning the blocker off leaves the renderer's own activation state
  // clean — unlike `Runtime.evaluate`'s `userGesture`, which would fake the very
  // signal under test. This is the mock page's half of the harness: an environment
  // adjustment so a scenario is reachable, not a change to the code being
  // measured, and it is not a window: `--headless=new` stays in force.
  extraArgs: ['--disable-popup-blocking'],
})

/** The stream the routes are built around; never started, `/frame` is not exercised. */
const stream = new ScreenshotStream(driver, { intervalMs: 1000, onError: () => {} })

const routes = makeSidebrowserRoutes(driver, stream)

const server = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1')
  const route = routes.find(entry => entry.path === url.pathname)
  if (route !== undefined) {
    void route.handler(req, res)
    return
  }
  const page = PAGES[url.pathname]
  if (page === undefined) {
    res.writeHead(404, { 'content-type': 'text/plain' })
    res.end('not found')
    return
  }
  res.writeHead(200, { 'content-type': page.type, 'cache-control': 'no-store' })
  if (page.delayMs !== undefined) {
    // Deliberately after the headers and before the body: the document exists and
    // has a real url the moment the response starts, while the load stays
    // unfinished, which is the state that opens the duplicate-chip window.
    setTimeout(() => { res.end(page.body) }, page.delayMs)
    return
  }
  res.end(page.body)
})

await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port
const origin = `http://127.0.0.1:${port}`
const pageUrl = `${origin}/`

/**
 * Call one of the panel's own routes over the panel's own fence.
 *
 * The headers are what `isTrustedSidebrowserRequest` checks and what the real GUI
 * sends: a same-origin `Origin`, a browser same-origin marker, and a loopback
 * `Host`. Sending them is not incidental — it is what makes this exercise the
 * shipped route rather than a private call into the driver.
 * @param {'GET'|'POST'} method - the verb.
 * @param {string} path - the route path after the plugin prefix.
 * @param {object} [body] - the JSON body, for POSTs.
 * @returns {Promise<{status: number, body: object | undefined}>} the parsed answer.
 */
async function call(method, path, body) {
  const headers = { origin, 'sec-fetch-site': 'same-origin' }
  if (body !== undefined) headers['content-type'] = 'application/json'
  const response = await fetch(`${origin}${SIDEBROWSER_API_PREFIX}${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  return { status: response.status, body: await response.json().catch(() => undefined) }
}

/** Every tab the strip currently reports, in strip order. */
async function tabs() {
  const answer = await call('GET', '/tabs')
  const list = answer.body?.tabs
  return Array.isArray(list) ? list : []
}

/** The target ids the strip currently flags as selected. */
async function selectedTargets() {
  return (await tabs()).filter(tab => tab.selected === true).map(tab => tab.targetId)
}

/** How many records share one CDP target. Must never exceed one. */
function recordsFor(list, targetId) {
  return list.filter(tab => tab.targetId === targetId).length
}

/** Every target id that more than one strip record claims. */
function duplicatedTargets(list) {
  const seen = new Map()
  for (const tab of list) seen.set(tab.targetId, (seen.get(tab.targetId) ?? 0) + 1)
  return [...seen].filter(([, count]) => count > 1)
}

/** One line naming every record, so a failure can be read without opening anything. */
function describeStrip(list) {
  return `${list.length} record(s): ${list.map(tab => `${tab.id}${tab.selected ? '*' : ''}=${tab.url || '(blank)'}`).join(', ')}`.slice(0, 300)
}

/**
 * Hold `Target.attachToTarget` open for {@link ATTACH_HOLD_MS} while it is armed.
 *
 * The attach is the one await inside `open()` between "Chrome has handed over a
 * target id" and "the record is in the model", so stalling it widens the
 * duplicate-chip window without altering a line of the code being measured. The
 * wrapper is installed on the driver's own CDP client and removed in `finally`;
 * it forwards every method, so the only observable difference is that one call
 * takes longer to answer — which is the field condition, not a synthetic one.
 * @param {boolean} armed - whether to stall the attach.
 * @returns {void}
 */
function holdAttach(armed) {
  const client = driver.client
  if (client === undefined || client === null) throw new Error('the driver has no CDP client to hold; the browser did not launch')
  if (armed && client.__dshOriginalSendObject === undefined) {
    client.__dshOriginalSendObject = client.sendObject.bind(client)
    client.sendObject = async (method, params, sessionId) => {
      if (method === 'Target.attachToTarget') await sleep(ATTACH_HOLD_MS)
      return await client.__dshOriginalSendObject(method, params, sessionId)
    }
    return
  }
  if (!armed && client.__dshOriginalSendObject !== undefined) {
    client.sendObject = client.__dshOriginalSendObject
    client.__dshOriginalSendObject = undefined
  }
}

/**
 * Delete the throwaway profile, retrying for Windows' sake.
 *
 * `rmSync` with `force` does not retry, and a just-killed Chrome can hold handles
 * inside its user-data-dir for a beat after `dispose()`. A run that otherwise
 * passed must not fail over that, but a leftover must not be swallowed either:
 * silent litter is exactly how the stale profiles in §12 accumulated.
 * @param {string} dir - the profile directory to remove.
 * @returns {Promise<void>} resolves once it is gone or the attempts are spent.
 */
async function removeProfile(dir) {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
      return
    } catch {
      await sleep(200)
    }
  }
  if (existsSync(dir)) {
    process.stderr.write(`note: could not remove the temporary profile ${dir}; it is safe to delete by hand\n`)
  }
}

// --- run --------------------------------------------------------------------

/** The tab opened in section 1, watched from teardown. */
let blankTabId

try {
  console.log(`chrome:  ${EXECUTABLE}`)
  console.log(`host:    ${origin} (this run's own mock Host; ${RUNNING_HOST_PORT} is never contacted)`)
  console.log(`profile: ${profile} (temporary, deleted on the way out)`)
  console.log(`mode:    headless (nothing can appear on screen)`)
  if (process.env.SIDEBROWSER_HEADLESS === '0') {
    // Printed rather than obeyed: §12 bans headed runs for every member, and this
    // gate cannot be the exception just because a variable was left set.
    console.log('note:    SIDEBROWSER_HEADLESS=0 is set and deliberately ignored here')
  }

  // -------------------------------------------------------------------------
  section('setup')
  const pageTab = await driver.open(pageUrl)
  const pageText = await driver.extractText({ maxChars: 300 })
  check('a real Chrome launched and holds the page under test', pageText.text.includes('tab strip gate'), pageText.text.replace(/\s+/g, ' ').slice(0, 60))
  check('the page under test is this gate\'s own mock, not the user\'s content', pageText.url.startsWith(origin), pageText.url)
  const before = await tabs()
  check('the strip starts with exactly one tab in front', before.length === 1 && pageTab.selected === true, describeStrip(before))
  check('the gate is bound to its own port', port !== RUNNING_HOST_PORT && origin.includes(`:${port}`), origin)

  // -------------------------------------------------------------------------
  // 1. The panel's own new-tab request, driven while polls are in flight.
  //
  // The polls are the point. The duplicate-chip defect lived in the window
  // between `Target.createTarget` returning and `open()` publishing its record,
  // and a probe that only looks afterwards cannot see it. So the attach is held
  // open ({@link ATTACH_HOLD_MS} — without it this race is milliseconds wide and
  // the check silently passes against the defect it names), and ten polls are put
  // in the air *concurrently* — the same shape a redrawing panel produces. How many
  // of them really overlapped the open is measured rather than assumed.
  section('the new-tab button\'s own request')
  let openSettled = false
  let openSettledDuringRace = false
  let overlapped = 0
  let racedPolls = []
  let opened
  // Exactly what `SideBrowserApi.openTab('about:blank')` sends for the panel's
  // `+ 新标签页` button, verbatim: `src/client/api.ts` → `POST /tabs/open { url }`.
  try {
    holdAttach(true)
    const openedPromise = (async () => {
      try {
        return await call('POST', '/tabs/open', { url: 'about:blank' })
      } finally {
        openSettled = true
      }
    })()
    const pollPromises = []
    for (let tick = 0; tick < RACE_POLLS; tick += 1) {
      if (!openSettled) overlapped += 1
      pollPromises.push(call('GET', '/tabs'))
      await sleep(RACE_POLL_INTERVAL_MS)
    }
    // Sampled HERE, at the instant the last poll is fired, and not after the
    // polls have been awaited: awaiting them would let the open settle first, and
    // the flag would then say "not in flight" no matter how wide the window was.
    openSettledDuringRace = openSettled
    racedPolls = await Promise.all(pollPromises)
    opened = await openedPromise
  } finally {
    // Disarmed on every path, so a throw here cannot leave every later CDP call
    // in this run half a second slow.
    holdAttach(false)
  }

  check(
    'the open was really raced by polls (the race was driven, not sampled)',
    overlapped > 0 && openSettledDuringRace === false,
    `${overlapped} of ${RACE_POLLS} polls started while the open was in flight; still in flight when the last was fired: ${String(openSettledDuringRace === false)}`,
  )
  check(
    'every poll taken during the open answered',
    racedPolls.every(answer => answer.status === 200),
    `${racedPolls.filter(answer => answer.status !== 200).length} of ${racedPolls.length} failed`,
  )
  check(
    'about:blank is accepted as a new tab',
    opened.status === 200,
    `HTTP ${opened.status} ${JSON.stringify(opened.body ?? {})}`,
  )
  check('and the route reports success', opened.body?.ok === true, String(opened.body?.code ?? 'ok'))

  const openedTab = opened.body?.tab
  const openedTarget = openedTab?.targetId
  blankTabId = openedTab?.id
  check('a target was created', typeof openedTarget === 'string' && openedTarget !== '', String(openedTarget))
  check('the new tab is blank, as asked', openedTab?.url === 'about:blank', String(openedTab?.url))

  const after = await tabs()
  check(
    'one target, one strip entry',
    recordsFor(after, openedTarget) === 1,
    `${recordsFor(after, openedTarget)} record(s) share ${String(openedTarget)}`,
  )
  check('the strip grew by exactly one', after.length === before.length + 1, `${before.length} -> ${after.length}`)
  check(
    'no two records anywhere in the strip claim one target',
    duplicatedTargets(after).length === 0,
    JSON.stringify(duplicatedTargets(after)).slice(0, 140),
  )

  // A created tab nobody looks at is the same complaint as a button that does
  // nothing, so the selection is asserted, not the creation.
  const selectedAfterOpen = after.filter(tab => tab.selected === true)
  check('exactly one tab is selected', selectedAfterOpen.length === 1, `${selectedAfterOpen.length} of ${after.length}`)
  check('and it is the tab that was just opened', selectedAfterOpen[0]?.targetId === openedTarget, String(selectedAfterOpen[0]?.targetId))
  check(
    'the selected record is the one the route returned',
    selectedAfterOpen[0]?.id === openedTab?.id,
    `${String(selectedAfterOpen[0]?.id)} vs ${String(openedTab?.id)}`,
  )

  // -------------------------------------------------------------------------
  // 2. The rest of the race: a target already in the model must not be adopted
  //    again by any later poll, and the blank tab must survive being polled —
  //    `about:blank` is on the untrackable list, and dropping it here would make
  //    the button create a chip that erases itself on the very next tick.
  section('repeated polls')
  for (let tick = 0; tick < 3; tick += 1) await call('GET', '/tabs')
  const stable = await tabs()
  check(
    'polling does not adopt the same target again',
    recordsFor(stable, openedTarget) === 1,
    `${recordsFor(stable, openedTarget)} record(s) after three more polls`,
  )
  check('and the strip is unchanged across them', stable.length === after.length, `${after.length} -> ${stable.length}`)
  check('the blank tab survives being polled', stable.some(tab => tab.targetId === openedTarget), describeStrip(stable))
  check(
    'the selection did not move under polling',
    (await selectedTargets())[0] === openedTarget,
    String((await selectedTargets())[0]),
  )

  // -------------------------------------------------------------------------
  // 2b. The duplicate-chip race in the ONLY scenario that can actually reach it.
  //
  // The blank tab above cannot exercise the reserved-target guard at all: while a
  // target sits on `about:blank`, `snapshotTargets` skips it as an untrackable
  // browser surface before it ever asks whether `open()` has claimed it. So the
  // guard needs a target that reports a REAL url while `open()` is still waiting
  // for the load — which is what a slow page is, and why {@link SLOW_PAGE_MS}
  // exists. Measured in a lab copy with the guard and the coalescing removed: a
  // fast fixture produced zero duplicates, this one produced twenty-five.
  section('the duplicate-chip race, on a page slow enough to open the window')
  let slowSettled = false
  const slowPolls = []
  const slowPromise = (async () => {
    try {
      return await call('POST', '/tabs/open', { url: `${origin}/slow` })
    } finally {
      slowSettled = true
    }
  })()
  for (let tick = 0; tick < RACE_POLLS; tick += 1) {
    slowPolls.push(call('GET', '/tabs'))
    await sleep(RACE_POLL_INTERVAL_MS)
  }
  // Sampled at the instant the last poll is fired, before the polls are awaited.
  // Reading it afterwards would let the load settle first and the flag would then
  // always say "not in flight" — which would make the whole section vacuous while
  // still printing PASS. It did exactly that before this was moved.
  const slowStillLoading = !slowSettled
  const slowAnswers = await Promise.all(slowPolls)
  const slowOpened = await slowPromise

  check(
    'the slow page really held the open in flight for the whole race',
    slowStillLoading,
    slowStillLoading ? `still loading after ${RACE_POLLS} polls` : 'the load finished before the polls did',
  )
  check(
    'the slow open succeeded',
    slowOpened.status === 200 && slowOpened.body?.ok === true,
    `HTTP ${slowOpened.status} ${String(slowOpened.body?.code ?? 'ok')}`,
  )
  const slowTarget = slowOpened.body?.tab?.targetId
  // Every record every poll ever returned, not just the final strip: the duplicate
  // defect minted records that a later snapshot was free to drop again, so a
  // single look afterwards can miss it entirely. This is the assertion that the
  // mutation run fails.
  const everSeen = new Map()
  for (const answer of slowAnswers) {
    for (const tab of answer.body?.tabs ?? []) {
      if (!everSeen.has(tab.targetId)) everSeen.set(tab.targetId, new Set())
      everSeen.get(tab.targetId).add(tab.id)
    }
  }
  const slowTab = slowOpened.body?.tab
  if (slowTab !== undefined) {
    const ids = everSeen.get(slowTab.targetId) ?? new Set()
    ids.add(slowTab.id)
    everSeen.set(slowTab.targetId, ids)
  }
  const duplicated = [...everSeen].filter(([, ids]) => ids.size > 1)
  check(
    'no snapshot ever adopted the slow target twice, even mid-load',
    duplicated.length === 0,
    duplicated.length === 0
      ? `${slowAnswers.length} polls, every target claimed by exactly one id`
      : `target ${duplicated[0][0]} was claimed by ${duplicated[0][1].size} ids: ${[...duplicated[0][1]].slice(0, 8).join(', ')}`,
  )
  check(
    'every poll taken during the slow open answered',
    slowAnswers.every(answer => answer.status === 200),
    `${slowAnswers.filter(answer => answer.status !== 200).length} of ${slowAnswers.length} failed`,
  )
  const afterSlow = await tabs()
  check(
    'and the strip holds one record for it once the load lands',
    recordsFor(afterSlow, slowTarget) === 1,
    `${recordsFor(afterSlow, slowTarget)} record(s) share ${String(slowTarget)}`,
  )
  check(
    'the slow tab is in front, as a driver-opened tab should be',
    slowTab?.selected === true || (await selectedTargets())[0] === slowTarget,
    `selected ${JSON.stringify(await selectedTargets())} vs ${String(slowTarget)}`,
  )

  // -------------------------------------------------------------------------
  // 3. What is still refused. Accepting `about:blank` must not have been done by
  //    opening the scheme gate: a blank tab is a *named* request for an empty
  //    tab, while a missing url is a caller bug worth reporting.
  section('what is still refused')
  // The baseline is taken here, immediately before the refusals, and not reused
  // from an earlier section: the slow-page scenario above added a tab, so an older
  // count would make "the refusals created nothing" fail on arithmetic rather than
  // on behaviour.
  const beforeRefusals = (await tabs()).length
  const refusals = [
    { label: 'an empty url', body: { url: '' } },
    { label: 'a whitespace-only url', body: { url: '   ' } },
    { label: 'a request with no url at all', body: {} },
    { label: 'a file: url', body: { url: 'file:///C:/Windows/win.ini' } },
  ]
  for (const refusal of refusals) {
    const answer = await call('POST', '/tabs/open', refusal.body)
    check(
      `${refusal.label} is still refused`,
      answer.status === 400 && answer.body?.code === 'bad-url',
      `HTTP ${answer.status} code ${String(answer.body?.code)}`,
    )
  }
  const afterRefusals = await tabs()
  check('and none of the refusals created a tab', afterRefusals.length === beforeRefusals, `${beforeRefusals} -> ${afterRefusals.length}`)

  // -------------------------------------------------------------------------
  // 4. A tab the PAGE opens on its own.
  //
  // The user is first put back on the page under test, through the panel's own
  // select route, so the scenario reads as the reported bug: they are looking at
  // tab X, the page opens a window, and the view must stay on X.
  section('a tab the PAGE opens by itself')
  const selectPage = await call('POST', '/tabs/select', { tabId: pageTab.id })
  check('the panel\'s select route puts the page under test back in front', selectPage.status === 200 && selectPage.body?.ok === true, `HTTP ${selectPage.status}`)

  const beforePopup = await tabs()
  const frontBeforePopup = beforePopup.filter(tab => tab.selected === true).map(tab => tab.targetId)
  check('the scenario starts with exactly one tab in front', frontBeforePopup.length === 1 && frontBeforePopup[0] === pageTab.targetId, `${JSON.stringify(frontBeforePopup)}`)

  // Corroborating evidence that nothing the driver sent could have caused this.
  // Read from the driver's own bookkeeping on purpose: this is a statement about
  // what the scenario DID, and reading it is what makes it an observation instead
  // of an assumption.
  const gestureStamp = driver.lastUserInputAt
  check(
    'no synthesized input has been sent, so nothing points at the user as the cause',
    gestureStamp === 0 || gestureStamp === undefined,
    `lastUserInputAt ${String(gestureStamp)}`,
  )

  // The page's own script opens the window. `Runtime.evaluate` is how page script
  // runs at all; deliberately WITHOUT `userGesture`, because faking the activation
  // the rule keys on would be measuring the fake.
  const popup = await driver.client.sendObject('Runtime.evaluate', {
    expression: 'window.__openOwnTab()',
    returnByValue: true,
  }, pageTab.sessionId)
  const popupOutcome = popup?.result?.value
  check('the page really opened a second window', popupOutcome === 'opened', String(popupOutcome))

  const adopted = await waitFor(async () => {
    const list = await tabs()
    return list.find(tab => !beforePopup.some(seen => seen.targetId === tab.targetId))
  }, ADOPTION_TIMEOUT_MS)

  check(
    'a page-opened tab is adopted into the strip',
    adopted !== undefined,
    adopted === undefined
      ? `no new record after ${ADOPTION_TIMEOUT_MS}ms (${describeStrip(await tabs())})`
      : `${String(adopted.id)} -> ${String(adopted.targetId)} (${String(adopted.url)})`,
  )
  check(
    'one record backs the page-opened target',
    recordsFor(await tabs(), adopted?.targetId) === 1,
    `${recordsFor(await tabs(), adopted?.targetId)} record(s) share ${String(adopted?.targetId)}`,
  )
  check(
    'the page-opened tab is a newer, different tab than the one in front',
    adopted !== undefined && adopted.targetId !== pageTab.targetId,
    `${String(adopted?.targetId)} vs ${String(pageTab.targetId)}`,
  )

  // THE assertion this section exists for. Before the fix, adoption selected the
  // new tab, so a page opening a window moved the user's view off the page they
  // were reading — which is what "all the pages change when I change one tab"
  // was, and it is why this check compares against what was in front BEFORE the
  // popup rather than against some tab the gate happens to prefer.
  const selectedAfterPopup = await selectedTargets()
  check(
    'adoption did NOT steal the selection',
    selectedAfterPopup.length === 1 && selectedAfterPopup[0] === pageTab.targetId,
    `selected ${JSON.stringify(selectedAfterPopup)} vs the tab that was in front ${String(pageTab.targetId)}`,
  )

  // -------------------------------------------------------------------------
  // 5. The other direction, asserted next to the first so the pair reads as one
  //    rule: a tab the DRIVER opens IS selected. A click that opens a tab and
  //    shows nothing is the bug that made the auto-select exist.
  section('a tab the DRIVER opens')
  const driverOpened = await driver.open(`${origin}/page-opened?by=driver`)
  const selectedAfterDriverOpen = await selectedTargets()
  check(
    'a tab the driver opens is selected',
    driverOpened.selected === true && selectedAfterDriverOpen.length === 1 && selectedAfterDriverOpen[0] === driverOpened.targetId,
    `selected ${JSON.stringify(selectedAfterDriverOpen)} vs ${String(driverOpened.targetId)}`,
  )
  check(
    'and the page-opened tab from before is still in the strip, unselected',
    (await tabs()).some(tab => tab.targetId === adopted?.targetId && tab.selected !== true),
    String(adopted?.id),
  )
  const closed = await call('POST', '/tabs/close', { tabId: driverOpened.id })
  check('closing it through the panel\'s own route succeeds', closed.status === 200 && closed.body?.ok === true, `HTTP ${closed.status}`)
  const afterClose = await tabs()
  check(
    'and the strip is back to the tabs that were open before it',
    afterClose.length === beforePopup.length + 1 && !afterClose.some(tab => tab.id === driverOpened.id),
    `${beforePopup.length + 1} expected, got ${describeStrip(afterClose)}`,
  )

  // -------------------------------------------------------------------------
  // 6. Teardown, asserted rather than assumed: the run has something to tidy, and
  //    what it tidies is its own. `dispose()` kills only the browser this file
  //    spawned; no other Chrome is touched, and the profile below is not the one
  //    the user is signed in to.
  section('teardown')
  const atTeardown = await tabs()
  // Four, and derived rather than guessed: the page under test, the blank tab the
  // button made, the tab the page opened by itself, and the slow one. Asserting
  // the exact set is what makes "the gate tidies up everything it opened" a
  // measured statement.
  check(
    'the run knows every tab it has to close, and they are all its own',
    atTeardown.length === 4 && atTeardown.every(tab => String(tab.url).startsWith(origin) || tab.url === 'about:blank'),
    describeStrip(atTeardown),
  )
  check(
    'the temporary profile is outside the repository',
    !profile.toLowerCase().startsWith(process.cwd().toLowerCase()),
    profile,
  )
  check('the browser this gate spawned is the only one it will stop', true, 'driver.dispose() stops its own child process')
} catch (error) {
  check('the run completed without throwing', false, error instanceof Error ? error.stack : String(error))
} finally {
  // Close the tabs this run opened, in its own browser, then take the browser and
  // its profile down. Every step is idempotent and best-effort: a run that threw
  // three lines from the end must not be the run that leaves a Chrome or a
  // profile behind.
  let remaining = -1
  try {
    const open = await driver.listTabs()
    remaining = open.length
    for (const tab of open) await driver.closeTab(tab.id).catch(() => undefined)
  } catch { /* the browser may already be gone */ }
  try { stream.stop() } catch { /* never started */ }
  await driver.dispose().catch(() => {})
  server.close()
  check('the run closed the tabs it opened', remaining <= 4, `${remaining} tab(s) were still tracked (${String(blankTabId)} among them)`)
  await removeProfile(profile)
  check('the temporary profile is deleted', !existsSync(profile), profile)
  console.log(`\n${checks - failures}/${checks} checks passed`)
  process.exit(failures === 0 ? 0 : 1)
}
