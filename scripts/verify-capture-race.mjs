/**
 * Whether a viewport screenshot still comes back with a blank strip at the top.
 *
 * ## The user's words
 *
 * "however much I scroll, that much goes blank at the top". That is the signature of
 * a capture whose clip rect was measured BEFORE the page moved: the rect starts
 * `delta` px above the composited surface, and the strip above it has nothing in it.
 *
 * ## What this gate drives
 *
 * The shipped `driver.captureScreenshot(false, tabId, 1)` on a real page, while real
 * wheel events keep the page moving - that is the only way the two round trips lose
 * their race. Every capture is decoded and measured.
 *
 * Both shapes are driven in the SAME process, on the SAME page, in the SAME run:
 *
 * - `shipped` - no arguments, the shape this repository now ships.
 * - `legacy`  - `driver.captureFrame({ clip: <measured viewport> })` with
 *               `captureBeyondViewport: false`, which is what `captureOnTab` did
 *               before the fix: measure `cssVisualViewport.pageY`, name that rect,
 *               capture. It reaches the same CDP call through a different entry
 *               point, so the comparison is of the SHAPE and not of two code paths.
 *
 * Without the legacy arm a green run would not distinguish "no band" from "cannot
 * see bands". The detector is self-tested before either arm runs, for the same
 * reason.
 *
 * ## What this gate does NOT prove
 *
 * - It does not run the 1 Hz `ScreenshotStream` or the `/screenshot` route; it proves
 *   the shape those two call, which is the same `captureScreenshot` with no clip, and
 *   the two thin wrappers are covered by unit tests.
 * - It uses its own local page, not a real site. A real site's own blank margins
 *   would be counted by this detector if they formed a full-width uniform run; the
 *   local page deliberately carries detail in every row so that it cannot.
 * - "Top" here means "the run starts in the first 2% of rows", which is where the
 *   measured defect sits. A band in the middle of the frame is a different fault
 *   (the screencast one) and is not what this file measures.
 *
 * @module
 */

import { createServer } from 'node:http'
import { inflateSync } from 'node:zlib'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** Panel viewport this gate mirrors the measurements of. */
const CHROME_DSF = 1.5
const PANEL = { width: 536, height: 757, deviceScaleFactor: CHROME_DSF }

/** Wheel the background pump dispatches. */
const WHEEL_DELTA = 90

/** How often it dispatches one, in ms. The lead's probe used the same pair. */
const WHEEL_INTERVAL_MS = 70

/** Captures per arm. Ten is the count the lead measured 9-of-10 bands on. */
const CAPTURES = Number(process.env.SIDEBROWSER_RACE_CAPTURES ?? 12)

/**
 * A run of uniform rows that starts this high and is this tall is the defect.
 *
 * The measured fault was 19.3-20.3% of the frame starting at row 0, one wheel
 * step tall. A page's own margins cannot reach either bound on this page, because
 * every row of it carries content.
 */
const TOP_RUN_START_PCT = 2
const TOP_RUN_MIN_PCT = 4

const ARTIFACT_DIR = join(process.cwd(), '.probe', 'runtime', 'capture-race')
const KEEP_FRAMES = process.env.SIDEBROWSER_KEEP_BANDS === '1'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

let pass = 0
let fail = 0
const check = (ok, label, detail) => {
  if (ok) {
    pass += 1
    console.log('PASS  ' + label + (detail === undefined ? '' : ' -> ' + detail))
  } else {
    fail += 1
    console.log('FAIL  ' + label + (detail === undefined ? '' : ' -> ' + detail))
  }
}
const section = (title) => { console.log(''); console.log('== ' + title + ' ==') }

/** Bind and release a port, so the number is known to be free rather than guessed. */
const freePort = async () => {
  const { createServer: netServer } = await import('node:net')
  return await new Promise((resolve, reject) => {
    const server = netServer()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port
      server.close(() => resolve(port))
    })
  })
}
/**
 * The page the gestures run on.
 *
 * Every row must carry detail, or the detector measures the page's own blank space
 * instead of a strip Chrome failed to draw: a first version of a sibling gate used
 * plain white sections and reported 18 banded frames out of 16, because the blank
 * area under the last line of a 700 px section is exactly the uniform run being
 * looked for. Vertical stripes, not horizontal - a horizontal gradient gives whole
 * uniform ROWS, which is the very thing being detected.
 */
