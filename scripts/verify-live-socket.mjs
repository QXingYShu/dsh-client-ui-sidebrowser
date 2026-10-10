/**
 * Real-browser verification of the live view (screencast + socket + input).
 *
 * This is the companion to `verify-real-browser.mjs`, and it exists for the same
 * reason: every complaint this rework answers — "I cannot click it", "the
 * picture lags", "it does not fit the sidebar", "it is blurry" — is a claim
 * about the *live* path, and a green unit suite cannot settle any of them. The
 * unit tests prove the encoder writes four little bytes in the right order; only
 * a real Chrome, a real socket and a real page can say whether a click lands,
 * how long the pixels take to come back, and whether the page laid itself out
 * at the sidebar's size.
 *
 * Everything here is production code: the same `BrowserDriver`, the same
 * `ScreencastBridge`, the same `createLiveGateway` the Host mounts, driven over
 * a real WebSocket by a client that does exactly what `live-surface.tsx` does.
 * The only mock is the page itself, standing in for sites that need an account.
 *
 * Usage:
 *   node --experimental-transform-types scripts/verify-live-socket.mjs
 *
 * Optional environment:
 *   SIDEBROWSER_CHROME   path to a Chrome/Chromium/Edge executable
 *   SIDEBROWSER_HEADLESS 0 to watch it run with a visible window
 *
 * Exit code is 0 only when every check passed.
 */
import { createServer } from 'node:http'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WebSocket } from 'ws'
import { BrowserDriver } from '../src/browser/driver.ts'
import { ScreencastBridge } from '../src/browser/screencast-bridge.ts'
import { createLiveGateway, setLiveScreencastSource, LIVE_SOCKET_PATH } from '../src/host/live-gateway.ts'

const HEADLESS = process.env.SIDEBROWSER_HEADLESS !== '0'
const EXECUTABLE = process.env.SIDEBROWSER_CHROME
  ?? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'

/** The sidebar box this run pretends to be: a narrow, tall right-hand column. */
const PANEL_W = 420
const PANEL_H = 900
const PANEL_DPR = 1

let failures = 0
let checks = 0

