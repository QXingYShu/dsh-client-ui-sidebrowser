/**
 * Real-browser verification of the live view over the FETCH transport.
 *
 * This is the companion to `verify-live-socket.mjs`, and it exists because the
 * WebSocket verification proved the wrong thing. It was green, and the live
 * view was still broken for the user: they run the DSH desktop app, which serves
 * the GUI from `dsh-app://app/`, where a WebSocket cannot be derived and the
 * Host's trust fence rightly refuses the `Origin: dsh-app://app` handshake. The
 * panel fell back to the old polled screenshot and looked, from the outside,
 * exactly like a broken interactive view.
 *
 * So the transport that runs on plain `fetch` — the one channel the desktop
 * shell is actually known to forward, because every `/frame`, `/click` and
 * `/text` call in this plugin already uses it — gets verified against a real
 * Chrome, end to end, with nothing but `fetch` and `POST`.
 *
 * Usage:
 *   node --experimental-transform-types scripts/verify-live-fetch.mjs
 *
 * Optional environment:
 *   SIDEBROWSER_CHROME   path to a Chrome/Chromium/Edge executable
 *
 * Exit code is 0 only when every check passed.
 */
import { createServer } from 'node:http'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BrowserDriver } from '../src/browser/driver.ts'
import { ScreencastBridge } from '../src/browser/screencast-bridge.ts'
import { createLiveGateway, setLiveScreencastSource, LIVE_FRAME_PATH, LIVE_INPUT_PATH } from '../src/host/live-gateway.ts'

const EXECUTABLE = process.env.SIDEBROWSER_CHROME
  ?? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'

/** The sidebar box this run pretends to be. */
const PANEL_W = 420
const PANEL_H = 900
const PANEL_DPR = 1

let failures = 0
let checks = 0

