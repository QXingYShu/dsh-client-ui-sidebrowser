/**
 * Real-Chrome verification of the three ownership defects that refused adoptable browsers.
 *
 * ## Why this needs real Chrome
 *
 * Every defect here is a disagreement about what the OPERATING SYSTEM can see, so a
 * stubbed listing would prove nothing: the fixes turn on a real pid owning a real socket,
 * and on a real browser answering on it. Each scene therefore uses its own throwaway
 * profile and its own port. The user's live profile and their running browser are never
 * touched.
 *
 * - **A (F-A, a regression)** when the socket listing cannot be read, the driver refused
 *   the browser it had just spawned. Measured on the pre-fix code: `open FAILED in 671ms
 *   -> launch-failed: a browser is answering on port 8178, but 'netstat -ano' reports no
 *   owning process for it`, on a launch that was working. A1/A2 show the legacy rule
 *   failing and the shipped rule working, in one process against the same instrument.
 * - **A3** the other half, and the reason the fix is allowed to exist: the loosening is
 *   bounded to the child this driver spawned. A stranger answering on the same port is
 *   still refused — the endpoint names its own browser process, and it is not our pid.
 * - **B (F-B)** a live browser started on `--remote-debugging-port=0` whose
 *   `DevToolsActivePort` was removed. Its command line names no port, so the holder was
 *   discarded for saying `0` and the launch died on the profile lock. Measured on the
 *   pre-fix code: `[A file-missing] REFUSED in 495ms`, browser alive throughout.
 * - **C (F-C)** the same live browser with a `DevToolsActivePort` that keeps the right
 *   port and names a path the dead browser took with it. The file-based proof fails —
 *   correctly — and the socket-ownership proof for the SAME port used to be skipped as a
 *   duplicate, so the browser was never adopted. Measured pre-fix: `[B stale-path]
 *   REFUSED in 456ms`.
 *
 * The two legacy controls re-express the pre-fix decisions over the SAME private methods
 * the shipped code uses (`driver.profileHolder`, `driver.tryConnect`,
 * `driver.portOwnedBy`), so "before" and "after" differ in the decision and nothing else.
 *
 * Usage:
 *   node --experimental-transform-types scripts/verify-ownership-refusal.mjs
 *
 * Exit code is 0 only when every check passed.
 */
import { execFile, spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BrowserDriver, setPortListingResolver } from '../src/browser/driver.ts'

const CHROME = process.env.SIDEBROWSER_CHROME ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe'
const HEADLESS = process.env.SIDEBROWSER_HEADLESS !== '0'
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

/** Live browser processes holding a profile: the ones without `--type=`. */
async function browserCountFor(profile) {
  const script = 'Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -ne $null }'
    + ' | ForEach-Object { "$($_.ProcessId)`t$($_.CommandLine)" }'
  const listing = await capture('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script])
  const wanted = profile.replace(/[\\/]+$/, '').toLowerCase()
  let count = 0
  for (const line of listing.split(/\r?\n/)) {
    if (line.includes('--type=')) continue
    const match = /--user-data-dir=(?:"([^"]*)"|(\S+))/.exec(line)
    const dir = match?.[1] ?? match?.[2]
    if (dir === undefined) continue
    if (dir.replace(/[\\/]+$/, '').toLowerCase() === wanted) count += 1
  }
  return count
}

