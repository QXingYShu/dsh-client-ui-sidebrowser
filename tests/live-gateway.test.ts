/**
 * Tests for the live-view WebSocket gateway.
 *
 * The gateway is the only part of this plugin that can *read the user's screen
 * and type into it* over a channel a browser can open, so the trust fence is
 * tested first and hardest here: a drive-by page that could reach
 * `ws://127.0.0.1:<port>/api/sidebrowser/live` would hold the user's logged-in
 * DeepSeek session. Everything else here is about a Host that stays alive: a
 * client that sends nonsense, a browser tab that stops reading, a viewer that
 * disappears without a handshake, and a CDP session that dies mid-click must
 * each cost one frame or one click, never the plugin.
 *
 * No Chrome and no real screencast: the source and the driver are fakes, and the
 * socket is a real `ws` client over a real loopback HTTP server that dispatches
 * upgrades the way `ctx.webServer.registerUpgrade` does. The transport is
 * exercised end to end; only Chrome is faked.
 *
 * @module
 */

import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Duplex } from 'node:stream'
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest'
import { WebSocket, WebSocketServer } from 'ws'
import type { WebRoute, WebUpgradeRoute } from '@deepseek-ai/dsh-host-webserver'
import {
  clampMetrics,
  createFlatFrameGuard,
  createLiveGateway,
  decodeFramePacket,
  DEGENERATE_BPP_THRESHOLD,
  dispatchInputEvent,
  encodeFramePacket,
  isDegenerateFrame,
  LIVE_FRAME_PATH,
  LIVE_INPUT_PATH,
  LIVE_SOCKET_PATH,
  LIVE_VIEWPORT_PATH,
  parseClientMessage,
  parseInputEvent,
  setLiveScreencastSource,
  type FlatFrameGuard,
  type FrameFacts,
  type LiveGateway,
  type LiveGatewayOptions,
  type LiveInputDriver,
  type LiveKeyParams,
  type LiveMouseParams,
  type LiveSnapshot,
  type ScreencastFrame,
  type ScreencastSource,
  type ScreencastViewport,
} from '../src/host/live-gateway.ts'

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

/** A screencast source the test drives by hand. */
interface SourceFake {
  /** The source as production code sees it. */
  readonly source: ScreencastSource
  start: Mock
  stop: Mock
  setViewport: Mock
  onFrame: Mock
  /** Push one frame to whoever is subscribed, as Chrome would. */
  emit(frame: ScreencastFrame): void
  /** How many frame subscriptions are currently live. */
  subscriptionCount(): number
}

/**
 * Build a fake screencast source.
 *
 * It mirrors the real bridge's one surprising property, because the gateway has
 * to survive it: `stop()` drops every registered listener, so a consumer that
 * subscribed only once would never hear another frame.
 */
function makeSourceFake(): SourceFake {
  const listeners = new Set<(frame: ScreencastFrame) => void>()
  const start = vi.fn(async () => undefined)
  const stop = vi.fn(() => { listeners.clear() })
  const setViewport = vi.fn(async (_viewport: ScreencastViewport | undefined) => undefined)
  const onFrame = vi.fn((listener: (frame: ScreencastFrame) => void) => {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  })
  return {
    source: {
      start: () => start(),
      stop: () => { stop() },
      onFrame: listener => onFrame(listener) as () => void,
      setViewport: viewport => setViewport(viewport),
    },
    start,
    stop,
    setViewport,
    onFrame,
    emit(frame) {
      for (const listener of [...listeners]) listener(frame)
    },
    subscriptionCount() {
      return listeners.size
    },
  }
}

/** A driver whose every method is a spy. */
interface DriverFake {
  readonly driver: LiveInputDriver
  dispatchMouse: Mock
  dispatchKey: Mock
  setDeviceMetrics: Mock
  snapshot: Mock
}

/** A snapshot with every field filled. */
function makeSnapshot(overrides: Partial<LiveSnapshot> = {}): LiveSnapshot {
  return { attached: true, loading: false, title: 'Example Domain', url: 'https://example.com/', ...overrides }
}

/** Build a driver stub whose behaviour a test can replace. */
function makeDriverFake(): DriverFake {
  const dispatchMouse = vi.fn(async (_params: LiveMouseParams) => undefined)
  const dispatchKey = vi.fn(async (_params: LiveKeyParams) => undefined)
  const setDeviceMetrics = vi.fn(async (_size: { width: number, height: number, deviceScaleFactor?: number } | undefined) => undefined)
  const snapshot = vi.fn(async (): Promise<LiveSnapshot> => makeSnapshot())
  return {
    driver: {
      dispatchMouse: params => dispatchMouse(params),
      dispatchKey: params => dispatchKey(params),
      setDeviceMetrics: size => setDeviceMetrics(size),
      snapshot: () => snapshot(),
    },
    dispatchMouse,
    dispatchKey,
    setDeviceMetrics,
    snapshot,
  }
}

// ---------------------------------------------------------------------------
// A loopback HTTP server that dispatches upgrades like the Host does
// ---------------------------------------------------------------------------

/** How long a probe waits for something that should arrive within a few ms. */
const PROBE_TIMEOUT_MS = 3000

/** Poll interval while waiting for the Host to do something. */
const POLL_INTERVAL_MS = 5

/** A running upgrade host. */
interface UpgradeHost {
  /** `ws://127.0.0.1:<port>`, with no path. */
  origin: string
  /** Destroy every socket and stop listening. */
  close(): Promise<void>
}

/**
 * Stand up an HTTP server whose only job is to hand upgrades to one route.
 *
 * This is exactly the seam `ctx.webServer.registerUpgrade` occupies, so the
 * gateway's handler is driven the way the Host will drive it rather than called
 * directly with a made-up request.
 * @param route - the upgrade route under test.
 * @returns the host and its origin.
 */
async function startUpgradeHost(route: WebUpgradeRoute): Promise<UpgradeHost> {
  const server = createServer((_req, res) => {
    res.statusCode = 404
    res.end()
  })
  // The upgrade route's own signature hands over a plain Duplex, not a Socket,
  // so that is what is tracked here.
  const sockets = new Set<Duplex>()
  server.on('upgrade', (req, socket, head) => {
    sockets.add(socket)
    socket.on('close', () => { sockets.delete(socket) })
    const path = new URL(req.url ?? '/', 'http://localhost').pathname
    if (path !== route.path) {
      socket.destroy()
      return
    }
    void route.handler(req, socket, head)
  })
  await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve) })
  const { port } = server.address() as AddressInfo
  return {
    origin: `ws://127.0.0.1:${port}`,
    close: () => new Promise<void>(resolve => {
      // Upgraded sockets are detached from the server's own tracking, so they are
      // tracked here; leaving one open would hang `server.close` for the run.
      for (const socket of [...sockets]) socket.destroy()
      sockets.clear()
      server.close(() => { resolve() })
    }),
  }
}

/** A `ws` client plus the messages it has received so far. */
interface Probe {
  client: WebSocket
  /** Every text message received, parsed. */
  texts: Record<string, unknown>[]
  /** Every binary message received. */
  binaries: Buffer[]
  /** Resolves once `check` holds. */
  waitFor(check: () => boolean, what?: string): Promise<void>
  /** Resolves with the first received text message matching `predicate`. */
  waitText(predicate: (message: Record<string, unknown>) => boolean, what?: string): Promise<Record<string, unknown>>
  /** Send one JSON text frame. */
  send(message: unknown): void
  /** Close the connection from the client side. */
  close(): void
}

/** Flatten a `ws` payload into a Buffer. */
function toBuffer(data: Buffer | ArrayBuffer | Buffer[]): Buffer {
  if (Array.isArray(data)) return Buffer.concat(data)
  if (Buffer.isBuffer(data)) return data
  return Buffer.from(data)
}

/**
 * Open a connection and start collecting what comes back.
 * @param url - the full socket URL.
 * @param headers - extra handshake headers, i.e. the trust fence's inputs.
 * @returns the probe around the connected client.
 */
async function connect(url: string, headers: Record<string, string> = { 'sec-fetch-site': 'same-origin' }): Promise<Probe> {
  const client = new WebSocket(url, { headers })
  const probe: Probe = {
    client,
    texts: [],
    binaries: [],
    waitFor: () => Promise.reject(new Error('unreachable')),
    waitText: () => Promise.reject(new Error('unreachable')),
    send: message => { client.send(JSON.stringify(message)) },
    close: () => { client.close() },
  }
  client.on('message', (data, isBinary) => {
    if (isBinary) probe.binaries.push(toBuffer(data))
    else probe.texts.push(JSON.parse(toBuffer(data).toString('utf8')) as Record<string, unknown>)
  })
  probe.waitFor = (check, what) => waitUntil(check, what)
  probe.waitText = (predicate, what) => waitUntil(
    () => probe.texts.find(predicate) !== undefined,
    what ?? 'a matching text message',
  ).then(() => probe.texts.find(predicate) as Record<string, unknown>)
  client.on('error', () => undefined)
  await new Promise<void>((resolve, reject) => {
    client.once('open', resolve)
    client.once('error', reject)
  })
  return probe
}

/** Poll until `check` holds, or fail with `what`. */
async function waitUntil(check: () => boolean, what = 'the expected change'): Promise<void> {
  const deadline = Date.now() + PROBE_TIMEOUT_MS
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise(resolve => { setTimeout(resolve, POLL_INTERVAL_MS) })
  }
}

/**
 * Attempt a handshake that is expected to be refused.
 * @param url - the socket URL.
 * @returns the HTTP status the server answered, or undefined when it answered
 * with nothing at all (a socket destroyed mid-handshake).
 */
async function attemptHandshake(url: string): Promise<number | undefined> {
  return await new Promise<number | undefined>(resolve => {
    const client = new WebSocket(url)
    client.on('error', () => { resolve(undefined) })
    client.on('unexpected-response', (_req, res) => {
      resolve(res.statusCode)
      res.destroy()
    })
    client.on('open', () => { resolve(101) })
  })
}

// ---------------------------------------------------------------------------
// Per-test bookkeeping
// ---------------------------------------------------------------------------

/** Gateways and hosts created by the current test, torn down after it. */
const cleanup: Array<() => void | Promise<void>> = []

afterEach(async () => {
  for (const dispose of cleanup.splice(0)) await dispose()
  vi.restoreAllMocks()
})

/** Build a gateway that is disposed when the test ends. */
function makeGateway(driver: LiveInputDriver, options: Omit<LiveGatewayOptions, 'driver'> = {}): LiveGateway {
  const gateway = createLiveGateway({ driver, ...options })
  cleanup.push(() => gateway.dispose())
  return gateway
}

/** Start an upgrade host that is stopped when the test ends. */
async function makeHost(gateway: LiveGateway): Promise<UpgradeHost> {
  const host = await startUpgradeHost(gateway.route)
  cleanup.push(() => host.close())
  return host
}

/** A running HTTP host. */
interface HttpHost {
  /** `http://127.0.0.1:<port>`, with no path. */
  origin: string
  /** Stop listening. */
  close(): Promise<void>
}

/**
 * Stand up an HTTP server that dispatches exact-path requests to a route table.
 *
 * The plain-request twin of {@link startUpgradeHost}: this is the seam
 * `ctx.webServer.register` occupies, so the fetch transport is driven through a
 * real `ServerResponse` — which matters, because "did the client disappear?" is
 * answered by `res` events that a fake cannot raise.
 * @param routes - the routes under test.
 * @returns the host and its origin.
 */
async function startHttpHost(routes: WebRoute[]): Promise<HttpHost> {
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname
    const route = routes.find(candidate => candidate.path === path)
    if (route === undefined) {
      res.statusCode = 404
      res.end()
      return
    }
    void route.handler(req, res)
  })
  await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve) })
  const { port } = server.address() as AddressInfo
  return {
    origin: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>(resolve => {
      // `fetch` pools keep-alive connections, and `close()` alone waits for
      // them; a test that never drained one would hang its own teardown.
      server.closeAllConnections()
      server.close(() => { resolve() })
    }),
  }
}

