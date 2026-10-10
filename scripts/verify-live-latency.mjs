/**
 * Segmented latency: where does the time actually go between a click and a
 * visible frame?
 *
 * ## Why this exists
 *
 * The existing end-to-end number - "the click showed up on the wire in under
 * 400 ms", and a reported 7-12 ms from a later run - only covers the part
 * between the Host issuing a CDP command and the Host receiving the frame. It
 * leaves out everything the user is actually waiting for: Chrome encoding the
 * JPEG, the bytes crossing to the panel, the panel decoding them, and the
 * compositor painting them. A user saying "the lag is visible" against a 7 ms
 * number is not contradicting the number; the number is measuring something
 * else.
 *
 * So the whole path is measured, in segments, and reported separately. A total
 * tells you that something is slow. Segments tell you which part.
 *
 * ## The segments
 *
 * | | segment | clock |
 * |---|---|---|
 * | 1 | input -> CDP dispatch returns | Node `Date.now()` around `Input.dispatchMouseEvent` |
 * | 2 | 1 -> the page's own handler runs | page `performance.timeOrigin + performance.now()` |
 * | 3 | 2 -> the frame reached the Host | Node arrival of `Page.screencastFrame` |
 * | 4 | 3 -> the panel painted it | panel `performance.timeOrigin + performance.now()` |
 * | + | panel bytes received -> decoded | panel `img.onload` minus receive |
 * | + | panel decoded -> composited | one animation frame after load |
 *
 * Segment 3 is one number because this Chrome does not send
 * `metadata.timestamp`, so the raster, the encode and the CDP hop cannot be
 * separated from the event alone. Rather than invent a split, the "is the
 * encoder expensive" question is answered separately and experimentally, by
 * varying only the number of pixels in a frame and watching the cadence - see
 * the `encode` phase.
 *
 * ## Two browsers, because there really are two
 *
 * The sidebar is not the same process as the mirrored page: the DSH window and
 * the Host's Chrome are two separate Chrome instances, and segment 4 is decode
 * and paint in the *panel's* compositor. Measuring it inside the mirrored page
 * would measure the wrong browser entirely. So the panel here is a second real
 * Chrome running a real long-polling page that fetches, decodes and paints the
 * frames exactly as the sidebar does.
 *
 * ## Clocks
 *
 * All of them are wall-clock milliseconds on one machine: Chrome's
 * `metadata.timestamp` is Unix epoch, and `performance.timeOrigin +
 * performance.now()` in a page is the same. They are the same clock but not the
 * same read, so treat sub-millisecond differences between segments as noise.
 *
 * ## Frames are joined by content, not by order
 *
 * The two browsers have to be joined up. Both compute a 32-bit FNV-1a over the
 * JPEG together with its byte length, and the panel posts its timings back;
 * joining on arrival order would be wrong the moment a frame is dropped, which
 * is exactly when latency matters.
 *
 * ## Real pages
 *
 * The page being measured is the whole point, so a real network-loaded site is
 * the default when `SIDEBROWSER_LIVE=1` is set. That flag prints a warning and
 * is off by default: enabling it opens real websites in a real browser. A heavy
 * local page - thousands of nodes, blurred and shadowed text, a busy main
 * thread - is measured either way, so the run does not depend on a third party
 * being reachable.
 *
 *   node --experimental-transform-types scripts/verify-live-latency.mjs
 *
 * Optional environment:
 *   SIDEBROWSER_CHROME    path to a Chrome/Chromium/Edge executable
 *   SIDEBROWSER_HEADLESS  0 for a visible window (default headless)
 *   SIDEBROWSER_LIVE      1 to also measure real sites over the network (default 0)
 *   SIDEBROWSER_PHASE     comma list: frames,heavy,cadence,encode,real,idle
 *   SIDEBROWSER_ROUNDS    click rounds per page (default 8)
 *   SIDEBROWSER_SECONDS   seconds per idle window (default 60)
 *
 * Exit code is 0 when the run completes; a thrown error exits non-zero.
 *
 * @module scripts/verify-live-latency
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BrowserDriver } from '../src/browser/driver.ts'
import { LIVE_FRAME_PATH } from '../src/host/live-gateway.ts'
import {
  EXECUTABLE,
  HEADLESS,
  PanelClient,
  createHarness,
  jpegSize,
  readPageState,
  revisionStamp,
  section,
  sleep,
} from './verify-live-harness.mjs'

/** The panel the user actually reported, from their own diagnostics line. */
const PANEL_W = 526
const PANEL_H = 800
const PANEL_DPR = 1.5
/** The shipped encoder setting; the bridge clamps it to its floor of 85. */
const QUALITY = 85

const ROUNDS = Number(process.env.SIDEBROWSER_ROUNDS ?? 8)
const SECONDS = Number(process.env.SIDEBROWSER_SECONDS ?? 60) * 1000
const LIVE = process.env.SIDEBROWSER_LIVE === '1'
const PHASES = (process.env.SIDEBROWSER_PHASE ?? 'frames,heavy,cadence,encode,real,idle').split(',').map(p => p.trim())

