/**
 * Taking over the browser that already holds the profile, including when the
 * profile's own record names a browser that died days ago.
 *
 * ## The failure this file pins
 *
 * Measured on the user's machine: the plugin's Chrome was alive on 8850 while the
 * profile's `.dsh-cdp-endpoint.json` named 9372, recorded eleven days earlier. Adoption
 * compared the live endpoint against that stale name, refused, and fell through to
 * starting a second Chrome — which the profile lock killed in 61ms. The panel then said
 * "主机上没有可用的浏览器窗口" forever, and the only way out was deleting the record by
 * hand.
 *
 * Two separate defects made that unrepairable, and both are pinned here:
 *
 * 1. the browser was found only through the record, so a stale record hid a live one;
 * 2. the record was written only on a successful connect, and the launch path did not
 *    pass the profile — so the one path that could have refreshed it never did.
 *
 * ## Why the stale record must not decide the process-listing path
 *
 * The two discovery channels prove different things. `DevToolsActivePort` is Chrome's
 * own statement about the profile, so the plugin's record is a fair second opinion on
 * it. A command line is only a CLAIM — a process can name our profile and never bind
 * the port it also names. What turns that claim into an identity is socket ownership,
 * which the OS enforces and the process cannot forge. So the listing path is proved by
 * (pid owns port) and must NOT be refused by a record that is exactly what went stale.
 *
 * A test that only checked "the endpoint matches" would keep passing after the listing
 * path was deleted, because the record channel would still answer. So these drive the
 * real `adoptRunningBrowser` with only a process listing available — the record naming
 * a dead port — and assert the live browser is adopted anyway.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createServer, type Server } from 'node:http'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { EventEmitter } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { WebSocketServer } from 'ws'

/**
 * The process listing the driver gets, as `"<pid>\t<command line>"` lines.
 *
 * `execFile` is faked at the module boundary because the listing is the one input a
 * test cannot produce with a real browser: it describes a Chrome that already exists.
 * Everything downstream of the faked line is the shipped code.
 */
let listing: string[] = []

vi.mock('node:child_process', () => ({
  // Reaching spawn means adoption failed, which every test here treats as a failure —
  // so it throws rather than quietly pretending to launch a browser.
  spawn: (): never => { throw new Error('spawn must not be reached: adoption was supposed to succeed') },
  execFile: (
    _command: string,
    _args: readonly string[],
    _options: unknown,
    callback: (error: Error | null, stdout: string, stderr: string) => void,
  ): EventEmitter => {
    const child = new EventEmitter()
    // Asynchronous, like the real one: a synchronous callback would let a caller's
    // `.then` run before the surrounding code finished setting up.
    process.nextTick(() => { callback(null, listing.join('\n'), '') })
    return child
  },
}))

const servers: Server[] = []
const created: string[] = []

const RECORD = '.dsh-cdp-endpoint.json'

/** A loopback HTTP server on an ephemeral port. */
async function listen(server: Server): Promise<number> {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  servers.push(server)
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('no port')
  return address.port
}

/**
 * A fake browser: `/json/version` on one port, the CDP socket on another.
 * @param id - the identifier it puts in its WebSocket path.
 * @returns the version port, the advertised URL, and an upgrade counter.
 */