/** Start an HTTP host for a gateway's fetch routes, stopped when the test ends. */
async function makeHttpHost(gateway: LiveGateway): Promise<HttpHost> {
  const host = await startHttpHost(gateway.httpRoutes)
  cleanup.push(() => host.close())
  return host
}

/** One answered HTTP response. */
interface Fetched {
  status: number
  headers: Headers
  body: Buffer
}

/** Headers a panel sends: the same browser signal its other calls carry. */
const PANEL_HEADERS: Record<string, string> = { 'sec-fetch-site': 'same-origin' }

/**
 * Call one path on a host the way the panel would.
 * @param origin - the host origin.
 * @param path - the route path, with any query string.
 * @param init - method, body and extra headers.
 * @returns the answered response.
 */
async function call(origin: string, path: string, init: RequestInit = {}): Promise<Fetched> {
  const response = await fetch(`${origin}${path}`, {
    ...init,
    headers: { ...PANEL_HEADERS, ...(init.headers as Record<string, string> | undefined) },
  })
  return { status: response.status, headers: response.headers, body: Buffer.from(await response.arrayBuffer()) }
}

/** Post a JSON body to one path, the way the panel posts an event. */
async function postJson(origin: string, path: string, body: string): Promise<Fetched> {
  return call(origin, path, { method: 'POST', body, headers: { 'content-type': 'application/json' } })
}

// ---------------------------------------------------------------------------
// Frame codec
// ---------------------------------------------------------------------------

describe('binary frame packet', () => {
  /** Bytes in the fixed header; pinned so a layout change cannot slip through. */
  const HEADER_BYTES = 9

  it('lays out the discriminator, width, height, then the JPEG', () => {
    // The client decodes this header per frame and slices it straight out of an
    // ArrayBuffer, so the byte order and offsets are the whole contract:
    // [0x01][width BE][height BE][jpeg].
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46])
    const packet = encodeFramePacket({ data: jpeg.toString('base64'), width: 1280, height: 720, tabId: 'tab-1' })
    expect([...packet.subarray(0, HEADER_BYTES)]).toEqual([0x01, 0x00, 0x00, 0x05, 0x00, 0x00, 0x00, 0x02, 0xd0])
    expect(packet.length).toBe(HEADER_BYTES + jpeg.length)
    expect(packet.subarray(HEADER_BYTES)).toEqual(jpeg)
  })

  it('round-trips through the decoder', () => {
    // The decoder exists so the tests read back exactly what the encoder wrote,
    // instead of re-implementing the layout and agreeing with it by accident.
    const jpeg = Buffer.from('a fake jpeg body')
    const packet = encodeFramePacket({ data: jpeg.toString('base64'), width: 800, height: 600, tabId: 'tab-1' })
    expect(decodeFramePacket(packet)).toEqual({ width: 800, height: 600, data: jpeg })
  })

  it('refuses a packet that is short or carries an unknown discriminator', () => {
    // A truncated frame and a future message kind must both be refused rather
    // than decoded into plausible nonsense: the client would otherwise paint a
    // header value the Host never sent.
    expect(decodeFramePacket(Buffer.alloc(4))).toBeUndefined()
    expect(decodeFramePacket(Buffer.alloc(HEADER_BYTES + 4))).toBeUndefined()
    const wrong = encodeFramePacket({ data: 'QUJD', width: 8, height: 8, tabId: 't' })
    wrong[0] = 0x02
    expect(decodeFramePacket(wrong)).toBeUndefined()
  })

  it('survives a frame whose dimensions are nonsense', () => {
    // `writeUInt32BE` throws on an out-of-range value, and a throw inside the
    // fan-out would take every other viewer down with one bad frame.
    expect(() => encodeFramePacket({ data: 'QUJD', width: Number.NaN, height: 1e12, tabId: 't' })).not.toThrow()
  })
})

// ---------------------------------------------------------------------------
// Message parsing, in isolation
// ---------------------------------------------------------------------------

describe('client message parsing', () => {
  it('accepts the three message kinds the panel sends', () => {
    expect(parseClientMessage('{"t":"ping"}')).toEqual({ ok: true, message: { t: 'ping' } })
    expect(parseClientMessage('{"t":"hello","w":900,"h":700,"dpr":2}')).toEqual({ ok: true, message: { t: 'hello', w: 900, h: 700, dpr: 2 } })
    const parsed = parseClientMessage('{"t":"in","e":{"k":"m","type":"mousePressed","x":1,"y":2,"button":"left","clickCount":1}}')
    expect(parsed.ok).toBe(true)
  })

  it('refuses text that is not JSON, or JSON that is not a message', () => {
    // Every refusal is a reason, never an exception: a client with a bug must
    // lose one message, not its live view mid-edit.
    expect(parseClientMessage('not json at all').ok).toBe(false)
    expect(parseClientMessage('[1,2,3]').ok).toBe(false)
    expect(parseClientMessage('"a string"').ok).toBe(false)
    expect(parseClientMessage('{"t":"launch-the-missiles"}').ok).toBe(false)
  })

  it('validates an input event field by field', () => {
    expect(parseInputEvent({ k: 'm', type: 'mouseMoved', x: 3, y: 4 })).toEqual({ k: 'm', type: 'mouseMoved', x: 3, y: 4 })
    expect(parseInputEvent({ k: 'k', type: 'keyDown', key: 'a' })).toEqual({ k: 'k', type: 'keyDown', key: 'a' })
    // No coordinates is not a pointer event, even for a wheel delta.
    expect(parseInputEvent({ k: 'm', type: 'mouseWheel', deltaY: 120 })).toBeUndefined()
    // An unknown enum is refused rather than forwarded for CDP to reject later.
    expect(parseInputEvent({ k: 'm', type: 'mouseHovered', x: 1, y: 1 })).toBeUndefined()
    expect(parseInputEvent({ k: 'm', type: 'mouseMoved', x: 'left', y: 1 })).toBeUndefined()
    expect(parseInputEvent({ k: 'k', type: 'char' })).toBeUndefined()
    expect(parseInputEvent({ k: 'zzz' })).toBeUndefined()
    expect(parseInputEvent(null)).toBeUndefined()
  })

  it('drops an unusable optional field rather than the whole event', () => {
    // A mangled `button` must not cost the user their click; CDP defaults it.
    expect(parseInputEvent({ k: 'm', type: 'mousePressed', x: 1, y: 1, button: 'thumb' }))
      .toEqual({ k: 'm', type: 'mousePressed', x: 1, y: 1 })
    expect(parseInputEvent({ k: 'k', type: 'keyDown', key: 'a', code: 42 }))
      .toEqual({ k: 'k', type: 'keyDown', key: 'a' })
  })
})

describe('hello clamping', () => {
  it('clamps width, height and ratio into a band the Host will emulate', () => {
    // The client is a browser tab: it can be 1x1, it can be a maximised 8K
    // window, and its zoom level is fractional. Applying any of that verbatim
    // resizes the user's real page to whatever the panel happens to be.
    expect(clampMetrics({ w: 900, h: 700, dpr: 1.5 })).toEqual({ w: 900, h: 700, dpr: 1.5 })
    expect(clampMetrics({ w: 10, h: 99_999, dpr: 9 })).toEqual({ w: 200, h: 4000, dpr: 3 })
    expect(clampMetrics({ w: 0, h: -5, dpr: 0 })).toEqual({ w: 200, h: 200, dpr: 1 })
    // Fractions round to whole CSS pixels, which is all a viewport accepts.
    expect(clampMetrics({ w: 900.6, h: 700.2, dpr: 2 })).toEqual({ w: 901, h: 700, dpr: 2 })
  })

  it('refuses a hello it cannot understand rather than guessing a size', () => {
    // Defaulting a bad hello would silently resize the user's page to a number
    // nobody asked for; a refusal leaves the page alone and says why.
    expect(clampMetrics({ w: 'wide', h: 700, dpr: 1 })).toBeUndefined()
    expect(clampMetrics({ w: 900, h: 700 })).toBeUndefined()
    expect(clampMetrics({ w: null, h: 700, dpr: 1 })).toBeUndefined()
    expect(clampMetrics('nope')).toBeUndefined()
  })
})

describe('input dispatch', () => {
  it('maps a mouse event onto the driver, with no tabId', () => {
    // `tabId` is omitted on purpose: the panel mirrors whichever tab is
    // selected, so "the tab in front of me" is always the right target and the
    // client never has to track tab ids.
    const driver = makeDriverFake()
    return dispatchInputEvent(driver.driver, {
      k: 'm', type: 'mousePressed', x: 12, y: 34, button: 'left', buttons: 1, clickCount: 2, modifiers: 2,
    }).then(() => {
      expect(driver.dispatchMouse).toHaveBeenCalledTimes(1)
      expect(driver.dispatchMouse.mock.calls[0]).toHaveLength(1)
      expect(driver.dispatchMouse.mock.calls[0]?.[0]).toEqual({
        type: 'mousePressed', x: 12, y: 34, button: 'left', buttons: 1, clickCount: 2, modifiers: 2,
      })
    })
  })

  it('maps a key event onto the driver and never onto the mouse one', () => {
    const driver = makeDriverFake()
    return dispatchInputEvent(driver.driver, {
      k: 'k', type: 'char', key: 'a', text: 'a', windowsVirtualKeyCode: 65, modifiers: 1,
    }).then(() => {
      expect(driver.dispatchKey).toHaveBeenCalledTimes(1)
      expect(driver.dispatchKey.mock.calls[0]?.[0]).toEqual({ type: 'char', key: 'a', text: 'a', windowsVirtualKeyCode: 65, modifiers: 1 })
      expect(driver.dispatchMouse).not.toHaveBeenCalled()
    })
  })

  it('resolves even when the driver refuses', () => {
    // A dead CDP session (tab closed, Chrome crashed, browser still launching)
    // must cost one lost click, not the gateway and every other viewer.
    const driver = makeDriverFake()
    driver.dispatchMouse.mockRejectedValueOnce(new Error('no tab'))
    return expect(dispatchInputEvent(driver.driver, { k: 'm', type: 'mouseMoved', x: 1, y: 1 })).resolves.toBeUndefined()
  })
})

// ---------------------------------------------------------------------------
// The trust fence
// ---------------------------------------------------------------------------

describe('trust fence on the upgrade', () => {
  it('refuses a handshake carrying no browser signal at all', async () => {
    // Without this fence any page the user visits could open the socket and get
    // a remote-control channel into their logged-in DeepSeek session. A bare
    // client sends no Origin, no sec-fetch-site and no cookie, so it is not the
    // panel.
    const driver = makeDriverFake()
    const source = makeSourceFake()
    const gateway = makeGateway(driver.driver)
    gateway.attach(source.source)
    const host = await makeHost(gateway)
    const handleUpgrade = vi.spyOn(WebSocketServer.prototype, 'handleUpgrade')

    expect(await attemptHandshake(`${host.origin}${LIVE_SOCKET_PATH}`)).toBe(401)
    expect(handleUpgrade).not.toHaveBeenCalled()
    expect(source.start).not.toHaveBeenCalled()
    expect(gateway.viewerCount).toBe(0)
  })

  it('accepts the panel, which a browser reaches from its own origin', async () => {
    // Browsers send `Origin` on a WebSocket handshake and `sec-fetch-site` on a
    // same-origin fetch, so the real sidebar passes the same fence its HTTP
    // calls already pass.
    const driver = makeDriverFake()
    const gateway = makeGateway(driver.driver)
    const host = await makeHost(gateway)
    const probe = await connect(`${host.origin}${LIVE_SOCKET_PATH}`)
    await probe.waitFor(() => gateway.viewerCount === 1, 'the viewer to be admitted')
  })

  it('lets the desktop shell in on its auth cookie, and nothing else in without one', async () => {
    // The desktop shell serves the GUI from `dsh-app://app/` and strips the
    // fetch headers on the way in; the Host's auth cookie is what identifies it,
    // over the same loopback socket as everything else. A client carrying no
    // signal at all gets the same 401 it would get on the HTTP routes.
    const driver = makeDriverFake()
    const gateway = makeGateway(driver.driver)
    const host = await makeHost(gateway)
    expect(await attemptHandshake(`${host.origin}${LIVE_SOCKET_PATH}`)).toBe(401)
    const probe = await connect(`${host.origin}${LIVE_SOCKET_PATH}`, { cookie: 'dsh-auth-abc=1' })
    await viewerCountIs(gateway, 1)
  })
})