function run(title, body) {
  if (!PHASES.includes(title)) return undefined
  section(title)
  return body()
}

/** The fingerprint both sides compute, so a frame can be named across browsers. */
const FINGERPRINT = '(() => { let h = 0x811c9dc5; for (let i = 0; i < bytes.length; i += 1) { h ^= bytes[i]; h = Math.imul(h, 0x01000193) >>> 0 } return bytes.length + ":" + h })()'

/**
 * A page that is genuinely expensive to paint.
 *
 * Not large for the sake of it, but carrying the things that actually cost
 * time on a real page: thousands of live DOM rows, shadows and blurs that
 * cannot be composited away, a gradient background, and a main thread that is
 * never idle the way an ad tag and a hydration script leave it. A few dozen
 * plain divs measures nothing.
 * @param {{nodes: number, busy: boolean, animate: boolean}} options - what to include.
 * @returns {string} the page.
 */
export function heavyPage({ nodes = 6000, busy = true, animate = true } = {}) {
  const rows = Array.from({ length: nodes }, (_, i) =>
    `<div class="row"><span class="t">${i}</span><span class="k">word${i} 光合作用 photosynthesis</span><span class="v">${(i * 37) % 991}</span></div>`).join('')
  return `<!doctype html><html><head><meta charset="utf-8"><title>heavy</title>
<style>
  html,body{margin:0;background:#0f1115;color:#dfe4ec;font:13px/1.3 system-ui}
  body{background-image:radial-gradient(circle at 20% 10%, #223055 0, transparent 45%),radial-gradient(circle at 80% 70%, #3a2244 0, transparent 40%)}
  .row{display:flex;gap:8px;padding:3px 8px;border-bottom:1px solid #1c2029;box-shadow:0 1px 0 rgba(255,255,255,.02) inset}
  .row:nth-child(3n){filter:blur(.15px)}
  .row:nth-child(7n){text-shadow:0 0 2px rgba(120,180,255,.25)}
  .k{flex:1;filter:drop-shadow(0 0 1px rgba(0,0,0,.6))}
  .t{color:#6d7787;width:44px}
  .v{color:#8a94a6;width:36px;text-align:right}
  #anim{position:fixed;right:8px;top:8px;width:120px;height:120px;border-radius:50%;
    background:conic-gradient(#3af,#f3a,#3af);filter:blur(2px);opacity:.85}
  #hit{position:fixed;left:20px;bottom:20px;width:200px;height:60px;background:#1d4ed8;color:#fff;font:16px system-ui;border:0}
  #log{position:fixed;left:20px;bottom:90px;font:11px monospace;color:#8a94a6}
</style></head><body>
<div id="anim"></div>
<div id="rows">${rows}</div>
<button id="hit">target</button>
<div id="log">0</div>
<script>
  let clicks = 0
  document.getElementById('hit').addEventListener('click', () => {
    clicks += 1
    document.getElementById('log').textContent = String(clicks)
  })
  if (${animate ? 'true' : 'false'}) {
    let t = 0
    setInterval(() => {
      t += 1
      document.getElementById('anim').style.transform = 'translateX(' + (t % 40) + 'px) rotate(' + (t * 3) + 'deg)'
    }, 33)
  }
  if (${busy ? 'true' : 'false'}) {
    // A main thread that is never idle, time-sliced so the page still
    // responds. A busy loop that blocked outright would make every segment
    // meaningless - it would measure the loop, not the pipeline.
    const spin = () => {
      const until = performance.now() + 3
      let acc = 0
      while (performance.now() < until) acc += Math.sqrt(acc + 1)
      window.__acc = acc
      setTimeout(spin, 4)
    }
    spin()
  }
</script></body></html>`
}

/**
 * The panel: a real page that long-polls, decodes and paints like the sidebar.
 * @returns {string} the page.
 */
