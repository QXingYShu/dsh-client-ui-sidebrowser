/**
 * Real-Chrome verification of adoption on an EXPLICIT port with a stale record.
 *
 * ## The residual deadlock this pins
 *
 * Setting `config.port` is the most natural way to ask for "the same browser across
 * Host restarts", and it was exactly the case that still deadlocked after the port-0
 * work: the configured port was judged by the profile's record ALONE, and the record
 * is the one piece of evidence that goes stale. Measured shape, reproduced here with
 * a real Chrome:
 *
 *   record names a port that died days ago -> refused -> a second Chrome is spawned
 *   onto the same profile -> the profile lock kills it in ~60ms with exit code 21 ->
 *   `launch-failed`, forever.
 *
 * The live browser holding that profile was always adoptable; the strong channel that
 * proves it (pid owns the port AND its command line names our profile) excluded the
 * configured port by construction, so nothing ever asked.
 *
 * ## What each section proves
 *
 * - **A** the deadlock, before and after, in one run and with one instrument: the
 *   record-only attempt on the configured port, the end-to-end `open()` that used to
 *   fail, and the same `open()` now adopting with the browser count unchanged.
 * - **A-control** `requireOwnership = true` still means what it always did: when the
 *   record DOES name the answering endpoint, that path alone adopts.
 * - **B** identity is not loosened. A live CDP browser that is not ours is still
 *   refused, and the counting probe shows the CDP socket is never even opened.
 * - **B-unknown** the two "ownership is unknown" answers now agree, in the conservative
 *   direction: unknown is a refusal on both the adoption and the launch path.
 *
 * The user's own profile and their browser are never touched: every Chrome here gets a
 * fresh throwaway profile in the temp directory.
 *
 * Usage:
 *   node --experimental-transform-types scripts/verify-adoption-port.mjs
 *
 * Exit code is 0 only when every check passes.
 * @module
 */

import { execFile, spawn } from 'node:child_process'
import { createServer as createNetServer } from 'node:net'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'

const CHROME = process.env.SIDEBROWSER_CHROME ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe'
const HEADLESS = process.env.SIDEBROWSER_HEADLESS !== '0'
const RECORD = '.dsh-cdp-endpoint.json'

const started = []
const dirs = []
const servers = []
let failures = 0

/** Print one check and remember whether it passed. */
function check(name, passed, detail) {
  const mark = passed ? 'PASS' : 'FAIL'
  if (!passed) failures += 1
  console.log(`  [${mark}] ${name}${detail === undefined ? '' : ` — ${detail}`}`)
}

/** One measured number, always printed, so a claim can be read off the run. */
function note(text) {
  console.log(`         ${text}`)
}

/** Run a command and hand back its stdout, or '' when it fails. */
async function capture(command, args, timeout = 20_000) {
  return await new Promise(resolve => {
    try {
      execFile(command, args, { timeout, maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (error, stdout) => {
        resolve(error === null ? String(stdout) : '')
      })
    } catch {
      resolve('')
    }
  })
}

/**
 * Top-level browser processes holding a profile: the rows with no `--type=`.
 *
 * Counting every process that names the profile is wrong: Chrome hands its own
 * switches to each child, so one browser is five matching rows. A renderer also
 * repeats `--remote-debugging-port`, so the flag alone identifies nothing.
 * @param profile - the profile directory to look for.
 */
async function browserCountFor(profile) {
  const script = 'Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -ne $null }'
    + ' | ForEach-Object { "$($_.ProcessId)`t$($_.CommandLine)" }'
  const lines = (await capture('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script])).split(/\r?\n/)
  const wanted = profile.replace(/[\\/]+$/, '').toLowerCase()
  return lines.filter(line => {
    const tab = line.indexOf('\t')
    if (tab <= 0) return false
    const command = line.slice(tab + 1)
    if (command.includes('--type=')) return false
    const dir = /--user-data-dir=(?:"([^"]*)"|(\S+))/.exec(command)
    const named = dir?.[1] ?? dir?.[2]
    return named !== undefined && named.replace(/[\\/]+$/, '').toLowerCase() === wanted
  }).length
}

/** A loopback port nothing is using right now. */
async function freePort() {
  const server = createNetServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address()
  await new Promise(resolve => { server.close(resolve) })
  return port
}

/** Whether a port answers like a debugging port. */
async function answers(port) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/version`)
    return response.ok
  } catch {
    return false
  }
}

/** Start a real Chrome against a profile and remember it for cleanup. */
function startChrome(profile, port, ...urls) {
  const args = [
    ...(port === undefined ? [] : [`--remote-debugging-port=${port}`]),
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    ...(HEADLESS ? ['--headless=new'] : []),
    ...urls,
  ]
  const child = spawn(CHROME, args, { stdio: 'ignore', detached: false })
  started.push(child)
  return child
}

/** Wait for `/json/version` on a port to answer, and hand back its WebSocket URL. */
async function waitForEndpoint(port, budgetMs = 20_000) {
  const deadline = Date.now() + budgetMs
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`)
      if (response.ok) {
        const body = await response.json()
        if (typeof body.webSocketDebuggerUrl === 'string' && body.webSocketDebuggerUrl !== '') return body.webSocketDebuggerUrl
      }
    } catch { /* not listening yet */ }
    await new Promise(resolve => { setTimeout(resolve, 100) })
  }
  return undefined
}