/** The pid of the top-level browser process holding a profile. */
async function browserPidFor(profile) {
  const script = 'Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -ne $null }'
    + ' | ForEach-Object { "$($_.ProcessId)`t$($_.CommandLine)" }'
  const listing = await capture('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script])
  const wanted = profile.replace(/[\\/]+$/, '').toLowerCase()
  for (const line of listing.split(/\r?\n/)) {
    if (line.includes('--type=')) continue
    const match = /--user-data-dir=(?:"([^"]*)"|(\S+))/.exec(line)
    const dir = match?.[1] ?? match?.[2]
    if (dir === undefined) continue
    if (dir.replace(/[\\/]+$/, '').toLowerCase() !== wanted) continue
    const pid = Number(line.split('\t')[0])
    if (Number.isInteger(pid)) return pid
  }
  return undefined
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
 * @param port - the debug port; 0 lets Chrome choose, which is what this driver does.
 * @param urls - pages to open at startup.
 */
function startChrome(profile, port, ...urls) {
  const child = spawn(CHROME, [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    ...(HEADLESS ? ['--headless=new'] : []),
    ...urls,
  ], { stdio: 'ignore', detached: false })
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
  const { port } = server.address()
  return { port, url: `http://127.0.0.1:${port}/marker` }
}

/** A throwaway profile directory. */
async function makeProfile(label) {
  const dir = await mkdtemp(join(tmpdir(), `dsh-${label}-`))
  dirs.push(dir)
  return dir
}

/** One read of the port Chrome records for a port-0 profile. */
async function readActivePortOnce(profile) {
  try {
    const text = await readFile(join(profile, ACTIVE_PORT), 'utf8')
    const [portLine, pathLine] = text.split(/\r?\n/)
    const port = Number((portLine ?? '').trim())
    const socketPath = (pathLine ?? '').trim()
    if (!Number.isInteger(port) || port <= 0 || port > 65_535) return undefined
    if (socketPath === '') return undefined
    return { port, socketPath }
  } catch {
    return undefined
  }
}

/** The same read, waiting for a browser that has not written it yet. */
async function waitForActivePort(profile, budgetMs = 20_000) {
  const deadline = Date.now() + budgetMs
  while (Date.now() < deadline) {
    const active = await readActivePortOnce(profile)
    if (active !== undefined) return active
    await new Promise(resolve => { setTimeout(resolve, 50) })
  }
  return undefined
}

/** Run one `open` and hand back what it did, so both rules are measured the same way. */
async function openOutcome(driver) {
  const began = Date.now()
  try {
    await driver.open('about:blank')
    return { ok: true, ms: Date.now() - began }
  } catch (error) {
    return { ok: false, ms: Date.now() - began, code: error?.code, message: String(error?.message ?? error) }
  }
}

/**
 * Attach a fresh driver, reporting a failure instead of aborting the run.
 *
 * A thrown scene would otherwise end the process before the checks it never reached —
 * measured while mutation-checking, where the gate printed `ALL CHECKS PASSED` for a
 * launch that had thrown.
 */
async function attachOutcome(profile, options = {}) {
  const began = Date.now()
  const driver = new BrowserDriver({ headless: HEADLESS, userDataDir: profile, executablePath: CHROME, ...options })
  let tabs = []
  try {
    await driver.open('about:blank')
    tabs = await driver.listTabs()
    return { ok: true, ms: Date.now() - began, driver, tabs }
  } catch (error) {
    return { ok: false, ms: Date.now() - began, driver, tabs, code: error?.code, message: String(error?.message ?? error) }
  }
}

/** The pre-fix launch rule: only the OS listing could attribute a port to the child. */
function useStrictOnlyOwnership(driver) {
  driver.portOwnershipHolds = async (port, ownerPid) => await driver.portOwnedBy(port, ownerPid)
}

/**
 * The pre-fix adoption rule, over the same private methods the shipped one uses.
 *
 * Two differences, both of them the defects: a holder whose command line says `=0` was
 * discarded rather than looked up by pid, and a holder candidate was skipped whenever an
 * `active-port` candidate already claimed the same port.
 */
async function adoptTheOldWay(driver, configured, userDataDir) {
  if (configured !== undefined) {
    const client = await driver.tryConnect(configured, userDataDir, true)
    if (client !== undefined) return client
  }
  const candidates = []
  const active = await readActivePortOnce(userDataDir)
  if (active !== undefined && active.port !== configured) {
    candidates.push({ port: active.port, proof: 'active-port', socketPath: active.socketPath })
  }
  const holder = await driver.profileHolder(userDataDir)
  if (holder !== undefined && holder.port > 0 && !candidates.some(candidate => candidate.port === holder.port)) {
    candidates.push({ port: holder.port, proof: 'holder', ownerPid: holder.pid })
  }
  for (const candidate of candidates) {
    const client = await driver.tryConnect(
      candidate.port,
      userDataDir,
      candidate.proof === 'active-port',
      candidate.socketPath,
      candidate.ownerPid,
    )
    if (client !== undefined) return client
  }
  return undefined
}

/** A driver whose adoption is the pre-fix rule. */
function legacyDriverFor(profile, options = {}) {
  const driver = new BrowserDriver({ headless: HEADLESS, userDataDir: profile, executablePath: CHROME, ...options })
  driver.adoptRunningBrowser = (configured, userDataDir) => adoptTheOldWay(driver, configured, userDataDir)
  return driver
}

/** A live browser on port 0 holding a profile, with a marker page already open in it. */
async function livePortZeroBrowser(label, markerUrl) {
  const profile = await makeProfile(label)
  startChrome(profile, 0, markerUrl)
  const active = await waitForActivePort(profile)
  const url = active === undefined ? undefined : await waitForEndpoint(active.port)
  return { profile, active, url }
}

async function run() {
  const page = await serveMarkerPage()

  console.log(`\n=== A. an unreadable ownership listing must not refuse our own browser ===`)
  {
    // The machine shape the reviewer reproduced: the listing tool answers, but reports no
    // owner for any port. Every port is therefore "unknown" in both directions.
    setPortListingResolver(async () => [])
    note("listing resolver: returns no rows — every owner is 'unknown'")

    {
      const profile = await makeProfile('ownership-legacy-port0')
      const driver = new BrowserDriver({ headless: HEADLESS, userDataDir: profile, executablePath: CHROME })
      useStrictOnlyOwnership(driver)
      const outcome = await openOutcome(driver)
      note(`A1 legacy (listing-only): open ${outcome.ok ? 'OK' : 'FAILED'} in ${outcome.ms}ms${outcome.ok ? '' : ` -> code=${outcome.code}`}`)
      note(`message: ${String(outcome.message ?? '').slice(0, 170)}`)
      check(
        'A1 the pre-fix rule refused the browser it had just spawned',
        !outcome.ok && outcome.code === 'launch-failed' && String(outcome.message).includes('reports no owning process'),
        `${outcome.ms}ms`,
      )
      check('A1 it was not misreported as a port that never opened', !String(outcome.message ?? '').includes('did not open'))
      await driver.dispose()
    }

    {
      const profile = await makeProfile('ownership-fixed-port0')
      const before = await browserCountFor(profile)
      const outcome = await attachOutcome(profile)
      const after = await browserCountFor(profile)
      note(`A1 shipped: ${outcome.ok ? 'attached' : 'FAILED'} in ${outcome.ms}ms`)
      if (!outcome.ok) note(`message: ${String(outcome.message ?? '').slice(0, 170)}`)
      check('A1 the shipped rule starts its own browser with the listing unreadable', outcome.ok === true, `code=${outcome.code ?? 'none'}`)
      check('A1 it opened a tab', (outcome.tabs?.length ?? 0) > 0, `${outcome.tabs?.length ?? 0} tab(s)`)
      check('A1 exactly one browser holds the new profile', after === 1, `before=${before} after=${after}`)
      note(`tabs: ${(outcome.tabs ?? []).map(tab => tab.url).join(', ')}`)
      await outcome.driver?.dispose()
    }

    {
      const port = await freePort()
      const profile = await makeProfile('ownership-legacy-explicit')
      const driver = new BrowserDriver({ headless: HEADLESS, userDataDir: profile, executablePath: CHROME, port })
      useStrictOnlyOwnership(driver)
      const outcome = await openOutcome(driver)
      note(`A2 legacy (explicit port ${port}, listing-only): open ${outcome.ok ? 'OK' : 'FAILED'} in ${outcome.ms}ms -> code=${outcome.code}`)
      check('A2 the pre-fix rule refused it on an explicit port too', !outcome.ok && outcome.code === 'launch-failed', `${outcome.ms}ms`)
      await driver.dispose()
    }

    {
      const port = await freePort()
      const profile = await makeProfile('ownership-fixed-explicit')
      const outcome = await attachOutcome(profile, { port })
      note(`A2 shipped (explicit port ${port}): ${outcome.ok ? 'attached' : 'FAILED'} in ${outcome.ms}ms`)
      check('A2 the shipped rule starts it on an explicit port', outcome.ok === true && (outcome.tabs?.length ?? 0) > 0, `code=${outcome.code ?? 'none'}`)
      await outcome.driver?.dispose()
    }

    {
      // The control that keeps the loosening honest. A REAL Chrome holds the port this
      // driver is told to use, on a profile that is not ours. The listing is unreadable
      // here too, so nothing but the endpoint's own answer can separate them — and the
      // endpoint reports a browser pid that is not the child we spawned.
      const strangerProfile = await makeProfile('ownership-stranger')
      const strangerPort = await freePort()
      startChrome(strangerProfile, strangerPort)
      const strangerUrl = await waitForEndpoint(strangerPort)
      check('A3 the stranger answers CDP', strangerUrl !== undefined, `port ${strangerPort}`)

      const strangerPid = await browserPidFor(strangerProfile)
      note(`A3 the stranger's own browser pid: ${strangerPid}`)

      const ours = await makeProfile('ownership-ours')
      // A record that names a dead endpoint, so the record channel refuses the stranger
      // for its own reason and the launch reaches the wait with nothing adopted. Without
      // it an ABSENT record is deliberately permissive and would adopt the stranger —
      // that direction predates this work and is a separate, documented decision.
      await writeFile(join(ours, '.dsh-cdp-endpoint.json'), JSON.stringify({
        webSocketDebuggerUrl: 'ws://127.0.0.1:1/devtools/browser/not-ours',
        recordedAt: '2026-10-05T15:04:54.000Z',
      }), 'utf8')

      const driver = new BrowserDriver({ headless: HEADLESS, userDataDir: ours, executablePath: CHROME, port: strangerPort })
      // The discriminator itself, asked directly: the endpoint names its own browser
      // process, so it answers true for the process it really is and false for ours.
      check(
        'A3 the endpoint claims the stranger as its own browser process',
        await driver.childOwnsPort(strangerPort, strangerPid) === true,
        `asked for pid ${strangerPid}`,
      )
      check(
        'A3 the same endpoint does not claim a pid that is not its own',
        await driver.childOwnsPort(strangerPort, strangerPid + 1) === false,
        `asked for pid ${strangerPid + 1}`,
      )

      const outcome = await openOutcome(driver)
      note(`A3 ours (port ${strangerPort} taken, listing unreadable): open ${outcome.ok ? 'OK' : 'FAILED'} in ${outcome.ms}ms -> code=${outcome.code}`)
      note(`message: ${String(outcome.message ?? '').slice(0, 170)}`)
      check('A3 a stranger on the port is still refused', !outcome.ok && outcome.code === 'launch-failed', `${outcome.ms}ms`)
      check('A3 the refusal names the ownership test rather than a stranger\'s browser', String(outcome.message ?? '').includes('reports no owning process'))
      check('A3 it is not misreported as a port that never opened', !String(outcome.message ?? '').includes('did not open'))
      await driver.dispose()
      check('A3 the stranger is still answering CDP of its own', await waitForEndpoint(strangerPort, 5_000) !== undefined)
    }

    setPortListingResolver(undefined)
  }

  console.log(`\n=== B. a deleted DevToolsActivePort must not strand a live browser ===`)
  {
    const scene = await livePortZeroBrowser('ownership-b-legacy', page.url)
    check('B the live port-0 browser is up', scene.url !== undefined, `port ${scene.active?.port}`)
    await rm(join(scene.profile, ACTIVE_PORT), { force: true })
    check('B its DevToolsActivePort is gone', await readActivePortOnce(scene.profile) === undefined)

    const driver = legacyDriverFor(scene.profile)
    const outcome = await openOutcome(driver)
    note(`B legacy (holder saying '=0' dropped): open ${outcome.ok ? 'OK' : 'FAILED'} in ${outcome.ms}ms -> code=${outcome.code}`)
    note(`message: ${String(outcome.message ?? '').slice(0, 170)}`)
    check(
      'B the pre-fix rule refused the browser that was live the whole time',
      !outcome.ok && outcome.code === 'launch-failed' && String(outcome.message).includes('exit code 21'),
      `${outcome.ms}ms`,
    )
    await driver.dispose()
    check('B the live browser survived that refusal', await browserCountFor(scene.profile) === 1)
  }

  {
    const scene = await livePortZeroBrowser('ownership-b-fixed', page.url)
    await rm(join(scene.profile, ACTIVE_PORT), { force: true })
    const before = await browserCountFor(scene.profile)
    const outcome = await attachOutcome(scene.profile)
    const after = await browserCountFor(scene.profile)
    note(`B shipped: ${outcome.ok ? 'adopted' : 'FAILED'} in ${outcome.ms}ms`)
    if (!outcome.ok) note(`message: ${String(outcome.message ?? '').slice(0, 170)}`)
    const urls = (outcome.tabs ?? []).map(tab => tab.url)
    check('B the browser is adopted with no file to read its port from', outcome.ok === true && urls.includes(page.url), `code=${outcome.code ?? 'none'} | ${urls.join(', ')}`)
    check('B no second browser was started', before === 1 && after === 1, `before=${before} after=${after}`)
    await outcome.driver?.dispose()
    // Nothing was spawned, so disposing must leave the adopted browser alone.
    check('B disposing the driver leaves the adopted browser running', await browserCountFor(scene.profile) === 1)
  }

  console.log(`\n=== C. a stale socket path in the file must not hide the pid proof ===`)
  {
    const scene = await livePortZeroBrowser('ownership-c-legacy', page.url)
    check('C the live port-0 browser is up', scene.url !== undefined, `port ${scene.active?.port}`)
    const livePath = new URL(scene.url).pathname
    await writeFile(
      join(scene.profile, ACTIVE_PORT),
      `${scene.active.port}\n/devtools/browser/00000000-dead-beef-0000-000000000000\n`,
      'utf8',
    )
    note(`C file names port ${scene.active.port} with a path the live browser does not answer on`)
    note(`C live endpoint path: ${livePath}`)

    const driver = legacyDriverFor(scene.profile)
    const outcome = await openOutcome(driver)
    note(`C legacy (same-port holder skipped as a duplicate): open ${outcome.ok ? 'OK' : 'FAILED'} in ${outcome.ms}ms -> code=${outcome.code}`)
    note(`message: ${String(outcome.message ?? '').slice(0, 170)}`)
    check(
      'C the pre-fix rule let one stale path line refuse it',
      !outcome.ok && outcome.code === 'launch-failed' && String(outcome.message).includes('exit code 21'),
      `${outcome.ms}ms`,
    )
    await driver.dispose()
    check('C the live browser survived that refusal', await browserCountFor(scene.profile) === 1)
    check('C the file really did name a stale path', livePath !== '/devtools/browser/00000000-dead-beef-0000-000000000000')
  }

  {
    const scene = await livePortZeroBrowser('ownership-c-fixed', page.url)
    await writeFile(
      join(scene.profile, ACTIVE_PORT),
      `${scene.active.port}\n/devtools/browser/00000000-dead-beef-0000-000000000000\n`,
      'utf8',
    )
    const before = await browserCountFor(scene.profile)
    const outcome = await attachOutcome(scene.profile)
    const after = await browserCountFor(scene.profile)
    note(`C shipped: ${outcome.ok ? 'adopted' : 'FAILED'} in ${outcome.ms}ms`)
    if (!outcome.ok) note(`message: ${String(outcome.message ?? '').slice(0, 170)}`)
    const urls = (outcome.tabs ?? []).map(tab => tab.url)
    check('C socket ownership adopts it despite the stale path', outcome.ok === true && urls.includes(page.url), `code=${outcome.code ?? 'none'} | ${urls.join(', ')}`)
    check('C no second browser was started', before === 1 && after === 1, `before=${before} after=${after}`)
    await outcome.driver?.dispose()
  }
}

try {
  await run()
} catch (error) {
  // A scene that throws must FAIL the run, not skip the checks it never reached. Without
  // this a mutation that makes `open` reject turned the whole gate into "ALL CHECKS
  // PASSED" with two lines of output — measured while mutation-checking the fix.
  failures += 1
  console.log(`\n  [FAIL] the run threw before finishing — ${String(error?.stack ?? error)}`)
} finally {
  setPortListingResolver(undefined)
  for (const server of servers) server.close()
  for (const child of started) {
    if (child.pid !== undefined) await capture('taskkill', ['/PID', String(child.pid), '/T', '/F'], 10_000)
  }
  await new Promise(resolve => { setTimeout(resolve, 400) })
  for (const dir of dirs) await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`}\n`)
  process.exit(failures === 0 ? 0 : 1)
}