export function panelPage() {
  return `<!doctype html><html><head><meta charset="utf-8"><title>panel</title>
<style>html,body{margin:0;background:#000;overflow:hidden}#frame{display:block;width:100vw;height:100vh}</style>
</head><body><img id="frame" alt="">
<script>
const FRAME_PATH = ${JSON.stringify(LIVE_FRAME_PATH)}
const img = document.getElementById('frame')
let since = 0
let stop = false

/**
 * A 32-bit FNV-1a over the JPEG, so the panel and the Host can name the same
 * picture without sharing a clock or an id.
 *
 * Written out rather than eval'd: an indirect eval runs in global scope and
 * cannot see the buffer this loop is over, and a panel that throws on its
 * first frame silently stops being a viewer at all - which changes the thing
 * being measured.
 * @param {Uint8Array} bytes - the JPEG.
 * @returns {string} "<length>:<hash>".
 */
function fingerprint(bytes) {
  let h = 0x811c9dc5
  for (let i = 0; i < bytes.length; i += 1) {
    h ^= bytes[i]
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return bytes.length + ':' + h
}

/** Report a measurement back to the harness. */
const report = payload => {
  const body = JSON.stringify(payload)
  if (navigator.sendBeacon) navigator.sendBeacon('/__ingest', body)
  else fetch('/__ingest', { method: 'POST', body })
}

async function pump() {
  while (!stop) {
    const box = { w: innerWidth, h: innerHeight, dpr: devicePixelRatio }
    let res
    try {
      res = await fetch(FRAME_PATH + '?since=' + since + '&wait=3000&w=' + box.w + '&h=' + box.h + '&dpr=' + box.dpr)
    } catch { await new Promise(r => setTimeout(r, 60)); continue }
    const id = Number(res.headers.get('x-dsh-frame-id') || 0)
    if (id > since) since = id
    if (res.status !== 200) { await new Promise(r => setTimeout(r, 40)); continue }
    const bytes = new Uint8Array(await res.arrayBuffer())
    const tRecv = performance.timeOrigin + performance.now()
    const jpeg = bytes.subarray(9)
    const sig = fingerprint(jpeg)
    const url = URL.createObjectURL(new Blob([jpeg], { type: 'image/jpeg' }))
    const previous = img.src
    img.onload = () => {
      const tLoad = performance.timeOrigin + performance.now()
      // Decoded at onload, but not on screen until the compositor has run; one
      // animation frame after load is the earliest it can be.
      requestAnimationFrame(() => {
        report({ sig, id, tRecv, tLoad, tPaint: performance.timeOrigin + performance.now(), bytes: jpeg.length })
      })
    }
    img.src = url
    if (previous.startsWith('blob:')) URL.revokeObjectURL(previous)
    // No pacing sleep here. This panel is a measuring instrument, and a sleep
    // between frames would put a floor under the very latency it is here to
    // measure - on a 60 fps source it fell tens of seconds behind and the
    // frames being looked for had not arrived yet.
    await new Promise(r => setTimeout(r, 0))
  }
}
addEventListener('pagehide', () => { stop = true })
report({ ready: true, w: innerWidth, h: innerHeight, dpr: devicePixelRatio })
pump()
</script></body></html>`
}

/**
 * Page-side instrumentation, added through CDP so it works on a third party's
 * page as well as on one of ours.
 *
 * Every timestamp is epoch milliseconds (`timeOrigin + now`) so it compares
 * with the Host's and the panel's without a conversion.
 * @type {string}
 */
const PAGE_PROBE = `(() => {
  if (window.__lat) return 'already'
  window.__lat = []
  const stamp = () => performance.timeOrigin + performance.now()
  for (const type of ['pointerdown', 'mousedown', 'mouseup', 'click', 'keydown']) {
    addEventListener(type, () => { window.__lat.push({ type, t: stamp() }) }, true)
  }
  // A click that changes nothing visible produces no frame, so there is nothing
  // to measure and the round reports nothing rather than reporting a small
  // number. This marker makes every click repaint - one text node and one rule -
  // which is enough to guarantee a frame without adding render cost of its own.
  // It is installed on whatever page is open, including a third party's.
  const mark = document.createElement('div')
  mark.id = '__dsh_click_marker'
  mark.style.cssText = 'position:fixed;left:0;bottom:0;height:4px;background:#3af;color:#3af;font:12px monospace;z-index:2147483647'
  let n = 0
  addEventListener('click', () => {
    n += 1
    mark.textContent = 'clicks ' + n + ' '.repeat(n % 40)
    mark.style.width = (40 + (n % 30) * 7) + 'px'
  }, true)
  ;(document.body || document.documentElement).appendChild(mark)
  return 'installed'
})()`

/** Read the page probe back out. */
const PAGE_PROBE_READ = 'JSON.stringify(window.__lat === undefined ? null : window.__lat)'

/**
 * A second flat CDP session on the mirrored page.
 *
 * It exists to read raw `Page.screencastFrame` metadata - the `timestamp` the
 * driver's own event narrows away, which is the boundary between segment 3 and
 * segment 4 - and to evaluate the page probe. It reuses the driver's connection
 * rather than opening a second one, so there is one browser and one profile.
 *
 * Nothing here acknowledges frames. The driver already does that for every
 * frame it receives, and acknowledging a second time is a race nobody needs.
 * @param {BrowserDriver} driver - the driver.
 * @returns {Promise<{sessionId: string, client: object}>} the session.
 */
async function attachProbe(driver) {
  const tabs = await driver.listTabs()
  const tab = tabs.find(t => t.selected) ?? tabs[0]
  // `requireClient` is TypeScript-private, which means private to the type
  // checker; at runtime it is an ordinary method, and the shipped client is
  // strictly better than a second connection to the same browser.
  const client = await driver.requireClient()
  const attached = await client.sendObject('Target.attachToTarget', { targetId: tab.targetId, flatten: true })
  return { sessionId: attached.sessionId, client, tab }
}