async function fakeBrowser(id: string): Promise<{ versionPort: number, wsUrl: string, socketAttempts: () => number }> {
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

/**
 * A fake browser that actually speaks CDP, answering `/json/version` and one command.
 *
 * The launch path asks the answering endpoint to name its own browser process
 * (`SystemInfo.getProcessInfo`), so a test of that proof needs a peer that completes
 * the WebSocket handshake and frames a reply. Port and socket are the same port here,
 * as they are in a real Chrome.
 * @param id - the identifier it puts in its WebSocket path.
 * @param browserPid - the pid it claims as its browser process.
 * @returns the port, the advertised URL, and how many CDP sessions were opened.
 */
async function cdpBrowser(id: string, browserPid: number): Promise<{ port: number, wsUrl: string, sessions: () => number }> {
  let sessions = 0
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/${id}` }))
  })
  const sockets = new WebSocketServer({ noServer: true })
  server.on('upgrade', (request, connection, head) => {
    sessions += 1
    sockets.handleUpgrade(request, connection, head, peer => {
      peer.on('message', raw => {
        const command = JSON.parse(String(raw)) as { id?: number, method?: string }
        if (command.method !== 'SystemInfo.getProcessInfo') return
        peer.send(JSON.stringify({
          id: command.id,
          result: { processInfo: [{ type: 'browser', id: browserPid, cpuTime: 0.5 }] },
        }))
      })
    })
  })
  const port = await listen(server)
  return { port, wsUrl: `ws://127.0.0.1:${port}/devtools/browser/${id}`, sessions: () => sessions }
}

/** A profile directory, optionally carrying a recorded endpoint. */
async function makeProfile(recorded?: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-takeover-'))
  created.push(dir)
  if (recorded !== undefined) {
    await writeFile(join(dir, RECORD), JSON.stringify({ webSocketDebuggerUrl: recorded }), 'utf8')
  }
  return dir
}

/** A Chrome command line for a given profile and port, as the listing reports it. */
function chromeCommandLine(dir: string, port: number): string {
  return `"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" --remote-debugging-port=${port} --user-data-dir="${dir}" --no-first-run`
}

/** Run the driver's real adoption for a profile, with only the pieces a test can supply. */
async function adopt(userDataDir: string, configured?: number): Promise<unknown> {
  const { BrowserDriver } = await import('../src/browser/driver.ts')
  const driver = new BrowserDriver({ headless: true, userDataDir, port: configured } as never)
  const run = (driver as unknown as {
    adoptRunningBrowser: (configured: number | undefined, dir: string) => Promise<unknown>
  }).adoptRunningBrowser.bind(driver)
  return await run(configured, userDataDir)
}

beforeEach(() => { listing = [] })

afterEach(async () => {
  // The ownership hook is module-level state, so a test that left a resolver installed
  // would silently decide the next file's adoptions. `vi.restoreAllMocks` does not touch
  // a plain exported setter, so it is reset explicitly.
  const { setPortOwnerResolver } = await import('../src/browser/driver.ts')
  setPortOwnerResolver(undefined)
  vi.restoreAllMocks()
  while (servers.length > 0) {
    const server = servers.pop()
    if (server !== undefined) await new Promise<void>(resolve => { server.close(() => resolve()) })
  }
  while (created.length > 0) {
    const dir = created.pop()
    if (dir !== undefined) await rm(dir, { recursive: true, force: true })
  }
})

describe('the port a process holds, read from the OS listing', () => {
  it('reads the owning pid out of a Windows netstat row', async () => {
    const { portOwnerFrom } = await import('../src/browser/driver.ts')
    const lines = [
      '  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1024',
      '  TCP    127.0.0.1:8850         0.0.0.0:0              LISTENING       15096',
      '  TCP    127.0.0.1:8850         127.0.0.1:52130        ESTABLISHED     15096',
    ]
    expect(portOwnerFrom(lines, 8850)).toBe(15096)
    // The established row above must not be mistaken for a listener, and a port nobody
    // listens on must answer nothing rather than the nearest row.
    expect(portOwnerFrom(lines, 9999)).toBeUndefined()
  })

  it('reads the owning pid out of the POSIX form instead', async () => {
    // `ss -lntp` names the pid inline, and the same reader has to handle it or the
    // check silently degrades to "no owner" on Linux — which would refuse every
    // takeover there while still passing on Windows.
    const { portOwnerFrom } = await import('../src/browser/driver.ts')
    const lines = [
      'LISTEN 0      511          0.0.0.0:135        0.0.0.0:*    users:(("rpcbind",pid=1024,fd=4))',
      'LISTEN 0      511        127.0.0.1:8850       0.0.0.0:*    users:(("chrome",pid=15096,fd=99))',
    ]
    expect(portOwnerFrom(lines, 8850)).toBe(15096)
  })
})

describe('finding the browser that holds the profile', () => {
  it('picks the browser process and not the renderers repeating its command line', async () => {
    const { profileHolderFrom } = await import('../src/browser/driver.ts')
    const dir = 'C:\\Temp\\dsh-profile'
    const lines = [
      // Chrome passes its own switches down to every child, so these carry both flags
      // and would match a naive scan. They do not own the port.
      `22144\t${chromeCommandLine(dir, 8850)} --type=renderer --enable-features=X`,
      `8644\t${chromeCommandLine(dir, 8850)} --type=utility`,
      `15096\t${chromeCommandLine(dir, 8850)}`,
    ]
    expect(profileHolderFrom(lines, dir)).toEqual({ pid: 15096, port: 8850 })
  })

  it('ignores a debug port on somebody else profile, and matches paths case-insensitively', async () => {
    const { profileHolderFrom } = await import('../src/browser/driver.ts')
    const mine = 'C:\\Users\\18002\\AppData\\Local\\Temp\\dsh-sidebrowser-18002'
    const lines = [
      `777\t"C:\\chrome.exe" --remote-debugging-port=9222 --user-data-dir="C:\\somebody-elses-profile"`,
    ]
    expect(profileHolderFrom(lines, mine)).toBeUndefined()
    // The same directory spelled with different case and a trailing separator is the
    // same directory on Windows, and a Chrome launched either way must be found.
    const same = [`888\t"C:\\chrome.exe" --remote-debugging-port=9333 --user-data-dir="C:\\USERS\\18002\\AppData\\Local\\TEMP\\dsh-sidebrowser-18002\\"`]
    expect(profileHolderFrom(same, mine)).toEqual({ pid: 888, port: 9333 })
  })
})

describe('adopting the live browser when the profile record has gone stale', () => {
  it('takes over the browser holding the profile even though the record names a dead port', async () => {
    // The user's exact live state, reproduced: a live browser on 8850, a record naming
    // a port recorded eleven days ago and long dead.
    const browser = await fakeBrowser('the-live-browser')
    const dir = await makeProfile('ws://127.0.0.1:9372/devtools/browser/recorded-11-days-ago')
    const { setPortOwnerResolver } = await import('../src/browser/driver.ts')
    // The OS says this port belongs to pid 15096 — the process whose command line names
    // our profile, which is what makes it ours rather than merely nearby.
    setPortOwnerResolver(async port => port === browser.versionPort ? 15096 : undefined)
    listing = [`15096\t${chromeCommandLine(dir, browser.versionPort)}`]

    const client = await adopt(dir)
    // The stub socket refuses the upgrade, so the client cannot resolve — the attempt,
    // not the client, is what says adoption got past identity and reached CDP.
    expect(client).toBeUndefined()
    expect(browser.socketAttempts()).toBe(1)
  })

  it('refuses a listener on that port when a different process owns it', async () => {
    // The gap socket ownership closes, and the reason the record cannot simply be
    // ignored: a process may be launched with our profile on its command line and never
    // bind the port — Chrome itself does when the profile lock turns it away — leaving
    // another process to answer there. Answering well is not identity.
    const browser = await fakeBrowser('a-stranger')
    const dir = await makeProfile()
    const { setPortOwnerResolver } = await import('../src/browser/driver.ts')
    // Our profile holder named the port, but the socket belongs to somebody else.
    setPortOwnerResolver(async () => 4321)
    listing = [`15096\t${chromeCommandLine(dir, browser.versionPort)}`]

    const client = await adopt(dir)
    expect(client).toBeUndefined()
    // The stranger was never handed a CDP request.
    expect(browser.socketAttempts()).toBe(0)
  })

  it('refuses when nothing holds the port at all', async () => {
    const browser = await fakeBrowser('a-stranger')
    const dir = await makeProfile()
    const { setPortOwnerResolver } = await import('../src/browser/driver.ts')
    setPortOwnerResolver(async () => undefined)
    listing = [`15096\t${chromeCommandLine(dir, browser.versionPort)}`]

    await expect(adopt(dir)).resolves.toBeUndefined()
    expect(browser.socketAttempts()).toBe(0)
  })

  it('still adopts the operator port the old way, record and all', async () => {
    // `config.port > 0` keeps its existing meaning: an explicit port is asked for
    // first and is judged by the record, exactly as before this change.
    const browser = await fakeBrowser('configured-browser')
    const dir = await makeProfile(browser.wsUrl)
    listing = []

    const client = await adopt(dir, browser.versionPort)
    expect(client).toBeUndefined()
    expect(browser.socketAttempts()).toBe(1)
  })

  it('refuses an explicit port whose listener is not the recorded browser', async () => {
    const browser = await fakeBrowser('a-stranger')
    const dir = await makeProfile('ws://127.0.0.1:1/devtools/browser/ours')
    listing = []

    const client = await adopt(dir, browser.versionPort)
    expect(client).toBeUndefined()
    expect(browser.socketAttempts()).toBe(0)
  })

  it('falls back to socket ownership when the record has gone stale on the operator port', async () => {
    // The residual deadlock the review found, in the shape a user reaches by setting a
    // fixed port — which is the most natural way to ask for "the same browser across
    // restarts". The record names a port that died days ago, so the record check refuses
    // (that half is unchanged and is asserted below), and the live browser that IS
    // holding this profile used to be unreachable because the listing channel excluded
    // the configured port. It no longer does.
    const browser = await fakeBrowser('the-live-browser')
    const dir = await makeProfile('ws://127.0.0.1:9372/devtools/browser/dead-eleven-days')
    const { setPortOwnerResolver } = await import('../src/browser/driver.ts')
    setPortOwnerResolver(async port => port === browser.versionPort ? 32060 : undefined)
    listing = [`32060\t${chromeCommandLine(dir, browser.versionPort)}`]

    const client = await adopt(dir, browser.versionPort)
    expect(client).toBeUndefined()
    // Refused by the record first, then attempted once the port was proved ours by
    // socket ownership — one attempt, from the strong channel.
    expect(browser.socketAttempts()).toBe(1)
  })

  it('still refuses the operator port when the record is stale and nobody owns the port', async () => {
    // The reverse case for the fallback above: the same stale record, a listener that
    // speaks CDP perfectly well on the configured port — and no ownership evidence at
    // all, because the listing names a different pid. Identity rests on the pid owning
    // the socket, so a listener that merely answers is not adopted.
    const browser = await fakeBrowser('a-stranger')
    const dir = await makeProfile('ws://127.0.0.1:9372/devtools/browser/dead-eleven-days')
    const { setPortOwnerResolver } = await import('../src/browser/driver.ts')
    setPortOwnerResolver(async () => 4321)
    listing = [`32060\t${chromeCommandLine(dir, browser.versionPort)}`]

    const client = await adopt(dir, browser.versionPort)
    expect(client).toBeUndefined()
    expect(browser.socketAttempts()).toBe(0)
  })
})

describe('finding the port of a browser whose command line does not name it', () => {
  /**
   * A laptop's listing: one listening row and one process row, the way both parsers see it.
   *
   * `execFile` is faked for the whole file, so `netstat` and the process enumeration
   * return the same array — which is exactly what makes these two rows exercise the REAL
   * parsers rather than a stubbed answer.
   */
  function listingFor(dir: string, port: number, pid: number): string[] {
    return [
      `  TCP    127.0.0.1:${port}    0.0.0.0:0    LISTENING    ${pid}`,
      `${pid}\t${chromeCommandLine(dir, 0)}`,
    ]
  }

  it('adopts a port-0 holder with no DevToolsActivePort to read it from', async () => {
    // Mine to fix: whenever the operator configures no port this driver starts Chrome on
    // `--remote-debugging-port=0`, so the holder's command line names no port at all and
    // the port lives only in `DevToolsActivePort`. With that file gone the process was
    // discarded for saying `0` — measured as `[A file-missing] REFUSED in 495ms` while
    // the browser stayed alive the whole time. The pid→port direction of the same listing
    // answers what the command line cannot.
    const browser = await cdpBrowser('the-live-browser', 32060)
    const dir = await makeProfile()
    listing = listingFor(dir, browser.port, 32060)

    const client = await adopt(dir)
    expect(client).not.toBeUndefined()
    expect(browser.sessions()).toBe(1)
    ;(client as { dispose: () => void }).dispose()
  })

  it('adopts it even when this profile has no DevToolsActivePort at all', async () => {
    // The same shape asserted from the file's side, so the case cannot pass by accident
    // through the file channel: the profile is empty, and the process row is the only
    // evidence there is.
    const browser = await cdpBrowser('the-live-browser', 32060)
    const dir = await makeProfile()
    listing = listingFor(dir, browser.port, 32060)
    const { readFile } = await import('node:fs/promises')
    await expect(readFile(join(dir, 'DevToolsActivePort'), 'utf8')).rejects.toThrow()

    const client = await adopt(dir)
    expect(client).not.toBeUndefined()
    ;(client as { dispose: () => void }).dispose()
  })

  it('falls back to socket ownership when the file names a stale endpoint path', async () => {
    // The other shape of the same misrefusal: the file survives, pointing at the right
    // port but with a path the browser it described took with it. The `active-port`
    // candidate is refused on the path — correctly — and the holder candidate for the
    // SAME port used to be skipped as a duplicate, so a browser that was adoptable the
    // whole time was not adopted. Two proofs on one port are not one proof.
    const browser = await cdpBrowser('the-live-browser', 32060)
    const dir = await makeProfile()
    await writeFile(
      join(dir, 'DevToolsActivePort'),
      `${browser.port}\n/devtools/browser/recorded-by-the-dead-browser\n`,
      'utf8',
    )
    listing = listingFor(dir, browser.port, 32060)

    const client = await adopt(dir)
    expect(client).not.toBeUndefined()
    expect(browser.sessions()).toBe(1)
    ;(client as { dispose: () => void }).dispose()
  })

  it('still refuses a listener the holder pid does not own', async () => {
    // The reverse case, and the one that keeps the two channels honest: the same
    // port-0 process row, but the port is held by somebody else. Socket ownership is
    // what turns a command line's claim into an identity, so nothing is adopted.
    const browser = await fakeBrowser('a-stranger')
    const dir = await makeProfile()
    listing = [
      `  TCP    127.0.0.1:${browser.versionPort}    0.0.0.0:0    LISTENING    4321`,
      `32060\t${chromeCommandLine(dir, 0)}`,
    ]

    const client = await adopt(dir)
    expect(client).toBeUndefined()
    expect(browser.socketAttempts()).toBe(0)
  })
})

describe('the endpoint Chrome recorded for the profile is compared, not trusted', () => {
  /** Write the port and the endpoint path Chrome records for a port-0 launch. */
  async function writeActivePort(dir: string, port: number, socketPath: string): Promise<void> {
    await writeFile(join(dir, 'DevToolsActivePort'), `${port}\n${socketPath}\n`, 'utf8')
  }

  it('adopts the browser whose answer matches the recorded endpoint path', async () => {
    const browser = await fakeBrowser('the-live-browser')
    const dir = await makeProfile()
    // The path comes from the fake browser's own URL, which is what a real
    // DevToolsActivePort holds: Chrome generated it, nothing else chose it.
    await writeActivePort(dir, browser.versionPort, new URL(browser.wsUrl).pathname)
    listing = []

    const client = await adopt(dir)
    expect(client).toBeUndefined()
    expect(browser.socketAttempts()).toBe(1)
  })

  it('refuses a listener whose endpoint path differs from the recorded one', async () => {
    // The stale-file case: the browser that wrote the file is dead and something else
    // holds the port it named. The file is a port without a browser, so the path in its
    // second line is the only thing that can tie the listener to the profile — and a
    // listener answering with a different path is not that browser, however well it
    // speaks CDP.
    const browser = await fakeBrowser('a-stranger')
    const dir = await makeProfile()
    await writeActivePort(dir, browser.versionPort, '/devtools/browser/recorded-by-the-dead-browser')
    listing = []

    const client = await adopt(dir)
    expect(client).toBeUndefined()
    expect(browser.socketAttempts()).toBe(0)
  })
})

describe('a stale DevToolsActivePort cannot be mistaken for the browser being launched', () => {
  /**
   * The file a dead launch left behind, describing a port that is answering again.
   *
   * The file is NOT deleted before a launch, and deliberately: a live browser's file is
   * the only pointer to its port, because its command line says `=0`. So the new launch
   * may read a file an older one wrote, and something else answering on that port with a
   * matching path is exactly what the ownership check has to survive.
   * @param dir - the profile directory.
   * @param port - the port the stale file names.
   * @param socketPath - the endpoint path it names.
   * @param ownerPid - the pid that owns that port now.
   * @param spawnedPid - the pid of the child the launch just started.
   */
  async function probeLaunchPort(dir: string, port: number, socketPath: string, ownerPid: number | undefined, spawnedPid: number): Promise<number | undefined> {
    await writeFile(join(dir, 'DevToolsActivePort'), `${port}\n${socketPath}\n`, 'utf8')
    const { setPortOwnerResolver, BrowserDriver } = await import('../src/browser/driver.ts')
    setPortOwnerResolver(async candidate => candidate === port ? ownerPid : undefined)
    const driver = new BrowserDriver({ headless: true, userDataDir: dir } as never)
    const listen = (driver as unknown as {
      listeningPort: (requested: number, dir: string, ownerPid?: number) => Promise<number | undefined>
    }).listeningPort.bind(driver)
    return await listen(0, dir, spawnedPid)
  }

  it('does not accept a stale port that another process now owns', async () => {
    // Measured shape of the bug: the new Chrome has been spawned but has not rewritten
    // the file yet, and the port the old file names is owned by somebody else.
    const browser = await fakeBrowser('the-live-browser')
    const dir = await makeProfile()
    const reached = await probeLaunchPort(dir, browser.versionPort, new URL(browser.wsUrl).pathname, 9999, 15096)
    expect(reached).toBeUndefined()
  })

  it('accepts the port once the process it spawned owns it', async () => {
    // The control, and the half that keeps a real launch working: the same file, the
    // same answering port, and now the spawned child is the owner — so this is the new
    // Chrome's own file and the launch may proceed.
    const browser = await fakeBrowser('the-live-browser')
    const dir = await makeProfile()
    const reached = await probeLaunchPort(dir, browser.versionPort, new URL(browser.wsUrl).pathname, 15096, 15096)
    expect(reached).toBe(browser.versionPort)
  })

  it('accepts the port when the listing is unreadable but the endpoint names the child it spawned', async () => {
    // The refusal used to be unified with `tryConnect`: unknown is a refusal. That is
    // right for ADOPTION, where nothing but the listing separates our browser from a
    // stranger's, and wrong for the launch path, where the driver is holding the pid of
    // the child it spawned a moment ago. Measured on a machine whose listing tool
    // reports no owner for any port: the launch that was working refused itself with
    // `a browser is answering on port 8178, but 'netstat -ano' reports no owning process
    // for it`. The endpoint is therefore asked to name its own browser process, which
    // only needs the pid the caller already has — an unreadable listing is not evidence
    // that a stranger is there.
    const browser = await cdpBrowser('the-live-browser', 15096)
    const dir = await makeProfile()
    const reached = await probeLaunchPort(dir, browser.port, new URL(browser.wsUrl).pathname, undefined, 15096)
    expect(reached).toBe(browser.port)
    expect(browser.sessions()).toBe(1)
  })

  it('still refuses the port when the endpoint names a different process', async () => {
    // The other half of the control, and the one that keeps the loosening honest: the
    // listing is unreadable here too, but the browser answering on the port reports a
    // pid that is not the child this launch spawned — so it is somebody else's browser
    // and the refusal stands. Without this the change would be "unknown means ours".
    const browser = await cdpBrowser('a-stranger', 9999)
    const dir = await makeProfile()
    const reached = await probeLaunchPort(dir, browser.port, new URL(browser.wsUrl).pathname, undefined, 15096)
    expect(reached).toBeUndefined()
  })

  it('still refuses the port when nothing can name the owner at all', async () => {
    // The listener answers `/json/version` but will not complete a CDP handshake, so it
    // cannot be asked who it is. Nothing attributes the port to the spawned child, and
    // the launch reports an honest `launch-failed` naming the ownership test rather than
    // driving it; see the next case for the message.
    const browser = await fakeBrowser('the-live-browser')
    const dir = await makeProfile()
    const reached = await probeLaunchPort(dir, browser.versionPort, new URL(browser.wsUrl).pathname, undefined, 15096)
    expect(reached).toBeUndefined()
  })

  it('names the unreadable listing when a browser already answers on the port', async () => {
    // The other half: the refusal must be diagnosed, not waited out. The port answers,
    // so waiting cannot change the answer, and the message says which tool came back
    // empty so the user has something to act on.
    const browser = await fakeBrowser('the-live-browser')
    const dir = await makeProfile()
    const { setPortOwnerResolver, BrowserDriver } = await import('../src/browser/driver.ts')
    setPortOwnerResolver(async () => undefined)

    const driver = new BrowserDriver({ headless: true, userDataDir: dir } as never)
    const reason = await (driver as unknown as {
      ownershipUnreadable: (requested: number, dir: string, ownerPid?: number) => Promise<string | undefined>
    }).ownershipUnreadable(browser.versionPort, dir, 15096)
    expect(reason).toContain('reports no owning process')
    expect(reason).toContain(String(browser.versionPort))
  })

  it('still lets a genuinely slow start have the whole timeout', async () => {
    // The control for the refusal above: it may only fire when a browser is ALREADY
    // answering and the listing still cannot place it. A port nobody has bound yet is
    // the ordinary first 250ms of every launch, and turning that into an immediate
    // `launch-failed` would break starting a browser at all.
    const dir = await makeProfile()
    const { setPortOwnerResolver, BrowserDriver } = await import('../src/browser/driver.ts')
    setPortOwnerResolver(async () => undefined)
    const idle = createServer()
    idle.listen(0, '127.0.0.1')
    await once(idle, 'listening')
    const address = idle.address()
    if (address === null || typeof address === 'string') throw new Error('no port')
    const idlePort = address.port
    await new Promise<void>(resolve => { idle.close(() => resolve()) })

    const driver = new BrowserDriver({ headless: true, userDataDir: dir } as never)
    const reason = await (driver as unknown as {
      ownershipUnreadable: (requested: number, dir: string, ownerPid?: number) => Promise<string | undefined>
    }).ownershipUnreadable(idlePort, dir, 15096)
    expect(reason).toBeUndefined()
  })
})

describe('a debugging port the platform refuses to speak HTTP to', () => {
  /**
   * Every port Node's own `fetch` refuses to use.
   *
   * Not a guess: it is undici's bad-port list, and it fires BEFORE a connection is
   * attempted, so the answer used to be indistinguishable from "nothing is listening".
   * Measured on the reference machine with a real listener bound to 6566: `fetch` threw
   * `TypeError: fetch failed` with `cause: bad port`, and the driver reported the port
   * as dead.
   */
  const REFUSED_PORTS = [1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566]

  it('answers on a port the platform blacklists', async () => {
    // `/json/version` is served by a real socket here, so the only thing under test is
    // whether the driver's own probe reaches it. It has to be one of the REFUSED ports
    // for the test to mean anything, so the first one that can be bound is used.
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ webSocketDebuggerUrl: 'ws://127.0.0.1:1/devtools/browser/probed' }))
    })
    let port: number | undefined
    for (const candidate of REFUSED_PORTS) {
      try {
        server.listen(candidate, '127.0.0.1')
        await once(server, 'listening')
        port = candidate
        break
      } catch {
        // Somebody else holds this one on this machine; try the next.
      }
    }
    if (port === undefined) throw new Error(`none of the refused ports could be bound: ${REFUSED_PORTS.join(', ')}`)
    servers.push(server)
    expect(REFUSED_PORTS).toContain(port)

    const { BrowserDriver } = await import('../src/browser/driver.ts')
    const driver = new BrowserDriver({ headless: true } as never)
    const internals = driver as unknown as {
      endpointOn: (port: number) => Promise<string | undefined>
      portAnswers: (port: number) => Promise<boolean>
    }
    expect(await internals.portAnswers(port)).toBe(true)
    expect(await internals.endpointOn(port)).toBe('ws://127.0.0.1:1/devtools/browser/probed')
    await driver.dispose()
  })

  it('still reports nothing on a port that is not listening', async () => {
    // The control: the probe must not call every port alive. A port that was just closed
    // is the ordinary "not listening yet" of the first 250ms of every launch.
    const idle = createServer()
    idle.listen(0, '127.0.0.1')
    await once(idle, 'listening')
    const address = idle.address()
    if (address === null || typeof address === 'string') throw new Error('no port')
    const idlePort = address.port
    await new Promise<void>(resolve => { idle.close(() => resolve()) })

    const { BrowserDriver } = await import('../src/browser/driver.ts')
    const driver = new BrowserDriver({ headless: true } as never)
    const internals = driver as unknown as { portAnswers: (port: number) => Promise<boolean> }
    expect(await internals.portAnswers(idlePort)).toBe(false)
    await driver.dispose()
  })

  it('gives up on a port that accepts a connection and never answers', async () => {
    // A listener that accepts and stays silent is the shape that would otherwise hang a
    // launch, so the probe has to time out rather than wait for a response forever.
    const began = Date.now()
    const silent = createServer(() => { /* accepts and never responds */ })
    const silentPort = await listen(silent)

    const { BrowserDriver } = await import('../src/browser/driver.ts')
    const driver = new BrowserDriver({ headless: true } as never)
    const internals = driver as unknown as { portAnswers: (port: number) => Promise<boolean> }
    expect(await internals.portAnswers(silentPort)).toBe(false)
    expect(Date.now() - began).toBeLessThan(10_000)
    await driver.dispose()
  })

  it('refuses a redirect instead of following it', async () => {
    // A debugging endpoint has no business redirecting; following one would let a
    // listener hand the probe an address of its choosing.
    const redirect = createServer((_request, response) => {
      response.writeHead(302, { location: 'http://127.0.0.1:1/json/version' })
      response.end()
    })
    const redirectPort = await listen(redirect)

    const { BrowserDriver } = await import('../src/browser/driver.ts')
    const driver = new BrowserDriver({ headless: true } as never)
    const internals = driver as unknown as { portAnswers: (port: number) => Promise<boolean> }
    expect(await internals.portAnswers(redirectPort)).toBe(false)
    await driver.dispose()
  })

  it('reports nothing for a body that is not JSON, and never throws', async () => {
    const noise = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end('<html>not json</html>')
    })
    const noisePort = await listen(noise)

    const { BrowserDriver } = await import('../src/browser/driver.ts')
    const driver = new BrowserDriver({ headless: true } as never)
    const internals = driver as unknown as { portAnswers: (port: number) => Promise<boolean> }
    expect(await internals.portAnswers(noisePort)).toBe(false)
    await driver.dispose()
  })
})