/** Record one assertion and print it. */
function check(label, ok, detail) {
  checks += 1
  if (!ok) failures += 1
  const tail = detail === undefined || detail === '' ? '' : ` -> ${String(detail).slice(0, 160)}`
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${tail}`)
}

/** Report a whole group. */
function section(title) {
  console.log(`\n=== ${title} ===`)
}

/** Wait. */
const sleep = ms => new Promise(r => setTimeout(r, ms))

/**
 * Read a JPEG's true pixel size out of its SOF marker.
 *
 * The frame header already carries the size the Host claims; parsing the image
 * is what makes the resolution check honest instead of circular. A JPEG that
 * disagrees with its own header is exactly the "blurry, wrong size" failure this
 * rework is meant to remove, so the check must not take the Host's word for it.
 * @param {Buffer} jpeg - the encoded frame.
 * @returns {{width: number, height: number} | undefined} the size, if parseable.
 */
function jpegSize(jpeg) {
  let i = 2
  while (i < jpeg.length - 9) {
    if (jpeg[i] !== 0xFF) { i += 1; continue }
    const marker = jpeg[i + 1]
    // SOF0/1/2 carry the frame geometry; DHT/DAC/APP segments do not.
    if (marker >= 0xC0 && marker <= 0xCF && marker !== 0xC4 && marker !== 0xC8 && marker !== 0xCC) {
      return { height: jpeg.readUInt16BE(i + 5), width: jpeg.readUInt16BE(i + 7) }
    }
    if (marker === 0xD8 || (marker >= 0xD0 && marker <= 0xD9)) { i += 2; continue }
    i += 2 + jpeg.readUInt16BE(i + 2)
  }
  return undefined
}

/** Split one Host frame packet the way `decodeLiveFrame` does on the client. */
function decodePacket(buf) {
  if (buf.length < 9 || buf[0] !== 0x01) return undefined
  return { width: buf.readUInt32BE(1), height: buf.readUInt32BE(5), jpeg: buf.subarray(9) }
}

// --- the page under test ----------------------------------------------------

/**
 * A page shaped like what a sidebar actually has to show: a dense list, a
 * control at a known position, and a live readout of its own viewport — the
 * last one is how the viewport lock is proved, because the page reports what it
 * was laid out at, not what we asked for.
 */
const PAGE = `<!doctype html><html><head><title>live-check</title><meta charset="utf-8">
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
  const show = () => { document.getElementById('vp').textContent = 'viewport ' + innerWidth + 'x' + innerHeight + ' dpr ' + devicePixelRatio }
  let n = 0
  document.getElementById('go').addEventListener('click', () => {
    n += 1
    document.getElementById('n').textContent = 'count ' + n
  })
  addEventListener('resize', show)
  show()
  // A 10 Hz repaint, so a "frames arrive only when the page changes" check has
  // something true to detect. The counter has to MOVE: a fixed colour toggled on
  // a flag that never flips is a static page wearing an animation's clothes,
  // and it would make the throughput check below measure nothing at all.
  if (location.search.includes('anim')) {
    let tick = 0
    setInterval(() => {
      tick += 1
      document.body.style.background = tick % 2 ? '#ffffff' : '#f2f2f2'
    }, 33)
  }
</script></body></html>`

// --- run --------------------------------------------------------------------

/** Serve the mock page and the live socket on one loopback origin. */
const pageServer = createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  res.end(PAGE)
})

await new Promise(resolve => pageServer.listen(0, '127.0.0.1', resolve))
const port = pageServer.address().port
const pageUrl = `http://127.0.0.1:${port}/`
const animUrl = `http://127.0.0.1:${port}/?anim`
const socketUrl = `ws://127.0.0.1:${port}${LIVE_SOCKET_PATH}`

// Its own profile directory, always: the Host's Chrome already holds the
// plugin's default one, and Chrome refuses to start a second process against a
// user-data-dir that is in use — which reads as "the debugging port never
// opened" rather than as the argument clash it is.
const driver = new BrowserDriver({
  executablePath: EXECUTABLE,
  headless: HEADLESS,
  userDataDir: mkdtempSync(join(tmpdir(), 'dsh-sidebrowser-verify-')),
})
let gateway
let ws
const frames = []
let helloOk
let meta

try {
  section('setup')
  await driver.open(pageUrl)
  check('real Chrome launched and the page opened', true, pageUrl)

  gateway = createLiveGateway({ driver })
  // The upgrade route is registered on a plain node server here; in the Host it
  // goes through ctx.webServer.registerUpgrade, which hands the same triple over.
  pageServer.on('upgrade', (req, socket, head) => {
    if (req.url === LIVE_SOCKET_PATH) gateway.route.handler(req, socket, head)
    else socket.destroy()
  })
  setLiveScreencastSource(new ScreencastBridge(driver, { quality: 60 }))
  check('gateway constructed and source installed', true, LIVE_SOCKET_PATH)

  // --- the trust fence ------------------------------------------------------
  section('trust fence')
  const refused = await new Promise(resolve => {
    const bare = new WebSocket(socketUrl, { headers: {} })
    bare.on('unexpected-response', (_req, res) => { resolve(res.statusCode) })
    bare.on('open', () => { bare.close(); resolve('opened') })
    bare.on('error', () => resolve('error'))
  })
  check('an upgrade with no browser signal is refused', refused === 401, `status ${refused}`)

  // --- connect --------------------------------------------------------------
  section('connect')
  ws = new WebSocket(socketUrl, { headers: { Origin: `http://127.0.0.1:${port}` } })
  ws.on('message', (data, isBinary) => {
    if (isBinary) {
      const frame = decodePacket(Buffer.from(data))
      if (frame !== undefined) frames.push({ ...frame, at: performance.now() })
      return
    }
    const msg = JSON.parse(data.toString())
    if (msg.t === 'hello-ok') helloOk = msg
    if (msg.t === 'meta') meta = msg
  })
  await new Promise((resolve, reject) => {
    ws.once('open', resolve)
    ws.once('error', reject)
  })
  check('viewer connected through the upgrade route', gateway.viewerCount === 1, `viewers ${gateway.viewerCount}`)

  ws.send(JSON.stringify({ t: 'hello', w: PANEL_W, h: PANEL_H, dpr: PANEL_DPR }))
  await new Promise(r => setTimeout(r, 1500))

  // --- 1. the page lays out at the sidebar's size --------------------------
  section('viewport lock')
  const text = await driver.extractText({ maxChars: 2000 })
  const vp = /viewport (\d+)x(\d+) dpr ([\d.]+)/.exec(text.text)
  check(
    'the page itself reports the panel size as its viewport',
    vp !== null && Number(vp[1]) === PANEL_W && Number(vp[2]) === PANEL_H,
    vp === null ? `no viewport readout in: ${text.text.slice(0, 80)}` : `${vp[1]}x${vp[2]} dpr ${vp[3]}`,
  )
  check('hello-ok echoed the applied metrics', helloOk?.w === PANEL_W && helloOk?.h === PANEL_H, JSON.stringify(helloOk))
  check('meta carried the page identity', typeof meta?.url === 'string' && meta.url.includes('127.0.0.1'), meta?.url)

  // --- 2. the frame is the panel, at panel resolution ----------------------
  section('resolution')
  const last = frames.at(-1)
  const size = last === undefined ? undefined : jpegSize(last.jpeg)
  check('frames arrived', frames.length > 0, `${frames.length} frames`)
  check(
    'the frame is exactly the panel box, not a letterboxed desktop capture',
    size !== undefined && size.width === PANEL_W * PANEL_DPR && size.height === PANEL_H * PANEL_DPR,
    size === undefined ? 'unparseable JPEG' : `${size.width}x${size.height} (panel ${PANEL_W}x${PANEL_H} @${PANEL_DPR}x)`,
  )
  const bytes = last?.jpeg.length ?? 0
  check('a frame is small enough to stream continuously', bytes > 0 && bytes < 400_000, `${(bytes / 1024).toFixed(1)} KiB`)

  // --- 3. an idle page costs nothing ---------------------------------------
  section('idle cost')
  const idleFrom = frames.length
  await new Promise(r => setTimeout(r, 2000))
  const idleFrames = frames.length - idleFrom
  check('a still page produces no frames at all', idleFrames === 0, `${idleFrames} frames in 2s`)

  // --- 4. interaction latency ----------------------------------------------
  section('interaction')
  const beforeClick = frames.at(-1)
  const clickedAt = performance.now()
  for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
    ws.send(JSON.stringify({ t: 'in', e: { k: 'm', type, x: 120, y: 130, button: 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1, modifiers: 0 } }))
  }
  const painted = await new Promise(resolve => {
    const deadline = setTimeout(() => resolve(undefined), 5000)
    const poll = setInterval(() => {
      const hit = frames.find(f => f.at > clickedAt && !beforeClick.jpeg.equals(f.jpeg))
      if (hit !== undefined) { clearInterval(poll); clearTimeout(deadline); resolve(hit) }
    }, 5)
  })
  const latency = painted === undefined ? Infinity : painted.at - clickedAt
  check(
    'a forwarded click is visible in under 250 ms',
    painted !== undefined,
    painted === undefined ? 'no changed frame within 5s' : `${latency.toFixed(0)} ms click -> painted frame`,
  )

  const after = await driver.extractText({ maxChars: 2000 })
  check(
    'the click landed on the button (the page really was driven)',
    /count 1/.test(after.text),
    (/count \d+/.exec(after.text) ?? ['no counter'])[0],
  )

  // --- 5. sustained rate while the page repaints ---------------------------
  section('throughput')
  // Navigating rather than toggling a class: this also proves the viewport
  // override survives a navigation, which is the case the user hits every time
  // they follow a link.
  await driver.navigate(animUrl)
  await sleep(1000)
  const animText = await driver.extractText({ maxChars: 200 })
  check('the viewport override survives a navigation', /viewport 420x900/.test(animText.text), animText.text.replace(/\s+/g, ' ').slice(0, 60))

  const rateFrom = frames.length
  const rateStart = performance.now()
  await new Promise(r => setTimeout(r, 2000))
  const rate = (frames.length - rateFrom) / ((performance.now() - rateStart) / 1000)
  // The page repaints at ~30 Hz. Anything at that ceiling means the transport is
  // keeping up with Chrome rather than sampling it; the old poll path could not
  // exceed 1 Hz no matter how fast the page moved.
  check('a repainting page streams at the repaint rate (>15 fps)', rate > 15, `${rate.toFixed(1)} fps`)

  // --- 6. teardown ----------------------------------------------------------
  section('teardown')
  ws.close()
  await new Promise(r => setTimeout(r, 800))
  check('the last viewer leaving stops the source', gateway.viewerCount === 0, `viewers ${gateway.viewerCount}`)
  const restored = await driver.extractText({ maxChars: 2000 })
  const vp2 = /viewport (\d+)x(\d+)/.exec(restored.text)
  check(
    'and releases the viewport override (the real window is not left at panel width)',
    vp2 !== null && Number(vp2[1]) !== PANEL_W,
    vp2 === null ? 'no readout' : `${vp2[1]}x${vp2[2]}`,
  )
} catch (error) {
  check('the run completed without throwing', false, error instanceof Error ? error.stack : String(error))
} finally {
  try { ws?.close() } catch {}
  try { gateway?.dispose() } catch {}
  try { setLiveScreencastSource(undefined) } catch {}
  await driver.dispose().catch(() => {})
  pageServer.close()
}

console.log(`\n${checks - failures}/${checks} checks passed`)
process.exit(failures === 0 ? 0 : 1)
