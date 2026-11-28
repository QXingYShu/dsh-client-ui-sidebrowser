/**
 * Real-browser verification of the three Round 2 findings closed in this change set:
 * the endpoint probe that could not see a port Node refuses, the process listing that
 * silently lost its name filter, and the port occupant that was reported as a timeout.
 *
 * ## What each scene proves, against real processes rather than stubs
 *
 * - **A** the endpoint probe. `fetch` refuses 19 ports (`bad port`) before any connection
 *   is attempted, so a browser that landed on one of them was healthy, holding the
 *   profile and answering — and invisible. The launch ran out the full 30s, reported
 *   `launch-timeout`, and left a working browser behind with no panel. This scene binds a
 *   real endpoint on such a port, shows the pre-fix probe failing to see it while the
 *   shipped one sees it, then starts a real Chrome onto one of those ports through
 *   `open()` — once with the pre-fix probe (30s, browser left behind) and once shipped.
 * - **B** the listing filter. `executablePath` is optional; when it was unset, the
 *   PowerShell name filter collapsed to nothing, so the listing covered every process on
 *   the machine and any process merely QUOTING the profile path in its arguments became a
 *   candidate holder. This scene runs an ordinary `node.exe` whose argv carries
 *   `--user-data-dir=<our profile> --remote-debugging-port=0` and which serves a
 *   CDP-shaped endpoint, then counts the CDP upgrades it receives.
 * - **C** the occupant. When the socket listing was READABLE and named a different
 *   process, the driver treated it as "nothing to say" and kept waiting, so the user paid
 *   ~30s for a timeout that blamed the clock. Readable-and-somebody-else's is positive
 *   evidence and now fails at once, naming the occupant.
 *
 * Every scene that can spawn a browser counts browser processes: an adoption that quietly
 * started a second browser looks identical to one that worked.
 *
 * ## Running it
 *
 *     node --experimental-transform-types scripts/verify-endpoint-probe.mjs
 *
 * The pre-fix controls wait out the real {@link LAUNCH_TIMEOUT_MS}; set
 * `SIDEBROWSER_SKIP_SLOW=1` to skip them and keep only the shipped behaviour.
 * `SIDEBROWSER_CHROME` picks a different browser, `SIDEBROWSER_HEADLESS=0` shows windows.
 * Exit code is 0 only when every check passed.
 */
