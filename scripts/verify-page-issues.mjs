/**
 * pageIssues, driven through the real tool layer against a real Chrome.
 *
 * WHAT A FAKE DRIVER CANNOT PROVE
 * The unit tests fire synthetic CDP events into the log, which proves the log
 * sorts events correctly and proves nothing about whether Chrome ever sends them.
 * Every claim here needs a real request to a real server: that Network.enable on a
 * flat session actually makes the session report its own page's traffic; that a 412
 * arrives with the method and url of the request that caused it; that the response
 * body — where a business error code like 244001 actually lives — is still readable
 * at the moment the tool builds its answer; that a refused connection is reported
 * as a failure with no status code rather than not at all; that a console.error
 * reaches Runtime.consoleAPICalled; and that an alert is answered from inside the
 * event handler early enough that the renderer is not wedged by the time the click
 * that opened it has to return.
 *
 * WHAT IS ASSERTED
 *   1. a page that behaved gets an answer with NO pageIssues key at all — the
 *      common case must not pay for the feature.
 *   2. a 412 with a JSON body is attached to the answer of the click that caused
 *      it, with method, url, status, and the code 244001 that explains it.
 *   3. the log drains: a second benign action carries nothing, so a retry is not
 *      told about the attempt before it.
 *   4. a connection that never succeeded is reported with errorText and NO status
 *      code, because that failure shape is invisible to a status rule.
 *   5. console.error appears as an error line with the page's own text.
 *   6. an alert is recorded, auto-accepted, and the page still runs afterwards —
 *      asserted by the page reaching the statement AFTER the alert() call.
 *   7. browser_read carries the issues too, because the read is usually the call
 *      that follows the failure.
 *   8. browser_open carries none: it is not a page interaction.
 *   9. a failure that lands after the answer appears on the NEXT call, not
 *      retroactively on an answer already sent.
 *
 * HARD RULES
 *   - headless always; own temporary Chrome profile, removed at the end
 *   - own loopback server on an ephemeral port; never the running Host's 19387
 *   - one line per assertion, and the run stops at the first failure
 *   - exit code 1 if anything failed, so this can be a gate
 *
 * RUN
 *   node --experimental-transform-types scripts/verify-page-issues.mjs
 *   SIDEBROWSER_CHROME overrides the executable path.
 *
 * @module scripts/verify-page-issues
 */

import { createServer } from 'node:http'
import { readFileSync, mkdtempSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BrowserDriver } from '../src/browser/driver.ts'
import { buildSidebrowserTools } from '../src/host/agent-tools.ts'

const EXECUTABLE = process.env.SIDEBROWSER_CHROME ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe'
const RUNNING_HOST_PORT = 19387
const PROFILE_PREFIX = 'dsh-verify-issues-'
const SESSION = 'gate-issues'
const FIXTURE = readFileSync(new URL('./fixtures/page-issues.html', import.meta.url), 'utf8')

/** What the failing endpoint answers: the shape that fooled the B站 diagnosis. */
const FAIL_BODY = JSON.stringify({ code: 244001, message: '请求过于频繁，请稍后再试' })

let checks = 0
let failures = 0

class GateFailure extends Error {}

function record(label, ok, detail) {
  checks += 1
  if (!ok) failures += 1
  const suffix = detail === undefined ? '' : ' -> ' + String(detail).slice(0, 240)
  console.log((ok ? 'PASS  ' : 'FAIL  ') + label + suffix)
}

