/**
 * Adopting a debug port only when the endpoint on it is the one this profile recorded.
 *
 * ## The failure this file pins
 *
 * The driver remembers the CDP port across relaunches, deliberately: toggling the
 * sidebar window must not hand the old Chrome's port to an unrelated process in
 * between. The cost of that memory is that "something is listening on our port" is
 * not the same statement as "our browser is listening".
 *
 * Between two launches anything can take the port — a Chromium the user started
 * themselves, an Electron app's debug port, `node --inspect` on a busy machine —
 * and every one of them answers `/json/version` with a perfectly usable
 * `webSocketDebuggerUrl`. A driver that adopts one does not fail loudly: it
 * connects, and then drives somebody else's browser. The user's sidebar fills with
 * the frames of a stranger's page, and — the part that matters — their typing is
 * forwarded into it.
 *
 * ## Why the record is the plugin's own, and not Chrome's
 *
 * The obvious signal is Chrome's `DevToolsActivePort`, which holds the port the
 * browser bound. It was measured before shipping and it does not work here:
 *
 *     --remote-debugging-port=0      -> file says 5618
 *     --remote-debugging-port=12777  -> FILE ABSENT
 *     --remote-debugging-port=12778  -> FILE ABSENT
 *
 * Chrome writes that file so a caller who asked for port 0 can discover what it
 * chose. This driver always asks for an explicit port, so the file is never there
 * and a guard reading it would have compiled, passed its tests, and protected
 * nothing — the worst outcome available, because the comment would have told the
 * next reader the case was handled.
 *
 * What is used instead is the endpoint URL. Chrome puts a freshly generated
 * identifier in the WebSocket path on every launch, nothing outside the browser
 * chooses it, and it is recorded in the profile at every successful connect. To pass
 * the check a stranger would have to be the process that generated our identifier.
 *
 * | recorded endpoint | listener reports | verdict | why |
 * | --- | --- | --- | --- |
 * | same url | same url | allow | provably ours |
 * | different url | different url | **refuse** | provably someone else |
 * | nothing recorded | anything | allow | cannot be proven foreign |
 *
 * The third row is not a loophole. On a profile's first ever run there is nothing to
 * compare against, and a profile written by an older version of this plugin has no
 * record either; refusing both would break the one thing the record exists to
 * protect — a Host restart adopting the browser that outlived it.
 *
 * ## Why the assertions are on upgrade attempts
 *
 * The obvious test — call the predicate, expect false — is worthless here, and the
 * measurement that proved it is worth recording: deleting the guard from
 * `tryConnect` left such a test **passing**, because the predicate was still correct
 * and merely no longer called. A rule living in the test is not a rule being applied.
 *
 * So these tests drive the REAL `tryConnect` against two loopback servers: one
 * answers `/json/version` like a browser, the other stands in for the CDP socket and
 * counts upgrade attempts. Whether the driver got as far as opening that socket is
 * the observable difference between refusing and adopting, and it is a fact about the
 * shipped path rather than about a copy of its logic.
 *
 * @module
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { createServer, type Server } from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'

/** Everything a test must tear down. */
const servers: Server[] = []
const created: string[] = []

/** The filename the driver records its endpoint under. */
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
 * Two loopback servers standing in for a real Chrome.
 *
 * `versionPort` answers `/json/version` with a WebSocket URL aimed at
 * `socketPort`, which counts attempts to open it. A driver that decided to adopt
 * therefore leaves a mark the test can read.
 * @param id - the identifier the fake browser puts in its WebSocket path.
 * @returns the ports, and a reader for the upgrade count.
 */
async function fakeBrowser(id: string): Promise<{
  versionPort: number
  /** The exact URL this fake advertises, which is what a record must name to match. */
  wsUrl: string
  socketAttempts: () => number
}> {
  let attempts = 0
  const socket = createServer()
  // The upgrade is REFUSED rather than left hanging, and the distinction matters for
  // what these tests can observe: `CdpClient.connect` resolves only after a real
  // handshake, and the driver records the endpoint on a resolved connect — so a stub
  // that never completes would silently stop exercising the write half of the guard.
  // Refusing gives a deterministic failure with the connection attempt still counted.
  socket.on('upgrade', (_request, connection) => {
    attempts += 1
    connection.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
  })
  const socketPort = await listen(socket)
  // The identifier lives in the PATH, and the port is the socket's — Chrome's
  // WebSocket endpoint is not the same port as its HTTP `/json` one, and a test that
  // conflated them would be asserting against a record the driver can never produce.
  const wsUrl = `ws://127.0.0.1:${socketPort}/devtools/browser/${id}`

  const version = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ webSocketDebuggerUrl: wsUrl }))
  })
  const versionPort = await listen(version)

  return { versionPort, wsUrl, socketAttempts: () => attempts }
}

/**
 * Make a profile directory, optionally with an endpoint already recorded.
 * @param recorded - the WebSocket URL to record, or undefined for no record.
 * @returns the directory path.
 */
