/**
 * Does a failed relaunch on an ADOPTED browser leave the driver intact?
 *
 * ## The defect this measures
 *
 * `setWindowVisible` is a restart: Chrome cannot add or remove its window while
 * running, so the driver relaunches it against the same profile. The restart path
 * tears the running browser down before it starts another one - which is right for
 * a browser this driver spawned and catastrophic for one it ADOPTED. On an adopted
 * browser there is no child to kill, so `shutdownBrowser` only disposes the CDP
 * client, `skipAdoption` blocks the adoption that would have reconnected, the
 * replacement Chrome dies on the profile lock (`exit code 21`), and the driver is
 * left detached with `options.headless` already mutated - all while the error text
 * talks about a profile lock the user cannot act on.
 *
 * ## What is asserted
 *
 * A. an adopted browser refuses the window toggle, TRUTHFULLY and with zero damage:
 *    still attached, the same process count, launch options byte-identical;
 * B. the adopted browser's device-ratio path is untouched (it short-circuits, see
 *    `setDeviceScaleFactor`) - pinned so a "fix" cannot quietly reroute it;
 * C. the control: a browser THIS driver launched still relaunches.
 *
 * Run: node --experimental-transform-types scripts/verify-relaunch-guard.mjs
 * Env: SIDEBROWSER_CHROME, SIDEBROWSER_HEADLESS=0 to watch it.
 *
 * @module
 */

import { execFile, spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BrowserDriver } from '../src/browser/driver.ts'

const CHROME = process.env.SIDEBROWSER_CHROME ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe'
const HEADLESS = process.env.SIDEBROWSER_HEADLESS !== '0'

const started = []
const dirs = []
let failures = 0

function check(name, passed, detail) {
  if (!passed) failures += 1
  console.log(`  [${passed ? 'PASS' : 'FAIL'}] ${name}${detail === undefined ? '' : ` — ${detail}`}`)
}

function note(text) {
  console.log(`         ${text}`)
}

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

/** Live browser processes holding a profile (a child carries `--type=` and is not one). */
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

async function freePort() {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await new Promise(resolve => { server.once('listening', resolve) })
  const { port } = server.address()
  await new Promise(resolve => { server.close(resolve) })
  return port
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

async function serveMarkerPage() {
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html' })
    response.end('<!doctype html><title>RELAUNCH-GUARD-MARKER</title><h1>already open</h1>')
  })
  server.listen(0, '127.0.0.1')
  await new Promise(resolve => { server.once('listening', resolve) })
  return { url: `http://127.0.0.1:${server.address().port}/marker`, close: () => { server.close() } }
}

async function makeProfile(label) {
  const dir = await mkdtemp(join(tmpdir(), `dsh-${label}-`))
  dirs.push(dir)
  return dir
}

/** The launch options a failed restart must not have touched, as one comparable string. */
function launchOptionsOf(driver) {
  return JSON.stringify({ options: driver.options, deviceScaleFactor: driver.deviceScaleFactor })
}