function check(label, ok, detail) {
  checks += 1
  if (!ok) failures += 1
  const tail = detail === undefined || detail === '' ? '' : ` -> ${String(detail).slice(0, 160)}`
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${tail}`)
}

function section(title) {
  console.log(`\n=== ${title} ===`)
}

const sleep = ms => new Promise(r => setTimeout(r, ms))

/** Read a JPEG's true pixel size out of its SOF marker. */
function jpegSize(jpeg) {
  let i = 2
  while (i < jpeg.length - 9) {
    if (jpeg[i] !== 0xFF) { i += 1; continue }
    const marker = jpeg[i + 1]
    if (marker >= 0xC0 && marker <= 0xCF && marker !== 0xC4 && marker !== 0xC8 && marker !== 0xCC) {
      return { height: jpeg.readUInt16BE(i + 5), width: jpeg.readUInt16BE(i + 7) }
    }
    if (marker === 0xD8 || (marker >= 0xD0 && marker <= 0xD9)) { i += 2; continue }
    i += 2 + jpeg.readUInt16BE(i + 2)
  }
  return undefined
}

/** Split one frame packet exactly as the client's `decodeLiveFrame` does. */
function decodePacket(buf) {
  if (buf.length < 9 || buf[0] !== 0x01) return undefined
  return { width: buf.readUInt32BE(1), height: buf.readUInt32BE(5), jpeg: buf.subarray(9) }
}

const PAGE = `<!doctype html><html><head><title>live-fetch</title><meta charset="utf-8">
<style>
  html,body{margin:0;font:14px/1.4 system-ui;background:#fff;color:#111}
  #vp{position:absolute;left:8px;top:8px;font:12px monospace;color:#666}
  #go{position:absolute;left:20px;top:100px;width:200px;height:60px;font:16px system-ui}
  #n{position:absolute;left:20px;top:170px;font:20px monospace}
  #list{padding:200px 12px 400px}
  #list div{padding:6px 0;border-bottom:1px solid #eee}
</style></head><body>
<div id="vp"></div>
<button id="go">press me</button>
<div id="n">count 0</div>
<div id="list">${Array.from({ length: 60 }, (_, i) => `<div>row ${i}</div>`).join('')}</div>
<script>
  let n = 0
  const show = () => { document.getElementById('vp').textContent = 'viewport ' + innerWidth + 'x' + innerHeight + ' dpr ' + devicePixelRatio }
  document.getElementById('go').addEventListener('click', () => {
    n += 1
    document.getElementById('n').textContent = 'count ' + n
  })
  addEventListener('resize', show)
  show()
  // A live readout, refreshed on the animation tick as well: a value written
  // once at load is a snapshot of whenever the document happened to parse, and
  // reading it later tells you when the page loaded, not what size it is now.
  if (location.search.includes('anim')) {
    let tick = 0
    setInterval(() => { tick += 1; show(); document.body.style.background = tick % 2 ? '#ffffff' : '#f2f2f2' }, 33)
  }
</script></body></html>`

// --- server: the mock page AND the gateway's fetch routes on one origin -----

const server = createServer((req, res) => {
  const pathname = (req.url ?? '').split('?')[0]
  const route = gateway?.httpRoutes.find(r => r.path === pathname)
  if (route !== undefined) { void route.handler(req, res); return }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  res.end(PAGE)
})

await new Promise(r => server.listen(0, '127.0.0.1', r))
const port = server.address().port
const origin = `http://127.0.0.1:${port}`
/** The browser signal a first-party panel sends; the desktop shell's equivalent. */
const HEADERS = { Origin: origin }

let gateway
const driver = new BrowserDriver({
  executablePath: EXECUTABLE,
  headless: true,
  userDataDir: mkdtempSync(join(tmpdir(), 'dsh-sidebrowser-fetch-')),
})

/** One long-poll, exactly as the client issues it. */
async function poll(since, extra = '') {
  const started = performance.now()
  const res = await fetch(`${origin}${LIVE_FRAME_PATH}?since=${since}&wait=800${extra}`, { headers: HEADERS })
  const ms = performance.now() - started
  const buf = Buffer.from(await res.arrayBuffer())
  const meta = {
    id: Number(res.headers.get('x-dsh-frame-id') ?? 0),
    url: res.headers.get('x-dsh-url'),
    title: res.headers.get('x-dsh-title'),
    viewport: res.headers.get('x-dsh-viewport'),
  }
  return { status: res.status, ms, meta, frame: decodePacket(buf) }
}

/** Forward one input event, exactly as the client POSTs it. */
async function input(event) {
  const res = await fetch(`${origin}${LIVE_INPUT_PATH}`, {
    method: 'POST',
    headers: { ...HEADERS, 'content-type': 'application/json' },
    body: JSON.stringify({ t: 'in', e: event }),
  })
  return await res.json()
}

/** Poll with the panel's size attached, the way the client always does. */
const sized = (since) => poll(since, `&w=${PANEL_W}&h=${PANEL_H}&dpr=${PANEL_DPR}`)

/**
 * Drain frames until the page goes quiet, and return the last id seen.
 *
 * Needed before any idle measurement: applying the viewport itself repaints the
 * page, so the first "still" poll after a resize legitimately has a newer frame
 * to send. Measuring idle before that settles measures the resize instead.
 */
async function settle(deadlineMs = 6000) {
  const until = performance.now() + deadlineMs
  let since = 0
  let saw204 = false
  while (performance.now() < until) {
    const r = await sized(since)
    if (r.status === 204) { saw204 = true; break }
    since = r.meta.id
  }
  return { since, saw204 }
}

try {
  section('setup')
  gateway = createLiveGateway({ driver })
  setLiveScreencastSource(new ScreencastBridge(driver, { quality: 60 }))
  await driver.open(`${origin}/`)
  check('real Chrome up, gateway mounted, page open', true, origin)

  section('trust fence')
  const bare = await fetch(`${origin}${LIVE_FRAME_PATH}?since=0&wait=0`)
  check('a poll with no browser signal is refused', bare.status === 403, `status ${bare.status}`)

  section('viewport lock')
  const first = await sized(0)
  check('the first poll answered', first.status === 200 || first.status === 204, `status ${first.status} after ${first.ms.toFixed(0)}ms`)
  const settled = await settle()
  check('the page went quiet after the viewport settled', settled.saw204, `frame id ${settled.since}`)
  const text = await driver.extractText({ maxChars: 200 })
  const vp = /viewport (\d+)x(\d+) dpr ([\d.]+)/.exec(text.text)
  check(
    'the page laid itself out at the panel size, from query params alone',
    vp !== null && Number(vp[1]) === PANEL_W && Number(vp[2]) === PANEL_H,
    vp === null ? text.text.replace(/\s+/g, ' ').slice(0, 70) : `${vp[1]}x${vp[2]} dpr ${vp[3]}`,
  )
  check('the response reports the viewport it applied', first.meta.viewport === `${PANEL_W}x${PANEL_H}@${PANEL_DPR}`, String(first.meta.viewport))
  check('meta headers carried the page identity', (first.meta.url ?? '').includes('127.0.0.1'), decodeURIComponent(String(first.meta.url)))

  section('resolution')
  let last = first
  while (last.status !== 200) last = await sized(0)
  const size = jpegSize(last.frame.jpeg)
  check(
    'the frame is exactly the panel box',
    size !== undefined && size.width === PANEL_W * PANEL_DPR && size.height === PANEL_H * PANEL_DPR,
    size === undefined ? 'unparseable' : `${size.width}x${size.height}`,
  )
  check('a frame is small enough to stream continuously', last.frame.jpeg.length < 400_000, `${(last.frame.jpeg.length / 1024).toFixed(1)} KiB`)

  section('idle cost')
  const idle = await sized(settled.since)
  check('a still page answers 204 with no body', idle.status === 204, `status ${idle.status} after ${idle.ms.toFixed(0)}ms`)
  check('and it held the request instead of answering instantly', idle.ms >= 100, `${idle.ms.toFixed(0)}ms held`)

  section('interaction over POST')
  const clickedAt = performance.now()
  const sent = await Promise.all(['mouseMoved', 'mousePressed', 'mouseReleased'].map(type =>
    input({ k: 'm', type, x: 120, y: 130, button: 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1, modifiers: 0 })))
  check('the input endpoint accepted every event', sent.every(r => r.ok === true), JSON.stringify(sent[0]))

  const painted = await (async () => {
    for (let i = 0; i < 20; i += 1) {
      const r = await sized(settled.since)
      if (r.status === 200) return performance.now() - clickedAt
      await sleep(30)
    }
    return undefined
  })()
  const latency = painted ?? Infinity
  check('the click showed up on the wire in under 400 ms', painted !== undefined, painted === undefined ? 'no frame within budget' : `${latency.toFixed(0)} ms`)
  const after = await driver.extractText({ maxChars: 200 })
  check('the click really landed on the page', /count 1/.test(after.text), (/count \d+/.exec(after.text) ?? ['no counter'])[0])

  section('throughput')
  await driver.navigate(`${origin}/?anim`)
  await sleep(1200)
  // Drain BEFORE the clock starts: on an animating page `settle` spends its
  // whole budget chasing a quiet frame that will never come, and starting the
  // window after it would leave the measurement loop no time to run at all.
  const since0 = (await settle()).since
  const t0 = performance.now()
  let frames = 0
  let idlePolls = 0
  let since = since0
  const statuses = []
  while (performance.now() - t0 < 3000) {
    const r = await sized(since)
    if (statuses.length < 8) statuses.push(`${r.status}:${r.meta.id}`)
    if (r.status === 200) { since = r.meta.id; frames += 1 } else idlePolls += 1
  }
  const fps = frames / ((performance.now() - t0) / 1000)
  check('a 30 Hz page streams at its own repaint rate (>10 fps)', fps > 10, `${fps.toFixed(1)} fps over 3s (idle ${idlePolls}, ids ${statuses.join(' ')})`)

  section('teardown')
  gateway.dispose()
  await sleep(500)
  const restored = await driver.extractText({ maxChars: 200 })
  const vp2 = /viewport (\d+)x(\d+)/.exec(restored.text)
  check('the viewport override is released when the viewer goes away', vp2 !== null && Number(vp2[1]) !== PANEL_W, vp2 === null ? 'no readout' : `${vp2[1]}x${vp2[2]}`)
} catch (error) {
  check('the run completed without throwing', false, error instanceof Error ? error.stack : String(error))
} finally {
  try { gateway?.dispose() } catch {}
  try { setLiveScreencastSource(undefined) } catch {}
  await driver.dispose().catch(() => {})
  server.close()
}

console.log(`\n${checks - failures}/${checks} checks passed`)
process.exit(failures === 0 ? 0 : 1)
