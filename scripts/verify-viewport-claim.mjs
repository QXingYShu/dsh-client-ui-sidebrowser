// Verifies the two claim-release defects the adversarial review found in the
// viewport claim model, on the wire rather than by reading the source:
//
//   F-D  an explicit `POST /live/viewport` takes the highest claim sequence
//        number, so while a panel is watching the probe's size could win for
//        ever: the panel's own claim could never become the newest again, and a
//        viewer being present meant the expiry was never armed at all.
//   F-E  detaching a running source called `releaseViewport()` outright, which
//        clears every claim and pushes `setDeviceMetrics(undefined)` even when a
//        panel is still watching — the watching panel lost its layout until its
//        next poll re-claimed it.
//
// Run: node --experimental-transform-types scripts/verify-viewport-claim.mjs
//
// It mounts the production gateway (src/host/live-gateway.ts) over a real
// loopback HTTP server with a real `ws` client, faking only the driver and the
// screencast source — the same division the vitest suite uses. The driver records
// every `setDeviceMetrics` argument, so "what size the page is actually at" is
// read from the same calls the Host would have sent to Chrome.

import { createServer } from 'node:http'

import { WebSocket } from 'ws'

import {
  createLiveGateway,
  LIVE_SOCKET_PATH,
  LIVE_VIEWPORT_PATH,
} from '../src/host/live-gateway.ts'

const PANEL_HEADERS = { 'sec-fetch-site': 'same-origin' }

const results = []

/** Record one check and return whether it held. */
function check(name, held, detail = '') {
  results.push({ name, held, detail })
  console.log(`${held ? 'ok  ' : 'FAIL'} ${name}${detail === '' ? '' : `\n       ${detail}`}`)
  return held
}

function makeDriverFake() {
  const calls = []
  return {
    calls,
    /** The size the page is at now, as the driver last heard it. */
    get last() { return calls.at(-1) },
    get label() { return calls.map(call => (call === undefined ? 'undefined' : `${call.width}x${call.height}@${call.deviceScaleFactor}`)).join(' -> ') },
    driver: {
      async dispatchMouse() { return undefined },
      async dispatchKey() { return undefined },
      async setDeviceMetrics(size) { calls.push(size) },
      async snapshot() { return { attached: true, loading: false, title: 'Verifier', url: 'https://example.com/' } },
    },
  }
}

function makeSourceFake() {
  const listeners = new Set()
  return {
    started: 0,
    source: {
      async start() { this.started = (this.started ?? 0) + 1 },
      stop() { listeners.clear() },
      onFrame(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
      async setViewport() {},
    },
    emit(frame) { for (const listener of listeners) listener(frame) },
  }
}

/** The HTTP side of the gateway's routes. */
async function startHost(gateway) {
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname
    const route = gateway.httpRoutes.find(candidate => candidate.path === path)
    if (route === undefined) { res.writeHead(404).end(); return }
    route.handler(req, res)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return {
    origin: `http://127.0.0.1:${port}`,
    close: () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve) }),
  }
}

/** The upgrade side: one real `ws` client, fenced like the panel's. */
async function startSocketHost(gateway) {
  const server = createServer((_req, res) => { res.writeHead(404).end() })
  server.on('upgrade', (req, socket, head) => {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname
    if (path !== gateway.route.path) { socket.destroy(); return }
    gateway.route.handler(req, socket, head)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return {
    origin: `ws://127.0.0.1:${port}`,
    close: () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve) }),
  }
}

/** A socket viewer that speaks the panel's hello and records what comes back. */
function openViewer(origin) {
  const client = new WebSocket(`${origin}${LIVE_SOCKET_PATH}`, { headers: PANEL_HEADERS })
  const texts = []
  client.on('message', data => {
    try { texts.push(JSON.parse(data.toString())) } catch { /* a binary frame, not a control message */ }
  })
  const opened = new Promise((resolve, reject) => {
    client.once('open', resolve)
    client.once('error', reject)
  })
  return {
    client,
    texts,
    opened,
    async hello(w, h, dpr) {
      const answered = new Promise(resolve => {
        const timer = setInterval(() => {
          const hit = texts.find(message => message.t === 'hello-ok')
          if (hit !== undefined) { clearInterval(timer); resolve(hit) }
        }, 5)
      })
      client.send(JSON.stringify({ t: 'hello', w, h, dpr }))
      return answered
    },
    close() { client.close() },
  }
}