/** A tiny page whose title nothing else would produce, so takeover is unambiguous. */
async function serveMarkerPage() {
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html' })
    response.end('<!doctype html><title>PRE-EXISTING-TAB</title><h1>already open</h1>')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  servers.push(server)
  return { port: server.address().port, url: `http://127.0.0.1:${server.address().port}/marker` }
}

/** A throwaway profile directory. */
async function makeProfile(label) {
  const dir = await mkdtemp(join(tmpdir(), `dsh-${label}-`))
  dirs.push(dir)
  return dir
}

/** Write a recorded endpoint into a profile, as `recordEndpoint` does. */
async function writeRecord(dir, webSocketDebuggerUrl) {
  await writeFile(join(dir, RECORD), JSON.stringify({ webSocketDebuggerUrl, recordedAt: new Date().toISOString() }), 'utf8')
}

/**
 * A fake CDP browser, so the number of CDP connections can be COUNTED.
 *
 * A real Chrome reports nothing about how many clients asked to attach, and "was the
 * stranger handed a request at all" is the whole question in section B. `/json/version`
 * answers on one port; the socket on another counts upgrade attempts and then refuses,
 * so `CdpClient.connect` fails deterministically while the attempt is still observable.
 * @param id - the identifier it puts in its WebSocket path.
 */
async function countingBrowser(id) {
  let attempts = 0
  const socket = createServer()
  socket.on('upgrade', (_request, connection) => {
    attempts += 1
    connection.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
  })
  const socketPort = await listen(socket)
  const wsUrl = `ws://127.0.0.1:${socketPort}/devtools/browser/${id}`
  const version = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ webSocketDebuggerUrl: wsUrl }))
  })
  const versionPort = await listen(version)
  return { versionPort, wsUrl, socketAttempts: () => attempts }
}

/** Serve one HTTP server on an ephemeral loopback port and remember it for cleanup. */
async function listen(server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  servers.push(server)
  return server.address().port
}

/** A Chrome command line for a profile and port, shaped as the listing reports it. */
function chromeCommandLine(dir, port) {
  return `"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" --remote-debugging-port=${port} --user-data-dir="${dir}" --no-first-run`
}

/** A driver, wired to the pieces this script controls. */
async function makeDriver(profile, options = {}) {
  const { BrowserDriver } = await import('../src/browser/driver.ts')
  return new BrowserDriver({ headless: HEADLESS, userDataDir: profile, executablePath: CHROME, ...options })
}

/** Call the private adoption probe, as the tests and the board evidence do. */
async function probeAdoption(driver, configured, dir) {
  const adopt = driver.adoptRunningBrowser.bind(driver)
  return await adopt(configured, dir)
}

/** Call the private connect probe, to state which evidence was sufficient. */
async function probeConnect(driver, port, dir, requireOwnership, ownerPid) {
  const connect = driver.tryConnect.bind(driver)
  return await connect(port, dir, requireOwnership, undefined, ownerPid)
}