// ---------------------------------------------------------------------------
// Session lifecycle
// ---------------------------------------------------------------------------

describe('viewer lifecycle', () => {
  it('starts the source for the first viewer and stops it for the last', async () => {
    const driver = makeDriverFake()
    const source = makeSourceFake()
    const gateway = makeGateway(driver.driver)
    gateway.attach(source.source)
    const host = await makeHost(gateway)

    // Nothing paints until somebody is looking: mounting the plugin must not
    // start a screencast for a closed sidebar.
    expect(source.start).not.toHaveBeenCalled()

    const first = await connect(`${host.origin}${LIVE_SOCKET_PATH}`)
    const second = await connect(`${host.origin}${LIVE_SOCKET_PATH}`)
    await viewerCountIs(gateway, 2)
    expect(source.start).toHaveBeenCalledTimes(1)

    first.close()
    await viewerCountIs(gateway, 1)
    // The page belongs in the sidebar only while it is open.
    expect(source.stop).not.toHaveBeenCalled()

    second.close()
    await viewerCountIs(gateway, 0)
    expect(source.stop).toHaveBeenCalledTimes(1)
  })

  it('releases the emulated viewport when the last viewer goes', async () => {
    // The override resizes the *real* page. Leaving it in place would leave the
    // user's own Chrome stuck at sidebar width after they closed the panel, so
    // both the source's record of it and the driver's override are cleared.
    const driver = makeDriverFake()
    const source = makeSourceFake()
    const gateway = makeGateway(driver.driver)
    gateway.attach(source.source)
    const host = await makeHost(gateway)

    const probe = await connect(`${host.origin}${LIVE_SOCKET_PATH}`)
    await viewerCountIs(gateway, 1)
    probe.send({ t: 'hello', w: 800, h: 600, dpr: 1 })
    await probe.waitFor(() => driver.setDeviceMetrics.mock.calls.length > 0, 'the viewport to be applied')
    expect(driver.setDeviceMetrics).toHaveBeenLastCalledWith({ width: 800, height: 600, deviceScaleFactor: 1 })

    probe.close()
    await viewerCountIs(gateway, 0)
    expect(source.setViewport).toHaveBeenLastCalledWith(undefined)
    expect(driver.setDeviceMetrics).toHaveBeenLastCalledWith(undefined)
  })

  it('counts a socket that vanishes without a close handshake', async () => {
    // `terminate` is a network-level drop: no close frame, no FIN handshake the
    // Host gets to answer. The source must still be stopped, or a laptop that
    // sleeps with the panel open leaves Chrome screencasting forever.
    const driver = makeDriverFake()
    const source = makeSourceFake()
    const gateway = makeGateway(driver.driver)
    gateway.attach(source.source)
    const host = await makeHost(gateway)

    const probe = await connect(`${host.origin}${LIVE_SOCKET_PATH}`)
    await viewerCountIs(gateway, 1)
    probe.client.terminate()
    await viewerCountIs(gateway, 0)
    expect(source.stop).toHaveBeenCalledTimes(1)
  })

  it('resubscribes to the source on every start', async () => {
    // The source's stop() releases its listeners, so a gateway that subscribed
    // once would come back from the second panel open permanently deaf — a
    // blank live view with no error anywhere.
    const driver = makeDriverFake()
    const source = makeSourceFake()
    const gateway = makeGateway(driver.driver)
    gateway.attach(source.source)
    const host = await makeHost(gateway)

    const first = await connect(`${host.origin}${LIVE_SOCKET_PATH}`)
    await viewerCountIs(gateway, 1)
    expect(source.subscriptionCount()).toBe(1)
    first.close()
    await viewerCountIs(gateway, 0)
    expect(source.subscriptionCount()).toBe(0)

    const second = await connect(`${host.origin}${LIVE_SOCKET_PATH}`)
    await viewerCountIs(gateway, 1)
    expect(source.subscriptionCount()).toBe(1)
    source.emit({ data: Buffer.from('jpeg').toString('base64'), width: 4, height: 2, tabId: 'tab-1' })
    await second.waitFor(() => second.binaries.length === 1, 'a frame after the second open')
  })

  it('closes everything and stays closed when disposed twice', async () => {
    const driver = makeDriverFake()
    const source = makeSourceFake()
    const gateway = makeGateway(driver.driver)
    gateway.attach(source.source)
    const host = await makeHost(gateway)
    const probe = await connect(`${host.origin}${LIVE_SOCKET_PATH}`)
    await viewerCountIs(gateway, 1)

    gateway.dispose()
    gateway.dispose()
    expect(gateway.viewerCount).toBe(0)
    expect(source.stop).toHaveBeenCalledTimes(1)
    // The Host effect cleanup and the failure path both call this, so it must
    // not throw the second time.
    expect(() => gateway.attach(source.source)).not.toThrow()
  })
})

/** Wait until the gateway reports a given viewer count. */
function viewerCountIs(gateway: LiveGateway, count: number): Promise<void> {
  return waitUntil(() => gateway.viewerCount === count, `${count} viewer(s) attached`)
}

// ---------------------------------------------------------------------------
// Frame fan-out
// ---------------------------------------------------------------------------

describe('frame fan-out', () => {
  it('delivers every painted frame to every viewer', async () => {
    const driver = makeDriverFake()
    const source = makeSourceFake()
    const gateway = makeGateway(driver.driver)
    gateway.attach(source.source)
    const host = await makeHost(gateway)
    const first = await connect(`${host.origin}${LIVE_SOCKET_PATH}`)
    const second = await connect(`${host.origin}${LIVE_SOCKET_PATH}`)
    await viewerCountIs(gateway, 2)

    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9])
    source.emit({ data: jpeg.toString('base64'), width: 1280, height: 720, tabId: 'tab-1' })
    await first.waitFor(() => first.binaries.length === 1, 'a frame on the first viewer')
    await second.waitFor(() => second.binaries.length === 1, 'a frame on the second viewer')

    for (const probe of [first, second]) {
      const packet = probe.binaries[0] as Buffer
      expect(packet[0]).toBe(0x01)
      expect(packet.readUInt32BE(1)).toBe(1280)
      expect(packet.readUInt32BE(5)).toBe(720)
      expect(packet.subarray(9)).toEqual(jpeg)
    }
  })

  it('drops frames for a viewer that stopped reading, without unbounded queueing', async () => {
    // A stalled panel (a backgrounded tab, a suspended laptop) stops draining its
    // socket. Queueing anyway would turn one stuck reader into unbounded Host
    // heap growth; the viewer loses smoothness instead, which recovers.
    const driver = makeDriverFake()
    const source = makeSourceFake()
    const gateway = makeGateway(driver.driver, { maxBufferedBytes: 64 * 1024 })
    gateway.attach(source.source)
    const host = await makeHost(gateway)
    const probe = await connect(`${host.origin}${LIVE_SOCKET_PATH}`)
    await viewerCountIs(gateway, 1)

    // Stop reading, so the Host's outbound queue is the only place frames go.
    probe.client.pause()
    const jpeg = Buffer.alloc(256 * 1024, 7).toString('base64')
    const sent = 16
    for (let i = 0; i < sent; i += 1) {
      source.emit({ data: jpeg, width: 256, height: 8, tabId: 'tab-1' })
    }
    await new Promise(resolve => { setTimeout(resolve, 200) })
    probe.client.resume()

    expect(probe.binaries.length).toBeLessThan(sent)
    // The Host stayed usable throughout, which is the part that matters.
    probe.send({ t: 'ping' })
    const pong = await probe.waitText(message => message['t'] === 'pong', 'a pong after the burst')
    expect(pong).toEqual({ t: 'pong' })
  })

  it('encodes nothing and throws nothing when a listener is added after disposal', async () => {
    const driver = makeDriverFake()
    const source = makeSourceFake()
    const gateway = makeGateway(driver.driver)
    gateway.attach(source.source)
    const host = await makeHost(gateway)
    const probe = await connect(`${host.origin}${LIVE_SOCKET_PATH}`)
    await viewerCountIs(gateway, 1)
    gateway.dispose()

    // A source left running after teardown must not paint into a dead transport.
    expect(() => source.emit({ data: 'QUJD', width: 2, height: 2, tabId: 'tab-1' })).not.toThrow()
    expect(probe.binaries).toHaveLength(0)
  })
})

// ---------------------------------------------------------------------------
// Metadata channel
// ---------------------------------------------------------------------------

describe('page metadata', () => {
  it('names the mirrored page on connect', async () => {
    const driver = makeDriverFake()
    driver.snapshot.mockResolvedValue(makeSnapshot({
      tab: { id: 'tab-1', url: 'https://chat.deepseek.com/', title: 'DeepSeek' },
      title: 'DeepSeek',
      url: 'https://chat.deepseek.com/',
    }))
    const gateway = makeGateway(driver.driver)
    const host = await makeHost(gateway)
    const probe = await connect(`${host.origin}${LIVE_SOCKET_PATH}`)

    const meta = await probe.waitText(message => message['t'] === 'meta', 'the initial meta')
    expect(meta).toEqual({ t: 'meta', id: 'tab-1', url: 'https://chat.deepseek.com/', title: 'DeepSeek', phase: 'ready' })
  })

  it('reports a page that is still loading, or a browser that is not attached', async () => {
    // The panel shows these as "loading" and "not connected" respectively, which
    // is the difference between an empty sidebar and a broken plugin.
    const driver = makeDriverFake()
    const gateway = makeGateway(driver.driver)
    const host = await makeHost(gateway)

    driver.snapshot.mockResolvedValue(makeSnapshot({ loading: true }))
    const loading = await connect(`${host.origin}${LIVE_SOCKET_PATH}`)
    expect((await loading.waitText(message => message['t'] === 'meta'))['phase']).toBe('loading')

    driver.snapshot.mockRejectedValue(new Error('not attached'))
    const detached = await connect(`${host.origin}${LIVE_SOCKET_PATH}`)
    expect((await detached.waitText(message => message['t'] === 'meta'))['phase']).toBe('detached')
  })

  it('never refreshes faster than its interval', async () => {
    // The panel derives its address bar from this, and the whole page state is a
    // few hundred bytes; polling Chrome for it faster than this buys nothing and
    // spends a CDP round trip on an idle sidebar.
    const driver = makeDriverFake()
    const gateway = makeGateway(driver.driver, { metaIntervalMs: 10_000 })
    const host = await makeHost(gateway)
    const probe = await connect(`${host.origin}${LIVE_SOCKET_PATH}`)
    await probe.waitText(message => message['t'] === 'meta', 'the initial meta')

    driver.snapshot.mockResolvedValue(makeSnapshot({ title: 'a completely different title' }))
    await new Promise(resolve => { setTimeout(resolve, 150) })
    const metas = probe.texts.filter(message => message['t'] === 'meta')
    expect(metas).toHaveLength(1)
  })
})

// ---------------------------------------------------------------------------
// Input over the socket
// ---------------------------------------------------------------------------