async function postViewport(origin, body) {
  const response = await fetch(`${origin}${LIVE_VIEWPORT_PATH}`, {
    method: 'POST',
    headers: { ...PANEL_HEADERS, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return { status: response.status, body: await response.json() }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function waitFor(condition, ms = 2000) {
  const until = Date.now() + ms
  while (Date.now() < until) {
    if (condition()) return true
    await sleep(10)
  }
  return false
}

const sizeLabel = size => (size === undefined ? 'undefined' : `${size.width}x${size.height}@${size.deviceScaleFactor}`)

// ---------------------------------------------------------------------------
// F-D: an explicit resize must not outlive its window while a panel watches
// ---------------------------------------------------------------------------

async function verifyExplicitClaimReleaseWhileWatching() {
  const driver = makeDriverFake()
  const source = makeSourceFake()
  const gateway = createLiveGateway({ driver: driver.driver, idleStopMs: 150 })
  gateway.attach(source.source)
  const host = await startHost(gateway)
  const sockets = await startSocketHost(gateway)
  const viewer = openViewer(sockets.origin)

  try {
    await viewer.opened
    await viewer.hello(750, 658, 1)
    await waitFor(() => driver.last?.width === 750)
    check(
      'F-D the watching panel sets the page to its own size',
      driver.last?.width === 750 && driver.last?.height === 658,
      `driver saw ${sizeLabel(driver.last)} | viewerCount ${gateway.viewerCount}`,
    )

    const posted = await postViewport(host.origin, { w: 900, h: 1200, dpr: 1 })
    check(
      'F-D an explicit resize arrives and does take the page',
      posted.status === 200 && driver.last?.width === 900,
      `status ${posted.status} | driver saw ${sizeLabel(driver.last)} | viewerCount ${gateway.viewerCount}`,
    )

    // The failure the reviewer measured: four idle windows with the viewer still
    // watching, and the page still at the probe's size.
    const released = await waitFor(() => driver.last?.width === 750, 1500)
    check(
      'F-D the page comes back to the watching panel while it is still watching',
      released && driver.last?.width === 750 && driver.last?.height === 658 && gateway.viewerCount === 1,
      `driver saw ${sizeLabel(driver.last)} | viewerCount ${gateway.viewerCount}`,
    )

    check(
      'F-D the panel\'s own size was correct throughout, never the probe\'s',
      driver.last?.width === 750,
      driver.label,
    )

    // And when the panel finally goes, the override goes with it.
    viewer.close()
    const cleared = await waitFor(() => driver.last === undefined, 2000)
    check(
      'F-D the override is cleared once the last viewer has gone',
      cleared,
      `driver saw ${sizeLabel(driver.last)} | viewerCount ${gateway.viewerCount}`
        + ` | calls: [${driver.label}]`,
    )
  } finally {
    viewer.close()
    await host.close()
    await sockets.close()
    gateway.dispose()
  }
}

// ---------------------------------------------------------------------------
// F-E: detaching a source must not wipe a watching panel's claim
// ---------------------------------------------------------------------------

async function verifyDetachKeepsWatchingClaim() {
  const driver = makeDriverFake()
  const source = makeSourceFake()
  const gateway = createLiveGateway({ driver: driver.driver, idleStopMs: 400 })
  const sockets = await startSocketHost(gateway)
  const viewer = openViewer(sockets.origin)

  try {
    await viewer.opened
    await viewer.hello(750, 658, 1)
    gateway.attach(source.source)
    await waitFor(() => driver.last?.width === 750)
    check(
      'F-E a watching panel sets the page to its own size',
      driver.last?.width === 750 && gateway.viewerCount === 1,
      `driver saw ${sizeLabel(driver.last)} | viewerCount ${gateway.viewerCount}`,
    )

    // The reviewer's [6]: detach with the viewer STILL watching used to clear the
    // override outright and leave the watching panel with no layout.
    gateway.attach(undefined)
    await sleep(150)
    check(
      'F-E detaching the source does not wipe the watching panel\'s claim',
      driver.last?.width === 750 && gateway.viewerCount === 1,
      `driver saw ${sizeLabel(driver.last)} | viewerCount ${gateway.viewerCount}`
        + ` | calls: [${driver.label}]`,
    )

    // Nothing is streaming any more, so the claim must not outlive the watching.
    viewer.close()
    const cleared = await waitFor(() => driver.last === undefined, 2000)
    check(
      'F-E the override is still cleared once that viewer goes',
      cleared,
      `driver saw ${sizeLabel(driver.last)} | viewerCount ${gateway.viewerCount}`,
    )
  } finally {
    viewer.close()
    await sockets.close()
    gateway.dispose()
  }
}

// ---------------------------------------------------------------------------
// The guard the earlier defect booked: a one-off request still gives its size up
// ---------------------------------------------------------------------------

async function verifyOneOffProbeStillReleased() {
  const driver = makeDriverFake()
  const gateway = createLiveGateway({ driver: driver.driver, idleStopMs: 120 })
  const host = await startHost(gateway)

  try {
    // No source and no viewer: the request itself is the only thing that names a
    // size, and its own departure is the whole teardown path.
    const response = await fetch(`${host.origin}/api/sidebrowser/live/frame?w=900&h=1200&dpr=1&wait=0`, {
      headers: PANEL_HEADERS,
    })
    await response.arrayBuffer()
    const released = await waitFor(() => driver.last === undefined, 1500)
    check(
      'a one-off probe with no viewer still gives the page back',
      released,
      `status ${response.status} | driver calls: [${driver.label}]`,
    )
  } finally {
    await host.close()
    gateway.dispose()
  }
}

// ---------------------------------------------------------------------------

console.log('verify-viewport-claim')
console.log('')
console.log('F-D — an explicit resize is a request, not a lock')
await verifyExplicitClaimReleaseWhileWatching()
console.log('')
console.log('F-E — a detached source does not take a watching panel\'s layout away')
await verifyDetachKeepsWatchingClaim()
console.log('')
console.log('guard — the one-off probe still gives its size up')
await verifyOneOffProbeStillReleased()
console.log('')

const failed = results.filter(result => !result.held)
console.log(`${results.length - failed.length}/${results.length} checks held`)
if (failed.length > 0) {
  for (const result of failed) console.log(`  FAILED ${result.name}`)
  process.exitCode = 1
}