async function makeProfile(recorded?: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-portid-'))
  created.push(dir)
  if (recorded !== undefined) {
    await writeFile(join(dir, RECORD), JSON.stringify({ webSocketDebuggerUrl: recorded }), 'utf8')
  }
  return dir
}

/** Run the driver's own adoption probe, on the real code path. */
async function probeAdoption(port: number, userDataDir: string): Promise<unknown> {
  const { BrowserDriver } = await import('../src/browser/driver.ts')
  const driver = new BrowserDriver({ headless: true, userDataDir } as never)
  const connect = (driver as unknown as {
    tryConnect: (port: number, userDataDir?: string, requireOwnership?: boolean) => Promise<unknown>
  }).tryConnect.bind(driver)
  // The adoption path is the one that asks who is answering.
  return await connect(port, userDataDir, true)
}

afterEach(async () => {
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

describe('a debug port is only adopted when the endpoint on it is ours', () => {
  it('never opens the socket of a listener whose endpoint does not match the record', async () => {
    // The bug. A stranger on our remembered port answers `/json/version` exactly as
    // well as our own browser does — the harness proves that, because the refusal has
    // to happen despite a well-formed answer. Adopting it means driving the user's
    // typing into a browser that is not ours.
    const browser = await fakeBrowser('a-stranger')
    // The record names OUR browser — a different identifier on a different socket
    // port, which is what the profile holds after a launch that has since died.
    const dir = await makeProfile('ws://127.0.0.1:1/devtools/browser/ours')

    const client = await probeAdoption(browser.versionPort, dir)
    expect(client).toBeUndefined()
    // The mark that matters: the driver did not even try to speak CDP to it.
    expect(browser.socketAttempts()).toBe(0)
  })

  it('does open the socket when the record names that endpoint', async () => {
    // The control. Without it, a driver that never connected to anything would pass
    // the test above for the wrong reason.
    const browser = await fakeBrowser('ours')
    const dir = await makeProfile(browser.wsUrl)

    await probeAdoption(browser.versionPort, dir)
    // The attempt is made and then fails against the stub, so the client is
    // undefined either way — which is exactly why the count, not the client, is the
    // assertion.
    expect(browser.socketAttempts()).toBe(1)
  })

  it('does open the socket when nothing has been recorded yet', async () => {
    // A profile's very first run, and every profile written by a version of this
    // plugin that had no record. Refusing here would mean the Host could never adopt
    // the browser that outlived it, which is the entire reason the port is
    // remembered across relaunches.
    const browser = await fakeBrowser('anything')
    const dir = await makeProfile()

    await probeAdoption(browser.versionPort, dir)
    expect(browser.socketAttempts()).toBe(1)
  })

  it('does open the socket when the record is unreadable', async () => {
    // A half-written record is a real race — the write is a plain file write — and a
    // probe landing in that window must not read as evidence of a stranger.
    const browser = await fakeBrowser('anything')
    const dir = await makeProfile()
    await writeFile(join(dir, RECORD), 'not json at all', 'utf8')

    await probeAdoption(browser.versionPort, dir)
    expect(browser.socketAttempts()).toBe(1)
  })

  it('records the endpoint it connected to, so the next adoption can compare', async () => {
    // The write half, reached through the driver's own method rather than by writing
    // the file by hand — the point is that a real connect records, and a test that
    // wrote the record itself would keep passing after that call was deleted.
    const { BrowserDriver } = await import('../src/browser/driver.ts')
    const driver = new BrowserDriver({ headless: true } as never)
    const dir = await makeProfile()
    const record = (driver as unknown as {
      recordEndpoint: (url: string, dir: string) => Promise<void>
    }).recordEndpoint.bind(driver)
    const url = 'ws://127.0.0.1:9999/devtools/browser/recorded-by-the-driver'
    await record(url, dir)

    const written = JSON.parse(await readFile(join(dir, RECORD), 'utf8')) as { webSocketDebuggerUrl?: string }
    expect(written.webSocketDebuggerUrl).toBe(url)
  })

  it('refuses the stranger introduced by the record the driver itself wrote', async () => {
    // The end-to-end shape a user would hit: our browser is recorded, it dies,
    // something else takes the port, and the next Host restart must refuse rather than
    // drive it. Both halves are exercised through the driver — the write, then the
    // refusal — so the two cannot drift apart into a passing but useless pair.
    const { BrowserDriver } = await import('../src/browser/driver.ts')
    const driver = new BrowserDriver({ headless: true } as never)
    const dir = await makeProfile()
    const record = (driver as unknown as {
      recordEndpoint: (url: string, dir: string) => Promise<void>
    }).recordEndpoint.bind(driver)
    await record('ws://127.0.0.1:1/devtools/browser/ours', dir)

    const stranger = await fakeBrowser('a-stranger')
    const client = await probeAdoption(stranger.versionPort, dir)
    expect(client).toBeUndefined()
    expect(stranger.socketAttempts()).toBe(0)
  })
})