describe('input over the socket', () => {
  it('answers a ping and keeps the connection for everything else', async () => {
    const driver = makeDriverFake()
    const gateway = makeGateway(driver.driver)
    const host = await makeHost(gateway)
    const probe = await connect(`${host.origin}${LIVE_SOCKET_PATH}`)

    probe.send({ t: 'ping' })
    expect(await probe.waitText(message => message['t'] === 'pong')).toEqual({ t: 'pong' })
  })

  it('survives a malformed frame and still serves the next one', async () => {
    // A client with a bug must lose one message, not the socket: losing the live
    // view mid-edit is the whole cost of the bug, and the Host staying up is
    // what keeps every other viewer working.
    const driver = makeDriverFake()
    const gateway = makeGateway(driver.driver)
    const host = await makeHost(gateway)
    const probe = await connect(`${host.origin}${LIVE_SOCKET_PATH}`)

    probe.client.send('{ this is not json')
    probe.send({ t: 'in', e: { k: 'u', type: 'teleport' } })
    probe.send({ t: 'in', e: { k: 'm', type: 'mouseMoved' } })
    probe.send({ t: 'hello', w: 'wide', h: 600, dpr: 1 })
    probe.send({ t: 'ping' })

    expect(await probe.waitText(message => message['t'] === 'pong')).toEqual({ t: 'pong' })
    expect(probe.texts.some(message => message['t'] === 'error')).toBe(true)
    expect(probe.texts.some(message => message['t'] === 'hello-ok')).toBe(false)
    expect(driver.dispatchMouse).not.toHaveBeenCalled()
  })

  it('applies clamped panel metrics and echoes them back', async () => {
    const driver = makeDriverFake()
    const source = makeSourceFake()
    const gateway = makeGateway(driver.driver)
    gateway.attach(source.source)
    const host = await makeHost(gateway)
    const probe = await connect(`${host.origin}${LIVE_SOCKET_PATH}`)
    await viewerCountIs(gateway, 1)

    probe.send({ t: 'hello', w: 10, h: 99_999, dpr: 9 })
    expect(await probe.waitText(message => message['t'] === 'hello-ok'))
      .toEqual({ t: 'hello-ok', w: 200, h: 4000, dpr: 3 })
    // Both halves are told: the emulation override is what resizes the page, and
    // the source needs the same numbers to aim its capture at.
    expect(driver.setDeviceMetrics).toHaveBeenCalledWith({ width: 200, height: 4000, deviceScaleFactor: 3 })
    expect(source.setViewport).toHaveBeenCalledWith({ width: 200, height: 4000, deviceScaleFactor: 3 })
  })

  it('replays a click into the page and preserves event order', async () => {
    // Two pointer positions sent a millisecond apart must reach the page a
    // millisecond apart; dispatching them concurrently would let a slow CDP
    // reply reorder them and the pointer would jump backwards.
    const driver = makeDriverFake()
    const gateway = makeGateway(driver.driver)
    const host = await makeHost(gateway)
    const probe = await connect(`${host.origin}${LIVE_SOCKET_PATH}`)

    probe.send({ t: 'in', e: { k: 'm', type: 'mousePressed', x: 10, y: 10, button: 'left', buttons: 1, clickCount: 1 } })
    probe.send({ t: 'in', e: { k: 'm', type: 'mouseReleased', x: 10, y: 10, button: 'left', buttons: 0, clickCount: 1 } })
    probe.send({ t: 'in', e: { k: 'k', type: 'char', key: 'a', text: 'a' } })
    await probe.waitFor(() => driver.dispatchKey.mock.calls.length === 1, 'the keystroke to arrive')

    expect(driver.dispatchMouse.mock.calls[0]?.[0]).toMatchObject({ type: 'mousePressed', x: 10, y: 10 })
    expect(driver.dispatchMouse.mock.calls[1]?.[0]).toMatchObject({ type: 'mouseReleased', x: 10, y: 10 })
    expect(driver.dispatchKey.mock.calls[0]?.[0]).toEqual({ type: 'char', key: 'a', text: 'a' })
    expect(driver.dispatchMouse.mock.calls[0]).toHaveLength(1)
  })

  it('keeps serving when the driver refuses an event', async () => {
    const driver = makeDriverFake()
    driver.dispatchMouse.mockRejectedValue(new Error('no tab'))
    const gateway = makeGateway(driver.driver)
    const host = await makeHost(gateway)
    const probe = await connect(`${host.origin}${LIVE_SOCKET_PATH}`)

    probe.send({ t: 'in', e: { k: 'm', type: 'mousePressed', x: 1, y: 1, button: 'left' } })
    probe.send({ t: 'ping' })
    expect(await probe.waitText(message => message['t'] === 'pong')).toEqual({ t: 'pong' })
  })
})

// ---------------------------------------------------------------------------
// The fetch transport
// ---------------------------------------------------------------------------

describe('fetch transport: trust fence', () => {
  it('refuses every route to a request carrying no browser signal', async () => {
    // These routes read the screen and type into the page exactly as the socket
    // does, so a page on the internet that reached the port would gain the same
    // remote-control channel it is refused over the upgrade. The fence is not
    // decorative and it is not per-transport.
    const driver = makeDriverFake()
    const gateway = makeGateway(driver.driver)
    const host = await makeHttpHost(gateway)

    for (const path of [LIVE_FRAME_PATH, LIVE_INPUT_PATH, LIVE_VIEWPORT_PATH]) {
      const response = await fetch(`${host.origin}${path}`, {
        method: path === LIVE_FRAME_PATH ? 'GET' : 'POST',
        body: path === LIVE_FRAME_PATH ? undefined : '{}',
      })
      expect(response.status).toBe(403)
    }
    // A refused poll must not have started a screencast either.
    expect(driver.snapshot).not.toHaveBeenCalled()
  })
})

describe('fetch transport: long poll', () => {
  it('answers 200 with the same packet bytes the socket sends', async () => {
    // Re-encoding the picture for the second transport would be the one thing
    // that makes it expensive again, so the body is literally `encodeFramePacket`'s
    // output and the layout is the socket's.
    const driver = makeDriverFake()
    const source = makeSourceFake()
    const gateway = makeGateway(driver.driver)
    gateway.attach(source.source)
    const host = await makeHttpHost(gateway)

    const pending = call(host.origin, `${LIVE_FRAME_PATH}?wait=2000`)
    await viewerCountIs(gateway, 1)
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9, 0x2a])
    source.emit({ data: jpeg.toString('base64'), width: 1280, height: 720, tabId: 'tab-1' })

    const response = await pending
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('application/octet-stream')
    expect(response.body[0]).toBe(0x01)
    expect(response.body.readUInt32BE(1)).toBe(1280)
    expect(response.body.readUInt32BE(5)).toBe(720)
    expect(response.body.subarray(9)).toEqual(jpeg)
    expect(response.headers.get('x-dsh-frame-id')).toBe('1')
  })

  it('names the path that produced the frame it is serving', async () => {
    // The payloads are full-sized on purpose: a tiny one is dropped by the
    // degenerate-frame guard, which is correct and would make this test measure
    // the guard instead of the header.
    // A frame from the scroll fallback and one from the screencast are not
    // equivalent pictures, and a client cannot tell them apart from the bytes.
    // Without this header, a fallback that silently never engaged looks exactly
    // like one that did everything right.
    const driver = makeDriverFake()
    const source = makeSourceFake()
    const gateway = makeGateway(driver.driver)
    gateway.attach(source.source)
    const host = await makeHttpHost(gateway)

    const first = call(host.origin, `${LIVE_FRAME_PATH}?since=0&wait=2000`)
    await viewerCountIs(gateway, 1)
    source.emit({ data: healthyData(), ...FRAME_BOX, tabId: 'tab-1' })
    expect((await first).headers.get('x-dsh-frame-source')).toBe('screencast')

    const second = call(host.origin, `${LIVE_FRAME_PATH}?since=1&wait=2000`)
    source.emit({ data: healthyData(), ...FRAME_BOX, tabId: 'tab-1', source: 'capture' })
    expect((await second).headers.get('x-dsh-frame-source')).toBe('capture')
  })

  it('names it on a 204 too, because that answer describes the frame the client holds', async () => {
    // A 204 is not "no picture": it is "the picture you have is still current".
    // Reporting the source only on a 200 would make the diagnostics line flicker
    // back to a default every time the page held still.
    const driver = makeDriverFake()
    const source = makeSourceFake()
    const gateway = makeGateway(driver.driver)
    gateway.attach(source.source)
    const host = await makeHttpHost(gateway)

    const first = call(host.origin, `${LIVE_FRAME_PATH}?since=0&wait=2000`)
    await viewerCountIs(gateway, 1)
    source.emit({ data: healthyData(), ...FRAME_BOX, tabId: 'tab-1', source: 'capture' })
    expect((await first).headers.get('x-dsh-frame-source')).toBe('capture')

    const idle = await call(host.origin, `${LIVE_FRAME_PATH}?since=1&wait=120`)
    expect(idle.status).toBe(204)
    expect(idle.headers.get('x-dsh-frame-source')).toBe('capture')
  })

  it('tells a socket which path its frames came from, on attach and on a change', async () => {
    // A socket has no headers, so the same fact travels as a message: once when
    // a viewer attaches — it has nothing to compare against — and again whenever
    // the path changes, which is a gesture rather than a repaint.
    const driver = makeDriverFake()
    const source = makeSourceFake()
    const gateway = makeGateway(driver.driver)
    gateway.attach(source.source)
    const host = await makeHost(gateway)
    const probe = await connect(`${host.origin}${LIVE_SOCKET_PATH}`)
    await viewerCountIs(gateway, 1)

    const attached = await probe.waitText(message => message.t === 'frame-source', 'the source on attach')
    expect(attached.source).toBe('screencast')

    source.emit({ data: healthyData(), ...FRAME_BOX, tabId: 'tab-1', source: 'capture' })
    const changed = await probe.waitText(
      message => message.t === 'frame-source' && message.source === 'capture',
      'the change to capture',
    )
    expect(changed.source).toBe('capture')
    await probe.waitFor(() => probe.binaries.length === 1, 'the captured frame itself')
  })

  it('answers 204 with no body once the wait budget runs out', async () => {
    // An idle page costs one parked request rather than a poll per frame. 204
    // rather than 200-with-an-empty-body: a poll that succeeded must be
    // distinguishable from one that failed, and only the status line says so.
    const driver = makeDriverFake()
    const gateway = makeGateway(driver.driver)
    const host = await makeHttpHost(gateway)

    const started = Date.now()
    const response = await call(host.origin, `${LIVE_FRAME_PATH}?wait=120`)
    const elapsed = Date.now() - started
    expect(response.status).toBe(204)
    expect(response.body).toHaveLength(0)
    expect(elapsed).toBeGreaterThanOrEqual(100)
    // Well under the cap even if the machine is loaded; the point is that the
    // request was bounded rather than parked forever.
    expect(elapsed).toBeLessThan(PROBE_TIMEOUT_MS)
  })

  it('clamps the wait into 0..3000 instead of obeying it', async () => {
    // An untrusted `wait` must not park a request open, and a negative one must
    // not resolve before the handler is ready.
    const driver = makeDriverFake()
    const gateway = makeGateway(driver.driver)
    const host = await makeHttpHost(gateway)
    expect((await call(host.origin, `${LIVE_FRAME_PATH}?wait=-500`)).status).toBe(204)
    expect((await call(host.origin, `${LIVE_FRAME_PATH}?wait=not-a-number`)).status).toBe(204)
  })

  it('does not resend a frame the panel already holds', async () => {
    // The panel carries one request in flight and asks only for what is newer,
    // so an unchanged page answers 204 instead of pushing the same picture
    // across the wire again.
    const driver = makeDriverFake()
    const source = makeSourceFake()
    const gateway = makeGateway(driver.driver)
    gateway.attach(source.source)
    const host = await makeHttpHost(gateway)

    const jpeg = 'Zmlyc3Q=' // "first"
    const firstPoll = call(host.origin, `${LIVE_FRAME_PATH}?since=0&wait=2000`)
    await viewerCountIs(gateway, 1)
    source.emit({ data: jpeg, width: 4, height: 4, tabId: 'tab-1' })
    const first = await firstPoll
    expect(first.status).toBe(200)
    const id = first.headers.get('x-dsh-frame-id') as string

    expect((await call(host.origin, `${LIVE_FRAME_PATH}?since=${id}&wait=100`)).status).toBe(204)

    const secondPoll = call(host.origin, `${LIVE_FRAME_PATH}?since=${id}&wait=2000`)
    await viewerCountIs(gateway, 1)
    source.emit({ data: Buffer.from('second').toString('base64'), width: 4, height: 4, tabId: 'tab-1' })
    const second = await secondPoll
    expect(second.status).toBe(200)
    expect(Number(second.headers.get('x-dsh-frame-id'))).toBeGreaterThan(Number(id))
  })

  it('carries the page identity beside the frame', async () => {
    // The panel's address bar and tab title come from here, and a page title is
    // arbitrary text: percent-encoded, or a newline would truncate the response.
    const driver = makeDriverFake()
    driver.snapshot.mockResolvedValue(makeSnapshot({
      tab: { id: 'tab-1', url: 'https://chat.deepseek.com/', title: 'DeepSeek 深度思考\nreply' },
      url: 'https://chat.deepseek.com/',
      title: 'DeepSeek 深度思考\nreply',
    }))
    const source = makeSourceFake()
    const gateway = makeGateway(driver.driver)
    gateway.attach(source.source)
    const host = await makeHttpHost(gateway)

    const pending = call(host.origin, `${LIVE_FRAME_PATH}?w=800&h=600&dpr=2&wait=2000`)
    await viewerCountIs(gateway, 1)
    source.emit({ data: Buffer.from('jpeg').toString('base64'), width: 1600, height: 1200, tabId: 'tab-1' })
    const response = await pending

    expect(decodeURIComponent(response.headers.get('x-dsh-url') as string)).toBe('https://chat.deepseek.com/')
    expect(decodeURIComponent(response.headers.get('x-dsh-title') as string)).toBe('DeepSeek 深度思考\nreply')
    expect(response.headers.get('x-dsh-viewport')).toBe('800x600@2')
  })
})