function check(label, ok, detail) {
  record(label, ok, detail)
  if (!ok) throw new GateFailure(label)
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

const profile = mkdtempSync(join(tmpdir(), PROFILE_PREFIX))
const driver = new BrowserDriver({ executablePath: EXECUTABLE, headless: true, userDataDir: profile })

// /api/fail answers the way a rate-limited upload endpoint does; everything else
// gets the fixture. A 412 with a body is the case the feature exists for.
const server = createServer((request, response) => {
  if ((request.url ?? '').startsWith('/api/fail')) {
    response.statusCode = 412
    response.setHeader('content-type', 'application/json; charset=utf-8')
    response.end(FAIL_BODY)
    return
  }
  response.statusCode = 200
  response.setHeader('content-type', 'text/html; charset=utf-8')
  response.end(FIXTURE)
})

const toolset = (() => {
  const list = buildSidebrowserTools(driver, { tabCap: 50 })
  return { list, map: new Map(list.map(tool => [tool.name, tool])) }
})()

function invoke(name, args, sessionId = SESSION) {
  const tool = toolset.map.get(name)
  if (!tool) throw new GateFailure('the toolset does not expose ' + name)
  return tool.execute(args, { agent: { sessionId } })
}

/**
 * Drive benign actions until an answer carries pageIssues, or give up.
 *
 * The failure is produced by the page asynchronously, so the answer to the click
 * that started it may be built before the response arrives. Clicking a button that
 * does nothing else is the honest way for an agent to ask "did anything go wrong",
 * and it is exactly what the tool is designed to answer.
 *
 * The first candidate is the answer to the action that CAUSED the failure, which
 * is where a synchronous failure (console.error inside the click handler) lands.
 * Only then does it poke, because an asynchronous one (a response body 35ms later)
 * arrives after that answer was already built. Both are legitimate: the gate must
 * not care which, or it would assert on Chrome's timing rather than on the feature.
 * @param tabId - the tab to poke.
 * @param first - the answer to the action that caused the failure, if any.
 * @param accept - the predicate an answer's pageIssues has to satisfy.
 * @param timeoutMs - how long to keep poking.
 * @returns the first answer carrying matching issues, or the last one looked at.
 */
async function collect(tabId, first, accept, timeoutMs = 5000) {
  if (first?.pageIssues !== undefined && accept(first.pageIssues)) return { answer: first, issues: first.pageIssues }
  const deadline = Date.now() + timeoutMs
  let lastAnswer = first
  for (;;) {
    lastAnswer = await invoke('browser_act', { action: 'click', selector: '#bench', tabId })
    const issues = lastAnswer?.pageIssues
    if (issues !== undefined && accept(issues)) return { answer: lastAnswer, issues }
    if (Date.now() >= deadline) return { answer: lastAnswer, issues: undefined }
    await sleep(60)
  }
}

async function main() {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = 'http://127.0.0.1:' + server.address().port

  console.log('chrome     ' + EXECUTABLE)
  console.log('profile    ' + profile)
  console.log('host       ' + origin + '  (the running Host is on ' + RUNNING_HOST_PORT + ' and is never touched)')
  console.log('mode       headless, own profile, own loopback server')

  // ------------------------------------------------------------------ setup
  section('a page that behaved costs nothing')
  const opened = await invoke('browser_open', { url: origin + '/issues', name: 'issues-gate' })
  check('browser_open opens the fixture and reports a tab id', opened.ok === true && typeof opened.tabId === 'string', show(opened))
  check('browser_open carries no pageIssues at all, not even an empty one', Object.hasOwn(opened, 'pageIssues') === false, show(Object.keys(opened)))
  const tabId = opened.tabId

  const quiet = await invoke('browser_act', { action: 'click', selector: '#bench', tabId })
  check('a click that caused nothing gets an answer with no pageIssues key', quiet.ok === true && Object.hasOwn(quiet, 'pageIssues') === false, show(Object.keys(quiet)))

  // -------------------------------------------------------- the 412 and body
  section('a failed request is attached to the answer of the click that caused it')
  const clickedFail = await invoke('browser_act', { action: 'click', selector: '#do-500', tabId })
  const failed = await collect(tabId, clickedFail, issues => (issues.requests ?? []).some(entry => entry.status === 412))
  check('the 412 reaches the next answer as a failed request', failed.issues !== undefined, show(failed.answer?.pageIssues))
  const failedRequest = (failed.issues?.requests ?? []).find(entry => entry.status === 412)
  check('the failed request names the method that was used', failedRequest?.method === 'POST', show(failedRequest))
  check('the failed request names the url it was sent to', typeof failedRequest?.url === 'string' && failedRequest.url.includes('/api/fail'), show(failedRequest))
  check('the failed request carries the status code', failedRequest?.status === 412, show(failedRequest))
  check('the failed request carries the response body, which is where 244001 lives',
    typeof failedRequest?.body === 'string' && failedRequest.body.includes('244001'), show(failedRequest))
  check('the body is not reported as truncated, because it is short', failedRequest?.bodyTruncated === undefined, show(failedRequest))

  section('the log drains, so a retry is not told about the attempt before it')
  const afterDrain = await invoke('browser_act', { action: 'click', selector: '#bench', tabId })
  check('the very next answer carries nothing', Object.hasOwn(afterDrain, 'pageIssues') === false, show(afterDrain.pageIssues))

  // ------------------------------------------------------------- no status
  section('a connection that never succeeded is reported without a status code')
  const clickedNet = await invoke('browser_act', { action: 'click', selector: '#do-net', tabId })
  const net = await collect(tabId, clickedNet, issues => (issues.requests ?? []).some(entry => typeof entry.errorText === 'string'))
  const netRequest = (net.issues?.requests ?? []).find(entry => typeof entry.errorText === 'string')
  check('the refused connection reaches the answer', netRequest !== undefined, show(net.issues))
  check('the refused connection reports an errorText', typeof netRequest?.errorText === 'string' && netRequest.errorText.length > 0, show(netRequest))
  check('the refused connection carries no status code, because none was received', netRequest?.status === undefined, show(netRequest))

  // ------------------------------------------------------------- console
  section('a console error is reported as the text the page logged')
  // console.error runs inside the click handler, so it normally lands on the very
  // answer this call produces: that is the cheapest possible delivery and the one
  // worth asserting first.
  const clickedConsole = await invoke('browser_act', { action: 'click', selector: '#do-console', tabId })
  const logged = await collect(tabId, clickedConsole, issues => (issues.console ?? []).some(entry => String(entry.text).includes('[gate]')))
  check('a console error raised inside the click handler lands on that same answer', clickedConsole.pageIssues !== undefined, show(clickedConsole.pageIssues))
  const errorLine = (logged.issues?.console ?? []).find(entry => String(entry.text).includes('[gate]'))
  check('the console error reaches the answer', errorLine !== undefined, show(logged.issues))
  check('the console error keeps the level the page used', errorLine?.level === 'error', show(errorLine))
  check('the console error keeps the page\'s own text', String(errorLine?.text).includes('console says no'), show(errorLine))

  // -------------------------------------------------------------- dialogs
  section('an alert is recorded, accepted, and does not wedge the page')
  const alerted = await invoke('browser_act', { action: 'click', selector: '#do-alert', tabId })
  check('the click that opened an alert still answers ok', alerted.ok === true, show(alerted))
  const dialog = (alerted.pageIssues?.dialogs ?? [])[0]
  check('the alert is on the answer of the click that opened it', dialog !== undefined, show(alerted.pageIssues))
  check('the alert carries its message', dialog?.message === 'gate dialog', show(dialog))
  check('the alert is recorded as auto-accepted', dialog?.autoAccepted === true, show(dialog))
  // The page says this only after alert() returns. An unanswered dialog stops the
  // renderer at that statement, so this one read is the whole proof.
  const survived = await invoke('browser_read', { selector: '#after', tabId })
  check('the page ran past the alert, so the renderer was never wedged', survived.text === 'dialog dismissed', show(survived))

  // --------------------------------------------------------- read carries it
  section('browser_read carries the issues too')
  await invoke('browser_act', { action: 'click', selector: '#do-500', tabId })
  let readWithIssues
  const readDeadline = Date.now() + 5000
  for (;;) {
    const read = await invoke('browser_read', { selector: '#after', tabId })
    if (read.pageIssues !== undefined && (read.pageIssues.requests ?? []).length > 0) { readWithIssues = read; break }
    if (Date.now() >= readDeadline) { readWithIssues = read; break }
    await sleep(60)
  }
  check('a read after a failure carries the failed request', (readWithIssues?.pageIssues?.requests ?? []).length > 0, show(readWithIssues?.pageIssues))
  check('the read still returns its text', readWithIssues?.text === '412 arrived' || typeof readWithIssues?.text === 'string', show(readWithIssues?.text))

  // --------------------------------------------------- late failures arrive late
  section('a failure that lands after the answer is delivered on the next call')
  const late = await invoke('browser_act', { action: 'click', selector: '#do-later', tabId })
  check('the click that scheduled a later failure carries nothing yet', Object.hasOwn(late, 'pageIssues') === false, show(late.pageIssues))
  const arrived = await collect(tabId, late, issues => (issues.console ?? []).some(entry => String(entry.text).includes('later')))
  check('the scheduled console error arrives on a later call', (arrived.issues?.console ?? []).length > 0, show(arrived.issues))

  // ---------------------------------------------------------------- cleanup
  section('cleanup')
  const closed = await invoke('browser_tabs', { action: 'close-mine' })
  check('close-mine closes this conversation\'s tabs', closed.ok === true, show(closed))
  const remaining = await driver.listTabs()
  check('no tab is left open', remaining.length === 0, show(remaining.map(entry => entry.name)))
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
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      rmSync(profile, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
    } catch (error) {
      // Chrome can hold a handle on its own profile for a moment after dispose().
    }
    if (!existsSync(profile)) break
  }
  record('the temporary profile is gone', !existsSync(profile), profile)
  console.log('')
  console.log((checks - failures) + '/' + checks + ' checks passed')
  process.exit(failures === 0 ? 0 : 1)
}
