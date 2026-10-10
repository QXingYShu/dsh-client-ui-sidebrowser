/**
 * Shared harness for the live-view runtime measurements.
 *
 * Everything here runs against a REAL Chrome driven over real CDP. Only the
 * *page* is a local mock, because the pages that matter (DeepSeek's chat, Bing,
 * Youdao) need an account and must not be driven by a test, and because the
 * thing under test is the Host's viewport/frame pipeline, not any particular
 * site's DOM.
 *
 * Nothing in `src/` is modified and nothing in it is re-implemented: the
 * harness mounts the production `BrowserDriver`, the production
 * `ScreencastBridge` and the production `createLiveGateway`, and then
 * *observes* them. The observation is done by shadowing three driver methods
 * on the instance (`setDeviceMetrics`, `startScreencast`, `stopScreencast`)
 * and by adding one extra frame listener. Every CDP command that matters for
 * this investigation passes through exactly those three methods, so counting
 * them is counting the wire, not guessing at it.
 *
 * The panel side is a faithful re-implementation of the two disciplines the
 * shipped client keeps (`src/client/panel/use-live-frame.ts`): one request in
 * flight at a time, a floor between requests, and a `ResizeObserver` with a
 * 2 CSS-px epsilon and a 150 ms debounce before a size is announced. Those two
 * numbers are copied, not invented - see `LIVE_RESIZE_EPSILON_PX` and
 * `LIVE_RESIZE_DEBOUNCE_MS` - because the whole question is what the Host does
 * with the requests the *real* client sends, and a harness that sent something
 * else would measure something else.
 *
 * ## The user's browser is not the test's to use
 *
 * This harness drives a real Chrome, and "real" must not mean "yours". Two
 * rules follow, and both are enforced rather than promised:
 *
 * - **A private profile, always.** Every run gets a fresh `mkdtemp` directory,
 *   so this never contends with the Host's Chrome for the profile lock and
 *   never writes a byte into a signed-in session.
 * - **Only loopback pages, ever.** {@link assertLoopback} throws on any URL
 *   outside this harness's own origin, so a stray `SIDEBROWSER_LIVE`-style flag
 *   cannot turn a measurement into something that drives the user's real
 *   accounts or leaves test tabs behind.
 *
 * And on the way out {@link createHarness}'s `stop()` closes every tab the run
 * opened and deletes the profile. It is idempotent, and every caller reaches it
 * through a `finally`: a verification script that leaves the user's browser
 * dirty is worse than one that fails.
 *
 * @module scripts/verify-live-harness
 */
import { createServer } from 'node:http'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BrowserDriver } from '../src/browser/driver.ts'
import { ScreencastBridge } from '../src/browser/screencast-bridge.ts'
import { createLiveGateway, setLiveScreencastSource, LIVE_FRAME_PATH } from '../src/host/live-gateway.ts'

/** Chrome/Chromium/Edge to drive; the machine default, overridable for CI. */
export const EXECUTABLE = process.env.SIDEBROWSER_CHROME
  ?? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'

/** Headless by default, like the shipped Host; `0` opens a real window. */
export const HEADLESS = process.env.SIDEBROWSER_HEADLESS !== '0'

/** Client constants copied from `use-live-frame.ts`, not re-chosen. */
export const LIVE_RESIZE_EPSILON_PX = 2
export const LIVE_RESIZE_DEBOUNCE_MS = 150
export const LIVE_POLL_WAIT_MS = 3000
export const LIVE_POLL_MIN_INTERVAL_MS = 40
export const LIVE_POLL_SLACK_MS = 5000

/** Where measurement artifacts are written, so a run leaves evidence behind. */
export const ARTIFACT_DIR = join(process.cwd(), '.probe', 'runtime')

/**
 * Refuse any URL that is not this harness's own loopback origin.
 *
 * Every page these scripts measure is served by the mock server below. A script
 * that could navigate to `https://…` would, one day, leave the user's browser
 * parked on a real site with test content in it - and the user's session is the
 * thing this whole exercise must never touch. So the restriction is enforced
 * rather than merely documented: `SIDEBROWSER_ALLOW_REMOTE` has to be set for
 * anything else, and even then this harness will not use it.
 * @param {string} url - the URL about to be opened.
 * @param {string} origin - the only origin this harness serves.
 * @returns {string} the URL, when it is allowed.
 * @throws {Error} when the URL points anywhere else.
 */
export function assertLoopback(url, origin) {
  const parsed = new URL(url, origin)
  if (parsed.origin !== origin) {
    throw new Error(`refusing to open ${url}: the runtime harness only ever opens its own loopback mock pages`)
  }
  return url
}

/**
 * Fingerprint of the source under test.
 *
 * These measurements are only meaningful against the exact bytes they were
 * taken from, and this repository is being edited while they run - a fix landing
 * between two runs is precisely what makes two sets of numbers disagree. So
 * every artifact carries the git revision *and* a digest of the three files that
 * implement the pipeline, which stays stable even in a dirty working tree.
 * @returns {{git: string, dirty: boolean, files: Record<string, string>}} the stamp.
 */
export function revisionStamp() {
  const files = {}
  for (const relative of ['src/host/live-gateway.ts', 'src/browser/screencast-bridge.ts', 'src/browser/driver.ts', 'src/client/panel/use-live-frame.ts']) {
    try {
      files[relative] = createHash('sha256').update(readFileSync(join(process.cwd(), relative))).digest('hex').slice(0, 16)
    } catch {
      files[relative] = 'missing'
    }
  }
  let git = 'unknown'
  let dirty = false
  try {
    git = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: process.cwd(), encoding: 'utf8' }).trim()
    dirty = execFileSync('git', ['status', '--porcelain', '--', 'src'], { cwd: process.cwd(), encoding: 'utf8' }).trim().length > 0
  } catch {
    // Not a git checkout, or git is not on PATH; the digests above still bind
    // the measurement to the bytes it was taken from.
  }
  return { git, dirty, files }
}