describe('the process listing is filtered to browsers this driver could start', () => {
  it('names the browser that was resolved', async () => {
    const { browserProcessListCommand } = await import('../src/browser/driver.ts')
    const command = browserProcessListCommand('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe')
    expect(command).toContain(`Name='chrome.exe'`)
    expect(command).not.toContain('Win32_Process |')
  })

  it('never asks for the whole process table when nothing was resolved', async () => {
    // The regression this pins: passing `this.options.executablePath` straight through
    // collapsed the filter to an empty string whenever the plugin ran on its defaults,
    // so the listing covered every process on the machine — which is what let an
    // ordinary `node.exe` quoting our profile path in its argv be adopted as our
    // browser. Measured before the fix: `open() SUCCEEDED in 5471ms -> ATTACKER-1` with
    // `the driver's own child process = undefined (never spawned)`.
    const { browserProcessListCommand } = await import('../src/browser/driver.ts')
    const command = browserProcessListCommand(undefined)
    expect(command).toContain(' -Filter "')
    expect(command).toContain(`Name='chrome.exe'`)
    expect(command).not.toContain('Win32_Process |')
  })

  it('does not let a process that cannot be the browser through the filter', async () => {
    const { browserProcessListCommand } = await import('../src/browser/driver.ts')
    const command = browserProcessListCommand(undefined)
    expect(command).not.toContain(`Name='node.exe'`)
    expect(command).not.toContain(`Name='powershell.exe'`)
  })
})