async function run() {
  console.log('\n=== A. an ADOPTED browser refuses the window toggle, with zero damage ===')
  const adoptedProfile = await makeProfile('relaunch-guard-adopted')
  const page = await serveMarkerPage()
  const port = await freePort()
  startChrome(adoptedProfile, port, page.url)
  const endpoint = await waitForEndpoint(port)
  check('a real browser holds the profile', endpoint !== undefined, `port ${port}`)
  const browsersBefore = await browserCountFor(adoptedProfile)

  const adopted = new BrowserDriver({ headless: HEADLESS, userDataDir: adoptedProfile, executablePath: CHROME })
  await adopted.open('about:blank')
  const beforeState = await adopted.snapshot()
  const beforeOptions = launchOptionsOf(adopted)
  const owned = adopted.process !== undefined
  note(`adopted: process undefined = ${!owned} | snapshot before = ${JSON.stringify({ attached: beforeState.attached, url: beforeState.url })}`)
  check('the driver did not spawn a browser for itself', !owned)

  const failuresBefore = failures
  let thrown
  const startedAt = Date.now()
  try {
    await adopted.setWindowVisible(true)
  } catch (error) {
    thrown = error
  }
  const elapsed = Date.now() - startedAt
  check('the window toggle was refused, not silently ignored', thrown !== undefined, `in ${elapsed}ms`)
  if (thrown !== undefined) {
    note(`code = ${thrown.code ?? '(none)'}`)
    note(`message: ${thrown.message}`)
    check('the refusal does not blame the profile lock', !/must be adopted rather than started/.test(String(thrown.message)))
    check('it names the real cause (the browser is adopted, not owned)', /adopt/i.test(String(thrown.message)))
  }
  // Only meaningful once the call actually failed; a "pass" here on a successful
  // toggle would be measuring the pre-fix destruction instead.
  if (failures === failuresBefore) {
    const afterState = await adopted.snapshot()
    const afterOptions = launchOptionsOf(adopted)
    const browsersAfter = await browserCountFor(adoptedProfile)
    note(`snapshot after = ${JSON.stringify({ attached: afterState.attached, url: afterState.url })}`)
    check('the adopted browser is still attached', afterState.attached === true)
    check('no browser was started or lost', browsersBefore === browsersAfter && browsersAfter === 1, `before=${browsersBefore} after=${browsersAfter}`)
    check('launch options are byte-identical', beforeOptions === afterOptions, afterOptions)
    check('the restart flag settled', adopted.isRestarting() === false)
    const recoveryAt = Date.now()
    await adopted.open('about:blank').catch(() => undefined)
    const recoveryState = await adopted.snapshot()
    check('the driver still works after the refusal', recoveryState.attached === true, `open+snapshot in ${Date.now() - recoveryAt}ms`)
  } else {
    note('skipped the damage checks: the toggle did not refuse, so the old behaviour is in place')
    const afterState = await adopted.snapshot()
    note(`snapshot after = ${JSON.stringify({ attached: afterState.attached, url: afterState.url })}`)
    note(`launch options after = ${launchOptionsOf(adopted)}`)
    note(`browsers after = ${await browserCountFor(adoptedProfile)}`)
  }

  console.log('\n=== B. the adopted browser\'s device-ratio path is untouched ===')
  {
    const scale = await adopted.setDeviceScaleFactor(2).catch(error => `threw ${String(error.message)}`)
    check('the ratio request answers without a restart', scale === 1, `answered ${JSON.stringify(scale)} for an adopted browser`)
    check('the adopted browser is still attached', (await adopted.snapshot()).attached === true)
  }

  console.log('\n=== C. control: a browser THIS driver launched still relaunches ===')
  {
    const ownProfile = await makeProfile('relaunch-guard-owned')
    const ownPort = await freePort()
    const own = new BrowserDriver({ headless: HEADLESS, userDataDir: ownProfile, executablePath: CHROME, port: ownPort })
    await own.open('about:blank')
    const adoptedOwn = own.process === undefined
    check('the driver launched its own browser', !adoptedOwn, `process defined = ${!adoptedOwn}`)
    const scale = await own.setDeviceScaleFactor(2).catch(error => `threw ${String(error.message)}`)
    check('the ratio change restarted it', scale === 2, `answered ${JSON.stringify(scale)}`)
    check('exactly one browser holds the profile', (await browserCountFor(ownProfile)) === 1)
    const ownState = await own.snapshot()
    check('it is still attached after its own restart', ownState.attached === true, `url=${ownState.url}`)
    await own.dispose()
  }

  await adopted.dispose().catch(() => undefined)
  page.close()
}

try {
  await run()
} catch (error) {
  failures += 1
  console.error(`\nUNEXPECTED: ${error?.stack ?? String(error)}`)
} finally {
  for (const child of started) {
    try { child.kill() } catch { /* already gone */ }
  }
  await new Promise(resolve => { setTimeout(resolve, 400) })
  for (const dir of dirs) await rm(dir, { recursive: true, force: true }).catch(() => undefined)
}

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`)
process.exit(failures === 0 ? 0 : 1)