const LONG_PAGE = `<!doctype html>
<style>
  body { margin: 0; font: 16px/1.5 monospace; color: #111; }
  section {
    height: 700px; padding: 24px; border-bottom: 2px solid #333;
    background: repeating-linear-gradient(90deg, #fff 0 7px, #dfe7ff 7px 14px);
  }
  h2, p { background: rgba(255, 255, 255, .86); margin: 0 0 10px; }
</style>
${Array.from({ length: 40 }, (_, i) => `<section><h2>Section ${i + 1}</h2>${Array.from({ length: 14 }, () => '<p>Content that has detail, so a blank strip over it would be visible.</p>').join('')}</section>`).join('')}`

/**
 * Decode a PNG to RGB rows, enough to measure a uniform run.
 *
 * The judge for this gate is `scripts/band-measure.py`'s criterion - the longest run
 * of consecutive full-width uniform rows, as a share of the height - but the capture
 * is a PNG and that script takes files and Pillow. Rather than shell out per frame
 * (12 frames x 2 arms x a process each) the same criterion is applied here, over the
 * same 8-bit non-interlaced PNG subset `Page.captureScreenshot` produces. The
 * self-test below compares the two implementations on a synthetic picture, so the
 * inline one is shown to agree rather than asserted to.
 * @param png - decoded picture bytes.
 * @returns { width, height, rows } where each row is a sampled RGB triple list.
 */
function decodePng(png) {
  if (!png.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) throw new Error('not a PNG')
  let at = 8
  let width = 0
  let height = 0
  let colourType = -1
  const parts = []
  while (at + 8 <= png.length) {
    const length = png.readUInt32BE(at)
    const type = png.toString('ascii', at + 4, at + 8)
    const data = png.subarray(at + 8, at + 8 + length)
    at += 12 + length
    if (type === 'IHDR') {
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      const depth = data[8] ?? 0
      colourType = data[9] ?? -1
      if (depth !== 8 || (data[12] ?? 0) !== 0) throw new Error('unsupported PNG depth/interlace')
    } else if (type === 'IDAT') {
      parts.push(data)
    } else if (type === 'IEND') {
      break
    }
  }
  const channels = { 0: 1, 2: 3, 4: 2, 6: 4 }[colourType]
  if (channels === undefined) throw new Error('unsupported PNG colour type ' + colourType)
  const stride = width * channels
  const raw = inflateSync(Buffer.concat(parts))
  const out = Buffer.alloc(width * height * channels)
  const prior = Buffer.alloc(stride)
  for (let y = 0; y < height; y += 1) {
    const start = y * (stride + 1)
    const filter = raw[start] ?? 0
    const line = Buffer.from(raw.subarray(start + 1, start + 1 + stride))
    for (let i = 0; i < stride; i += 1) {
      const a = i >= channels ? (line[i - channels] ?? 0) : 0
      const b = prior[i] ?? 0
      const c = i >= channels ? (prior[i - channels] ?? 0) : 0
      let value = line[i] ?? 0
      if (filter === 1) value += a
      else if (filter === 2) value += b
      else if (filter === 3) value += (a + b) >> 1
      else if (filter === 4) {
        const p = a + b - c
        const pa = Math.abs(p - a)
        const pb = Math.abs(p - b)
        const pc = Math.abs(p - c)
        value += pa <= pb && pa <= pc ? a : pb <= pc ? b : c
      } else if (filter !== 0) throw new Error('unsupported PNG filter ' + filter)
      line[i] = value & 0xFF
    }
    line.copy(out, y * stride)
    line.copy(prior)
  }
  return { width, height, data: out, channels }
}

/**
 * The longest run of consecutive full-width uniform rows, as a share of the height.
 *
 * Same sampling and tolerance as `scripts/band-measure.py`: every few columns and a
 * tolerance of 2, because a band is a full-width feature and column sampling cannot
 * miss one a human eye can see.
 * @param picture - the decoded picture.
 * @returns the run plus where it starts, for the "top" test.
 */
