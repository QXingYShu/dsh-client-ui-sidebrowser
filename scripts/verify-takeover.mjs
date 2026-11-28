/**
 * Real-Chrome verification of port takeover and of failing fast.
 *
 * ## What this proves, against real processes rather than stubs
 *
 * The defect being fixed was never visible to a unit test: it needed a browser that
 * outlives the Host, a profile whose record had gone stale, and a second Chrome that
 * dies on the profile lock. All three are reproduced here with a real Chrome and its
 * own throwaway profile — the user's live profile and their browser are never touched.
 *
 * - **A2** the exact deadlock: a live browser on an EXPLICIT port while the profile's
 *   `.dsh-cdp-endpoint.json` names a port that died days ago. Adoption used to compare
 *   the live endpoint against that stale name, refuse, and spawn a second Chrome that
 *   the lock killed in 61ms — forever, with no way out but deleting the file by hand.
 * - **A3** the other durable channel: a browser started on port 0, whose port and
 *   generated endpoint path survive in `DevToolsActivePort` in the profile.
 * - **A4** the record is written after a launch, which is the half that made the
 *   deadlock unrepairable — only a successful connect wrote it, and the launch path
 *   did not ask for the write.
 * - **B** a profile genuinely held by a browser with no debug port: Chrome must be
 *   reported dead at once, with its exit code, instead of being waited on for 30s and
 *   then reported as a port that never opened.
 * - **C** a real, live, CDP-speaking browser that is NOT ours must still be refused.
 *
 * Every takeover assertion counts browser processes before and after. A "takeover"
 * that quietly started a second browser would otherwise look identical to one that
 * worked, because both end with a usable driver.
 *
 * Usage:
 *   node --experimental-transform-types scripts/verify-takeover.mjs
 *
 * Exit code is 0 only when every check passed. Set `SIDEBROWSER_CHROME` to use a
 * different browser, `SIDEBROWSER_HEADLESS=0` to watch the windows.
 */
import { execFile } from 'node:child_process'
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BrowserDriver } from '../src/browser/driver.ts'

const CHROME = process.env.SIDEBROWSER_CHROME ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe'
const HEADLESS = process.env.SIDEBROWSER_HEADLESS !== '0'
const RECORD = '.dsh-cdp-endpoint.json'
const ACTIVE_PORT = 'DevToolsActivePort'

/** Everything the run has to hand back. */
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

/** One line, always, so a reader can see the measured number. */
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
 * Live browser processes holding a profile: the ones with no `--type=`.
 *
 * Counting every process that carries the profile is wrong and was measured wrong: a
 * child carries the parent's switches verbatim, so one Chrome is five matching rows.
 * A top-level browser process is the one without `--type=`.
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
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await new Promise(resolve => { server.once('listening', resolve) })
  const { port } = server.address()
  await new Promise(resolve => { server.close(resolve) })
  return port
}

/**
 * Start a real Chrome against a profile and remember it for cleanup.
 * @param profile - the profile directory.
 * @param port - the debug port, or undefined to start a browser offering no CDP at all.
 * @param urls - pages to open at startup.
 */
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

/** A tiny page with a title nothing else would produce, so takeover is unambiguous. */
async function serveMarkerPage() {
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html' })
    response.end('<!doctype html><title>PRE-EXISTING-TAB</title><h1>already open</h1>')
  })
  server.listen(0, '127.0.0.1')
  await new Promise(resolve => { server.once('listening', resolve) })
  servers.push(server)
  return { port: server.address().port, url: `http://127.0.0.1:${server.address().port}/marker` }
}

/** A throwaway profile directory. */
async function makeProfile(label) {
  const dir = await mkdtemp(join(tmpdir(), `dsh-${label}-`))
  dirs.push(dir)
  return dir
}

/**
 * Attach a brand-new driver to a profile through a public method.
 *
 * `open` is the trigger on purpose: it is the call the panel makes, and therefore the
 * one whose failure the user saw as a 503. `listTabs` would NOT do — it only resyncs an
 * already-connected client and returns an empty list without ever attaching, so a
 * script built on it reports "adoption succeeded" while nothing was adopted at all.
 * @param profile - the profile directory.
 * @param options - extra driver options.
 * @returns the driver and the tabs it tracks.
 */