/** Small helpers shared by every harness consumer. */
export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

let checkCount = 0
let failureCount = 0

/** Record one assertion and print it. */
export function check(label, ok, detail) {
  checkCount += 1
  if (!ok) failureCount += 1
  const tail = detail === undefined || detail === '' ? '' : ` -> ${String(detail).slice(0, 160)}`
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${tail}`)
}

/** Print a group heading. */
export function section(title) {
  console.log(`\n=== ${title} ===`)
}

/** The PASS/FAIL tally of this process, for the exit code. */
export function tally() {
  console.log(`\n${checkCount - failureCount}/${checkCount} checks passed`)
  return { checks: checkCount, failures: failureCount }
}

/**
 * Read a JPEG's true pixel size out of its SOF marker.
 *
 * Deliberately not the packet header: the header is what the Host *believes*
 * it sent, and the question this whole investigation asks is whether the Host
 * and the encoder agree. Only the SOF marker is written by the encoder.
 * @param {Buffer} jpeg - the JPEG bytes.
 * @returns {{width: number, height: number} | undefined} the encoded size.
 */
export function jpegSize(jpeg) {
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

/**
 * A content fingerprint for one frame's bytes.
 *
 * The panel and the Host run in different browsers and cannot share an id, but
 * they can both hash the JPEG. FNV-1a over the whole buffer plus its length is
 * enough to name a picture, and the panel computes exactly this.
 * @param {Buffer} bytes - the JPEG.
 * @returns {string} `"<length>:<hash>"`.
 */
export function fingerprint(bytes) {
  let h = 0x811c9dc5
  for (let i = 0; i < bytes.length; i += 1) {
    h ^= bytes[i]
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return `${bytes.length}:${h}`
}

/**
 * Split one frame packet exactly as the client's `decodeLiveFrame` does. */
export function decodePacket(buf) {
  if (buf.length < 9 || buf[0] !== 0x01) return undefined
  return { width: buf.readUInt32BE(1), height: buf.readUInt32BE(5), jpeg: buf.subarray(9) }
}

/** The clamped viewport band both `clampMetrics` and `clampViewportSize` enforce. */
export function clampSize(size) {
  const dim = (v, fallback) => {
    if (typeof v !== 'number' || !Number.isFinite(v)) return fallback
    return Math.min(Math.max(Math.round(v), 200), 4000)
  }
  const dpr = size?.deviceScaleFactor ?? size?.dpr ?? 1
  return {
    width: dim(size?.width ?? size?.w, 1280),
    height: dim(size?.height ?? size?.h, 800),
    deviceScaleFactor: Math.min(Math.max(Number.isFinite(dpr) ? dpr : 1, 1), 3),
  }
}

/** A stable string for one viewport, for "did anything actually change?" tests. */
export function sizeKey(size) {
  if (size === undefined) return 'clear'
  const c = clampSize(size)
  return `${c.width}x${c.height}@${c.deviceScaleFactor}`
}

// ---------------------------------------------------------------------------
// The pages under test
// ---------------------------------------------------------------------------

/**
 * The text page.
 *
 * Shaped like the case that was reported: a dark UI carrying a lot of *fine*
 * text, thin rules and small glyphs. That is the worst case for JPEG, because
 * every artefact lands on a high-contrast edge at a small scale, and it is the
 * page the panel is showing when the user says the picture is blurry.
 *
 * It also instruments itself: `resize` events are counted with timestamps,
 * because a viewport override that re-runs layout is observable from inside the
 * page even when the resulting pixels look identical.
 */
export function textPage() {
  const rows = Array.from({ length: 90 }, (_, i) =>
    `<li><span class="k">${String(i).padStart(3, '0')}</span> 细小的中文与 English mixed text line ${i} — ll1I|0O o0rn mwm</li>`).join('')
  return `<!doctype html><html><head><meta charset="utf-8"><title>quality lab</title>
<style>
  html,body{margin:0;padding:0;background:#14161a;color:#e6e9ef;font:13px/1.45 "Segoe UI",system-ui,sans-serif}
  #probe{position:absolute;left:6px;top:4px;font:11px ui-monospace,monospace;color:#7f8896;z-index:9}
  h1{font:600 15px/1.4 system-ui;margin:22px 12px 6px;color:#c8d2e0}
  ul{list-style:none;margin:0;padding:0 12px 300px}
  li{padding:2px 0;border-bottom:1px solid #23262d;font-size:12px}
  .k{color:#6b7684;font:11px ui-monospace,monospace}
</style></head><body>
<div id="probe"></div><h1>Screencast quality laboratory</h1><ul>${rows}</ul>
<script>
  window.__resizes = []
  window.__paints = 0
  const probe = document.getElementById('probe')
  const show = () => {
    probe.textContent = 'viewport ' + innerWidth + 'x' + innerHeight + ' dpr ' + devicePixelRatio + ' resizes ' + window.__resizes.length
  }
  // The readout is refreshed from the handler itself, not left to a later tick:
  // a value written once at load reports when the document parsed, not what the
  // page is laid out at now.
  const record = () => { window.__resizes.push(performance.now()); show() }
  addEventListener('resize', record)
  if (location.search.includes('anim')) {
    let tick = 0
    setInterval(() => {
      tick += 1
      window.__paints += 1
      document.body.style.background = tick % 2 ? '#14161a' : '#161920'
      show()
    }, 33)
  }
  show()
</script></body></html>`
}

/**
 * The analysis page.
 *
 * Decodes images with Chrome's own decoder and reports how much detail survived
 * each one. It runs as a page in the same real browser rather than as a Node
 * image library, for two reasons: this project ships no image dependency, and
 * the pixels that reach the panel are decoded by *this* decoder, so the metric
 * belongs next to it.
 *
 * It is driven entirely by its query string and reports through
 * `document.body.innerText`, which is the one read the driver exposes.
 */
export function labPage() {
  return `<!doctype html><html><head><meta charset="utf-8"><title>lab</title></head><body><pre id="out">pending</pre>
<script>
// An async IIFE, not a bare top-level await: this is a classic script, and a
// top-level await in one is a SyntaxError that leaves the page saying "pending"
// forever - which looks exactly like a failed measurement.
(async () => {
const gray = (data, w, h) => {
  const g = new Float32Array(w * h)
  for (let i = 0, p = 0; i < g.length; i += 1, p += 4) g[i] = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2]
  return g
}
async function decode(url) {
  const res = await fetch(url)
  const blob = await res.blob()
  const bmp = await createImageBitmap(blob)
  const canvas = new OffscreenCanvas(bmp.width, bmp.height)
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  ctx.drawImage(bmp, 0, 0)
  const img = ctx.getImageData(0, 0, bmp.width, bmp.height)
  return { w: bmp.width, h: bmp.height, bytes: blob.size, gray: gray(img.data, bmp.width, bmp.height) }
}
/** Box-average a larger image down onto a smaller grid, so two captures of the
 *  same page at different pixel sizes can still be compared pixel for pixel. */
function resample(src, sw, sh, dw, dh) {
  if (sw === dw && sh === dh) return src
  const out = new Float32Array(dw * dh)
  for (let y = 0; y < dh; y += 1) {
    const y0 = Math.floor(y * sh / dh), y1 = Math.max(y0 + 1, Math.floor((y + 1) * sh / dh))
    for (let x = 0; x < dw; x += 1) {
      const x0 = Math.floor(x * sw / dw), x1 = Math.max(x0 + 1, Math.floor((x + 1) * sw / dw))
      let sum = 0, n = 0
      for (let yy = y0; yy < y1; yy += 1) for (let xx = x0; xx < x1; xx += 1) { sum += src[yy * sw + xx]; n += 1 }
      out[y * dw + x] = sum / n
    }
  }
  return out
}
/** Mean absolute difference from a 3x3 box blur: high-frequency energy.
 *  Fine text is almost entirely high frequency, so this tracks legibility. */
function hf(g, w, h) {
  let sum = 0, n = 0
  for (let y = 1; y < h - 1; y += 1) {
    for (let x = 1; x < w - 1; x += 1) {
      const i = y * w + x
      const b = (g[i - w - 1] + g[i - w] + g[i - w + 1] + g[i - 1] + g[i] + g[i + 1] + g[i + w - 1] + g[i + w] + g[i + w + 1]) / 9
      sum += Math.abs(g[i] - b); n += 1
    }
  }
  return n === 0 ? 0 : sum / n
}
/** Variance of the Laplacian: the classic focus measure, sensitive to ringing. */
function lapVar(g, w, h) {
  let sum = 0, sum2 = 0, n = 0
  for (let y = 1; y < h - 1; y += 1) {
    for (let x = 1; x < w - 1; x += 1) {
      const i = y * w + x
      const v = 4 * g[i] - g[i - 1] - g[i + 1] - g[i - w] - g[i + w]
      sum += v; sum2 += v * v; n += 1
    }
  }
  if (n === 0) return 0
  const mean = sum / n
  return sum2 / n - mean * mean
}
const params = new URLSearchParams(location.search)
const jobs = params.get('images') ? params.get('images').split(',') : []
const out = { images: [] }
// The pixels are kept beside the report, not inside it: JSON.stringify of a
// Float32Array is either enormous or silently empty, and a metric that reads
// its own input back off the report object is a metric that will quietly
// compare nothing.
const pixels = []
/** Box-average an image down by an integer factor. */
function shrink(src, w, h, f) {
  const dw = Math.max(1, Math.floor(w / f)), dh = Math.max(1, Math.floor(h / f))
  const out2 = new Float32Array(dw * dh)
  for (let y = 0; y < dh; y += 1) {
    for (let x = 0; x < dw; x += 1) {
      let sum = 0, n = 0
      for (let yy = y * f; yy < Math.min(h, (y + 1) * f); yy += 1) {
        for (let xx = x * f; xx < Math.min(w, (x + 1) * f); xx += 1) { sum += src[yy * w + xx]; n += 1 }
      }
      out2[y * dw + x] = sum / Math.max(1, n)
    }
  }
  return { gray: out2, w: dw, h: dh }
}
for (const url of jobs) {
  try {
    const img = await decode(url)
    if (!img || !img.gray || img.gray.length !== img.w * img.h) {
      out.images.push({ url, error: 'decoded to an unusable size' })
      pixels.push(undefined)
      continue
    }
    out.images.push({ url, w: img.w, h: img.h, bytes: img.bytes, hf: hf(img.gray, img.w, img.h), lapVar: lapVar(img.gray, img.w, img.h) })
    pixels.push(img)
  } catch (error) {
    out.images.push({ url, error: String((error && error.message) || error) })
    pixels.push(undefined)
  }
}
const refUrl = params.get('ref')
if (refUrl) {
  const ref = await decode(refUrl)
  out.ref = { url: refUrl, w: ref.w, h: ref.h, bytes: ref.bytes }
  out.refHf = hf(ref.gray, ref.w, ref.h)
  out.refLapVar = lapVar(ref.gray, ref.w, ref.h)
  for (let i = 0; i < out.images.length; i += 1) {
    const entry = out.images[i]
    const image = pixels[i]
    if (entry.error !== undefined) continue
    if (image === undefined || ref === undefined || ref.gray === undefined) continue
    const a = resample(ref.gray, ref.w, ref.h, image.w, image.h)
    const b = resample(image.gray, image.w, image.h, ref.w, ref.h)
    let se = 0
    for (let p = 0; p < a.length; p += 1) { const d = a[p] - b[p]; se += d * d }
    const mse = se / a.length
    entry.mseVsRef = mse
    entry.psnrVsRef = mse === 0 ? Infinity : 10 * Math.log10(255 * 255 / mse)
    // The same comparison on a 4x box average, which is what survives a
    // sub-pixel difference in where the two captures were taken. Two captures
    // of a "still" page are never the same picture to the pixel - a repaint
    // between them moves every text edge by a fraction of a pixel, and a
    // full-resolution MSE then reports a catastrophic difference that has
    // nothing to do with the encoder. The averaged figure is the honest one for
    // a judgement about legibility, and both are reported so the gap is visible.
    const smallRef = shrink(ref.gray, ref.w, ref.h, 4)
    const smallImg = shrink(image.gray, image.w, image.h, 4)
    const a4 = resample(smallRef.gray, smallRef.w, smallRef.h, smallImg.w, smallImg.h)
    const b4 = resample(smallImg.gray, smallImg.w, smallImg.h, smallRef.w, smallRef.h)
    let se4 = 0
    for (let p = 0; p < a4.length; p += 1) { const d = a4[p] - b4[p]; se4 += d * d }
    const mse4 = se4 / a4.length
    entry.psnrVsRef4x = mse4 === 0 ? Infinity : 10 * Math.log10(255 * 255 / mse4)
  }
}
document.getElementById('out').textContent = JSON.stringify(out)
})().catch(error => {
  // A lab that fails silently is indistinguishable from a lab that is slow, and
  // the second one gets debugged by adding sleeps. Say what happened.
  document.getElementById('out').textContent = JSON.stringify({ error: String((error && error.stack) || error) })
})
</script></body></html>`
}

// ---------------------------------------------------------------------------
// Instrumented driver
// ---------------------------------------------------------------------------

/** Whether to record the JS call site of every instrumented driver call. */
export const TRACE = process.env.SIDEBROWSER_TRACE === '1'

/**
 * Shadow the three driver methods that carry viewport and screencast lifetime,
 * and tap the raw CDP frame stream.
 *
 * This is the measurement, not a patch: the originals are still called, with
 * the same arguments, in the same order. A later fix that stops re-applying an
 * unchanged viewport shows up here as a missing call, which is exactly the
 * signal the acceptance script turns on.
 *
 * With `SIDEBROWSER_TRACE=1` each call also records its JS call site. That is
 * how "the source restarts once per poll" was turned into "this line does it":
 * a count says something is wrong, a stack says what.
 * @param {BrowserDriver} driver - the production driver.
 * @returns {object} the collected event log and its helpers.
 */
export function instrument(driver, options = {}) {
  const log = {
    overrides: [],
    clears: [],
    starts: [],
    stops: [],
    frames: [],
  }
  /** A short call site, enough to name the function without a wall of frames. */
  const where = () => (TRACE
    ? new Error().stack.split('\n').slice(2, 7).map(line => line.trim().replace(/^at /, '')).join(' <- ')
    : undefined)

  /**
   * Re-issue every override once, with identical parameters.
   *
   * This reproduces the Host as it was before the redundant-apply fix: the old
   * `applyViewport` called the driver and then the source, and the source called
   * the driver again, so every poll put two byte-identical
   * `Emulation.setDeviceMetricsOverride` commands on the wire. With the fix in
   * place the command stream can only be reproduced deliberately, and a fix
   * whose benefit cannot be reproduced cannot be defended either.
   */
  const doubleApply = options.doubleApply === true
  const originalSetDeviceMetrics = driver.setDeviceMetrics.bind(driver)
  driver.setDeviceMetrics = async (size, tabId) => {
    const entry = { at: performance.now(), size: size === undefined ? undefined : { ...size }, key: sizeKey(size), tabId, where: size === undefined ? where() : undefined }
    if (size === undefined) log.clears.push(entry)
    else log.overrides.push(entry)
    try {
      return await originalSetDeviceMetrics(size, tabId)
    } finally {
      entry.doneAt = performance.now()
      if (doubleApply && size !== undefined) {
        const echo = { at: performance.now(), size: { ...size }, key: sizeKey(size), tabId, where: 'harness double-apply (pre-fix reproduction)' }
        log.overrides.push(echo)
        await originalSetDeviceMetrics(size, tabId).catch(() => undefined)
        echo.doneAt = performance.now()
      }
    }
  }

  const originalStartScreencast = driver.startScreencast.bind(driver)
  driver.startScreencast = async (options, tabId) => {
    const entry = { at: performance.now(), options: { ...options }, tabId, where: where() }
    log.starts.push(entry)
    try {
      return await originalStartScreencast(options, tabId)
    } finally {
      entry.doneAt = performance.now()
    }
  }

  const originalStopScreencast = driver.stopScreencast.bind(driver)
  driver.stopScreencast = async (tabId) => {
    const entry = { at: performance.now(), tabId, where: where() }
    log.stops.push(entry)
    try {
      return await originalStopScreencast(tabId)
    } finally {
      entry.doneAt = performance.now()
    }
  }

  // The raw CDP stream, before the gateway touches it: frame id, arrival time,
  // payload size and Chrome's own view of the device size.
  //
  // `sig` is a content fingerprint so a frame can be recognised again after it
  // has crossed to another browser. A second CDP session attached to the same
  // page receives `Page.screencastFrame` notifications with **no data**, so the
  // bytes are only available here, on the session that owns the screencast.
  driver.onScreencastFrame((event, tabId) => {
    const jpeg = Buffer.from(event.data, 'base64')
    log.frames.push({
      at: performance.now(),
      bytes: jpeg.length,
      declared: { width: event.metadata?.deviceWidth, height: event.metadata?.deviceHeight },
      encoded: jpegSize(jpeg),
      sig: fingerprint(jpeg),
      tabId,
    })
  })

  return {
    log,
    /** Drop everything collected so far, keeping the tap in place. */
    reset() {
      log.overrides.length = 0
      log.clears.length = 0
      log.starts.length = 0
      log.stops.length = 0
      log.frames.length = 0
    },
    mark() {
      return { at: performance.now() }
    },
  }
}

/**
 * Count the overrides in a window that asked for the viewport already in force.
 *
 * Each of those is a full `Emulation.setDeviceMetricsOverride` with identical
 * parameters: Chrome re-runs layout and presents the frame again for a size
 * that did not change. This is the single count that separates "the panel
 * re-announces its size" from "the Host re-applies it", and it is the one a
 * fix has to move.
 * @param {object[]} overrides - `log.overrides` for the window.
 * @returns {{total: number, redundant: number, changed: number, clears: number, starts: number, stops: number, distinct: string[]}} the tally.
 */
export function summariseOverrides(overrides, extra = {}) {
  const distinct = []
  let redundant = 0
  let changed = 0
  let current
  for (const entry of overrides) {
    if (distinct.at(-1) !== entry.key) distinct.push(entry.key)
    if (entry.key === current) redundant += 1
    else changed += 1
    current = entry.key
  }
  return {
    total: overrides.length,
    redundant,
    changed,
    distinct,
    clears: extra.clears ?? 0,
    starts: extra.starts ?? 0,
    stops: extra.stops ?? 0,
  }
}

/** Frame-timing statistics for a window of frames. */
export function summariseFrames(frames, sinceMs) {
  const list = frames.filter(f => f.at >= sinceMs)
  if (list.length === 0) return { count: 0, gaps: [], maxGap: 0, p95Gap: 0, meanBytes: 0 }
  const gaps = []
  for (let i = 1; i < list.length; i += 1) gaps.push(list[i].at - list[i - 1].at)
  const sorted = [...gaps].sort((a, b) => a - b)
  const meanBytes = list.reduce((sum, f) => sum + f.bytes, 0) / list.length
  return {
    count: list.length,
    gaps,
    maxGap: sorted.at(-1) ?? 0,
    p95Gap: sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] ?? 0,
    medianGap: sorted[Math.floor(sorted.length / 2)] ?? 0,
    meanBytes,
  }
}

// ---------------------------------------------------------------------------
// The panel client
// ---------------------------------------------------------------------------

/**
 * The panel half of the experiment: the shipped client's polling discipline.
 *
 * One request in flight, a floor between requests measured from when the
 * previous one was *issued*, and the viewport carried on every request - which
 * is exactly what `LivePollLoop` does, because `api.liveFrame` is called with
 * `width`/`height`/`dpr` on every round trip.
 */
export class PanelClient {
  /**
   * @param {string} origin - the harness origin.
   * @param {() => {w: number, h: number, dpr: number}} readPanel - the panel's own box, read at send time.
   * @param {{turnaroundMs?: number}} options - an artificial client turnaround, used to cross the Host's idle window on purpose.
   */
  constructor(origin, readPanel, options = {}) {
    this.origin = origin
    this.readPanel = readPanel
    /** Run after every answered request; the hook for reproducing old behaviour. */
    this.afterPoll = options.afterPoll
    /**
     * Delay between one answer and the next request.
     *
     * The shipped Host holds the screencast for 250 ms after the last viewer
     * finishes a request, and a real panel turns a round around in a millisecond
     * or two. A shell that proxies the request, a busy machine, or a tab the
     * browser throttles in the background can all push that gap past the window,
     * and the consequence is measured rather than assumed.
     */
    this.turnaroundMs = options.turnaroundMs ?? 0
    this.stopped = false
    this.inFlight = false
    this.lastStartedAt = 0
    this.timer = undefined
    this.controller = undefined
    this.viewport = undefined
    this.since = 0
    /** Every answered request, in order. */
    this.responses = []
    this.frames = []
    /** The newest JPEG payload received, for analysis; older ones are dropped. */
    this.lastJpeg = undefined
    /** When that payload arrived, so a caller can tell a fresh frame from a stale one. */
    this.lastJpegAt = 0
    this.errors = 0
    this.lastError = undefined
    this.bytes = 0
  }

  /** Announce the panel's size, the way the surface's `hello` does. */
  setViewport(viewport) {
    this.viewport = viewport
  }

  /** Begin polling. */
  start() {
    this.stopped = false
    queueMicrotask(() => { void this.pump() })
  }

  /** Stop polling and cut any held request. */
  stop() {
    this.stopped = true
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = undefined
    this.controller?.abort()
    this.controller = undefined
  }

  /** One round trip, then immediately the next. */
  async pump() {
    if (this.stopped || this.inFlight) return
    this.inFlight = true
    this.lastStartedAt = Date.now()
    const box = this.readPanel()
    this.viewport = box
    const controller = new AbortController()
    this.controller = controller
    const deadline = setTimeout(() => controller.abort(), LIVE_POLL_WAIT_MS + LIVE_POLL_SLACK_MS)
    const url = `${this.origin}${LIVE_FRAME_PATH}?since=${this.since}&wait=${LIVE_POLL_WAIT_MS}`
      + `&w=${box.w}&h=${box.h}&dpr=${box.dpr}`
    const startedAt = performance.now()
    try {
      const res = await fetch(url, { headers: { Origin: this.origin }, signal: controller.signal })
      const buf = Buffer.from(await res.arrayBuffer())
      const at = performance.now()
      const record = {
        at,
        issuedAt: startedAt,
        roundTripMs: at - startedAt,
        status: res.status,
        frameId: Number(res.headers.get('x-dsh-frame-id') ?? 0),
        viewport: res.headers.get('x-dsh-viewport'),
        bytes: buf.length,
      }
      this.responses.push(record)
      if (record.frameId > this.since) this.since = record.frameId
      if (res.status === 200) {
        const frame = decodePacket(buf)
        if (frame !== undefined) {
          this.bytes += frame.jpeg.length
          // Only the newest payload is kept: a minute of frames at 30 Hz would
          // be hundreds of megabytes, and every measurement here is about one
          // frame at a time.
          this.lastJpeg = frame.jpeg
          this.lastJpegAt = at
          this.frames.push({
            at,
            roundTripMs: at - startedAt,
            bytes: frame.jpeg.length,
            declared: { width: frame.width, height: frame.height },
            encoded: jpegSize(frame.jpeg),
            frameId: record.frameId,
            viewport: record.viewport,
          })
        }
      }
    } catch (error) {
      this.errors += 1
      this.lastError = error instanceof Error ? error.message : String(error)
    } finally {
      clearTimeout(deadline)
      if (this.controller === controller) this.controller = undefined
      this.inFlight = false
    }
    if (this.stopped) return
    if (this.afterPoll !== undefined) await this.afterPoll(this)
    const wait = Math.max(this.turnaroundMs, LIVE_POLL_MIN_INTERVAL_MS - (Date.now() - this.lastStartedAt))
    if (wait === 0) { void this.pump(); return }
    this.timer = setTimeout(() => { this.timer = undefined; void this.pump() }, wait)
  }
}

/**
 * Drive the panel's size the way the shipped surface does.
 *
 * A real panel does not resize every frame; it reports through a
 * `ResizeObserver` and applies a 2 CSS-px epsilon plus a 150 ms debounce. A
 * harness that resized on every tick would measure a scenario that cannot
 * happen, so the same two rules are applied here and the wobble is injected
 * *below* them.
 */
export class PanelSize {
  /**
   * @param {{w: number, h: number, dpr: number}} initial - the box at mount.
   */
  constructor(initial) {
    this.current = { ...initial }
    this.announced = { w: 0, h: 0 }
    this.timer = undefined
  }

  /** What the surface would measure right now. */
  read() {
    return { ...this.current }
  }

  /** What the surface last told the Host (dpr is sent on every request). */
  hello() {
    return { ...this.current }
  }

  /**
   * One `ResizeObserver` tick with a new measurement.
   * @param {number} w - the new CSS width.
   * @param {number} h - the new CSS height.
   * @param {boolean} immediate - skip the debounce (the first measurement).
   */
  observe(w, h, immediate = false) {
    this.current = { w, h, dpr: this.current.dpr }
    if (
      Math.abs(Math.round(w) - this.announced.w) < LIVE_RESIZE_EPSILON_PX
      && Math.abs(Math.round(h) - this.announced.h) < LIVE_RESIZE_EPSILON_PX
    ) return
    this.announced = { w: Math.round(w), h: Math.round(h) }
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = undefined
    if (immediate) return
    this.timer = setTimeout(() => { this.timer = undefined }, LIVE_RESIZE_DEBOUNCE_MS)
  }
}

// ---------------------------------------------------------------------------
// Assembly
// ---------------------------------------------------------------------------

/**
 * Stand up a real Chrome, the production gateway, and the mock pages.
 *
 * The gateway's own fetch routes are served from the same origin as the mock
 * page, exactly as in the shipped Host where the panel and the page share one
 * loopback port.
 * @param {{quality?: number, idleStopMs?: number, doubleApply?: boolean, pages?: Record<string, string>, driverScaleFactor?: number, ingest?: (report: unknown) => void | Promise<void>}} options - encoder quality, the Host's idle window, pre-fix command-stream reproduction, the launch scale flag, page overrides, and a callback endpoint.
 * @returns {Promise<object>} the running harness.
 */
export async function createHarness(options = {}) {
  const quality = options.quality ?? 60
  const pages = {
    '/': textPage(),
    '/lab': labPage(),
    ...(options.pages ?? {}),
  }
  /** Screenshots and frames the lab will analyse. */
  const artifacts = new Map()
  let artifactSeq = 0

  let gateway
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    // A script whose *measured page* has to call back - a panel reporting the
    // moment it painted, for instance - gets one endpoint for that rather than
    // having to fork this HTTP server and lose the routes below.
    if (options.ingest !== undefined && url.pathname === '/__ingest') {
      const chunks = []
      req.on('data', chunk => chunks.push(chunk))
      req.on('end', () => {
        try {
          void Promise.resolve(options.ingest(JSON.parse(Buffer.concat(chunks).toString('utf8'))))
        } catch { /* a malformed callback is not worth failing a run over */ }
        res.writeHead(204)
        res.end()
      })
      return
    }
    const route = gateway?.httpRoutes.find(r => r.path === url.pathname)
    if (route !== undefined) { void route.handler(req, res); return }
    const artifact = artifacts.get(url.pathname)
    if (artifact !== undefined) {
      res.writeHead(200, { 'content-type': artifact.type, 'cache-control': 'no-store' })
      res.end(artifact.body)
      return
    }
    const page = pages[url.pathname]
    if (page !== undefined) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end(page)
      return
    }
    res.writeHead(404, { 'content-type': 'text/plain' })
    res.end('not found')
  })

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const origin = `http://127.0.0.1:${port}`

  // A private profile every run, so this never contends with the Host's own
  // Chrome for the same user-data-dir lock - and, far more importantly, never
  // touches the profile the user is actually signed in to. A verification script
  // that leaves the user's browser dirty is worse than a verification script
  // that fails, so the isolation is not optional and the cleanup below is not
  // either.
  const profile = mkdtempSync(join(tmpdir(), 'dsh-sidebrowser-runtime-'))
  const driver = new BrowserDriver({
    executablePath: EXECUTABLE,
    headless: HEADLESS,
    userDataDir: profile,
    // `driverScaleFactor` exists so an A/B can vary the launch flag and nothing
    // else. It is undefined by default, which is Chrome's own behaviour.
    ...(options.driverScaleFactor === undefined ? {} : { deviceScaleFactor: options.driverScaleFactor }),
  })
  const probes = instrument(driver, { doubleApply: options.doubleApply === true })
  gateway = createLiveGateway({ driver, ...(options.idleStopMs === undefined ? {} : { idleStopMs: options.idleStopMs }) })
  setLiveScreencastSource(new ScreencastBridge(driver, { quality }))

  // Whatever tabs existed before this harness did. Anything opened after is ours
  // and is closed on the way out, including when the run threw.
  const tabsBefore = new Set((await driver.listTabs().catch(() => [])).map(tab => tab.id))
  let stopped = false

  /**
   * Close every tab this harness opened.
   *
   * Called from `stop()`, which every caller reaches through a `finally`. The
   * driver's tab model can mint a *new* id for the same Chrome target when it
   * heals a dead session, so this compares against a set of ids and closes
   * anything not in it - a re-adopted tab of ours is still a tab of ours.
   */
  async function closeOwnTabs() {
    const open = await driver.listTabs().catch(() => [])
    for (const tab of open) {
      if (tabsBefore.has(tab.id)) continue
      await driver.closeTab(tab.id).catch(() => undefined)
    }
  }

  return {
    origin,
    port,
    profile,
    driver,
    gateway,
    probes,
    quality,
    headless: HEADLESS,
    executable: EXECUTABLE,
    tabsBefore: [...tabsBefore],
    /** Open the text page and wait for to be laid out. */
    async openText(query = '') {
      await driver.open(assertLoopback(`${origin}/${query}`, origin))
      await sleep(400)
    },
    /** Publish one image for the lab page to decode. */
    publish(body, type, name) {
      artifactSeq += 1
      const path = `/artifact-${artifactSeq}-${name ?? 'img'}`
      artifacts.set(path, { body, type })
      return `${origin}${path}`
    },
    /** Write one measurement artifact to `.probe/runtime`. */
    writeArtifact(name, data) {
      mkdirSync(ARTIFACT_DIR, { recursive: true })
      writeFileSync(join(ARTIFACT_DIR, name), JSON.stringify(data, null, 2))
      return join(ARTIFACT_DIR, name)
    },
    /**
     * Tear everything down: tabs first, then the source, then the browser.
     *
     * Idempotent, and safe to call from a `finally` on the failure path, which
     * is the whole point - a run that throws three lines from the end must not
     * be the run that leaves five tabs in the user's sidebar.
     */
    async stop() {
      if (stopped) return
      stopped = true
      try { gateway?.dispose() } catch { /* already gone */ }
      try { setLiveScreencastSource(undefined) } catch { /* already gone */ }
      await closeOwnTabs()
      await driver.dispose().catch(() => {})
      server.close()
      // Every run gets a fresh `mkdtemp`, so a profile left behind is not just
      // untidy - it is a new directory per run, forever, and this file's own
      // docstring promises it is deleted. Best-effort and after the browser is
      // gone: on Windows a just-killed Chrome can still hold handles inside its
      // user-data-dir for a moment, and a run that otherwise passed must not be
      // failed by a directory that would not go away.
      await removeProfile(profile)
    },
  }
}

/**
 * Delete a throwaway profile directory, retrying briefly for Windows' sake.
 *
 * `rmSync` with `force` does not retry, and Chrome's own child processes can
 * outlive the parent for a beat after `dispose()`. A few attempts over about a
 * second covers that without making teardown feel slow; if it still refuses, the
 * leftovers are reported rather than swallowed entirely, because silent litter
 * is how 85 stale profiles accumulated unnoticed before this existed.
 * @param {string} dir - the profile directory to remove.
 * @returns {Promise<void>} resolves once the directory is gone or the attempts are spent.
 */
async function removeProfile(dir) {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
      return
    } catch {
      await new Promise(resolve => setTimeout(resolve, 200))
    }
  }
  if (existsSync(dir)) {
    process.stderr.write(`note: could not remove the temporary profile ${dir}; it is safe to delete by hand\n`)
  }
}

/**
 * Read a page's own account of itself: the viewport it is laid out at, and how
 * many `resize` events it has seen.
 *
 * A redundant viewport override is invisible in the pixels but not in here: the
 * page is told to re-layout, and a page that re-layouts fires `resize` even when
 * the numbers came back identical.
 * @param {BrowserDriver} driver - the driver.
 * @param {number} timeoutMs - how long to wait for the readout.
 * @returns {Promise<{width: number, height: number, dpr: number, resizes: number, paints: number}>} the readout.
 */
export async function readPageState(driver, timeoutMs = 2000) {
  const until = Date.now() + timeoutMs
  let last = undefined
  while (Date.now() < until) {
    try {
      const text = await driver.extractText({ maxChars: 400 })
      const vp = /viewport (\d+)x(\d+) dpr ([\d.]+) resizes (\d+)/.exec(text.text)
      const paints = /paints (\d+)/.exec(text.text)
      last = {
        width: vp === null ? undefined : Number(vp[1]),
        height: vp === null ? undefined : Number(vp[2]),
        dpr: vp === null ? undefined : Number(vp[3]),
        resizes: vp === null ? undefined : Number(vp[4]),
        paints: paints === null ? undefined : Number(paints[1]),
      }
      if (last.width !== undefined) return last
    } catch {
      // The tab can be dropped and re-adopted mid-measurement (a dead flat
      // session makes the driver mint a fresh id for the same Chrome target),
      // so "no page open" is a moment, not a failure. Keep trying.
    }
    await sleep(120)
  }
  return last ?? {}
}

/**
 * Wait until the panel has actually received a frame.
 *
 * Without this, a source that never started produces a table of zeros that
 * looks exactly like a result. Every phase that measures an encoder needs this
 * before it measures anything, and needs to say out loud when it did not arrive.
 * @param {PanelClient} client - the polling panel.
 * @param {number} timeoutMs - how long to wait.
 * @returns {Promise<boolean>} whether a frame arrived.
 */
export async function waitForFirstFrame(client, timeoutMs = 15000) {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    if (client.frames.length > 0) return true
    await sleep(150)
  }
  console.log(`  warning: no frame reached the panel within ${timeoutMs} ms (polls so far: ${client.responses.length}, errors: ${client.errors}${client.lastError === undefined ? '' : `, last: ${client.lastError}`})`)
  return false
}