describe('fetch transport: viewport', () => {
  it('clamps the reported size with the same rules the socket hello uses', async () => {
    // One clamp, both transports: a panel that could get a different answer by
    // switching transports would resize the user's page two different ways.
    const driver = makeDriverFake()
    const gateway = makeGateway(driver.driver)
    const host = await makeHttpHost(gateway)

    const response = await call(host.origin, `${LIVE_FRAME_PATH}?w=10&h=99999&dpr=9&wait=0`)
    expect(response.status).toBe(204)
    expect(clampMetrics({ w: 10, h: 99_999, dpr: 9 })).toEqual({ w: 200, h: 4000, dpr: 3 })
    expect(driver.setDeviceMetrics).toHaveBeenLastCalledWith({ width: 200, height: 4000, deviceScaleFactor: 3 })
    expect(response.headers.get('x-dsh-viewport')).toBe('200x4000@3')
  })

  it('leaves the page alone when the poll reports no size at all', async () => {
    // The emulation override resizes the real page. A panel that never sent a
    // size must not have one invented for it: completing the request from a
    // zero base would clamp the user's page to the 200x200 floor of a panel that
    // never asked to be resized.
    const driver = makeDriverFake()
    const gateway = makeGateway(driver.driver)
    const host = await makeHttpHost(gateway)

    expect((await call(host.origin, `${LIVE_FRAME_PATH}?wait=50`)).status).toBe(204)
    expect(driver.setDeviceMetrics).not.toHaveBeenCalled()
  })

  it('applies an explicit resize without waiting for the next poll', async () => {
    // Dragging the sidebar produces a continuous stream of new sizes; without
    // this the page would follow along at the next poll, which looks like the
    // sidebar dragging behind the user's cursor.
    const driver = makeDriverFake()
    const gateway = makeGateway(driver.driver)
    const host = await makeHttpHost(gateway)

    const response = await postJson(host.origin, LIVE_VIEWPORT_PATH, JSON.stringify({ w: 1024.4, h: 768, dpr: 1.5 }))
    expect(response.status).toBe(200)
    expect(JSON.parse(response.body.toString('utf8'))).toEqual({ ok: true, w: 1024, h: 768, dpr: 1.5 })
    expect(driver.setDeviceMetrics).toHaveBeenLastCalledWith({ width: 1024, height: 768, deviceScaleFactor: 1.5 })
  })

  it('reports an unusable size as ok:false rather than a 4xx', async () => {
    // A 4xx sends the panel into transport-level retry for something retrying
    // cannot fix; a malformed body is a client bug and is answered as one.
    const driver = makeDriverFake()
    const gateway = makeGateway(driver.driver)
    const host = await makeHttpHost(gateway)

    for (const body of ['{ not json', '{"w":"wide"}', '{"w":10}']) {
      const response = await postJson(host.origin, LIVE_VIEWPORT_PATH, body)
      expect(response.status).toBe(200)
      expect(JSON.parse(response.body.toString('utf8'))['ok']).toBe(false)
    }
    expect(driver.setDeviceMetrics).not.toHaveBeenCalled()
  })
})

describe('fetch transport: input', () => {
  it('dispatches a click through the same validator the socket uses', async () => {
    const driver = makeDriverFake()
    const gateway = makeGateway(driver.driver)
    const host = await makeHttpHost(gateway)

    const body = JSON.stringify({ t: 'in', e: { k: 'm', type: 'mousePressed', x: 12, y: 34, button: 'left', clickCount: 1, buttons: 1 } })
    const response = await postJson(host.origin, LIVE_INPUT_PATH, body)
    expect(response.status).toBe(200)
    expect(JSON.parse(response.body.toString('utf8'))).toEqual({ ok: true })
    await waitUntil(() => driver.dispatchMouse.mock.calls.length === 1, 'the click to reach the driver')
    expect(driver.dispatchMouse.mock.calls[0]?.[0]).toEqual({ type: 'mousePressed', x: 12, y: 34, button: 'left', clickCount: 1, buttons: 1 })
    expect(driver.dispatchMouse.mock.calls[0]).toHaveLength(1)
  })

  it('accepts a bare event body through the very same validator', async () => {
    // Not a second parser: the same `parseInputEvent`, so accepting the
    // unwrapped form cannot give a panel a different validation.
    const driver = makeDriverFake()
    const gateway = makeGateway(driver.driver)
    const host = await makeHttpHost(gateway)

    const response = await postJson(host.origin, LIVE_INPUT_PATH, JSON.stringify({ k: 'k', type: 'char', key: 'a', text: 'a' }))
    expect(JSON.parse(response.body.toString('utf8'))).toEqual({ ok: true })
    await waitUntil(() => driver.dispatchKey.mock.calls.length === 1, 'the keystroke to reach the driver')
    expect(driver.dispatchKey.mock.calls[0]?.[0]).toEqual({ type: 'char', key: 'a', text: 'a' })
  })

  it('answers a malformed event with ok:false and stays up', async () => {
    const driver = makeDriverFake()
    const gateway = makeGateway(driver.driver)
    const host = await makeHttpHost(gateway)

    for (const body of ['{ not json', '{"t":"in","e":{"k":"m"}}', '{"k":"zzz"}', '{"t":"ping"}']) {
      const response = await postJson(host.origin, LIVE_INPUT_PATH, body)
      expect(response.status).toBe(200)
      const answer = JSON.parse(response.body.toString('utf8')) as Record<string, unknown>
      expect(answer['ok']).toBe(false)
      expect(typeof answer['error']).toBe('string')
    }
    // Nothing reached the browser, and the route still works afterwards.
    expect(driver.dispatchMouse).not.toHaveBeenCalled()
    expect(driver.dispatchKey).not.toHaveBeenCalled()
    const good = await postJson(host.origin, LIVE_INPUT_PATH, JSON.stringify({ t: 'in', e: { k: 'm', type: 'mouseMoved', x: 1, y: 1 } }))
    expect(JSON.parse(good.body.toString('utf8'))).toEqual({ ok: true })
  })
})

describe('fetch transport: shared viewer accounting', () => {
  it('stops the source and releases the viewport when the last poll disconnects', async () => {
    // An abandoned poll is a real departure: nothing will re-request, and a
    // leaked waiter would keep both the promise and the source alive forever.
    const driver = makeDriverFake()
    const source = makeSourceFake()
    const gateway = makeGateway(driver.driver)
    gateway.attach(source.source)
    const host = await makeHttpHost(gateway)

    const controller = new AbortController()
    const pending = call(host.origin, `${LIVE_FRAME_PATH}?w=800&h=600&dpr=1&wait=3000`, { signal: controller.signal })
      .catch(() => undefined)
    await viewerCountIs(gateway, 1)
    expect(source.start).toHaveBeenCalledTimes(1)
    expect(driver.setDeviceMetrics).toHaveBeenLastCalledWith({ width: 800, height: 600, deviceScaleFactor: 1 })

    controller.abort()
    await pending
    await viewerCountIs(gateway, 0)
    expect(source.stop).toHaveBeenCalledTimes(1)
    // The override resizes the *real* page, so clearing only the source's record
    // of it would leave the user's own Chrome stuck at sidebar width.
    expect(source.setViewport).toHaveBeenLastCalledWith(undefined)
    expect(driver.setDeviceMetrics).toHaveBeenLastCalledWith(undefined)
  })

  it('keeps the source running until the last viewer of either kind leaves', async () => {
    // A panel that has both open must not be able to make the source stop under
    // the other: a socket and an in-flight poll hold the same thing, so they
    // are counted the same way.
    const driver = makeDriverFake()
    const source = makeSourceFake()
    const gateway = makeGateway(driver.driver)
    gateway.attach(source.source)
    const host = await makeHost(gateway)
    const http = await makeHttpHost(gateway)

    const socket = await connect(`${host.origin}${LIVE_SOCKET_PATH}`)
    const controller = new AbortController()
    const pending = call(http.origin, `${LIVE_FRAME_PATH}?wait=3000`, { signal: controller.signal }).catch(() => undefined)
    await viewerCountIs(gateway, 2)
    expect(source.start).toHaveBeenCalledTimes(1)

    controller.abort()
    await pending
    await viewerCountIs(gateway, 1)
    expect(source.stop).not.toHaveBeenCalled()

    socket.close()
    await viewerCountIs(gateway, 0)
    expect(source.stop).toHaveBeenCalledTimes(1)
  })

  it('does not tear the source down between a panel\'s consecutive polls', async () => {
    // A panel re-requests well inside the idle window after receiving a frame.
    // Stopping in that gap would restart Chrome's screencast and re-apply the
    // device-metrics override once per frame, and the page would visibly jump —
    // which is exactly what users reported as the sidebar twitching.
    const driver = makeDriverFake()
    const source = makeSourceFake()
    const gateway = makeGateway(driver.driver, { idleStopMs: 300 })
    gateway.attach(source.source)
    const host = await makeHttpHost(gateway)

    const firstPoll = call(host.origin, `${LIVE_FRAME_PATH}?since=0&wait=100`)
    await viewerCountIs(gateway, 1)
    source.emit({ data: Buffer.from('a').toString('base64'), width: 2, height: 2, tabId: 'tab-1' })
    const first = await firstPoll
    expect(first.status).toBe(200)
    const id = first.headers.get('x-dsh-frame-id') as string
    // The panel's next request names what it already holds; nothing changed, so
    // this one answers empty.
    expect((await call(host.origin, `${LIVE_FRAME_PATH}?since=${id}&wait=100`)).status).toBe(204)
    await new Promise(resolve => { setTimeout(resolve, 50) })
    expect(source.stop).not.toHaveBeenCalled()

    // A panel that really went away is still released, just not instantly: the
    // idle window is bounded, so a laptop that sleeps with the sidebar open does
    // not leave Chrome screencasting until the Host restarts.
    await waitUntil(() => source.stop.mock.calls.length === 1, 'the idle window to expire')
  })
})

// ---------------------------------------------------------------------------
// The reported twitch
//
// Measured on a real page. Before the idle-timeout policy, a 12-second window
// held 21 screencast stop/starts and 21 `clearDeviceMetricsOverride` calls, and
// the poll loop degenerated into a 40 ms self-exciting spin. After it, 60 seconds
// on a static page held zero of both and delivered two frames in total.
//
// So the fault was the STOP decision, not the viewport call: restarting the
// screencast re-applied the emulation override, and the restart fired whenever
// the client's request cadence crossed a grace period chosen on this side of the
// wire. These tests encode that criterion — while the panel is asking, the
// screencast is never torn down and nothing is pushed at it — rather than
// anything about repeated override calls, which measurement showed are free.
// ---------------------------------------------------------------------------