async function run() {
  console.log(`\n=== A. an explicit port + a record that names a dead port (the residual deadlock) ===`)
  {
    const profile = await makeProfile('adopt-port')
    const page = await serveMarkerPage()
    const port = await freePort()
    startChrome(profile, port, page.url)
    const liveUrl = await waitForEndpoint(port)
    check('a real browser holds the profile on the explicit port', liveUrl !== undefined, `port ${port}`)
    if (liveUrl === undefined) throw new Error('the browser never opened its debugging port')

    // The record as the user's machine had it: a port that died days ago.
    const deadPort = await freePort()
    await writeRecord(profile, `ws://127.0.0.1:${deadPort}/devtools/browser/56b46706-dead-eleven-days`)
    note(`record names port ${deadPort}; answering: ${await answers(deadPort) ? 'YES' : 'NO (dead)'}`)

    // BEFORE, half one: the record-only attempt — the ONLY thing the pre-fix code did
    // with a configured port. It is reproduced on the current code by asking for exactly
    // that one proof, so the two halves below differ only in which evidence was allowed.
    const before = await makeDriver(profile, { port })
    const recordOnly = await probeConnect(before, port, profile, true)
    check('the record alone refuses the live browser', recordOnly === undefined, 'the record names a port that died days ago')
    await before.dispose()

    // BEFORE, half two: end to end, with the strong channel suppressed — which is
    // precisely what the pre-fix candidate list achieved, because the listing channel
    // excluded the configured port by construction.
    const beforeDriver = await makeDriver(profile, { port })
    beforeDriver.profileHolder = async () => undefined
    const countBefore = await browserCountFor(profile)
    const startedAt = Date.now()
    let beforeError
    try {
      // `open` and not `listTabs`: only the `requireClient` path attaches and surfaces
      // the failure, and it is the call the panel makes.
      await beforeDriver.open('about:blank')
    } catch (thrown) {
      beforeError = thrown
    }
    const beforeMs = Date.now() - startedAt
    note(`[BEFORE] open() with the configured port: failed after ${beforeMs}ms, code=${beforeError?.code ?? 'none'}`)
    note(`[BEFORE] message: ${String(beforeError?.message ?? 'no error').slice(0, 150)}`)
    check('without the ownership channel the configured port is a dead end', beforeError !== undefined, `code=${beforeError?.code ?? 'none'}`)
    check('and it reports the profile lock, not a port that never opened', String(beforeError?.message ?? '').includes('exit code 21') && !String(beforeError?.message ?? '').includes('did not open'))
    await beforeDriver.dispose()

    // AFTER: the same profile, the same stale record, the same explicit port — and the
    // unmodified driver, which may now fall back to socket ownership.
    const after = await makeDriver(profile, { port })
    const countBeforeAdopt = await browserCountFor(profile)
    const adoptAt = Date.now()
    let afterError
    try {
      await after.open('about:blank')
    } catch (thrown) {
      afterError = thrown
    }
    const afterMs = Date.now() - adoptAt
    const tabs = afterError === undefined ? await after.listTabs() : []
    const tookOver = tabs.some(tab => tab.url === page.url)
    const countAfter = await browserCountFor(profile)
    note(`[AFTER]  open() with the configured port: ${afterError === undefined ? 'adopted' : 'failed'} after ${afterMs}ms, browsers before=${countBeforeAdopt} after=${countAfter}`)
    check('the configured port adopts the live browser through socket ownership', afterError === undefined, afterError === undefined ? `in ${afterMs}ms` : String(afterError?.message ?? '').slice(0, 150))
    check('and no second browser was started', countAfter === countBeforeAdopt, `browsers before=${countBeforeAdopt} after=${countAfter}`)
    check('the tab that was already open came across', tookOver, tabs.map(tab => tab.url).join(', ').slice(0, 120))

    // The adoption also repairs the file that was the deadlock: the next restart has a
    // fresh record to compare against.
    const repaired = JSON.parse(await readFile(join(profile, RECORD), 'utf8'))
    check('the stale record was rewritten by the adoption', typeof repaired.webSocketDebuggerUrl === 'string' && repaired.webSocketDebuggerUrl !== `ws://127.0.0.1:${deadPort}/devtools/browser/56b46706-dead-eleven-days`, String(repaired.webSocketDebuggerUrl).slice(0, 90))
    check('and it names the endpoint that is live now', String(repaired.webSocketDebuggerUrl).endsWith(new URL(liveUrl).pathname))

    // A-control: requirement 2 — `requireOwnership = true` still means what it did.
    const recordOnlyAgain = await probeConnect(after, port, profile, true)
    check('a record that names the answering endpoint still adopts on that proof alone', recordOnlyAgain !== undefined, 'control: only the record changed')
    await after.dispose()

    check('disposing the driver leaves the adopted browser running', await browserCountFor(profile) === countBefore, `browsers=${countBefore}`)
  }

  console.log(`\n=== B. a live CDP browser that is not ours is still refused ===`)
  {
    // A REAL Chrome, on a REAL port, speaking REAL CDP, holding a DIFFERENT profile.
    const foreign = await makeProfile('adopt-port-foreign')
    const port = await freePort()
    startChrome(foreign, port)
    const foreignUrl = await waitForEndpoint(port)
    check('the foreign browser answers CDP', foreignUrl !== undefined, `port ${port}`)

    // Our profile: a record naming a port that died, and no browser holding it — so the
    // listing channel has nothing to prove either.
    const ours = await makeProfile('adopt-port-ours')
    const deadPort = await freePort()
    await writeRecord(ours, `ws://127.0.0.1:${deadPort}/devtools/browser/ours-but-dead`)

    const driver = await makeDriver(ours, { port })
    const targetsBefore = await fetch(`http://127.0.0.1:${port}/json/list`).then(response => response.json()).then(list => list.length)
    const adopted = await probeAdoption(driver, port, ours)
    const targetsAfter = await fetch(`http://127.0.0.1:${port}/json/list`).then(response => response.json()).then(list => list.length)
    check('the foreign browser was refused on the configured port', adopted === undefined, 'neither the record nor the listing names it')
    check('and nothing was opened in the foreign browser', targetsAfter === targetsBefore, `targets before=${targetsBefore} after=${targetsAfter}`)
    await driver.dispose()
  }

  console.log(`\n=== B. the CDP socket is never opened when the ownership proof is missing ===`)
  {
    // The counting probe: `/json/version` answers perfectly, and the socket records every
    // attempt to attach. A real Chrome cannot report this, which is why the refusal is
    // measured here on a listener that can.
    const browser = await countingBrowser('a-stranger')
    const ours = await makeProfile('adopt-port-counting')
    await writeRecord(ours, `ws://127.0.0.1:${await freePort()}/devtools/browser/ours-but-dead`)

    // The listing CLAIMS the port on our profile's behalf — a command line is only a
    // claim; see the module header — while the socket belongs to somebody else.
    const { setPortOwnerResolver } = await import('../src/browser/driver.ts')
    const foreignOwner = await makeDriver(ours, { port: browser.versionPort })
    setPortOwnerResolver(async () => 4321)
    foreignOwner.profileHolder = async () => ({ pid: 32060, port: browser.versionPort })
    const refused = await probeAdoption(foreignOwner, browser.versionPort, ours)
    check('a claim on the profile plus somebody else owning the socket is refused', refused === undefined, 'the record does not name it either')
    check('so the stranger was never handed a CDP request', browser.socketAttempts() === 0, `socket attempts=${browser.socketAttempts()}`)
    await foreignOwner.dispose()

    // B-unknown: the ownership answer that started this section. Both directions of the
    // check now agree that "unknown" is a refusal, so a browser this machine cannot
    // attribute is not driven — and the refusal is named for what it is.
    const blind = await makeDriver(ours, { port: browser.versionPort })
    setPortOwnerResolver(async () => undefined)
    blind.profileHolder = async () => ({ pid: 32060, port: browser.versionPort })
    const blindAdopt = await probeAdoption(blind, browser.versionPort, ours)
    check('an unreadable ownership listing is a refusal, not a pass', blindAdopt === undefined, 'the two checks no longer disagree about "unknown"')
    check('and the stranger was still never handed a CDP request', browser.socketAttempts() === 0, `socket attempts=${browser.socketAttempts()}`)

    const reason = await blind.ownershipUnreadable(browser.versionPort, ours, 32060)
    check('the launch path names the listing as the reason instead of blaming the clock', typeof reason === 'string' && reason.includes('reports no owning process'), String(reason ?? 'no reason').slice(0, 130))
    setPortOwnerResolver(undefined)
    await blind.dispose()
  }
}

try {
  await run()
} finally {
  const { setPortOwnerResolver } = await import('../src/browser/driver.ts')
  setPortOwnerResolver(undefined)
  for (const server of servers) server.close()
  for (const child of started) {
    if (child.pid !== undefined) await capture('taskkill', ['/PID', String(child.pid), '/T', '/F'], 10_000)
  }
  await new Promise(resolve => { setTimeout(resolve, 400) })
  for (const dir of dirs) await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`}\n`)
  process.exit(failures === 0 ? 0 : 1)
}