/**
 * Capture one lossless frame from the same screencast pipeline the live view
 * uses, by asking Chrome for PNG instead of JPEG.
 *
 * This is the ground truth the quality comparison is measured against, and it
 * has to come from *this* pipeline: a `Page.captureScreenshot` is taken at the
 * CSS layout viewport, which excludes the scrollbar, so it is a few pixels
 * smaller than a screencast frame of the same page. Comparing a 750x658 JPEG
 * against a 742x650 PNG would report a PSNR that is mostly scrollbar.
 * @param {BrowserDriver} driver - the driver.
 * @returns {Promise<Buffer | undefined>} the PNG bytes, or undefined if none arrived.
 */
export async function grabLosslessFrame(driver) {
  let frame
  const dispose = driver.onScreencastFrame(event => {
    frame = { data: event.data, metadata: event.metadata }
  })
  try {
    await driver.stopScreencast().catch(() => undefined)
    await driver.startScreencast({ format: 'png' })
    const until = Date.now() + 8000
    while (Date.now() < until) {
      // A screencast only paints when the page does, and this page is still, so
      // the page has to be nudged. The nudge is the hazard: a frame that arrives
      // while the page is scrolled is a picture of a DIFFERENT place, and
      // comparing it against a frame taken at rest measures the scroll, not the
      // encoder. That is not hypothetical - it made this comparison swing by ten
      // dB between runs (28.0 and 38.0 against the same 37 dB bar), which is a
      // flaky gate rather than a finding.
      //
      // So the nudge is split: go away, throw away whatever that produced, come
      // back, and only accept a frame painted after the return. The offset the
      // caller left the page at is the offset the reference is taken at.
      await driver.scroll(1).catch(() => undefined)
      await sleep(250)
      frame = undefined
      await driver.scroll(-1).catch(() => undefined)
      await sleep(250)
      if (frame !== undefined) return Buffer.from(frame.data, 'base64')
    }
    return undefined
  } finally {
    await driver.stopScreencast().catch(() => undefined)
    dispose()
  }
}