describe('the reported twitch: a watching panel never restarts the screencast', () => {
  /** A gap comfortably longer than the 250 ms grace period this policy replaced. */
  const GAP_BEYOND_OLD_POLICY_MS = 400

  it('survives a gap between polls that the old grace period could not', async () => {
    // This is the precise regression. The old code set a 250 ms timer whenever a
    // poll answered and stopped the source when it fired, so any inter-request
    // gap past that — which the client had no way to know about — tore down and
    // restarted Chrome's screencast, and every restart re-applied the viewport.
    const driver = makeDriverFake()
    const source = makeSourceFake()
    const gateway = makeGateway(driver.driver)
    gateway.attach(source.source)
    const host = await makeHttpHost(gateway)

    expect((await call(host.origin, `${LIVE_FRAME_PATH}?w=750&h=658&dpr=1&wait=0`)).status).toBe(204)
    await new Promise(resolve => { setTimeout(resolve, GAP_BEYOND_OLD_POLICY_MS) })
    expect((await call(host.origin, `${LIVE_FRAME_PATH}?w=750&h=658&dpr=1&wait=0`)).status).toBe(204)

    expect(source.start).toHaveBeenCalledTimes(1)
    expect(source.stop).not.toHaveBeenCalled()
  })

  it('holds one screencast and one viewport through a whole static session', async () => {
    // The acceptance criterion from a real measurement: on a static page, a long
    // window must contain zero `Page.stopScreencast` and zero
    // `clearDeviceMetricsOverride`. In this harness those are `source.stop()` and
    // the `undefined` arm of the two viewport calls.
    const driver = makeDriverFake()
    const source = makeSourceFake()
    const gateway = makeGateway(driver.driver)
    gateway.attach(source.source)
    const host = await makeHttpHost(gateway)

    // Mixed cadence, because a static page parks its full wait while a moving one
    // answers at once; the policy must not depend on which it got.
    for (let poll = 0; poll < 8; poll += 1) {
      const response = await call(host.origin, `${LIVE_FRAME_PATH}?w=750&h=658&dpr=1&wait=${poll % 2 === 0 ? 120 : 0}`)
      expect(response.status).toBe(204)
      await new Promise(resolve => { setTimeout(resolve, 30) })
    }

    expect(source.start).toHaveBeenCalledTimes(1)
    expect(source.stop).not.toHaveBeenCalled()
    expect(source.setViewport).not.toHaveBeenCalledWith(undefined)
    expect(driver.setDeviceMetrics).not.toHaveBeenCalledWith(undefined)
  })

  it('pushes nothing at the panel while the page paints nothing', async () => {
    // The second half of the criterion, and the one that matters most: on the
    // panel's side every new picture revokes the previous blob and swaps `src`,
    // and that swap is the flash. A static page must converge to no traffic at
    // all, not merely to traffic the Host is willing to absorb.
    const driver = makeDriverFake()
    const source = makeSourceFake()
    const gateway = makeGateway(driver.driver)
    gateway.attach(source.source)
    const host = await makeHttpHost(gateway)
    const upgradeHost = await makeHost(gateway)
    const socket = await connect(`${upgradeHost.origin}${LIVE_SOCKET_PATH}`)

    // The source never paints, because the page never changes.
    for (let poll = 0; poll < 4; poll += 1) {
      await call(host.origin, `${LIVE_FRAME_PATH}?w=750&h=658&dpr=1&wait=0`)
    }
    await socket.waitFor(() => socket.texts.length > 0, 'the socket to be answered at least once')
    expect(socket.binaries).toHaveLength(0)
  })

  it('still stops the source and releases the viewport once the panel stops asking', async () => {
    // The idle window is only a bound on the wait, not a reason to keep
    // screencasting forever: a closed sidebar must hand the user's Chrome its
    // real size back.
    const driver = makeDriverFake()
    const source = makeSourceFake()
    const gateway = makeGateway(driver.driver, { idleStopMs: 40 })
    gateway.attach(source.source)
    const host = await makeHttpHost(gateway)

    await call(host.origin, `${LIVE_FRAME_PATH}?w=750&h=658&dpr=1&wait=0`)
    expect(source.stop).not.toHaveBeenCalled()

    await waitUntil(() => source.stop.mock.calls.length === 1, 'the source to be stopped')
    expect(source.setViewport).toHaveBeenLastCalledWith(undefined)
    expect(driver.setDeviceMetrics).toHaveBeenLastCalledWith(undefined)
  })
})

// ---------------------------------------------------------------------------
// Viewport
//
// An unchanged size is not re-sent. That is a cheap guard, measured at one
// 0.26 ms CDP round trip and no visible effect — NOT the fix for the twitch
// above, which lives with the stop policy. These tests describe what the code
// does so the behaviour stays pinned, without claiming a cost it does not have.
// ---------------------------------------------------------------------------

describe('viewport: an unchanged size is not re-sent', () => {
  it('applies the device-metrics override once, not on every poll', async () => {
    // Worth one round trip saved per poll and nothing more: twenty identical
    // overrides were measured at zero reflow, zero new frames and zero resize
    // events. The behaviour is pinned because the code does it, not because
    // anything depended on it.
    const driver = makeDriverFake()
    const gateway = makeGateway(driver.driver)
    const host = await makeHttpHost(gateway)

    for (let poll = 0; poll < 5; poll += 1) {
      await call(host.origin, `${LIVE_FRAME_PATH}?w=750&h=658&dpr=2&wait=0`)
    }
    expect(driver.setDeviceMetrics).toHaveBeenCalledTimes(1)
    expect(driver.setDeviceMetrics).toHaveBeenLastCalledWith({ width: 750, height: 658, deviceScaleFactor: 2 })
  })

  it('applies it again as soon as the size really changes, exactly once', async () => {
    // The skip must be a comparison, not a latch: a panel that is genuinely
    // resized has to reach the page, or the mirrored view never matches it.
    const driver = makeDriverFake()
    const gateway = makeGateway(driver.driver)
    const host = await makeHttpHost(gateway)

    await call(host.origin, `${LIVE_FRAME_PATH}?w=750&h=658&dpr=2&wait=0`)
    await call(host.origin, `${LIVE_FRAME_PATH}?w=800&h=658&dpr=2&wait=0`)
    await call(host.origin, `${LIVE_FRAME_PATH}?w=800&h=658&dpr=2&wait=0`)
    expect(driver.setDeviceMetrics).toHaveBeenCalledTimes(2)
    expect(driver.setDeviceMetrics).toHaveBeenLastCalledWith({ width: 800, height: 658, deviceScaleFactor: 2 })
  })

  it('does not re-apply a size that only the clamp would change back', async () => {
    // A panel mid-drag can legitimately ask for a 100px-wide viewport. The
    // clamp turns that into 200, so the second identical ask is already in force
    // and must not reach Chrome.
    const driver = makeDriverFake()
    const gateway = makeGateway(driver.driver)
    const host = await makeHttpHost(gateway)

    await call(host.origin, `${LIVE_FRAME_PATH}?w=100&h=600&dpr=1&wait=0`)
    await call(host.origin, `${LIVE_FRAME_PATH}?w=100&h=600&dpr=1&wait=0`)
    expect(driver.setDeviceMetrics).toHaveBeenCalledTimes(1)
  })

  it('reports the size actually in force, not the one this request asked for', async () => {
    // Otherwise the panel would believe it had applied a size the Host silently
    // skipped, and would keep sending it forever.
    const driver = makeDriverFake()
    const gateway = makeGateway(driver.driver)
    const host = await makeHttpHost(gateway)

    await call(host.origin, `${LIVE_FRAME_PATH}?w=750&h=658&dpr=2&wait=0`)
    const again = await call(host.origin, `${LIVE_FRAME_PATH}?w=750&h=658&dpr=2&wait=0`)
    expect(again.headers.get('x-dsh-viewport')).toBe('750x658@2')
  })

  it('treats the explicit viewport route the same way', async () => {
    // Dragging the sidebar is a stream of near-identical sizes; the endpoint that
    // exists precisely to make a drag instant gets the same skip.
    const driver = makeDriverFake()
    const gateway = makeGateway(driver.driver)
    const host = await makeHttpHost(gateway)

    await postJson(host.origin, LIVE_VIEWPORT_PATH, JSON.stringify({ w: 750, h: 658, dpr: 2 }))
    await postJson(host.origin, LIVE_VIEWPORT_PATH, JSON.stringify({ w: 750, h: 658, dpr: 2 }))
    expect(driver.setDeviceMetrics).toHaveBeenCalledTimes(1)
  })
})

// ---------------------------------------------------------------------------
// Chrome restarts
//
// The panel abandons a poll at `LIVE_POLL_WAIT_MS + LIVE_POLL_SLACK_MS` = 8 s,
// and cannot tell a slow answer from a broken one: past that deadline it backs
// off 1, 2, 4, 8, 10 s. That is the user's "blank for ten seconds, then a frame
// appears". Measured before this was fixed, with the driver's viewport apply
// standing in for a real restart:
//
//   apply blocks 2.6 s -> 204 at 5.6 s  (survives, under 3 s of margin)
//   apply blocks 6.0 s -> 204 at 9.0 s  (past the client's deadline -> backoff)
//
// The status was always a correct 204. The fault was the latency, so the fix is
// latency, and it lives here rather than in the client so that every client gets
// it. The sampled restart alone ate most of the margin, and a busier machine
// spends the rest.
// ---------------------------------------------------------------------------

describe('Chrome restart: the poll answers on time and never with an error', () => {
  /** The client's own abandon deadline, which the Host must stay under. */
  const CLIENT_ABANDON_MS = 8_000

  /** The restart that was actually sampled on a real Chrome, rounded up. */
  const BLOCKING_RESTART_MS = 2600

  /** Stand in for a restart: the driver refuses nothing, it just blocks. */
  function blockViewportApply(driver: ReturnType<typeof makeDriverFake>, ms: number): void {
    driver.setDeviceMetrics.mockImplementation(async () => { await new Promise(resolve => { setTimeout(resolve, ms) }) })
  }

  it('answers within the wait the client asked for, however long the restart takes', { timeout: 60_000 }, async () => {
    const driver = makeDriverFake()
    const source = makeSourceFake()
    const gateway = makeGateway(driver.driver)
    gateway.attach(source.source)
    const host = await makeHttpHost(gateway)
    blockViewportApply(driver, BLOCKING_RESTART_MS)

    const started = Date.now()
    const response = await call(host.origin, `${LIVE_FRAME_PATH}?w=750&h=658&dpr=1&wait=3000`)
    const elapsed = Date.now() - started

    expect(response.status).toBe(204)
    expect(elapsed).toBeLessThan(4000)
    expect(elapsed).toBeLessThan(CLIENT_ABANDON_MS)
  })

  it('answers 204 rather than a transport error while the driver is unusable', { timeout: 60_000 }, async () => {
    // A restart refuses the snapshot too, so the metadata read fails as well.
    // None of that is a broken transport: on this route a non-2xx is what makes a
    // client start backing off, and "I have no new frame" must not read as one.
    const driver = makeDriverFake()
    const source = makeSourceFake()
    const gateway = makeGateway(driver.driver)
    gateway.attach(source.source)
    const host = await makeHttpHost(gateway)
    blockViewportApply(driver, BLOCKING_RESTART_MS)
    driver.snapshot.mockRejectedValue(new Error('driver disposed during restart'))

    const response = await call(host.origin, `${LIVE_FRAME_PATH}?w=750&h=658&dpr=1&wait=300`)
    expect(response.status).toBe(204)
    expect(response.body).toHaveLength(0)
    // The viewport header is honest whichever side of the cut-off the apply is on:
    // blank while nothing is in force yet, or exactly the size that was asked for.
    // Never a guess, and never claiming a size the page has not actually reached.
    const reported = response.headers.get('x-dsh-viewport')
    expect(reported === '' || reported === '750x658@1').toBe(true)
  })

  it('delivers the resized frame on the very next poll', { timeout: 60_000 }, async () => {
    // The whole point: the client re-asks within milliseconds of a 204, and this
    // time the page is up, so the frame arrives without any backoff in between.
    const driver = makeDriverFake()
    const source = makeSourceFake()
    const gateway = makeGateway(driver.driver)
    gateway.attach(source.source)
    const host = await makeHttpHost(gateway)
    blockViewportApply(driver, 400)

    await call(host.origin, `${LIVE_FRAME_PATH}?w=750&h=658&dpr=1&wait=300`)

    const repainted = call(host.origin, `${LIVE_FRAME_PATH}?w=750&h=658&dpr=1&wait=300`)
    await waitUntil(() => source.subscriptionCount() === 1, 'the source to be streaming')
    source.emit({ data: Buffer.from('after-restart').toString('base64'), width: 1500, height: 1316, tabId: 'tab-1' })
    const response = await repainted

    expect(response.status).toBe(200)
    expect(response.body.readUInt32BE(1)).toBe(1500)
  })

  it('still applies a size that is not already in force', async () => {
    // The budget must bound the WAIT, not cancel the work: the page has to reach
    // the size the panel asked for, or the fix would trade a blank panel for a
    // panel that never resizes.
    const driver = makeDriverFake()
    const gateway = makeGateway(driver.driver)
    const host = await makeHttpHost(gateway)

    await call(host.origin, `${LIVE_FRAME_PATH}?w=750&h=658&dpr=1&wait=0`)
    expect(driver.setDeviceMetrics).toHaveBeenCalledWith({ width: 750, height: 658, deviceScaleFactor: 1 })
  })
})