describe('a port held by a process that is provably not ours', () => {
  it('fails at once instead of waiting out the launch, and names the occupant', async () => {
    // Measured before the fix: adoption fell through to a spawn, the spawn lost the port
    // to the occupant, and the user waited 30513ms for a `launch-timeout` that blamed
    // the clock — the exact misleading timeout the exit-code work removed from the
    // profile-lock path.
    const browser = await fakeBrowser('the-live-browser')
    const dir = await makeProfile()
    const { setPortOwnerResolver, BrowserDriver } = await import('../src/browser/driver.ts')
    setPortOwnerResolver(async candidate => candidate === browser.versionPort ? 4321 : undefined)

    const driver = new BrowserDriver({ headless: true, userDataDir: dir } as never)
    const reason = await (driver as unknown as {
      ownershipUnreadable: (requested: number, dir: string, ownerPid?: number) => Promise<string | undefined>
    }).ownershipUnreadable(browser.versionPort, dir, 15096)
    expect(reason).toContain('4321')
    expect(reason).toContain('15096')
    expect(reason).toContain(String(browser.versionPort))
    expect(reason).toContain('Something else holds the debugging port')
    expect(reason).not.toContain('reports no owning process')
  })

  it('says nothing when the occupant turns out to be the process we spawned', async () => {
    // The control: reading a pid that IS ours must not be reported as an occupant.
    const browser = await fakeBrowser('the-live-browser')
    const dir = await makeProfile()
    const { setPortOwnerResolver, BrowserDriver } = await import('../src/browser/driver.ts')
    setPortOwnerResolver(async candidate => candidate === browser.versionPort ? 15096 : undefined)

    const driver = new BrowserDriver({ headless: true, userDataDir: dir } as never)
    const reason = await (driver as unknown as {
      ownershipUnreadable: (requested: number, dir: string, ownerPid?: number) => Promise<string | undefined>
    }).ownershipUnreadable(browser.versionPort, dir, 15096)
    expect(reason).toBeUndefined()
  })

  it('keeps the lenient answer when the listing cannot place the port at all', async () => {
    // F-A's rescue path, and the reason this may not be tightened in the same breath: on
    // a machine where the listing cannot read other users' sockets, an unreadable answer
    // has to stay "I cannot tell", not become "somebody else has it".
    const browser = await fakeBrowser('the-live-browser')
    const dir = await makeProfile()
    const { setPortOwnerResolver, BrowserDriver } = await import('../src/browser/driver.ts')
    setPortOwnerResolver(async () => undefined)

    const driver = new BrowserDriver({ headless: true, userDataDir: dir } as never)
    const reason = await (driver as unknown as {
      ownershipUnreadable: (requested: number, dir: string, ownerPid?: number) => Promise<string | undefined>
    }).ownershipUnreadable(browser.versionPort, dir, 15096)
    expect(reason).toContain('reports no owning process')
    expect(reason).not.toContain('Something else holds the debugging port')
  })

  it('lets a child that dies on the profile lock speak instead of the occupant', async () => {
    // Two true facts meet here. The port is readably somebody else's — very often the live
    // browser that holds this profile — AND the child we spawned is dead, because that
    // same browser also holds the profile and Chrome exits 21 on the single-instance lock.
    // The exit is recorded a few milliseconds after the listing, so the occupant would win
    // by arriving first and the actionable sentence ("it must be adopted rather than
    // started") would never be heard. `settle` is the caller's chance to let it land.
    const browser = await fakeBrowser('the-live-browser')
    const dir = await makeProfile()
    const { setPortOwnerResolver, BrowserDriver } = await import('../src/browser/driver.ts')
    setPortOwnerResolver(async candidate => candidate === browser.versionPort ? 4321 : undefined)

    const driver = new BrowserDriver({ headless: true, userDataDir: dir } as never)
    const reason = await (driver as unknown as {
      ownershipUnreadable: (
        requested: number,
        dir: string,
        ownerPid?: number,
        settle?: () => Promise<{ code: number | null, signal: string | null } | undefined>,
      ) => Promise<string | undefined>
    }).ownershipUnreadable(browser.versionPort, dir, 15096, async () => ({ code: 21, signal: null }))
    expect(reason).toContain('exit code 21')
    expect(reason).toContain('must be adopted rather than started')
    expect(reason).not.toContain('Something else holds the debugging port')
  })

  it('still names the occupant when the child it waited for did not die', async () => {
    // The counterpart: waiting is not a way to bury the occupant. A child that is alive and
    // simply could not bind the port leaves the occupant as the answer, which is what keeps
    // the 30-second timeout from coming back.
    const browser = await fakeBrowser('the-live-browser')
    const dir = await makeProfile()
    const { setPortOwnerResolver, BrowserDriver } = await import('../src/browser/driver.ts')
    setPortOwnerResolver(async candidate => candidate === browser.versionPort ? 4321 : undefined)

    const driver = new BrowserDriver({ headless: true, userDataDir: dir } as never)
    const reason = await (driver as unknown as {
      ownershipUnreadable: (
        requested: number,
        dir: string,
        ownerPid?: number,
        settle?: () => Promise<{ code: number | null, signal: string | null } | undefined>,
      ) => Promise<string | undefined>
    }).ownershipUnreadable(browser.versionPort, dir, 15096, async () => undefined)
    expect(reason).toContain('Something else holds the debugging port')
    expect(reason).toContain('4321')
  })
})