/**
 * Run the lab page and wait for its answer.
 *
 * The page decodes and measures asynchronously, so its first paint says
 * "pending" and reading it too early would report nothing at all - which reads
 * exactly like "the measurement failed". Polling for the JSON is the difference
 * between a slow answer and a wrong one.
 * @param {object} harness - the running harness the lab page is served from.
 * @param {string} path - the lab URL, query string included.
 * @param {number} timeoutMs - how long to wait for the answer.
 * @returns {Promise<object | undefined>} the parsed result, or undefined on timeout.
 */
export async function readLab(harness, path, timeoutMs = 30000) {
  await harness.driver.navigate(`${harness.origin}${path}`)
  const until = Date.now() + timeoutMs
  let last = ''
  while (Date.now() < until) {
    const text = await harness.driver.extractText({ maxChars: 400_000 }).catch(() => undefined)
    if (text === undefined) { await sleep(150); continue }
    const trimmed = text.text.trim()
    last = trimmed
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed)
        // An error object is a *successful* JSON parse, so a lab that failed
        // would otherwise look like a lab that returned nothing.
        if (parsed.error !== undefined) console.log(`  lab reported: ${String(parsed.error).slice(0, 2000)}`)
        return parsed
      } catch {
        // A half-written answer; the next poll will get the whole thing.
      }
    }
    await sleep(200)
  }
  console.log(`  lab did not answer within ${timeoutMs} ms; last read: ${last.slice(0, 120)}`)
  return undefined
}

/**
 * Make sure the browser has a page open, opening one if it does not.
 *
 * The driver's healing path can drop and re-adopt tabs, and a measurement that
 * stops because a tab was momentarily untrackable would report nothing about
 * the thing it was measuring.
 * @param {BrowserDriver} driver - the driver.
 * @param {string} url - the page to open if one is missing.
 * @returns {Promise<string[]>} the driver tab ids.
 */
export async function ensureTab(driver, url) {
  const tabs = await driver.listTabs().catch(() => [])
  if (tabs.length === 0) {
    await driver.open(url)
    await sleep(400)
  }
  return tabs.map(tab => tab.id)
}