/** FNV-1a over the same bytes the panel hashes. */
function fingerprint(bytes) {
  let h = 0x811c9dc5
  for (let i = 0; i < bytes.length; i += 1) {
    h ^= bytes[i]
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return `${bytes.length}:${h}`
}

/** Median and p95, so a table is not read as noise. */
function stats(values) {
  if (values.length === 0) return { median: NaN, p95: NaN, min: NaN, max: NaN }
  const sorted = [...values].sort((a, b) => a - b)
  return {
    min: sorted[0],
    median: sorted[Math.floor(sorted.length / 2)],
    p95: sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))],
    max: sorted.at(-1),
  }
}

function row(cells) {
  const width = Math.max(...cells.map(cell => String(cell).length)) + 2
  console.log(cells.map(cell => String(cell).padEnd(width)).join(''))
}

/**
 * Start watching frames and instrument the page.
 * @param {object} harness - the harness.
 * @param {string} url - the page to show.
 * @param {Map<string, object>} painted - where panel reports land.
 * @returns {Promise<object>} the measurement context.
 */
async function prepare(harness, url, painted) {
  await harness.driver.navigate(url)
  await sleep(2500)
  const { sessionId, client } = await attachProbe(harness.driver)
  await client.send('Runtime.evaluate', { expression: PAGE_PROBE }, sessionId)

  const frames = []
  // The probe session exists only to evaluate expressions in the page. Frames
  // are read from the driver's own listener instead, because a second CDP
  // session attached to the same page receives `Page.screencastFrame`
  // notifications with no `data` at all - the bytes go only to the session that
  // owns the screencast, so a fingerprint taken here would be of an empty
  // buffer and would never match the panel.
  const sink = harness.probes.log.frames
  void client
  void frames
  return {
    driver: harness.driver,
    client,
    sessionId,
    painted,
    /** Frames the driver has seen since the given count. */
    since: count => sink.slice(count),
    count: () => sink.length,
  }
}

/** FNV-1a over the same bytes the panel hashes. */
function unusedFingerprint() {}

/**
 * One click, from the dispatch to the painted frame.
 * @param {object} ctx - the measurement context.
 * @param {{x: number, y: number}} point - where to click, in CSS pixels.
 * @returns {Promise<object | undefined>} the round, or undefined if it could not be completed.
 */
async function oneRound(ctx, point) {
  const { driver, client, sessionId, painted } = ctx
  const before = ctx.count()
  const t0 = Date.now()
  await driver.dispatchMouse({ type: 'mousePressed', x: point.x, y: point.y, button: 'left', buttons: 1, clickCount: 1, modifiers: 0 })
  await driver.dispatchMouse({ type: 'mouseReleased', x: point.x, y: point.y, button: 'left', buttons: 0, clickCount: 1, modifiers: 0 })
  const t1 = Date.now()

  let t2
  let lastSeen = ''
  const eventUntil = Date.now() + 2000
  while (Date.now() < eventUntil) {
    const raw = await client.sendObject('Runtime.evaluate', { expression: PAGE_PROBE_READ, returnByValue: true }, sessionId).catch(() => undefined)
    const value = raw?.result?.value
    lastSeen = String(value).slice(0, 60)
    if (typeof value === 'string') {
      const events = JSON.parse(value)
      if (Array.isArray(events)) {
        const after = events.filter(e => e.t >= t0 - 5 && e.type === 'pointerdown')
        if (after.length > 0) { t2 = after[after.length - 1].t; break }
      }
    }
    await sleep(10)
  }
  if (t2 === undefined) return { failed: 'page event never observed', pageValue: lastSeen }

  let frame
  const frameUntil = Date.now() + 8000
  while (Date.now() < frameUntil) {
    // The harness records frame arrivals on Node's monotonic clock; the page
    // reports epoch. `performance.timeOrigin` bridges the two, and the bridge
    // is applied once per comparison rather than folded into the log.
    frame = ctx.since(before).find(f => epochOf(f.at) >= t2 - 10)
    if (frame !== undefined) break
    await sleep(10)
  }
  if (frame === undefined) return { failed: 'no screencast frame reached the host after the click' }

  let paint
  const paintUntil = Date.now() + 8000
  while (Date.now() < paintUntil) {
    paint = painted.get(frame.sig)
    if (paint !== undefined) break
    await sleep(20)
  }
  if (paint === undefined) {
    return {
      failed: 'the panel never reported that frame as painted',
      pageValue: `host has [${ctx.since(0).slice(-2).map(f => f.sig).join(' ')}], panel has [${[...painted.keys()].slice(-2).join(' ')}]`,
    }
  }

  return {
    seg1: t1 - t0,
    seg2: t2 - t1,
    seg3: epochOf(frame.at) - t2,
    seg4: paint.tPaint - epochOf(frame.at),
    decode: paint.tLoad - paint.tRecv,
    paintOnly: paint.tPaint - paint.tLoad,
    total: paint.tPaint - t0,
    bytes: frame.bytes,
  }
}

/** Node's monotonic clock expressed as epoch milliseconds. */
function epochOf(monotonicMs) {
  return performance.timeOrigin + monotonicMs
}

