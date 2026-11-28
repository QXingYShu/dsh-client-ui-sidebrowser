// Verifies the three surface defects this task fixed, on the wire rather than
// by reading the source:
//
//   1. the panel's "no browser window" copy carries no `{placeholder}` that
//      nothing fills, and no other template with a placeholder is called with
//      no arguments;
//   2. the page geometry the Host measures reaches the client on the transport
//      the desktop shell uses (the long poll), through the client's own reader;
//   3. a one-off `?w=&h=` request against the shared page gives its size back
//      instead of leaving the user's page at it for ever.
//
// Run: node --experimental-transform-types scripts/verify-surface-fixes.mjs
//
// It mounts the production gateway (src/host/live-gateway.ts) over a real
// loopback HTTP server, with the driver and the screencast source faked — the
// same division the vitest suite uses, and for the same reason: Chrome is not
// needed to answer a question about headers and claims, and a run that opened
// one would be a run nobody could repeat.

import { createServer } from 'node:http'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createLiveGateway, LIVE_FRAME_PATH } from '../src/host/live-gateway.ts'
import { SideBrowserApi } from '../src/client/api.ts'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const PANEL_HEADERS = { 'sec-fetch-site': 'same-origin' }

const results = []

/** Record one check and return whether it held, so a caller can stop early. */
function check(name, held, detail = '') {
  results.push({ name, held, detail })
  const mark = held ? 'ok  ' : 'FAIL'
  console.log(`${mark} ${name}${detail === '' ? '' : `\n       ${detail}`}`)
  return held
}

/** A JPEG large enough to clear the gateway's degenerate-frame guard. */
function frameBytes(width, height) {
  const area = width * height
  const payload = Buffer.alloc(Math.ceil(area * 0.05), 0x5a)
  payload.writeUInt32BE(width, 0)
  payload.writeUInt32BE(height, 4)
  return payload.toString('base64')
}

function makeDriverFake() {
  const calls = []
  return {
    calls,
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
  let running = false
  return {
    started: 0,
    get running() { return running },
    source: {
      async start() { running = true; this.started = (this.started ?? 0) + 1 },
      stop() { running = false; listeners.clear() },
      onFrame(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
      async setViewport() {},
    },
    emit(frame) { for (const listener of listeners) listener(frame) },
    get listenerCount() { return listeners.size },
  }
}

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

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function waitFor(check, ms = 2000) {
  const until = Date.now() + ms
  while (Date.now() < until) {
    if (check()) return true
    await sleep(10)
  }
  return false
}

// ---------------------------------------------------------------------------
// 1. Copy that has nothing to fill in
// ---------------------------------------------------------------------------

/** Every TypeScript source file under src/client, so the scan cannot miss one. */
function clientSources() {
  const root = join(ROOT, 'src', 'client')
  const found = []
  const walk = directory => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (/\.tsx?$/.test(entry.name)) found.push(path)
    }
  }
  walk(root)
  return found
}

function verifyCopy() {
  const localesSource = readFileSync(join(ROOT, 'src', 'client', 'locales.ts'), 'utf8')

  const unavailable = localesSource
    .split('\n')
    .filter(line => line.includes("'panel.connection.unavailable'"))
  check(
    'panel.connection.unavailable carries no placeholder',
    unavailable.length === 2 && unavailable.every(line => !/\{[a-zA-Z]+\}/.test(line)),
    unavailable.map(line => line.trim()).join('\n       '),
  )

  // Every template that does carry a placeholder, and whether the client calls
  // it without one. A placeholder left unfilled prints as itself.
  const placeholderKeys = new Set()
  for (const line of localesSource.split('\n')) {
    const match = /^\s*'([\w.]+)':\s*'([^']*)'/.exec(line)
    if (match !== null && /\{[a-zA-Z]+\}/.test(match[2])) placeholderKeys.add(match[1])
  }

  const unfilled = []
  for (const file of clientSources()) {
    const source = readFileSync(file, 'utf8')
    const pattern = /t\(\s*'([\w.]+)'\s*\)/g
    let match
    while ((match = pattern.exec(source)) !== null) {
      if (placeholderKeys.has(match[1])) unfilled.push(`${relative(ROOT, file)}: ${match[1]}`)
    }
  }
  check(
    `${placeholderKeys.size} placeholder templates, none called without arguments`,
    unfilled.length === 0,
    unfilled.length === 0 ? '' : unfilled.join('\n       '),
  )
}

// ---------------------------------------------------------------------------
// 2. Geometry on the poll transport
// ---------------------------------------------------------------------------