describe('source replacement ordering', () => {
  it('hands the incoming source the size already in force', async () => {
    // `applyViewport` skips an unchanged size, so a replacement would otherwise
    // never be told what the page is at: it starts knowing nothing, and on its
    // own tab switch it would mirror the next page at full desktop size.
    const driver = makeDriverFake()
    const first = makeSourceFake()
    const second = makeSourceFake()
    const gateway = makeGateway(driver.driver)
    gateway.attach(first.source)
    const host = await makeHttpHost(gateway)

    await call(host.origin, `${LIVE_FRAME_PATH}?w=750&h=658&dpr=2&wait=0`)
    gateway.attach(second.source)

    expect(second.setViewport).toHaveBeenCalledWith({ width: 750, height: 658, deviceScaleFactor: 2 })
    // And the driver is not told again: the override is already correct, and
    // re-sending it is the churn the skip exists to avoid.
    expect(driver.setDeviceMetrics).toHaveBeenCalledTimes(1)
  })

  it('keeps a watching viewer\'s size when the source is detached, and gives it back when that viewer goes', async () => {
    // Detaching used to leave the emulation override applied with nothing
    // streaming, and `stopSourceIfIdle` would never run to clear it while a poll
    // viewer was still attached — so the user's own Chrome sat at panel width
    // with no screencast to explain why.
    //
    // The answer is not to wipe the override, though: a panel is still watching
    // and it asked for that size. Detaching hands the page back to whoever still
    // claims it, and the override goes when the last claim goes. Measured before
    // this: a viewer watching at 750x658 had the source detached underneath it and
    // the driver was told `undefined` while `viewerCount` was still 1.
    const driver = makeDriverFake()
    const source = makeSourceFake()
    const gateway = makeGateway(driver.driver, { idleStopMs: 500 })
    gateway.attach(source.source)
    const host = await makeHttpHost(gateway)

    const controller = new AbortController()
    const pending = call(host.origin, `${LIVE_FRAME_PATH}?w=750&h=658&dpr=1&wait=3000`, { signal: controller.signal }).catch(() => undefined)
    await viewerCountIs(gateway, 1)
    expect(driver.setDeviceMetrics).toHaveBeenLastCalledWith({ width: 750, height: 658, deviceScaleFactor: 1 })

    gateway.attach(undefined)
    await new Promise(resolve => { setTimeout(resolve, 120) })
    expect(gateway.viewerCount).toBe(1)
    expect(driver.setDeviceMetrics).toHaveBeenLastCalledWith({ width: 750, height: 658, deviceScaleFactor: 1 })

    // The detached source is deliberately NOT called again: it has been released,
    // and reaching back into it is the ordering hazard this very change is about.
    // Its own `stop()` already dropped the viewport it held.
    expect(source.stop).toHaveBeenCalledTimes(1)

    controller.abort()
    await pending
    await waitUntil(
      () => driver.setDeviceMetrics.mock.calls.at(-1)?.[0] === undefined,
      'the override to be cleared once the last viewer has gone',
    )
    expect(driver.setDeviceMetrics).toHaveBeenLastCalledWith(undefined)
  })
})

// ---------------------------------------------------------------------------
// The integration hook
// ---------------------------------------------------------------------------

describe('screencast source hook', () => {
  it('reaches a gateway created before the source existed', async () => {
    // The two halves land independently; the loader entry cannot be forced to
    // know which one mounts first, so the hook has to work in either order.
    const driver = makeDriverFake()
    const source = makeSourceFake()
    const gateway = makeGateway(driver.driver)
    expect(source.onFrame).not.toHaveBeenCalled()
    setLiveScreencastSource(source.source)
    const host = await makeHost(gateway)

    const probe = await connect(`${host.origin}${LIVE_SOCKET_PATH}`)
    await viewerCountIs(gateway, 1)
    await probe.waitFor(() => source.start.mock.calls.length === 1, 'the attached source to start')
    setLiveScreencastSource(undefined)
  })
})

// ---------------------------------------------------------------------------
// Degenerate frames
// ---------------------------------------------------------------------------

/** A frame's geometry the tests share, so a comparison is never refused for size. */
const FRAME_BOX = { width: 1280, height: 720 }

/** Lasting a while, before asserting that nothing arrived. */
const settle = (): Promise<void> => new Promise(resolve => { setTimeout(resolve, POLL_INTERVAL_MS * 2) })

/** A payload with the detail a real page's frame carries. */
const healthyData = (): string => Buffer.alloc(120_000, 0x41).toString('base64')

/** A payload of the size a band of background compresses to. */
const degenerateData = (): string => Buffer.from([0xff, 0xd8, 0xff, 0xd9, 0x2a]).toString('base64')

/** The facts of a frame at {@link FRAME_BOX} carrying `data`. */
function factsFor(data: string, overrides: Partial<FrameFacts> = {}): FrameFacts {
  return { ...FRAME_BOX, byteLength: Buffer.byteLength(data, 'base64'), tabId: 'tab-1', ...overrides }
}

describe('the rule for a frame that is not a picture of a page', () => {
  const healthy = factsFor(healthyData())

  it('never calls the first frame degenerate, because nothing is being held', () => {
    // Holding it would mean showing nothing at all, which is strictly worse than
    // showing a poor frame - and the first frame of a session is often
    // `about:blank`, which is exactly what this looks like.
    expect(isDegenerateFrame(factsFor(degenerateData()), undefined)).toBe(false)
  })

  it('never compares frames of different tabs', () => {
    // A frame only means something against a frame of the same page. Measuring a
    // newly selected tab against the old tab's picture is how a tab switch would
    // show the previous page for a second.
    expect(isDegenerateFrame(factsFor(degenerateData(), { tabId: 'tab-2' }), healthy)).toBe(false)
  })

  it('never compares frames of different sizes', () => {
    // A resized panel legitimately produces a differently shaped frame with a
    // very different byte count; the ratio moves with the area.
    expect(isDegenerateFrame(factsFor(degenerateData(), { width: 640 }), healthy)).toBe(false)
  })

  it('accepts a frame carrying the detail a whole page has', () => {
    expect(isDegenerateFrame(healthy, healthy)).toBe(false)
  })

  it('rejects a frame at the ratios actually measured for the bug', () => {
    // The two populations are far apart on this machine: 2000-6484 bytes for a
    // band of background at 804x1136, and 120000-197000 for the real page.
    expect(isDegenerateFrame(factsFor(degenerateData(), { byteLength: 6_484 }), healthy)).toBe(true)
    expect(isDegenerateFrame(factsFor(degenerateData(), { byteLength: 2_000 }), healthy)).toBe(true)
  })

  it('puts the threshold between the two populations rather than on either', () => {
    // Around the threshold, not on it: 0.02 has no exact binary representation,
    // so a test that sits exactly on the constant would be asserting a rounding
    // artefact instead of the rule.
    const area = FRAME_BOX.width * FRAME_BOX.height
    const justOver = { ...healthy, byteLength: Math.ceil(area * DEGENERATE_BPP_THRESHOLD) + 1 }
    const justUnder = { ...healthy, byteLength: Math.floor(area * DEGENERATE_BPP_THRESHOLD) - 1 }
    expect(isDegenerateFrame(justOver, healthy)).toBe(false)
    expect(isDegenerateFrame(justUnder, healthy)).toBe(true)
  })

  it('refuses to answer when the geometry cannot support a ratio', () => {
    // A zero or absent dimension is a measurement that did not happen. Answering
    // "degenerate" on one would hold frames for a reason that is not real.
    expect(isDegenerateFrame({ ...healthy, byteLength: 4, width: 0 }, { ...healthy, width: 0 })).toBe(false)
    expect(isDegenerateFrame({ ...healthy, byteLength: 4, height: Number.NaN }, { ...healthy, height: Number.NaN })).toBe(false)
  })
})

describe('the hold is bounded', () => {
  it('holds at most maxConsecutive frames and then shows one', () => {
    // Without the cap a page that is genuinely a blank surface would never be
    // shown and the panel would sit on whatever it saw last.
    const guard = createFlatFrameGuard({ maxConsecutive: 3 })
    const healthy = factsFor(healthyData())
    const degenerate = factsFor(degenerateData())
    expect([1, 2, 3].map(() => guard.shouldDrop(degenerate, healthy))).toEqual([true, true, true])
    // The fourth is shown, and the streak starts over rather than staying spent.
    expect(guard.shouldDrop(degenerate, healthy)).toBe(false)
    expect(guard.shouldDrop(degenerate, healthy)).toBe(true)
  })

  it('lets a good frame end the streak', () => {
    // Otherwise a slow trickle of bad frames spread over a minute would hold at
    // the cap and stop holding at all.
    const guard = createFlatFrameGuard({ maxConsecutive: 3 })
    const healthy = factsFor(healthyData())
    const degenerate = factsFor(degenerateData())
    expect(guard.shouldDrop(degenerate, healthy)).toBe(true)
    expect(guard.shouldDrop(healthy, healthy)).toBe(false)
    expect(guard.shouldDrop(degenerate, healthy)).toBe(true)
  })

  it('lets a frame through once the hold has lasted too long', async () => {
    // The count is not enough on its own: a page that scrolls slowly produces bad
    // frames minutes apart, and the client must not be held back that long.
    const guard = createFlatFrameGuard({ maxConsecutive: 100, maxHoldMs: 5 })
    const healthy = factsFor(healthyData())
    const degenerate = factsFor(degenerateData())
    expect(guard.shouldDrop(degenerate, healthy)).toBe(true)
    await settle()
    expect(guard.shouldDrop(degenerate, healthy)).toBe(false)
    expect(guard.shouldDrop(degenerate, healthy)).toBe(true)
  })

  it('forgets the streak when told to', () => {
    // What a stopped source and a changed tab both need: a streak from the page
    // the client has left must not suppress the first real frames of the next.
    const guard: FlatFrameGuard = createFlatFrameGuard({ maxConsecutive: 3 })
    const healthy = factsFor(healthyData())
    const degenerate = factsFor(degenerateData())
    expect(guard.shouldDrop(degenerate, healthy)).toBe(true)
    guard.reset()
    expect([1, 2, 3].map(() => guard.shouldDrop(degenerate, healthy))).toEqual([true, true, true])
  })
})