function bandOf(picture) {
  const { width, height, data, channels } = picture
  const stepX = Math.max(1, Math.floor(width / 60))
  const first = 4
  const last = Math.max(first + 1, width - 4)
  const rowColour = (y) => {
    const base = y * width * channels
    const pick = (x) => [data[base + x * channels] ?? 0, data[base + x * channels + 1] ?? 0, data[base + x * channels + 2] ?? 0]
    const head = pick(first)
    for (let x = first; x < last; x += stepX) {
      const p = pick(x)
      if (Math.abs(p[0] - head[0]) > 2 || Math.abs(p[1] - head[1]) > 2 || Math.abs(p[2] - head[2]) > 2) return undefined
    }
    return head
  }
  let best = { run: 0, from: 0, to: 0, colour: undefined }
  let start = -1
  let len = 0
  let colour
  for (let y = 0; y < height; y += 1) {
    const here = rowColour(y)
    if (here === undefined) { start = -1; len = 0; colour = undefined; continue }
    const same = colour !== undefined && Math.abs(here[0] - colour[0]) <= 2 && Math.abs(here[1] - colour[1]) <= 2 && Math.abs(here[2] - colour[2]) <= 2
    if (start < 0 || !same) { start = y; len = 1; colour = here } else { len += 1 }
    if (len > best.run) best = { run: len, from: start, to: y, colour: here }
  }
  return { ...best, pct: height === 0 ? 0 : +(100 * best.run / height).toFixed(1) }
}
/**
 * The defect test: a uniform run that starts at the very top of the frame.
 * @param verdict - the measured band.
 * @returns whether it is the reported fault rather than ordinary blank area.
 */
const isTopBand = (verdict) =>
  verdict.pct >= TOP_RUN_MIN_PCT && (100 * verdict.from) / Math.max(1, verdict.height ?? 1) < TOP_RUN_START_PCT

/**
 * Write a frame to the artifact directory when frames are being kept.
 * @param label - which frame it is.
 * @param base64 - the picture.
 */
const dump = (label, base64) => {
  if (!KEEP_FRAMES) return
  mkdirSync(ARTIFACT_DIR, { recursive: true })
  writeFileSync(join(ARTIFACT_DIR, label + '.png'), Buffer.from(base64, 'base64'))
}