async function verifyGeometry() {
  const driver = makeDriverFake()
  const source = makeSourceFake()
  const gateway = createLiveGateway({ driver: driver.driver, idleStopMs: 200 })
  gateway.attach(source.source)
  const host = await startHost(gateway)

  // A browser marks its own requests as same-origin; `fetch` in node does not,
  // and the Host's fence is right to refuse an unmarked one. Adding the marker
  // is what makes this the browser's request rather than a forgery of it.
  const browserFetch = globalThis.fetch
  globalThis.fetch = (input, init = {}) => browserFetch(input, {
    ...init,
    headers: { ...init.headers, ...PANEL_HEADERS },
  })

  try {
    // The source only subscribes once a viewer is present, so the poll goes out
    // first and the frame is emitted into the request that is already waiting —
    // the real order, where the panel asks and the page then paints.
    const emitted = {
      data: frameBytes(1280, 720),
      width: 1280,
      height: 720,
      tabId: 'tab-1',
      // What the bridge measured in the page: the layout viewport is narrower
      // than the frame because the frame includes the scrollbar, and the
      // content is wider than the layout box, which is the case the widening
      // exists for.
      viewport: { layoutWidth: 526, layoutHeight: 816, clientWidth: 526, contentWidth: 964 },
    }
    const api = new SideBrowserApi(`${host.origin}/api/sidebrowser`)
    const first = api.liveFrame({ waitMs: 1000, width: 542, height: 816, dpr: 2 })
    const subscribed = await waitFor(() => source.listenerCount > 0, 1000)
    check('a poll viewer starts the source', subscribed, `screencast listeners: ${source.listenerCount}`)
    source.emit(emitted)

    // The client's own transport, not a hand-rolled fetch: if the geometry does
    // not reach the object `LivePollLoop` hands to `accept`, this sees nothing.
    const result = await first
    const frame = result.ok && result.value.kind === 'frame' ? result.value : undefined
    check(
      'the client receives the geometry the Host measured',
      frame !== undefined && frame.layoutWidth === 526 && frame.layoutHeight === 816 && frame.contentWidth === 964,
      frame === undefined
        ? `not a frame: ${JSON.stringify(result)}`
        : `frame ${frame.meta.frameId}, layout ${frame.layoutWidth}x${frame.layoutHeight}, content ${frame.contentWidth}`,
    )

    // The two features this switches on, named so a reader can find them:
    //   src/client/panel/live-surface.tsx:550  pageExtent(..., frame?.layoutWidth)
    //   src/client/panel/live-surface.tsx:1348 socket.frame?.contentWidth
    check(
      'both consumers now have a number to read',
      frame !== undefined && frame.layoutWidth !== undefined && frame.contentWidth !== undefined,
      'click mapping reads layoutWidth; the widen decision reads contentWidth',
    )

    // A page that fits has no content width at all — absent is the positive
    // statement "it fits", not "zero wide", which a widen decision would read as
    // a reason to narrow the panel.
    source.emit({
      data: frameBytes(1280, 720),
      width: 1280,
      height: 720,
      tabId: 'tab-1',
      viewport: { layoutWidth: 526, layoutHeight: 816, clientWidth: 526, contentWidth: 526 },
    })
    const second = await api.liveFrame({ since: frame?.meta.frameId ?? 0, waitMs: 1000, width: 542, height: 816, dpr: 2 })
    const fitting = second.ok && second.value.kind === 'frame' ? second.value : undefined
    check(
      'a page that fits reports no content width rather than zero',
      fitting !== undefined && fitting.contentWidth === undefined && fitting.layoutWidth === 526,
      fitting === undefined
        ? `not a frame: ${JSON.stringify(second)}`
        : JSON.stringify({ layoutWidth: fitting.layoutWidth, contentWidth: fitting.contentWidth }),
    )
  } finally {
    globalThis.fetch = browserFetch
    await host.close()
    gateway.dispose()
  }
}

// ---------------------------------------------------------------------------
// 3. A probe cannot leave the page at its size
// ---------------------------------------------------------------------------

async function verifyViewportClaim() {
  const driver = makeDriverFake()
  // No screencast source at all: this is the shape that used to strand the
  // override, because the only release path ran through the screencast teardown
  // and no screencast had ever started.
  const gateway = createLiveGateway({ driver: driver.driver, idleStopMs: 150 })
  const host = await startHost(gateway)

  try {
    await fetch(`${host.origin}${LIVE_FRAME_PATH}?w=900&h=1200&dpr=1&wait=0`, { headers: PANEL_HEADERS })
    const applied = JSON.stringify(driver.calls.at(-1) ?? null)
    check(
      'a one-off probe sets the size it asked for',
      driver.calls.at(-1)?.width === 900 && driver.calls.at(-1)?.height === 1200,
      applied,
    )

    const released = await waitFor(() => driver.calls.at(-1) === undefined, 2000)
    check(
      'and the page is given back afterwards instead of keeping it',
      released,
      `setDeviceMetrics calls: ${JSON.stringify(driver.calls)}`,
    )
  } finally {
    await host.close()
    gateway.dispose()
  }
}

// ---------------------------------------------------------------------------

console.log('verify-surface-fixes')
console.log('')

console.log('defect 1 — the panel copy')
verifyCopy()
console.log('')
console.log('defect 2 — page geometry on the poll transport')
await verifyGeometry()
console.log('')
console.log('defect 3 — a probe cannot keep the user\'s page at its size')
await verifyViewportClaim()
console.log('')

const failed = results.filter(result => !result.held)
console.log(`${results.length - failed.length}/${results.length} checks held`)
if (failed.length > 0) {
  for (const result of failed) console.log(`  FAILED ${result.name}`)
  process.exitCode = 1
}