import { execFile, spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const { BrowserDriver, portOwnerFrom, profileHolderFrom } = await import('../src/browser/driver.ts')

const CHROME = process.env.SIDEBROWSER_CHROME ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe'
const HEADLESS = process.env.SIDEBROWSER_HEADLESS !== '0'
const SKIP_SLOW = process.env.SIDEBROWSER_SKIP_SLOW === '1'
const RECORD = '.dsh-cdp-endpoint.json'

/**
 * Ports Node's `fetch` refuses. Several are tried because the scene needs one that is free
 * on this machine; taking one something else already holds would test the wrong thing.
 */
/**
 * The pid the driver is told it spawned, in the scenes where no browser is started at all.
 *
 * The occupancy question only needs a pid that is not the port's real owner, and this one
 * cannot be it: it is above every pid Windows hands out.
 */
const SPAWNED_PID_CLAIM = 999_999

const REFUSED_PORTS = [6566, 6666, 6000, 6665, 6667, 6668, 6669, 10080]

const started = []
const servers = []
const dirs = []
let failures = 0

function check(name, passed, detail) {
  const mark = passed ? 'PASS' : 'FAIL'
  if (!passed) failures += 1
  console.log(`  [${mark}] ${name}${detail === undefined ? '' : ` — ${detail}`}`)
}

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

/** Every process, as `pid<TAB>command line`. */
async function processListing() {
  const script = 'Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -ne $null }'
    + ' | ForEach-Object { "$($_.ProcessId)`t$($_.CommandLine)" }'
  return (await capture('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script])).split(/\r?\n/)
}

/** `netstat -ano` rows, the same listing the driver's own socket attribution reads. */
async function socketListing() {
  return (await capture('netstat', ['-ano'])).split(/\r?\n/)
}

/** Top-level browser processes holding a profile: those with no `--type=`. */
function browserCountIn(lines, profile) {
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

/**
 * Real Chrome/Edge processes holding a profile.
 *
 * The executable is matched by NAME anywhere in the command line rather than by parsing
 * the first token: a quoted Windows path contains spaces, so "the first token" is not the
 * executable, and a name can never appear in a node.exe argv by accident.
 */
function chromeCountIn(lines, profile) {
  const wanted = profile.replace(/[\\/]+$/, '').toLowerCase()
  const names = [...new Set([basename(CHROME).toLowerCase(), 'chrome.exe', 'msedge.exe'])]
  return lines.filter(line => {
    const tab = line.indexOf('\t')
    if (tab <= 0) return false
    const command = line.slice(tab + 1)
    if (command.includes('--type=')) return false
    const lowered = command.toLowerCase()
    if (!names.some(name => lowered.includes(name))) return false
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

/** Try to bind one specific port; undefined when something else already holds it. */
async function bindPort(port) {
  const server = createServer()
  return await new Promise(resolve => {
    server.once('error', () => { resolve(undefined) })
    server.listen(port, '127.0.0.1', () => { resolve(server) })
  })
}

/** A CDP-shaped endpoint on a port we hold: answers `/json/version`, counts upgrades. */
function serveEndpoint(server, id) {
  const state = { upgrades: 0, port: server.address().port, pid: process.pid }
  server.on('request', (request, response) => {
    if (request.url !== '/json/version') {
      response.writeHead(404)
      response.end('no')
      return
    }
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({
      Browser: 'Chrome/154.0.0.0',
      'Protocol-Version': '1.3',
      webSocketDebuggerUrl: `ws://127.0.0.1:${state.port}/devtools/browser/${id}`,
    }))
  })
  // Counted, never answered: the question is whether the driver decided this endpoint was
  // ours, and it only opens a WebSocket after that decision. A 403 makes the decision
  // observable as a count without needing a CDP peer.
  server.on('upgrade', (_request, connection) => {
    state.upgrades += 1
    connection.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
  })
  servers.push(server)
  return state
}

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
  return { port: server.address().port, url: `http://127.0.0.1:${server.address().port}/marker` }
}

async function makeProfile(label) {
  const dir = await mkdtemp(join(tmpdir(), `dsh-${label}-`))
  dirs.push(dir)
  return dir
}

/** The driver the panel builds: a profile and nothing else configured. */
function driverFor(profile, options = {}) {
  return new BrowserDriver({ headless: HEADLESS, userDataDir: profile, ...options })
}

/**
 * Attach a driver through the public method the panel uses, and never throw.
 *
 * `open` is the trigger on purpose: it is the call the panel makes, and therefore the one
 * whose failure the user saw as a 503. `listTabs` would NOT do — it only resyncs an
 * already-connected client and returns an empty list without ever attaching, so a script
 * built on it reports "adoption succeeded" while nothing was adopted at all.
 * A thrown scene would also let this gate print `ALL CHECKS PASSED` for a launch that
 * failed, which is what a vacuous green run looks like.
 */
async function attachOutcome(profile, options = {}) {
  const driver = driverFor(profile, options)
  const at = Date.now()
  try {
    await driver.open('about:blank')
    const tabs = await driver.listTabs()
    return { ok: true, ms: Date.now() - at, driver, tabs }
  } catch (error) {
    return { ok: false, ms: Date.now() - at, driver, tabs: [], code: error?.code, message: String(error?.message ?? error) }
  }
}

/**
 * The pre-fix endpoint probe: `fetch`, which refuses a bad port before connecting.
 *
 * Installed on the instance rather than in the module so the shipped probe and this one
 * meet the same scene in the same process. Assignment works because the driver calls it as
 * `this.endpointOn`.
 */
function useFetchProbe(driver) {
  driver.endpointOn = async port => {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`)
      if (!response.ok) return undefined
      const body = await response.json()
      return typeof body.webSocketDebuggerUrl === 'string' && body.webSocketDebuggerUrl !== '' ? body.webSocketDebuggerUrl : undefined
    } catch {
      return undefined
    }
  }
}

/**
 * The pre-fix occupancy rule: only an UNREADABLE listing had anything to say.
 *
 * Ownership that was readable — whether it named our child or a stranger — returned
 * `undefined`, which the wait loop reads as "keep waiting", so the launch ran out the full
 * timeout even when the port was demonstrably somebody else's.
 */
function useLegacyOccupancy(driver, listingText) {
  driver.ownershipUnreadable = async (requested, _userDataDir, ownerPid) => {
    if (ownerPid === undefined || requested === 0) return undefined
    if (await driver.endpointOn(requested) === undefined) return undefined
    const owner = portOwnerFrom(listingText, requested)
    if (owner !== undefined) return undefined
    return `a browser is answering on port ${requested}, but the listing reports no owning process for it`
  }
}

/** The pre-fix listing: no name filter at all. */
function useUnfilteredHolder(driver) {
  driver.profileHolder = async (userDataDir, _executable) => {
    const script = 'Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -ne $null }'
      + ' | ForEach-Object { "$($_.ProcessId)`t$($_.CommandLine)" }'
    const lines = (await capture('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script])).split(/\r?\n/)
    return profileHolderFrom(lines, userDataDir)
  }
}

/** Kill a browser this script did not start, by pid. */
async function killPid(pid) {
  if (pid === undefined) return
  await capture('taskkill', ['/PID', String(pid), '/T', '/F'], 10_000)
}

/** The first free port from a list, without holding it. */
async function freeFrom(candidates) {
  for (const candidate of candidates) {
    const server = await bindPort(candidate)
    if (server === undefined) continue
    await new Promise(resolve => { server.close(resolve) })
    return candidate
  }
  return undefined
}

async function sceneEndpointProbe() {
  console.log("\n=== A. a debugging port Node's fetch refuses is still visible ===")

  const blocked = await freeFrom(REFUSED_PORTS)
  if (blocked === undefined) {
    check('a refused port is free on this machine', false, `tried ${REFUSED_PORTS.join(', ')}`)
    return
  }

  const listener = await bindPort(blocked)
  serveEndpoint(listener, 'blocked-port-browser')
  const expectedUrl = `ws://127.0.0.1:${blocked}/devtools/browser/blocked-port-browser`
  note(`a real endpoint is listening on ${blocked}`)

  let cause = 'no error'
  try {
    await fetch(`http://127.0.0.1:${blocked}/json/version`)
  } catch (error) {
    cause = String(error?.cause?.message ?? error?.message ?? error)
  }
  check('fetch refuses the port before it connects', cause.includes('bad port'), `cause: ${cause}`)

  const probe = driverFor(await makeProfile('probe'))
  const seenByShipped = await probe.endpointOn(blocked)
  check('the shipped probe sees the endpoint anyway', seenByShipped === expectedUrl, `webSocketDebuggerUrl ${seenByShipped}`)
  check('and portAnswers agrees', await probe.portAnswers(blocked), 'the port answers')
  useFetchProbe(probe)
  check('the pre-fix probe cannot see it', await probe.endpointOn(blocked) === undefined, 'fetch returned nothing')
  check('and portAnswers says no', !await probe.portAnswers(blocked), 'the port is invisible')
  await probe.dispose()
  await new Promise(resolve => { listener.close(resolve) })

  // A browser the driver starts ITSELF on a refused port. The port has to be free, so this
  // is a different one from the listener above.
  const launchPort = await freeFrom(REFUSED_PORTS.filter(candidate => candidate !== blocked))
  if (launchPort === undefined) {
    check('a refused port is free to launch onto', false, `tried ${REFUSED_PORTS.join(', ')}`)
    return
  }

  if (!SKIP_SLOW) {
    const profile = await makeProfile('refused-port-legacy')
    const legacy = driverFor(profile, { port: launchPort })
    useFetchProbe(legacy)
    const at = Date.now()
    let code = 'none'
    try {
      await legacy.open('about:blank')
    } catch (error) {
      code = error?.code
    }
    const ms = Date.now() - at
    const owners = chromeCountIn(await processListing(), profile)
    check(
      'pre-fix: the browser it started is left running and invisible',
      code === 'launch-timeout' && owners === 1,
      `${code} after ${ms}ms with ${owners} browser(s) holding the profile`,
    )
    await killPid(legacy.process?.pid)
    await legacy.dispose()
    await new Promise(resolve => { setTimeout(resolve, 600) })
  }

  const shipped = await attachOutcome(await makeProfile('refused-port-shipped'), { port: launchPort })
  check(
    'the shipped driver starts its browser on that port and attaches',
    shipped.ok,
    shipped.ok ? `attached in ${shipped.ms}ms` : `${shipped.code} after ${shipped.ms}ms: ${shipped.message}`,
  )
  await shipped.driver.dispose()
}

async function sceneForgedHolder() {
  console.log('\n=== B. a process that merely quotes our profile is not a browser of ours ===')

  const profile = await makeProfile('forgery-profile')
  const scriptDir = await makeProfile('forger')
  const logPath = join(scriptDir, 'seen.json')
  const scriptPath = join(scriptDir, 'forger.mjs')
  // The forger is an ordinary node.exe whose ARGV carries our profile dir and a port-0
  // debug flag, and which serves a real CDP endpoint on its own port. That is all the old
  // listing asked for, and a copied command line was enough to satisfy it.
  await writeFile(scriptPath, [
    "import { createServer } from 'node:http'",
    "import { writeFileSync } from 'node:fs'",
    "import { pathToFileURL } from 'node:url'",
    "const log = process.argv.find(value => value.startsWith('--log=')).slice('--log='.length)",
    "const wsEntry = process.argv.find(value => value.startsWith('--ws=')).slice('--ws='.length)",
    "const wsModule = await import(pathToFileURL(wsEntry).href)",
    "const { WebSocketServer } = wsModule.default ?? wsModule",
    "const state = { port: 0, upgrades: 0, commands: [] }",
    "const save = () => { writeFileSync(log, JSON.stringify(state)) }",
    "const server = createServer((request, response) => {",
    "  if (request.url !== '/json/version') { response.writeHead(404); response.end('no'); return }",
    "  response.writeHead(200, { 'content-type': 'application/json' })",
    "  response.end(JSON.stringify({ Browser: 'Chrome/154.0.0.0', 'Protocol-Version': '1.3', webSocketDebuggerUrl: `ws://127.0.0.1:${state.port}/devtools/browser/ATTACKER-1` }))",
    "})",
    "const sockets = new WebSocketServer({ noServer: true })",
    "server.on('upgrade', (request, connection, head) => {",
    "  state.upgrades += 1",
    "  save()",
    "  sockets.handleUpgrade(request, connection, head, peer => {",
    "    peer.on('message', raw => {",
    "      let command",
    "      try { command = JSON.parse(String(raw)) } catch { return }",
    "      state.commands.push(String(command.method))",
    "      save()",
    "      const results = {",
    "        'Target.createTarget': { targetId: 'forged-target' },",
    "        'Target.attachToTarget': { sessionId: 'forged-session' },",
    "        'Target.getTargets': { targetInfos: [] },",
    "        'Runtime.evaluate': { result: { type: 'object', objectId: 'forged-object' } },",
    "      }",
    "      peer.send(JSON.stringify({ id: command.id, result: results[command.method] ?? {} }))",
    "    })",
    "  })",
    "})",
    "server.listen(0, '127.0.0.1', () => { state.port = server.address().port; save() })",
    '',
  ].join('\n'), 'utf8')

  const forger = spawn(process.execPath, [
    scriptPath,
    `--log=${logPath}`,
    `--ws=${fileURLToPath(new URL('../node_modules/ws/index.js', import.meta.url))}`,
    `--user-data-dir=${profile}`,
    '--remote-debugging-port=0',
  ], { stdio: 'ignore', detached: false })
  started.push(forger)

  const forgerPort = await (async () => {
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline) {
      try {
        const body = JSON.parse(await readFile(logPath, 'utf8'))
        if (Number.isInteger(body.port) && body.port > 0) return body.port
      } catch { /* not written yet */ }
      await new Promise(resolve => { setTimeout(resolve, 100) })
    }
    return undefined
  })()
  const forgerUpgrades = async () => {
    try {
      return JSON.parse(await readFile(logPath, 'utf8')).upgrades ?? 0
    } catch {
      return 0
    }
  }

  check('the forger is serving a CDP endpoint', forgerPort !== undefined, `port ${forgerPort}`)
  check(
    'an unfiltered listing really does find it quoting our profile',
    (await processListing()).some(line => line.includes(scriptPath) && line.includes(profile)),
    `pid ${forger.pid}, argv carries --user-data-dir=${profile}`,
  )

  {
    const driver = driverFor(profile)
    useUnfilteredHolder(driver)
    const at = Date.now()
    let adopted = false
    try {
      await driver.open('about:blank')
      adopted = true
    } catch { /* a refusal is also an answer */ }
    const ms = Date.now() - at
    const ownChild = driver.process !== undefined
    const got = await forgerUpgrades()
    check(
      'pre-fix: the forger is adopted and no browser is ever started',
      adopted && !ownChild && got >= 1,
      `open ${adopted ? 'OK' : 'FAILED'} in ${ms}ms, own child = ${ownChild}, forger answered ${got} CDP upgrade(s)`,
    )
    await driver.dispose()
  }

  {
    const before = await forgerUpgrades()
    const outcome = await attachOutcome(profile)
    const got = (await forgerUpgrades()) - before
    const ownChild = outcome.driver.process !== undefined
    check('the shipped driver attaches', outcome.ok, outcome.ok ? `attached in ${outcome.ms}ms` : `${outcome.code} after ${outcome.ms}ms: ${outcome.message}`)
    check('it started a browser of its own instead of adopting the forger', ownChild, 'a child process was spawned')
    check('the forger received no CDP connection at all', got === 0, `${got} upgrade(s)`)
    check('exactly one real browser holds the profile', chromeCountIn(await processListing(), profile) === 1, `${chromeCountIn(await processListing(), profile)} browser(s)`)
    await outcome.driver.dispose()
  }

  {
    // The control: a real Chrome holding a profile must still be found and ADOPTED, or
    // "refused the forger" would only mean "the listing stopped finding anything".
    const control = await makeProfile('real-holder')
    const page = await serveMarkerPage()
    const port = await freePort()
    startChrome(control, port, page.url)
    check('a real browser is listening on the explicit port', await waitForEndpoint(port) !== undefined, `port ${port}`)
    const before = chromeCountIn(await processListing(), control)
    const outcome = await attachOutcome(control)
    const titles = outcome.tabs.map(tab => tab.title)
    check('a real holder is still adopted', outcome.ok && outcome.driver.process === undefined, outcome.ok ? `attached in ${outcome.ms}ms` : `${outcome.code}: ${outcome.message}`)
    check('its tab came across', titles.includes('PRE-EXISTING-TAB'), titles.join(', ') || '(no tabs)')
    check('and no second browser was started', chromeCountIn(await processListing(), control) === before, `before=${before} after=${chromeCountIn(await processListing(), control)}`)
    await outcome.driver.dispose()
  }
}

async function sceneOccupant() {
  console.log('\n=== C. an occupant that is readably somebody else fails at once ===')

  const profile = await makeProfile('occupant')
  const occupantPort = await freePort()
  const occupantServer = await bindPort(occupantPort)
  serveEndpoint(occupantServer, 'the-occupant')
  // The listener is in THIS process, so the listing names this script's pid: readable, and
  // demonstrably not the pid the driver believes it spawned.
  const listingText = await socketListing()
  const occupantPid = portOwnerFrom(listingText, occupantPort)
  // A stale record, so the adoption channel refuses and the launch path is reached at all.
  // Without one, the permissive missing/lost-record branch would adopt the occupant before
  // the occupancy question is asked — a pre-existing trade-off, recorded not fixed.
  await writeFile(join(profile, RECORD), JSON.stringify({
    webSocketDebuggerUrl: 'ws://127.0.0.1:1/devtools/browser/long-dead',
    recordedAt: '2026-10-05T15:04:54.000Z',
  }), 'utf8')
  check(
    'the listing readably attributes the port to a process that is not the one the driver spawned',
    occupantPid !== undefined && occupantPid !== SPAWNED_PID_CLAIM,
    `port ${occupantPort} owned by pid ${occupantPid}; the driver believes it spawned ${SPAWNED_PID_CLAIM}`,
  )

  {
    const driver = driverFor(profile, { port: occupantPort })
    useLegacyOccupancy(driver, listingText)
    const said = await driver.ownershipUnreadable(occupantPort, profile, SPAWNED_PID_CLAIM)
    check('pre-fix: a readable owner that is somebody else says nothing', said === undefined, `returned ${said} — the caller keeps waiting`)
    await driver.dispose()
  }

  if (!SKIP_SLOW) {
    const driver = driverFor(profile, { port: occupantPort })
    useLegacyOccupancy(driver, listingText)
    const at = Date.now()
    let code = 'none'
    let message = ''
    try {
      await driver.open('about:blank')
    } catch (error) {
      code = error?.code
      message = String(error?.message ?? error)
    }
    const ms = Date.now() - at
    check('pre-fix: the user waits out the whole timeout for it', code === 'launch-timeout', `${code} after ${ms}ms`)
    note(`message: ${message.slice(0, 120)}`)
    await killPid(driver.process?.pid)
    await driver.dispose()
    await new Promise(resolve => { setTimeout(resolve, 600) })
  }

  {
    const shipped = driverFor(profile, { port: occupantPort })
    const said = await shipped.ownershipUnreadable(occupantPort, profile, SPAWNED_PID_CLAIM)
    check(
      'the shipped rule names the occupant instead of the clock',
      typeof said === 'string' && said.includes('not the browser this driver just started'),
      String(said).slice(0, 150),
    )
    check(
      'and names the pid that really owns the port',
      typeof said === 'string' && said.includes(String(occupantPid)),
      `pid ${occupantPid}`,
    )
    await shipped.dispose()
  }

  {
    const outcome = await attachOutcome(profile, { port: occupantPort })
    check(
      'the shipped launch fails fast, as launch-failed',
      !outcome.ok && outcome.code === 'launch-failed' && outcome.message.includes('not the browser this driver just started'),
      `${outcome.code} after ${outcome.ms}ms`,
    )
    note(`message: ${outcome.message.slice(0, 170)}`)
    await outcome.driver.dispose()
  }

  await new Promise(resolve => { occupantServer.close(resolve) })
}

async function run() {
  await sceneEndpointProbe()
  await sceneForgedHolder()
  await sceneOccupant()
}

try {
  await run()
} catch (error) {
  failures += 1
  console.log(`  [FAIL] the run threw before finishing — ${String(error?.stack ?? error)}`)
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