async function attach(profile, options = {}) {
  const driver = new BrowserDriver({ headless: HEADLESS, userDataDir: profile, executablePath: CHROME, ...options })
  await driver.open('about:blank')
  const tabs = await driver.listTabs()
  return { driver, tabs }
}

async function run() {
  console.log(`\n=== A2. takeover when the profile record names a dead port (the user's deadlock) ===`)
  {
    const profile = await makeProfile('takeover-stale')
    const page = await serveMarkerPage()
    const port = await freePort()
    startChrome(profile, port, page.url)
    const liveUrl = await waitForEndpoint(port)
    check('a real browser is listening on the explicit port', liveUrl !== undefined, `port ${port}`)
    // The deadlock, verbatim: the profile's own record names a DIFFERENT, long-dead port.
    await writeFile(join(profile, RECORD), JSON.stringify({
      webSocketDebuggerUrl: 'ws://127.0.0.1:9372/devtools/browser/recorded-11-days-ago',
      recordedAt: '2026-10-05T15:04:54.000Z',
    }), 'utf8')
    note(`stale record names 9372; the live browser is on ${port}`)

    const before = await browserCountFor(profile)
    const { driver, tabs } = await attach(profile)
    const after = await browserCountFor(profile)
    check('adoption succeeded through the stale record', driver !== undefined)
    check('no second browser was started', after === before, `browsers before=${before} after=${after}`)
    const tookOver = tabs.some(tab => tab.url === page.url)
    check('the tab that was already open came across', tookOver, tabs.map(tab => tab.url).join(', ').slice(0, 120))
    // Disposal must not take the user's browser down with it: this driver never
    // spawned it, so it has no handle to kill.
    await driver.dispose()
    await new Promise(resolve => { setTimeout(resolve, 300) })
    check('disposing the driver leaves the adopted browser running', await browserCountFor(profile) === before)
  }

  console.log(`\n=== A3. takeover through DevToolsActivePort (a browser started on port 0) ===`)
  {
    const profile = await makeProfile('takeover-activeport')
    const page = await serveMarkerPage()
    startChrome(profile, 0, page.url)
    let file = undefined
    const deadline = Date.now() + 20_000
    while (Date.now() < deadline && file === undefined) {
      file = await readFile(join(profile, ACTIVE_PORT), 'utf8').catch(() => undefined)
      if (file === undefined) await new Promise(resolve => { setTimeout(resolve, 100) })
    }
    const [portLine, pathLine] = String(file ?? '').split(/\r?\n/)
    note(`DevToolsActivePort: port=${(portLine ?? '').trim()} path=${(pathLine ?? '').trim()}`)
    check('Chrome recorded the port it chose', Number(portLine) > 0)

    const before = await browserCountFor(profile)
    const { driver, tabs } = await attach(profile)
    const after = await browserCountFor(profile)
    check('adoption succeeded', driver !== undefined)
    check('no second browser was started', after === before, `browsers before=${before} after=${after}`)
    check('the tab that was already open came across', tabs.some(tab => tab.url === page.url))
    await driver.dispose()
  }

  console.log(`\n=== A4. a launch writes the profile record, so a restart can find it again ===`)
  {
    const profile = await makeProfile('takeover-record')
    const before = await browserCountFor(profile)
    const { driver } = await attach(profile)
    check('the driver launched its own browser', await browserCountFor(profile) > before)
    const record = await readFile(join(profile, RECORD), 'utf8').catch(() => undefined)
    check('the record was written by the launch path', record !== undefined, String(record ?? 'absent').slice(0, 110))
    if (record !== undefined) {
      const recorded = JSON.parse(record).webSocketDebuggerUrl
      const active = await readFile(join(profile, ACTIVE_PORT), 'utf8').catch(() => '')
      const activePath = String(active).split(/\r?\n/)[1]?.trim()
      // The record must name the browser that is actually running, not a remembered one.
      check('the record names the endpoint that is live now', typeof recorded === 'string' && recorded.endsWith(activePath ?? '\u0000'))
    }
    await driver.dispose()
  }

  console.log(`\n=== B. a locked profile with nothing to adopt fails immediately, with the real cause ===`)
  {
    const profile = await makeProfile('locked')
    // A browser holding the profile with NO debug port: there is nothing to take over,
    // which is the only case where starting a second Chrome is the right attempt — and
    // the one the profile lock then kills.
    startChrome(profile, undefined)
    await new Promise(resolve => { setTimeout(resolve, 3000) })
    const held = await browserCountFor(profile)
    check('a browser holds the profile and offers no debug port', held > 0, `browsers=${held}`)

    const driver = new BrowserDriver({ headless: HEADLESS, userDataDir: profile, executablePath: CHROME, port: await freePort() })
    const t0 = Date.now()
    let error
    try {
      // `open` and not `listTabs`: only the `requireClient` path attaches at all, and
      // only it surfaces the launch failure. `listTabs` returns an empty list without
      // ever spawning, which would make this check pass for the wrong reason.
      await driver.open('about:blank')
    } catch (thrown) {
      error = thrown
    }
    const elapsed = Date.now() - t0
    note(`failed after ${elapsed}ms with code=${error?.code ?? 'none'}`)
    note(`message: ${String(error?.message ?? error ?? 'no error')}`)
    check('it failed rather than hanging', elapsed < 8000, `${elapsed}ms (the old path waited 30000ms)`)
    check('the cause is reported as launch-failed', error?.code === 'launch-failed', `code=${error?.code ?? 'none'}`)
    check("Chrome's exit code is in the message", String(error?.message ?? '').includes('exit code 21'), String(error?.message ?? '').slice(0, 120))
    check('it is not misreported as a port that never opened', !String(error?.message ?? '').includes('did not open'))
    await driver.dispose()
  }

  console.log(`\n=== C. a live CDP browser that is not ours is still refused ===`)
  {
    // A REAL Chrome, on a REAL port, speaking REAL CDP — but holding a different
    // profile. It must not be adopted, however well it answers.
    const foreign = await makeProfile('foreign')
    const port = await freePort()
    startChrome(foreign, port)
    const foreignUrl = await waitForEndpoint(port)
    check('the foreign browser answers CDP', foreignUrl !== undefined, `port ${port}`)

    const ours = await makeProfile('ours')
    await writeFile(join(ours, RECORD), JSON.stringify({
      webSocketDebuggerUrl: 'ws://127.0.0.1:1/devtools/browser/ours',
      recordedAt: '2026-10-05T15:04:54.000Z',
    }), 'utf8')

    // The same refusal is driven through the private adoption probe below, and not
    // through `open`: with an explicit port and a profile nobody holds, `open` would
    // fall through to spawning a Chrome on a port that is already taken, and Chrome's
    // behaviour there is a different question from "is this browser ours". The public
    // surface IS covered — A2/A3 adopt through `open`, B fails through `open`.
    const refuse = async () => {
      const driver = new BrowserDriver({ headless: HEADLESS, userDataDir: ours, executablePath: CHROME, port })
      const adopt = driver.adoptRunningBrowser.bind(driver)
      const client = await adopt(port, ours)
      await driver.dispose()
      return client
    }
    const refused = await refuse()
    check('the foreign browser was refused', refused === undefined, 'our record does not name its endpoint')

    // The control: the same browser, the same port, and now the record names it. That
    // isolates the mismatch as the cause — otherwise "refused" could just mean the port
    // was unreachable.
    await writeFile(join(ours, RECORD), JSON.stringify({ webSocketDebuggerUrl: foreignUrl }), 'utf8')
    const accepted = await refuse()
    check('the same browser is accepted once the record names it', accepted !== undefined, 'control: only the record changed')
  }
}

try {
  await run()
} finally {
  for (const server of servers) server.close()
  for (const child of started) {
    if (child.pid !== undefined) await capture('taskkill', ['/PID', String(child.pid), '/T', '/F'], 10_000)
  }
  await new Promise(resolve => { setTimeout(resolve, 400) })
  for (const dir of dirs) await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`}\n`)
  process.exit(failures === 0 ? 0 : 1)
}