/**
 * The cadence page: paints on every animation frame, and counts them.
 *
 * The count is the point. "The screencast delivers 30 fps" only means
 * something beside "the page asked for N", because a screencast can only
 * deliver frames that exist. Mutating something small on every animation frame
 * guarantees a paint per frame, so the page's rAF rate is the ceiling the
 * pipeline is being measured against.
 * @returns {string} the page.
 */
export function cadencePage() {
  return `<!doctype html><html><head><meta charset="utf-8"><title>cadence</title>
<style>
  html,body{margin:0;background:#0f1115;color:#dfe4ec;font:14px system-ui}
  #dot{position:fixed;left:10px;top:40px;width:24px;height:24px;border-radius:50%;background:#3af}
  #read{position:fixed;left:10px;top:10px;font:12px ui-monospace,monospace;color:#8a94a6}
</style></head><body>
<div id="read">0</div><div id="dot"></div>
<script>
  window.__raf = 0
  const dot = document.getElementById('dot')
  const read = document.getElementById('read')
  let x = 0
  const step = () => {
    window.__raf += 1
    x = (x + 1) % 300
    dot.style.transform = 'translateX(' + x + 'px)'
    read.textContent = 'raf ' + window.__raf + ' ' + document.visibilityState
    requestAnimationFrame(step)
  }
  requestAnimationFrame(step)
</script></body></html>`
}

/** Wait until the panel has painted something, which proves it is a viewer. */
async function waitForPanel(painted, timeoutMs = 20000) {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    if (painted.size > 0) return true
    await sleep(200)
  }
  return false
}

/** Drive one page through the rounds and print the segment table. */
async function measure(harness, painted, label, url, box) {
  // In headed mode the mirror window is a real window that can end up behind
  // other ones, and Chrome will not present a page in a window the user cannot
  // see. Raising it is what a person would do before clicking.
  if (!HEADLESS) {
    await harness.driver.setWindowVisible(true).catch(() => undefined)
    await sleep(600)
  }
  harness.probes.reset()
  const ctx = await prepare(harness, url, painted)
  await sleep(3500)
  void 0
  const rounds = []
  const failures = []
  // A click only produces a frame if it changes something. On our heavy page
  // there is a button that does; on a third party's page there may be nothing
  // at the coordinates we guess, and a round that never repaints measures
  // nothing. So the candidate points are tried in turn and the first one that
  // actually produces a frame is used - the alternative, forcing a repaint with
  // a scroll, would be measuring the scroll.
  const points = box.points ?? [{ x: Math.round(box.w / 2), y: Math.round(box.h * 0.8) }]
  for (let i = 0; i < ROUNDS; i += 1) {
    const point = points[i % points.length]
    const round = await oneRound(ctx, point)
    if (round?.failed !== undefined) failures.push(`${round.failed}${round.pageValue === undefined ? '' : ' | ' + round.pageValue}`)
    else if (round !== undefined) rounds.push(round)
    await sleep(300)
  }
  if (failures.length > 0) {
    console.log(`    rounds that could not be measured: ${failures.length}`)
    for (const failure of [...new Set(failures)]) console.log(`      - ${failure}`)
  }
  if (ctx.count() === 0) {
    console.log(`    the driver received no screencast frames at all`)
  } else {
    console.log(`    ${ctx.count()} frames seen by the driver, ${painted.size} reported painted by the panel`)
  }
  console.log(`    frames carry no metadata.timestamp on this Chrome, so segment 3 is bounded by the CDP arrival`)
  const page = await readPageState(harness.driver).catch(() => ({}))
  const segments = {
    '1 input -> CDP returned': rounds.map(r => r.seg1),
    '2 -> page handler ran': rounds.map(r => r.seg2),
    '3 page -> frame reached host': rounds.map(r => r.seg3),
    '4 host -> panel painted': rounds.map(r => r.seg4),
    '    panel decode': rounds.map(r => r.decode),
    '    panel composited after decode': rounds.map(r => r.paintOnly),
    'TOTAL press -> pixels': rounds.map(r => r.total),
  }
  console.log(`\n  ${label}`)
  console.log(`    layout ${page.width}x${page.height} @ dpr ${page.dpr}   rounds ${rounds.length}/${ROUNDS}   frame ${Math.round((rounds.at(-1)?.bytes ?? 0) / 1024)} KiB`)
  row(['    segment', 'median', 'p95', 'min', 'max'])
  for (const [name, values] of Object.entries(segments)) {
    const s = stats(values)
    row([`    ${name}`, s.median.toFixed(1), s.p95.toFixed(1), s.min.toFixed(1), s.max.toFixed(1)])
  }
  return { label, url, rounds, page }
}

const painted = new Map()
const harness = await createHarness({
  quality: QUALITY,
  // Launched at the panel's own ratio, so the frame really is panel-sized in
  // device pixels without waiting for a relaunch mid-measurement.
  driverScaleFactor: PANEL_DPR,
  pages: {
    '/panel': panelPage(),
    '/heavy': heavyPage({ nodes: 6000, busy: true, animate: true }),
    '/heavy-latency': heavyPage({ nodes: 6000, busy: true, animate: false }),
    '/heavy-still': heavyPage({ nodes: 6000, busy: false, animate: false }),
    '/cadence': cadencePage(),
  },
  ingest(report) {
    if (report?.sig !== undefined) painted.set(report.sig, report)
  },
})