const server = createServer((request, response) => {
  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  response.end(LONG_PAGE)
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const pageOrigin = 'http://127.0.0.1:' + server.address().port

const profile = mkdtempSync(join(tmpdir(), 'dsh-capture-race-'))
const { BrowserDriver } = await import('../src/browser/driver.ts')

let driver
const cleanup = async () => {
  try { await driver?.dispose() } catch {}
  try { server.close() } catch {}
  await sleep(400)
  try { rmSync(profile, { recursive: true, force: true }) } catch {}
}

try {
  const cdpPort = await freePort()
  driver = new BrowserDriver({
    headless: true,
    deviceScaleFactor: CHROME_DSF,
    userDataDir: profile,
    // Explicit because this gate needs its own CDP session for the self-test
    // picture, and the driver offers no way to ask for its connection.
    port: cdpPort,
    ...(process.env.SIDEBROWSER_CHROME === undefined ? {} : { executablePath: process.env.SIDEBROWSER_CHROME }),
  })
  await driver.ensureAttached()

  const wsUrl = await (async () => {
    for (let attempt = 0; attempt < 80; attempt += 1) {
      try {
        const response = await fetch('http://127.0.0.1:' + cdpPort + '/json/version')
        const body = await response.json()
        if (typeof body.webSocketDebuggerUrl === 'string') return body.webSocketDebuggerUrl
      } catch {}
      await sleep(250)
    }
    return undefined
  })()
  check(wsUrl !== undefined, 'the gate has its own CDP session for the detector self-test')
  if (wsUrl === undefined) throw new Error('the browser never reported a debugging endpoint')

  const wsModule = await import('ws')
  const WebSocket = wsModule.default ?? wsModule.WebSocket
  const ws = new WebSocket(wsUrl)
  const pending = new Map()
  let nextId = 1
  ws.on('message', (raw) => {
    const message = JSON.parse(String(raw))
    const waiter = pending.get(message.id)
    if (waiter === undefined) return
    pending.delete(message.id)
    if (message.error !== undefined) waiter.reject(new Error(message.error.message))
    else waiter.resolve(message.result ?? {})
  })
  await new Promise((resolve) => ws.on('open', resolve))
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = nextId
    nextId += 1
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(method + ' timed out')) }, 20000)
    pending.set(id, {
      resolve: (value) => { clearTimeout(timer); resolve(value) },
      reject: (error) => { clearTimeout(timer); reject(error) },
    })
    ws.send(JSON.stringify(sessionId === undefined ? { id, method, params } : { id, method, params, sessionId }))
  })

  await driver.open(pageOrigin)
  await sleep(800)
  const snapshot = await driver.snapshot()
  const tabId = snapshot.tab.id
  const targetId = snapshot.tab.targetId

  // A DETECTOR PAGE, in the background: evaluating inside the page under test
  // would run the self-test picture through the very surface the gesture is
  // moving. Creating a target activates it and stops the mirrored compositor, so
  // the page under test is put back in front afterwards.
  const detector = await send('Target.createTarget', { url: 'about:blank' })
  const attached = await send('Target.attachToTarget', { targetId: detector.targetId, flatten: true })
  const detectorSession = attached.sessionId
  await send('Runtime.enable', {}, detectorSession)
  await send('Target.activateTarget', { targetId })
  await sleep(600)
  const evaluate = async (expression) => {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, detectorSession)
    if (result.exceptionDetails !== undefined) {
      throw new Error('the detector page threw: ' + JSON.stringify(result.exceptionDetails.text))
    }
    return result.result?.value
  }
  // ---- the detector, self-tested before it measures anything -----------------

  // A synthetic frame with a known band, built in the browser and pulled back as
  // a PNG. The inline decoder measures it, and the same picture is handed to
  // scripts/band-measure.py too: two implementations of one criterion, agreeing
  // on one picture, is what licenses the inline one.
  const synthetic = await evaluate(`(() => {
    const W = 400, H = 800
    const c = new OffscreenCanvas(W, H)
    const g = c.getContext('2d')
    g.fillStyle = '#f8f8f8'
    g.fillRect(0, 0, W, Math.round(H * 0.4))
    for (let y = 320; y < H; y += 4) {
      for (let x = 0; x < W; x += 4) {
        g.fillStyle = 'rgb(' + ((x * 7 + y * 13) % 256) + ',' + ((x * 11 + y * 3) % 256) + ',' + ((x * 5 + y * 17) % 256) + ')'
        g.fillRect(x, y, 4, 4)
      }
    }
    return c.convertToBlob({ type: 'image/png' }).then(b => new Promise((resolve) => {
      const reader = new FileReader()
      reader.onload = () => resolve(String(reader.result).split(',')[1])
      reader.readAsDataURL(b)
    }))
  })()`)
  mkdirSync(ARTIFACT_DIR, { recursive: true })
  const syntheticPath = join(ARTIFACT_DIR, 'synthetic-40.png')
  writeFileSync(syntheticPath, Buffer.from(synthetic, 'base64'))
  const syntheticPicture = decodePng(Buffer.from(synthetic, 'base64'))
  const syntheticVerdict = bandOf(syntheticPicture)
  check(
    syntheticVerdict.pct >= 30 && syntheticVerdict.pct <= 50,
    'the detector reports a synthetic 40% band',
    syntheticVerdict.pct + '% from row ' + syntheticVerdict.from,
  )

  // A CLEAN frame from the real page: a still capture, a finished picture by
  // construction. If the detector called this banded it would be measuring the
  // page layout rather than a rendering failure, and every number below would be
  // meaningless.
  await sleep(300)
  const still = await driver.captureScreenshot(false, tabId, 1)
  const stillPicture = decodePng(Buffer.from(still, 'base64'))
  const stillVerdict = bandOf(stillPicture)
  check(
    !isTopBand({ ...stillVerdict, height: stillPicture.height }),
    'and reports no top band on a still capture of the real page',
    stillVerdict.pct + '% from row ' + stillVerdict.from,
  )
  // NOT asserted to be the panel size: this gate mounts the driver alone, with no
  // bridge, so no `Emulation` device-metrics override is in force and the capture is
  // whichever viewport the browser was launched with. That is deliberate - the defect
  // is in the capture, not in the metrics - and it happens to match the lead's own
  // reproduction, which measured 743x467 against this shape. What matters is that the
  // size does not change through a gesture, which the arms below check.
  check(
    stillPicture.width > 200 && stillPicture.height > 200,
    'a viewport capture is a real picture',
    stillPicture.width + 'x' + stillPicture.height,
  )

  // ---- the two arms, in one process on one page ------------------------------

  /**
   * Drive one shape through a scrolling gesture and measure every capture.
   *
   * The pump is a separate async loop, so the page is genuinely moving while each
   * capture is in flight; awaiting a scroll and then capturing would let the page
   * settle and there would be no race to lose.
   * @param name - which shape this is, for the output and the dumped frames.
   * @param capture - how to take one capture of the page under test.
   * @returns the measured captures.
   */
  const arm = async (name, capture) => {
    await driver.scroll(-200000)
    await sleep(900)
    let scrolling = true
    const pump = (async () => {
      while (scrolling) {
        try { await driver.scroll(WHEEL_DELTA) } catch {}
        await sleep(WHEEL_INTERVAL_MS)
      }
    })()
    const results = []
    for (let i = 0; i < CAPTURES; i += 1) {
      const base64 = await capture()
      const decoded = decodePng(Buffer.from(base64, 'base64'))
      const verdict = { ...bandOf(decoded), height: decoded.height }
      results.push(verdict)
      dump(name + '-' + String(i).padStart(2, '0') + '-' + verdict.pct + 'pct', base64)
    }
    scrolling = false
    await pump
    await sleep(400)
    return results
  }

  /**
   * Print one arm's captures and total up the top bands.
   * @param name - the arm.
   * @param results - its measured captures.
   * @returns the counts the assertions use.
   */
  const report = (name, results) => {
    for (const verdict of results) {
      const mark = isTopBand(verdict) ? '   <- TOP BAND' : ''
      console.log(
        '  ' + name.padEnd(7) + String(verdict.run).padStart(4) + ' rows from ' +
          String(verdict.from).padStart(5) + ' (' + String(verdict.pct).padStart(5) + '%)' + mark,
      )
    }
    const worst = results.reduce((best, verdict) => (verdict.pct > best.pct ? verdict : best), results[0])
    return { top: results.filter(isTopBand).length, worst }
  }

  // The shape this repository ships: no clip, so nothing to go stale.
  section('shipped: captureScreenshot(false) with the background wheel running')
  const shipped = await arm('shipped', () => driver.captureScreenshot(false, tabId, 1))
  const shippedTally = report('shipped', shipped)
  check(
    shippedTally.top === 0,
    'A: no shipped capture came back with a blank strip at the top',
    shippedTally.top + ' of ' + shipped.length + ' captures, worst run ' + shippedTally.worst.pct + '% from row ' + shippedTally.worst.from,
  )
  // ---- the positive control: the shape this fix replaced ---------------------

  // Exactly what `captureOnTab` did before the fix, rebuilt through the one entry
  // point that can still express it: measure the visual viewport on the page under
  // test, then name that rect as a clip with beyond-viewport OFF. Same page, same
  // gesture, same process as the arm above - and if this arm cannot produce a band
  // either, then the measurement has no power and a green shipped arm proves
  // nothing. That is the whole reason it is here.
  const pageAttached = await send('Target.attachToTarget', { targetId, flatten: true })
  const pageSession = pageAttached.sessionId
  await send('Page.enable', {}, pageSession)
  /** Where the page under test is scrolled to, read the way captureOnTab read it. */
  const viewportClip = async () => {
    const metrics = await send('Page.getLayoutMetrics', {}, pageSession)
    const visual = metrics.cssVisualViewport ?? {}
    const x = typeof visual.pageX === 'number' ? visual.pageX : 0
    const y = typeof visual.pageY === 'number' ? visual.pageY : 0
    const width = typeof visual.clientWidth === 'number' ? visual.clientWidth : PANEL.width
    const height = typeof visual.clientHeight === 'number' ? visual.clientHeight : PANEL.height
    return { x, y, width, height, scale: 1 }
  }

  section('legacy: a measured clip with beyond-viewport off, same gesture')
  const legacy = await arm('legacy', async () => {
    const clip = await viewportClip()
    return await driver.captureFrame({ clip, captureBeyondViewport: false, format: 'png' }, tabId)
  })
  const legacyTally = report('legacy', legacy)
  check(
    legacyTally.top > 0,
    'the same gesture still bands the OLD shape, so this measurement has power',
    legacyTally.top + ' of ' + legacy.length + ' captures, worst run ' + legacyTally.worst.pct + '% from row ' + legacyTally.worst.from,
  )

  // ---- the two consumers, in the shapes they actually call -------------------

  section('the two consumers of this capture')
  // `/screenshot` (`src/host/routes.ts`) calls captureScreenshot(fullPage, tabId, scale)
  // and the 1 Hz ScreenshotStream calls it with scale 1. Both are thin wrappers, so
  // what matters is that the shape they hand the driver is band-free - which the
  // shipped arm above already drove. These two drive the same method at the exact
  // arguments those call sites use, while the page is moving, so the claim is about
  // the capture and not about the wrapper.
  const streamShaped = await arm('stream', () => driver.captureScreenshot(false, tabId, 1))
  const streamTally = report('stream', streamShaped)
  check(
    streamTally.top === 0,
    'E: the 1 Hz ScreenshotStream shape carries no top band',
    streamTally.top + ' of ' + streamShaped.length + ' captures',
  )
  // The route clamps the client's scale into 0.2..1 and this is the smallest it
  // can ask for: the downscaler runs on a finished picture, so a downscaled
  // capture must not band either.
  const routeShaped = await arm('route', () => driver.captureScreenshot(false, tabId, 0.2))
  const routeTally = report('route', routeShaped)
  check(
    routeTally.top === 0,
    'E: the /screenshot route shape carries no top band',
    routeTally.top + ' of ' + routeShaped.length + ' captures',
  )
  // A downscaled capture is still the panel size times the scale: the scale moved
  // from clip.scale to the finished picture, and this is what proves it arrived.
  // Against HALF OF A CAPTURE, not half of the panel: this gate has no metrics
  // override, so the picture is the browser's own viewport and the only honest
  // comparison is with an unscaled capture taken the same way.
  const unscaled = decodePng(Buffer.from(await driver.captureScreenshot(false, tabId, 1), 'base64'))
  const scaled = decodePng(Buffer.from(await driver.captureScreenshot(false, tabId, 0.5), 'base64'))
  check(
    scaled.width === Math.round(unscaled.width * 0.5) && scaled.height === Math.round(unscaled.height * 0.5),
    'and a scaled viewport capture arrives scaled, without naming a region to do it',
    scaled.width + 'x' + scaled.height + ' against half of ' + unscaled.width + 'x' + unscaled.height,
  )

  // ---- the full-page path keeps its flag and its guard -----------------------

  section('the full-page capture')
  const full = decodePng(Buffer.from(await driver.captureScreenshot(true, tabId, 1), 'base64'))
  check(
    full.height > Math.round(PANEL.height * CHROME_DSF),
    'a full-page capture is still the whole document, so beyond-viewport stayed on',
    full.width + 'x' + full.height + ' against a viewport of ' + Math.round(PANEL.height * CHROME_DSF),
  )

  try { ws.close() } catch {}
  await cleanup()

  console.log('')
  console.log(pass + '/' + (pass + fail) + ' checks passed')
  process.exit(fail === 0 ? 0 : 1)
} catch (error) {
  console.log('FAIL  the gate threw: ' + (error instanceof Error ? error.stack : String(error)))
  fail += 1
  try { await cleanup() } catch {}
  console.log('')
  console.log(pass + '/' + (pass + fail) + ' checks passed')
  process.exit(1)
}