describe('a held frame never reaches a client', () => {
  it('leaves a parked poll holding the id it already had', async () => {
    // Holding a frame is the ABSENCE of a broadcast: the id must not advance, or
    // a polling panel would conclude something changed and that it had missed it.
    const driver = makeDriverFake()
    const source = makeSourceFake()
    const gateway = makeGateway(driver.driver)
    gateway.attach(source.source)
    const host = await makeHttpHost(gateway)

    const first = call(host.origin, `${LIVE_FRAME_PATH}?since=0&wait=2000`)
    await viewerCountIs(gateway, 1)
    source.emit({ data: healthyData(), ...FRAME_BOX, tabId: 'tab-1' })
    const served = await first
    expect(served.status).toBe(200)
    expect(served.headers.get('x-dsh-frame-id')).toBe('1')

    const held = call(host.origin, `${LIVE_FRAME_PATH}?since=1&wait=120`)
    source.emit({ data: degenerateData(), ...FRAME_BOX, tabId: 'tab-1' })
    const timedOut = await held
    expect(timedOut.status).toBe(204)
    expect(timedOut.headers.get('x-dsh-frame-id')).toBe('1')

    // And the page is not stuck behind it: the next real frame is served.
    const next = call(host.origin, `${LIVE_FRAME_PATH}?since=1&wait=2000`)
    source.emit({ data: healthyData(), ...FRAME_BOX, tabId: 'tab-1' })
    const after = await next
    expect(after.status).toBe(200)
    expect(after.headers.get('x-dsh-frame-id')).toBe('2')
  })

  it('sends nothing to a socket, then releases the held frame at the cap', async () => {
    const driver = makeDriverFake()
    const source = makeSourceFake()
    const gateway = makeGateway(driver.driver)
    gateway.attach(source.source)
    const host = await makeHost(gateway)
    const probe = await connect(`${host.origin}${LIVE_SOCKET_PATH}`)
    await viewerCountIs(gateway, 1)

    source.emit({ data: healthyData(), ...FRAME_BOX, tabId: 'tab-1' })
    await probe.waitFor(() => probe.binaries.length === 1, 'the real frame to arrive')

    for (let i = 0; i < 3; i += 1) source.emit({ data: degenerateData(), ...FRAME_BOX, tabId: 'tab-1' })
    await settle()
    // Holding is the absence of a send, so the panel is still showing the last
    // good picture rather than a band of background painted over it.
    expect(probe.binaries).toHaveLength(1)

    source.emit({ data: degenerateData(), ...FRAME_BOX, tabId: 'tab-1' })
    await probe.waitFor(() => probe.binaries.length === 2, 'the held frame to be released by the cap')
  })

  it('broadcasts the first frame of a session even when it looks degenerate', async () => {
    // A panel that is shown nothing is worse than a panel shown an empty page:
    // the user cannot tell "the page is blank" from "the plugin is broken".
    const driver = makeDriverFake()
    const source = makeSourceFake()
    const gateway = makeGateway(driver.driver)
    gateway.attach(source.source)
    const host = await makeHost(gateway)
    const probe = await connect(`${host.origin}${LIVE_SOCKET_PATH}`)
    await viewerCountIs(gateway, 1)

    source.emit({ data: degenerateData(), ...FRAME_BOX, tabId: 'tab-1' })
    await probe.waitFor(() => probe.binaries.length === 1, 'the first frame to arrive')
  })
})

// ---------------------------------------------------------------------------
// Who owns the size the page is at
//
// The emulation override resizes the *user's* page, and every caller of the poll
// route can set it from a query string. Measured before this was pinned: a
// one-off `?w=900&h=1200` on a page with no source attached left
// `setDeviceMetrics` at `900x1200` for ever, because the only release path ran
// through the screencast teardown and no screencast had ever started.
//
// The model these tests pin: a viewport belongs to the page but is *asked for*
// by a viewer, so the ask is recorded per viewer, the newest ask is the one in
// force, and a viewer that goes hands the page back to the next-newest ask — or
// to nobody, which clears the override entirely.
// ---------------------------------------------------------------------------

describe('fetch transport: a viewer gives its size back', () => {
  it('gives a one-off probe\'s size back when nothing follows the probe', async () => {
    // The counter-example guard. No source, no socket, one request — the exact
    // shape that used to strand the override: the probe is the only viewer, so
    // its departure is the whole teardown path, and the page must not stay at
    // the size it asked for.
    const driver = makeDriverFake()
    const gateway = makeGateway(driver.driver, { idleStopMs: 120 })
    const host = await makeHttpHost(gateway)

    expect((await call(host.origin, `${LIVE_FRAME_PATH}?w=900&h=1200&dpr=1&wait=0`)).status).toBe(204)
    expect(driver.setDeviceMetrics).toHaveBeenLastCalledWith({ width: 900, height: 1200, deviceScaleFactor: 1 })

    await waitUntil(
      () => driver.setDeviceMetrics.mock.calls.at(-1)?.[0] === undefined,
      'the probe\'s size to be given back',
    )
    expect(driver.setDeviceMetrics).toHaveBeenLastCalledWith(undefined)
  })

  it('hands the page back to a viewer that is still there when a probe goes', async () => {
    // Two viewers, two claims. The poll session's claim is given up and the
    // socket's is still standing, so the page moves BACK rather than being
    // cleared — the restore path, not just the release path. The socket holds
    // the gateway open, so nothing here can reach the teardown that clears it.
    const driver = makeDriverFake()
    const source = makeSourceFake()
    const gateway = makeGateway(driver.driver, { idleStopMs: 120 })
    gateway.attach(source.source)
    const sockets = await makeHost(gateway)
    const host = await makeHttpHost(gateway)

    const probe = await connect(`${sockets.origin}${LIVE_SOCKET_PATH}`)
    probe.send({ t: 'hello', w: 800, h: 600, dpr: 1 })
    await waitUntil(
      () => driver.setDeviceMetrics.mock.calls.at(-1)?.[0]?.width === 800,
      'the socket\'s size to be applied',
    )

    expect((await call(host.origin, `${LIVE_FRAME_PATH}?w=900&h=1200&dpr=1&wait=0`)).status).toBe(204)
    expect(driver.setDeviceMetrics).toHaveBeenLastCalledWith({ width: 900, height: 1200, deviceScaleFactor: 1 })

    // The probe's session expires, and the page returns to the viewer whose
    // claim is now newest.
    await waitUntil(
      () => driver.setDeviceMetrics.mock.calls.at(-1)?.[0]?.width === 800,
      'the page to return to the socket viewer\'s size',
    )
    expect(gateway.viewerCount).toBe(1)
    probe.close()
  })

  it('a watching panel takes its size back on its next poll', async () => {
    // The poll transport has no identity to key on: every caller shares one
    // anonymous session, so a probe cannot be told from a panel by anything on
    // the wire. What bounds the damage is that the panel re-states its size on
    // every request, so a larger one-off answer can only last until the panel
    // asks again — and if the panel has gone, the claim dies with its session.
    const driver = makeDriverFake()
    const gateway = makeGateway(driver.driver, { idleStopMs: 120 })
    const host = await makeHttpHost(gateway)

    await call(host.origin, `${LIVE_FRAME_PATH}?w=750&h=658&dpr=1&wait=0`)
    await call(host.origin, `${LIVE_FRAME_PATH}?w=900&h=1200&dpr=1&wait=0`)
    expect(driver.setDeviceMetrics).toHaveBeenLastCalledWith({ width: 900, height: 1200, deviceScaleFactor: 1 })

    await call(host.origin, `${LIVE_FRAME_PATH}?w=750&h=658&dpr=1&wait=0`)
    expect(driver.setDeviceMetrics).toHaveBeenLastCalledWith({ width: 750, height: 658, deviceScaleFactor: 1 })
  })

  it('gives an explicit resize back too when nobody is watching', async () => {
    // The same hole through the other door, and the one the booked defect did
    // not name. `POST /live/viewport` takes no identity and acquires no viewer,
    // so on a page nobody is watching it is the ONLY thing that ever names a
    // size — and with no viewer to leave, no departure could ever release it.
    // Measured before the expiry existed: with a source attached and zero
    // viewers, the override stayed at 900x1200 for good.
    const driver = makeDriverFake()
    const source = makeSourceFake()
    const gateway = makeGateway(driver.driver, { idleStopMs: 120 })
    gateway.attach(source.source)
    const host = await makeHttpHost(gateway)

    const response = await postJson(host.origin, LIVE_VIEWPORT_PATH, JSON.stringify({ w: 900, h: 1200, dpr: 1 }))
    expect(response.status).toBe(200)
    expect(gateway.viewerCount).toBe(0)
    expect(driver.setDeviceMetrics).toHaveBeenLastCalledWith({ width: 900, height: 1200, deviceScaleFactor: 1 })

    await waitUntil(
      () => driver.setDeviceMetrics.mock.calls.at(-1)?.[0] === undefined,
      'the explicit resize to be given back',
    )
    expect(driver.setDeviceMetrics).toHaveBeenLastCalledWith(undefined)
  })

  it('gives a watching panel its own size back after an explicit resize expires', async () => {
    // The reviewer's F-D shape, and the assertion the old test got wrong. It used
    // to assert the explicit size was still in force after four idle windows and
    // call that "not expiring it out from under a watching panel" — but that is
    // the failure, not the protection: the panel is left at a layout it never
    // asked for. The explicit claim takes the highest sequence number, so leaving
    // it in the map means `newestClaim` returns it for as long as the panel stays,
    // and the panel's own claim can never win again.
    //
    // A viewer being present must not make the explicit claim permanent. It holds
    // the page for one idle window and is then dropped, which replays the
    // next-newest claim — the watching panel's own size.
    const driver = makeDriverFake()
    const gateway = makeGateway(driver.driver, { idleStopMs: 60 })
    const host = await makeHttpHost(gateway)
    const probe = await connect(`${(await makeHost(gateway)).origin}${LIVE_SOCKET_PATH}`)

    probe.send({ t: 'hello', w: 400, h: 800, dpr: 1 })
    await probe.waitText(message => message.t === 'hello-ok', 'the socket hello to be answered')
    await waitUntil(
      () => driver.setDeviceMetrics.mock.calls.at(-1)?.[0]?.width === 400,
      'the viewer\'s own size to be in force',
    )
    expect(gateway.viewerCount).toBe(1)

    await postJson(host.origin, LIVE_VIEWPORT_PATH, JSON.stringify({ w: 900, h: 1200, dpr: 1 }))
    expect(driver.setDeviceMetrics).toHaveBeenLastCalledWith({ width: 900, height: 1200, deviceScaleFactor: 1 })

    // The viewer never leaves; the page must still come back to it.
    await waitUntil(
      () => driver.setDeviceMetrics.mock.calls.at(-1)?.[0]?.width === 400,
      'the viewer\'s own size to be restored after the explicit resize expired',
    )
    expect(driver.setDeviceMetrics).toHaveBeenLastCalledWith({ width: 400, height: 800, deviceScaleFactor: 1 })
    expect(gateway.viewerCount).toBe(1)

    probe.close()
  })

  it('lets a viewer that arrives after an explicit resize take the page over', async () => {
    // The other order: POST first, viewer second. The explicit claim is the older
    // one here, so the viewer's own hello is already the newest claim and there is
    // nothing to restore — the point is that neither order leaves the page at a
    // size the watching panel did not ask for.
    const driver = makeDriverFake()
    const gateway = makeGateway(driver.driver, { idleStopMs: 60 })
    const host = await makeHttpHost(gateway)

    await postJson(host.origin, LIVE_VIEWPORT_PATH, JSON.stringify({ w: 900, h: 1200, dpr: 1 }))
    expect(driver.setDeviceMetrics).toHaveBeenLastCalledWith({ width: 900, height: 1200, deviceScaleFactor: 1 })

    const probe = await connect(`${(await makeHost(gateway)).origin}${LIVE_SOCKET_PATH}`)
    probe.send({ t: 'hello', w: 400, h: 800, dpr: 1 })
    await probe.waitText(message => message.t === 'hello-ok', 'the socket hello to be answered')

    await waitUntil(
      () => driver.setDeviceMetrics.mock.calls.at(-1)?.[0]?.width === 400,
      'the newly arrived viewer\'s size to be in force',
    )
    await new Promise(resolve => { setTimeout(resolve, 200) })
    expect(driver.setDeviceMetrics).toHaveBeenLastCalledWith({ width: 400, height: 800, deviceScaleFactor: 1 })
    expect(gateway.viewerCount).toBe(1)

    probe.close()
  })
})