/**
 * The panel: a second real Chrome, because that is what the sidebar is.
 *
 * Launched at the panel's own device ratio rather than told to change to it
 * afterwards: changing the ratio is implemented by relaunching Chrome, which
 * would take the panel page with it and silently leave the panel as a page that
 * never polls - at which point the thing being measured no longer exists.
 */
const panelDriver = new BrowserDriver({
  executablePath: EXECUTABLE,
  headless: HEADLESS,
  userDataDir: mkdtempSync(join(tmpdir(), 'dsh-sidebrowser-panel-')),
  deviceScaleFactor: PANEL_DPR,
})

try {
  const revision = revisionStamp()
  console.log(`source:  git ${revision.git}${revision.dirty ? ' (working tree modified)' : ''}`)
  console.log(`digests: ${Object.entries(revision.files).map(([k, v]) => `${k.split('/').pop()}=${v}`).join(' ')}`)
  console.log(`chrome:  ${EXECUTABLE}  (${HEADLESS ? 'headless' : 'headed'})`)
  console.log(`panel:   ${PANEL_W}x${PANEL_H} css @ dpr ${PANEL_DPR} -> ${Math.round(PANEL_W * PANEL_DPR)}x${Math.round(PANEL_H * PANEL_DPR)} device px, quality ${QUALITY}`)

  if (!LIVE) {
    console.log('')
    console.log('  REAL SITES ARE OFF. Set SIDEBROWSER_LIVE=1 to include them.')
    console.log('  That opens real websites in a real browser and leaves network traffic there.')
  }

  // The panel has to be up and painting before anything is measured: it is a
  // viewer of the same gateway, so its absence would change the measurement.
  await panelDriver.open(`${harness.origin}/panel`)
  await panelDriver.setDeviceMetrics({ width: PANEL_W, height: PANEL_H, deviceScaleFactor: PANEL_DPR })
  await sleep(2500)
  console.log(`panel browser: ${EXECUTABLE} (second instance, own profile, ${PANEL_W}x${PANEL_H} @ ${PANEL_DPR})`)
  // The panel is a viewer of the same gateway. If it is not streaming, every
  // later number is measuring a pipeline nobody is watching.
  const panelLive = await waitForPanel(painted)
  console.log(`panel streaming: ${panelLive} (${painted.size} frames painted so far)`)

  const results = {}

  // -----------------------------------------------------------------------
  results.frames = await run('frames', async () => {
    const client = new PanelClient(harness.origin, () => ({ w: PANEL_W, h: PANEL_H, dpr: PANEL_DPR }))
    await harness.driver.navigate(`${harness.origin}/heavy-still`)
    await sleep(3000)
    client.start()
    await sleep(4000)
    const nudges = []
    for (let i = 0; i < 10; i += 1) {
      const seenAt = client.lastJpegAt
      await harness.driver.scroll(1)
      await sleep(220)
      await harness.driver.scroll(-1)
      await sleep(380)
      if (client.lastJpegAt !== seenAt && client.lastJpeg !== undefined) nudges.push({ bytes: client.lastJpeg.length, sof: jpegSize(client.lastJpeg) })
    }
    const sizes = nudges.map(n => n.bytes)
    const mean = sizes.reduce((a, b) => a + b, 0) / Math.max(1, sizes.length)
    // The encoded size is the truth here; the CSS geometry is what the panel
    // asked for, and `css x dpr` is only a claim until the JPEG agrees.
    console.log(`  panel asked for ${PANEL_W}x${PANEL_H} css @ dpr ${PANEL_DPR}`)
    console.log(`  the frame is really ${nudges[0]?.sof === undefined ? '?' : `${nudges[0].sof.width}x${nudges[0].sof.height}`} device pixels`)
    console.log(`  q=${QUALITY}: ${(mean / 1024).toFixed(1)} KiB mean over ${sizes.length} still frames (min ${(Math.min(...sizes) / 1024).toFixed(1)}, max ${(Math.max(...sizes) / 1024).toFixed(1)})`)
    client.stop()
    return { panel: { w: PANEL_W, h: PANEL_H, dpr: PANEL_DPR }, encoded: nudges[0]?.sof, meanBytes: mean, samples: nudges }
  })

  // -----------------------------------------------------------------------
  results.heavy = await run('heavy', async () => {
  const measured = []
  // The light page is measured too, and not for completeness: segment 3 is
  // "the page repainted, Chrome rasterised it and encoded it". Only a lighter
  // page beside the heavy one can say how much of that segment is the page's own
  // work and how much is the pipeline's.
  measured.push(await measure(harness, painted, 'heavy local page: 6000 blurred/shadowed rows, busy main thread, no animation', `${harness.origin}/heavy-latency`, {
    w: PANEL_W,
    h: PANEL_H,
    dpr: PANEL_DPR,
    // The page's own button, which changes text and therefore repaints.
    points: [{ x: 110, y: PANEL_H - 50 }, { x: PANEL_W / 2, y: PANEL_H - 50 }],
  }))
  measured.push(await measure(harness, painted, 'light local page (the same geometry, almost no content)', `${harness.origin}/`, {
    w: PANEL_W,
    h: PANEL_H,
    dpr: PANEL_DPR,
    points: [{ x: PANEL_W / 2, y: PANEL_H * 0.5 }],
  }))
  return measured
})

// -----------------------------------------------------------------------
// The decisive A/B: what the page can paint, beside what the screencast
// actually delivers, in the same window on the same page.
//
// "The screencast delivers 30 fps" only means something beside "the page asked
// for N", because a screencast can only deliver frames that exist. And a number
// that lands on almost exactly 30 is the signature of a vsync divisor, which is
// a property of the compositor rather than of this plugin - so the two have to
// be measured against each other before either is believed.
results.cadence = await run('cadence', async () => {
  const measured = []
  for (const [label, path] of [
    ['light page, one moving dot', '/cadence'],
    ['heavy page: 6000 blurred rows + busy thread + animation', '/heavy'],
  ]) {
    await harness.driver.navigate(`${harness.origin}${path}`)
    await sleep(2500)
    const { sessionId, client } = await attachProbe(harness.driver)
    // The heavy page has no rAF counter of its own, so one is installed here
    // rather than in the page: the question is how often the page can present,
    // not what a particular page happens to count.
    await client.send('Runtime.evaluate', {
      expression: `(() => { window.__raf = 0; const step = () => { window.__raf += 1; requestAnimationFrame(step) }; requestAnimationFrame(step); return 'ok' })()`,
    }, sessionId)
    await sleep(500)
    harness.probes.reset()
    const t0 = performance.now()
    const rafStart = Number((await client.sendObject('Runtime.evaluate', { expression: 'window.__raf', returnByValue: true }, sessionId))?.result?.value ?? 0)
    await sleep(6000)
    const elapsed = (performance.now() - t0) / 1000
    const rafEnd = Number((await client.sendObject('Runtime.evaluate', { expression: 'window.__raf', returnByValue: true }, sessionId))?.result?.value ?? 0)
    const state = await client.sendObject('Runtime.evaluate', { expression: 'JSON.stringify({ vis: document.visibilityState, hidden: document.hidden })', returnByValue: true }, sessionId)

    const frames = harness.probes.log.frames
    const gaps = []
    for (let i = 1; i < frames.length; i += 1) gaps.push(frames[i].at - frames[i - 1].at)
    const s = stats(gaps)
    const pageFps = (rafEnd - rafStart) / elapsed
    const shotFps = frames.length / elapsed
    const meanBytes = frames.reduce((sum, f) => sum + f.bytes, 0) / Math.max(1, frames.length)
    const visibility = JSON.parse(state?.result?.value ?? '{}')
    const entry = {
      label,
      mode: HEADLESS ? 'headless' : 'headed',
      seconds: elapsed,
      pageFps,
      screencastFps: shotFps,
      ratio: pageFps === 0 ? undefined : shotFps / pageFps,
      medianGapMs: s.median,
      p95GapMs: s.p95,
      meanBytes,
      visibility,
    }
    measured.push(entry)
    console.log(`  ${label}`)
    console.log(`    mode                 ${entry.mode}`)
    console.log(`    document.visibility  ${visibility.vis}${visibility.hidden === true ? ' (hidden)' : ''}`)
    console.log(`    page rAF             ${pageFps.toFixed(1)} fps   <- what the page can present`)
    console.log(`    screencast delivered ${shotFps.toFixed(1)} fps   <- what the panel receives`)
    console.log(`    ratio                ${entry.ratio === undefined ? '?' : `${(entry.ratio * 100).toFixed(0)}%`}`)
    console.log(`    gap median / p95     ${s.median.toFixed(1)} / ${s.p95.toFixed(1)} ms`)
    console.log(`    frame size           ${(meanBytes / 1024).toFixed(1)} KiB`)
  }
  return measured
})

// -----------------------------------------------------------------------
// Is the encoder itself expensive? Not answerable from segment 3, which is
// the page's work and the encoder's together. So: hold the page constant and
// animating, and change only how many pixels each frame has and how well it is
// compressed. If the cadence does not move, the encoder is not the wall.
results.encode = await run('encode', async () => {
  const measured = []
  await harness.driver.navigate(`${harness.origin}/heavy`)
  await sleep(3000)
  for (const scale of [1, 2]) {
    for (const quality of [60, 85, 95]) {
      // The gateway's bridge holds a screencast on this tab; Chrome refuses a
      // second one, so it is stopped first. Nothing re-arms it here, because
      // the bridge only restarts on a tab change and this tab is not changing.
      await harness.driver.stopScreencast().catch(() => undefined)
      await sleep(300)
      await harness.driver.startScreencast({
        quality,
        maxWidth: Math.round(PANEL_W * PANEL_DPR * scale),
        maxHeight: Math.round(PANEL_H * PANEL_DPR * scale),
      })
      await sleep(1200)
      harness.probes.reset()
      const t0 = Date.now()
      await sleep(4000)
      const frames = harness.probes.log.frames.filter(f => f.at !== undefined)
      const gaps = []
      for (let i = 1; i < frames.length; i += 1) gaps.push(frames[i].at - frames[i - 1].at)
      const s = stats(gaps)
      const meanBytes = frames.reduce((sum, f) => sum + f.bytes, 0) / Math.max(1, frames.length)
      const encoded = frames.at(-1)?.encoded
      measured.push({ scale, quality, pixels: encoded === undefined ? undefined : `${encoded.width}x${encoded.height}`, meanBytes, fps: frames.length / 4, medianGapMs: s.median, p95GapMs: s.p95 })
      console.log(`  ${String(scale).padStart(2)}x ${String(encoded?.width ?? '?').padStart(4)}x${String(encoded?.height ?? '?').padEnd(5)} q=${String(quality).padStart(2)}  ${(meanBytes / 1024).toFixed(1).padStart(6)} KiB/frame  ${(frames.length / 4).toFixed(1)} fps  gap median ${s.median.toFixed(1)}ms p95 ${s.p95.toFixed(1)}ms`)
      await harness.driver.stopScreencast().catch(() => undefined)
      await sleep(300)
    }
  }
  return measured
})

  // -----------------------------------------------------------------------
  results.real = await run('real', async () => {
    if (!LIVE) { console.log('  skipped: set SIDEBROWSER_LIVE=1 to measure real sites'); return undefined }
    const measured = []
    for (const url of ['https://dict.youdao.com/result?word=photosynthesis&lang=en', 'https://www.bing.com/']) {
      try {
        measured.push(await measure(harness, painted, url, url, {
          w: PANEL_W,
          h: PANEL_H,
          dpr: PANEL_DPR,
          // A third party's page has no button we know about, so several
          // plausible spots are tried and the ones that do not repaint report
          // themselves rather than quietly measuring nothing.
          points: [
            { x: Math.round(PANEL_W / 2), y: Math.round(PANEL_H * 0.8) },
            { x: Math.round(PANEL_W * 0.3), y: Math.round(PANEL_H * 0.5) },
            { x: Math.round(PANEL_W * 0.7), y: Math.round(PANEL_H * 0.35) },
          ],
        }))
      } catch (error) {
        console.log(`  could not measure ${url}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return measured
  })

  // -----------------------------------------------------------------------
  // Latency and flicker are different questions. Flicker is "does the picture
  // change when nothing was done to it", which only exists on a page that is
  // not actually still.
  results.idle = await run('idle', async () => {
    const { ScreencastBridge } = await import('../src/browser/screencast-bridge.ts')
    const { setLiveScreencastSource } = await import('../src/host/live-gateway.ts')
    // The `encode` phase stops the screencast in order to drive its own, and
    // the gateway's bridge only restarts on a *tab change*, so nothing re-arms
    // it. Measuring here without this would report a silent pipeline as a quiet
    // page.
    setLiveScreencastSource(new ScreencastBridge(harness.driver, { quality: QUALITY }))
    await sleep(1500)
    const measured = []
    for (const [label, url] of [
      ['light page, static', `${harness.origin}/`],
      ['heavy page, animation OFF, thread idle', `${harness.origin}/heavy-still`],
      ['heavy page, animation ON + busy thread', `${harness.origin}/heavy`],
    ]) {
      const client = new PanelClient(harness.origin, () => ({ w: PANEL_W, h: PANEL_H, dpr: PANEL_DPR }))
      await harness.driver.navigate(url)
      await sleep(3500)
      client.start()
      await sleep(2500)
      harness.probes.reset()
      const t0 = performance.now()
      await sleep(SECONDS)
      const elapsed = (performance.now() - t0) / 1000
      const pushed = harness.probes.log.frames.length
      const delivered = client.frames.length
      const bytes = client.frames.reduce((sum, f) => sum + f.bytes, 0)
      client.stop()
      measured.push({ label, pushed, delivered, perSecond: pushed / elapsed, meanKiB: bytes / Math.max(1, delivered) / 1024, seconds: elapsed })
      console.log(`  ${label.padEnd(44)} pushed ${String(pushed).padStart(5)} in ${elapsed.toFixed(0)}s = ${(pushed / elapsed).toFixed(2)}/s   delivered ${String(delivered).padStart(5)}   mean ${(bytes / Math.max(1, delivered) / 1024).toFixed(1)} KiB`)
    }
    return measured
  })

  harness.writeArtifact('live-latency.json', {
    recordedAt: new Date().toISOString(),
    revision,
    live: LIVE,
    panel: { w: PANEL_W, h: PANEL_H, dpr: PANEL_DPR, quality: QUALITY },
    results,
  })
  console.log('\nrecorded: .probe/runtime/live-latency.json')
} finally {
  await panelDriver.dispose().catch(() => undefined)
  await harness.stop()
}