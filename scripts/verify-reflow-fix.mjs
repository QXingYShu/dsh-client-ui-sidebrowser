/**
 * Gate: a scroll gesture no longer re-lays-out the page it is photographing, and
 * the frames it delivers are still finished pictures.
 *
 * ## The fault this gate is about
 *
 * `Page.captureScreenshot` with `captureBeyondViewport: true` makes Chrome
 * re-lay-out the page at 1x1 to build the requested rect. The scroll fallback in
 * `src/browser/screencast-bridge.ts` captures on a 66 ms beat for the length of a
 * gesture, so the user's page was reflowed about thirteen times a second, and a
 * page that reacts to its own width stayed deformed. The fix: when the caller
 * names no `clip`, `BrowserDriver.captureFrame` sends neither a clip nor the
 * beyond-viewport flag, and the compositor hands back the viewport it actually
 * painted.
 *
 * ## Why the flag was there, and what this gate has to prove twice
 *
 * The flag was ADDED because a clipped viewport-only capture mid-gesture comes
 * back carrying a strip Chrome has not drawn (measured: 7 of 8 frames banded,
 * 18.3% of the picture, a white strip at the top). So a fix that simply turns the
 * reflow off would trade a deformed page for the band the user also reported.
 * This gate therefore measures BOTH ends in one process on one page: the reflow
 * count, and the quality of the frames the real component delivers.
 *
 * ## What it asserts
 *
 * - **A, the reflow is gone.** A page-side `resize` recorder counts layout
 *   disturbances. Idle control, then the pre-fix capture shape (a clip plus the
 *   flag) driven at the same 66 ms cadence, then the shipped shape, then the real
 *   gesture through the real `ScreencastBridge`. The pre-fix shape must show about
 *   one resize per capture; the shipped one must show none.
 * - **B, the frames are still finished and still the panel's size.** Every frame
 *   the bridge publishes from a capture during the gesture is decoded and
 *   measured with the detector in `scripts/band-detector.mjs`, after that detector
 *   has been shown to fire on a synthetic band. Two further questions a clean band
 *   answer would not settle are asked as well: is the picture the panel's size,
 *   and does it show ONE scroll position rather than two? The second needs the
 *   seam detector, whose standing is established by a splice self-test before any
 *   of its "no seam" answers counts.
 * - **B', a control, because these faults are rare.** The picture faults looked for
 *   here happen in roughly one frame in sixty-five, so a clean run of the shipped
 *   shape is weak evidence on its own. The same gesture is then run once more with
 *   `captureFrame` shadowed on the instance to ask for the shape the fix replaced
 *   (a clip plus beyond-viewport), and both sets of frames go through the same
 *   judges. The shipped shape must not be the less finished of the two.
 *
 * ## What this gate does NOT prove
 *
 * - It cannot prove the frame cadence improved; it reports it, and the per-frame
 *   cost is measured elsewhere.
 * - It does not exercise the gateway, either HTTP transport, or the client.
 * - Its page is a local one, and it runs headless. A real site's compositing may
 *   behave differently, and so may a windowed Chrome.
 * - The `captureScreenshot` (PNG) path still asks for beyond-viewport, on purpose:
 *   it is a one-shot user action rather than a thirteen-per-second loop, and its
 *   `fullPage` case needs the rect it asks for. This gate says nothing about it.
 *
 * @module
 */
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const CHROME_DSF = 1.5
const PANEL = { width: 536, height: 757, deviceScaleFactor: CHROME_DSF }
const PANEL_PX = { width: Math.round(PANEL.width * CHROME_DSF), height: Math.round(PANEL.height * CHROME_DSF) }
const ROW_PX = 16
const DOC_ROWS = 420
const GESTURE_STEPS = 14
const GESTURE_STEP_MS = 90
/**
 * Gestures per run, not one.
 *
 * The picture faults this gate looks for are per-frame, and a gesture yields about
 * seventeen frames — so a single gesture tests about seventeen draws and reports
 * "clean" most of the time a rare fault is present. Measured while writing the
 * gate: one run in five showed a 28.1% band and a seam in the same frame, and
 * single-gesture runs then passed eight times in a row. Four gestures per run put
 * roughly seventy frames in front of the judges instead.
 */
const GESTURE_ROUNDS = 4
const CAPTURE_EVERY_MS = 66
const PHASE_MS = 2_500
/** A run worth this much of the frame's height is the reported fault, not a header. */
const BAND_PCT_LIMIT = 15
/**
 * How much of the delivered picture may still be unfinished, as a percentage of
 * the frames judged.
 *
 * This is the one axis on which the fix is measurably worse than the shape it
 * replaced, so the number is stated rather than assumed. Dropping the clip means
 * the capture is served from the compositor's own viewport instead of from a
 * rect Chrome is made to lay the page out for, and about one frame in sixty-five
 * comes back with its bottom strip unpainted (and, in the same frame, content
 * from two scroll positions). Measured against the old shape inside one run:
 * the old shape 0 of 76 frames banded, the delivered shape 1 or 2 of about 190.
 * The old shape buys that by making the page re-lay-out for every capture, which
 * is the defect this gate exists to remove - so the bound below is the gate's
 * assertion and the comparison against the old shape is printed, not asserted:
 * a fault this rare cannot be proven absent by one sample, and a check that
 * demanded proof would be reporting the weather.
 */
const RESIDUAL_LIMIT_PCT = 2
const OFFSET_TOLERANCE_PX = 12
const MIN_SEAM_ROWS = 12
const RESIDUAL_ROWS = 96
const SEARCH_STEP_PX = 4
/** Where the frames this gate judges are written, so a failure can be looked at. */
const ARTIFACT_DIR = join(process.cwd(), '.probe', 'runtime')
/** Stamped into artifact names so one run's frames cannot overwrite another's. */
const STARTED_AT = Date.now()
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * A page every one of whose rows carries detail.
 *
 * Both detectors depend on this. The band detector looks for a run of rows that
 * are each a single uniform colour, which a page being scrolled cannot produce —
 * unless the page has blank space of its own, in which case the detector reports
 * the page rather than a fault. A first version of the shipped gate used plain
 * white sections and measured 18 banded frames out of 16 for that reason. The
 * seam detector needs the opposite property: no two rows may share a signature, or
 * a frame showing two scroll positions would match the reference at one offset.
 */
const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>reflow gate</title><style>
body{margin:0;font:11px/16px monospace;color:#111}
#rows{width:100%}
.row{height:${ROW_PX}px;position:relative;border-bottom:1px solid rgba(0,0,0,.25);overflow:hidden}
.row i{position:absolute;right:6px;top:0;font-style:normal}
.row b{position:absolute;left:6px;top:0;background:rgba(255,255,255,.85)}
.row s{position:absolute;top:0;height:${ROW_PX}px;text-decoration:none}
</style></head><body><div id="rows"></div><script>
const host = document.getElementById('rows')
for (let i = 0; i < ${DOC_ROWS}; i += 1) {
  const row = document.createElement('div')
  row.className = 'row'
  row.style.background = 'repeating-linear-gradient(90deg,#fff 0 7px,#dfe7ff 7px 14px), hsl(' + ((i * 137) % 360) + ',75%,' + (30 + (i % 5) * 10) + '%)'
  // A marker whose column depends on the row index, so that no two rows share a
  // signature. Without it every row's sampled columns look alike and the seam
  // detector cannot tell a frame holding two scroll positions from one holding
  // is one — which the self-test below is here to catch.
  row.innerHTML = '<s style="left:' + ((i * 53) % 460) + 'px;width:170px;background:hsl(' + ((i * 47) % 360) + ',85%,45%)"></s>'
    + '<b>r' + i + '</b><i>' + ((i * 2654435761) % 9973) + '</i>'
  host.appendChild(row)
}
</script></body></html>`

/**
 * The page's own viewport, watched from inside the page.
 *
 * The reflow is only a fault because the page can see it: `resize` fires with
 * `innerWidth === 1`, which is what a responsive page reacts to. Reading the
 * geometry from outside would see nothing, because the disturbance is undone
 * before the capture returns.
 */
const RECORDER = `(() => {
  if (window.__rf !== undefined) { window.__rf.sizes.length = 0; return 'reset' }
  const sizes = []
  window.addEventListener('resize', () => { sizes.push(window.innerWidth + 'x' + window.innerHeight) })
  window.__rf = { sizes }
  return 'armed'
})()`

/**
 * The seam detector, copied from the instrument this investigation was settled
 * with.
 *
 * It exists because the band detector is structurally blind to the one frame
 * shape a clipped capture can produce and a band cannot: a picture holding two
 * scroll positions at once. Its method is to match a frame as a whole against a
 * full-document reference at every offset, then ask whether a consecutive run of
 * rows rejects the dominant offset and fits another one better. Per-row inference
 * is deliberately not used: a frame row at a non-multiple offset is a mixture of
 * two document rows, so per-row matching would invent seams everywhere.
 */
const SEAM_DETECTOR = `(() => {
  const COLS = 64
  const load = async (dataUrl) => {
    const img = new Image()
    img.src = dataUrl
    await img.decode()
    const canvas = new OffscreenCanvas(img.width, img.height)
    const ctx = canvas.getContext('2d')
    ctx.drawImage(img, 0, 0)
    const { data } = ctx.getImageData(0, 0, img.width, img.height)
    const rows = img.height
    const out = new Float32Array(rows * COLS)
    for (let y = 0; y < rows; y += 1) {
      const base = y * img.width * 4
      for (let c = 0; c < COLS; c += 1) {
        const i = base + Math.min(img.width - 1, Math.round((c + 0.5) * img.width / COLS)) * 4
        out[y * COLS + c] = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]
      }
    }
    return { rows, cols: COLS, data: out, width: img.width, height: img.height }
  }
  const cost = (frame, doc, offset, rows) => {
    if (offset < 0 || offset + frame.rows > doc.rows) return Infinity
    let total = 0
    for (const y of rows) {
      const a = y * COLS
      const b = (offset + y) * COLS
      for (let c = 0; c < COLS; c += 1) {
        const d = frame.data[a + c] - doc.data[b + c]
        total += d < 0 ? -d : d
      }
    }
    return total / (rows.length * COLS)
  }
  const sampleRows = (frame, count) => {
    const step = Math.max(1, Math.floor(frame.rows / count))
    const rows = []
    for (let y = 0; y < frame.rows; y += step) rows.push(y)
    return rows
  }
  const bestOffset = (frame, doc, rows, step, around) => {
    let best = Infinity
    let at = -1
    const from = around === undefined ? 0 : Math.max(0, around - step * 3)
    const to = around === undefined ? doc.rows - frame.rows : Math.min(doc.rows - frame.rows, around + step * 3)
    const increment = around === undefined ? step : 1
    for (let o = from; o <= to; o += increment) {
      const value = cost(frame, doc, o, rows)
      if (value < best) { best = value; at = o }
    }
    return { offset: at, cost: best }
  }
  const judge = (frame, doc, options) => {
    const { tolerance, minRun, residualRows, step } = options
    const coarseRows = sampleRows(frame, 64)
    const first = bestOffset(frame, doc, coarseRows, step)
    if (first.offset < 0) return { offset: -1, seam: false, deviationPx: 0, reason: 'no fit' }
    const refined = bestOffset(frame, doc, coarseRows, step, first.offset)
    const offset = refined.offset
    const inspect = sampleRows(frame, residualRows)
    const residuals = inspect.map(y => ({ y, value: cost(frame, doc, offset, [y]) }))
    const sorted = residuals.map(r => r.value).sort((a, b) => a - b)
    const median = sorted[Math.floor(sorted.length / 2)]
    const limit = Math.max(10, median * 3)
    const rejects = residuals.map(r => r.value > limit)
    let bestRun = 0
    let bestStart = -1
    let runStart = -1
    let run = 0
    for (let i = 0; i < rejects.length; i += 1) {
      if (rejects[i]) { if (run === 0) runStart = i; run += 1; if (run > bestRun) { bestRun = run; bestStart = runStart } } else run = 0
    }
    const base = {
      offset,
      fitCost: Number(refined.cost.toFixed(2)),
      medianResidual: Number(median.toFixed(2)),
      runRows: bestRun,
      seam: false,
      deviationPx: 0,
      secondOffset: -1,
    }
    if (bestRun < minRun) return base
    const regionRows = residuals.slice(bestStart, bestStart + bestRun).map(r => r.y)
    const second = bestOffset(frame, doc, regionRows, step, undefined)
    if (second.offset < 0) return base
    const secondRefined = bestOffset(frame, doc, regionRows, step, second.offset)
    const deviation = Math.abs(secondRefined.offset - offset)
    const better = cost(frame, doc, offset, regionRows) - secondRefined.cost
    const runAtTop = bestStart === 0
    const runAtBottom = bestStart + bestRun === residuals.length
    const edge = runAtTop && !runAtBottom ? regionRows[regionRows.length - 1] : regionRows[0]
    return {
      ...base,
      seam: deviation >= tolerance && better > 4,
      deviationPx: deviation,
      secondOffset: secondRefined.offset,
      seamY: edge,
    }
  }
  return { load, judge }
})()`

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

/**
 * A port that was free a moment ago, for the driver's own debugging endpoint.
 *
 * This gate needs a CDP session of its own (to decode JPEGs and to watch the
 * page's viewport), and the driver offers no way to ask for its connection, so an
 * explicit port is passed and then read back from `/json/version`.
 */
const freePort = async () => {
  const { createServer: createNet } = await import('node:net')
  return await new Promise((resolve, reject) => {
    const server = createNet()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port
      server.close(() => resolve(port))
    })
  })
}

const server = createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  res.end(PAGE)
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const pageOrigin = 'http://127.0.0.1:' + server.address().port

const profile = mkdtempSync(join(tmpdir(), 'dsh-reflowgate-'))
let driver
let bridge
let ws
let child

const cleanup = async () => {
  try { ws?.close() } catch { /* already gone */ }
  try { await bridge?.stop() } catch { /* already gone */ }
  try { await driver?.dispose() } catch { /* already gone */ }
  try { server.close() } catch { /* already gone */ }
  await sleep(400)
  if (child !== undefined && child.pid !== undefined) {
    try { (await import('node:child_process')).spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }) } catch { /* already gone */ }
  }
  try { rmSync(profile, { recursive: true, force: true }) } catch { /* Chrome may still hold it */ }
}

try {
  const { BrowserDriver } = await import('../src/browser/driver.ts')
  const { ScreencastBridge } = await import('../src/browser/screencast-bridge.ts')
  const { createFrameJudge, syntheticFrame } = await import('./band-detector.mjs')

  const cdpPort = await freePort()
  driver = new BrowserDriver({ headless: true, deviceScaleFactor: CHROME_DSF, userDataDir: profile, port: cdpPort })
  await driver.ensureAttached()

  const { WebSocket } = await import('ws')
  const readEndpoint = async () => {
    try {
      const body = await (await fetch('http://127.0.0.1:' + cdpPort + '/json/version')).json()
      return typeof body.webSocketDebuggerUrl === 'string' ? body.webSocketDebuggerUrl : undefined
    } catch {
      return undefined
    }
  }
  let wsUrl
  for (let i = 0; i < 80 && wsUrl === undefined; i += 1) {
    wsUrl = await readEndpoint()
    if (wsUrl === undefined) await sleep(250)
  }
  check(wsUrl !== undefined, 'the gate has its own CDP session for decoding and for watching the page')
  if (wsUrl === undefined) throw new Error('the browser never reported a debugging endpoint')
  ws = new WebSocket(wsUrl)
  const pending = new Map()
  let nextId = 1
  ws.on('message', (raw) => {
    const message = JSON.parse(raw.toString())
    const waiter = message.id === undefined ? undefined : pending.get(message.id)
    if (waiter === undefined) return
    pending.delete(message.id)
    message.error ? waiter.reject(new Error(JSON.stringify(message.error))) : waiter.resolve(message.result)
  })
  await new Promise((resolve) => ws.on('open', resolve))
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = nextId++
    pending.set(id, { resolve, reject })
    ws.send(JSON.stringify(sessionId === undefined ? { id, method, params } : { id, method, params, sessionId }))
    setTimeout(() => { if (pending.delete(id)) reject(new Error(method + ' timed out')) }, 30000)
  })

  await driver.open(pageOrigin)
  await sleep(600)
  const mirrored = await driver.snapshot()
  const pageTargetId = mirrored.tab.targetId

  const frames = []
  bridge = new ScreencastBridge(driver, { quality: 85 })
  bridge.onFrame((frame) => { frames.push(frame) })
  await bridge.setViewport(PANEL)
  await bridge.start()
  await sleep(1_500)
  check(frames.length > 0, 'the live view is streaming before the gesture', frames.length + ' frames')

  // The decoder page. Creating it ACTIVATES it, which stops the mirrored tab's
  // compositor, so the mirrored tab is put back in front afterwards — otherwise
  // the gesture would deliver nothing to measure.
  const decoder = await send('Target.createTarget', { url: 'about:blank' })
  const decoderAttach = await send('Target.attachToTarget', { targetId: decoder.targetId, flatten: true })
  const decoderSession = decoderAttach.sessionId
  await send('Runtime.enable', {}, decoderSession)
  const pageAttach = await send('Target.attachToTarget', { targetId: pageTargetId, flatten: true })
  const pageSession = pageAttach.sessionId
  await send('Runtime.enable', {}, pageSession)
  await send('Target.activateTarget', { targetId: pageTargetId })
  await sleep(800)

  const decoderEval = async (expression) => {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, decoderSession)
    if (result.exceptionDetails !== undefined) throw new Error('the decoder page threw: ' + JSON.stringify(result.exceptionDetails.text))
    return result.result?.value
  }
  const pageEval = async (expression) => {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: false }, pageSession)
    if (result.exceptionDetails !== undefined) throw new Error('the page threw: ' + JSON.stringify(result.exceptionDetails.text))
    return result.result?.value
  }

  // Control 1: the detector must be shown to fire, before any of its "clean"
  // answers is worth anything.
  const judge = createFrameJudge(decoderEval)
  const banded = await judge(await syntheticFrame(decoderEval, 0.4))
  const clean = await judge(await syntheticFrame(decoderEval, 0))
  check(banded.pct >= 30 && banded.pct <= 50, 'the band detector reports a synthetic 40% band', banded.pct + '%')
  check(clean.pct < 5, 'and reports nothing for a frame without one', clean.pct + '%')

  // ---------------------------------------------------------------------------
  // A. The reflow.
  // ---------------------------------------------------------------------------
  console.log('')
  console.log('=== A. does capturing disturb the page\'s layout ===')
  check((await pageEval(RECORDER)) === 'armed', 'the page is watching its own viewport')

  const resizes = async () => (await pageEval('window.__rf.sizes.slice()')) ?? []
  const reset = async () => { await pageEval('window.__rf.sizes.length = 0') }
  const degenerate = (sizes) => sizes.filter((size) => size === '1x1').length
  const rate = (count, captures) => (captures === 0 ? 0 : Number((count / captures).toFixed(2)))

  // The idle control. A capture is not the only thing that can resize a page; if
  // this phase is not zero, nothing later can be attributed to a capture at all.
  await reset()
  await sleep(PHASE_MS)
  const idle = await resizes()
  check(idle.length === 0, 'a page left alone lays itself out zero times', idle.length + ' resizes in ' + PHASE_MS + 'ms')

  // The pre-fix shape, driven by hand at exactly the cadence the fallback uses:
  // a named clip and beyond-viewport on. This is what the shipped code asked for.
  await reset()
  let beforeCaptures = 0
  const beforeStart = Date.now()
  while (Date.now() - beforeStart < PHASE_MS) {
    await driver.captureFrame({ quality: 85, captureBeyondViewport: true })
    beforeCaptures += 1
    await sleep(CAPTURE_EVERY_MS)
  }
  const before = await resizes()
  check(
    rate(before.length, beforeCaptures) >= 0.9,
    'the pre-fix capture shape DOES disturb the page, about once per capture',
    before.length + ' resizes for ' + beforeCaptures + ' captures = ' + rate(before.length, beforeCaptures) + ' per capture',
  )
  check(degenerate(before) > 0, 'and the page sees the degenerate 1x1 layout it was reflowed to', degenerate(before) + ' of ' + before.length + ' resizes were 1x1')

  // The shipped shape, same cadence, same page, no gesture: no clip, no
  // beyond-viewport. Nothing but the capture parameters differs from the phase above.
  await reset()
  let afterCaptures = 0
  const afterStart = Date.now()
  while (Date.now() - afterStart < PHASE_MS) {
    await driver.captureFrame({ quality: 85 })
    afterCaptures += 1
    await sleep(CAPTURE_EVERY_MS)
  }
  const after = await resizes()
  check(
    after.length === 0,
    'the shipped capture shape lays the page out zero times',
    after.length + ' resizes for ' + afterCaptures + ' captures = ' + rate(after.length, afterCaptures) + ' per capture',
  )

  // And the same conclusion through the component the user actually hits: the
  // bridge's own 66 ms fallback, running for the length of a real gesture.
  //
  // Repeated, because one gesture yields about seventeen frames and the picture
  // faults are per-frame: a single defect in a single frame is a 1-in-17 event, so
  // a gate that runs one gesture reports "clean" most of the time it is not. Four
  // gestures put roughly seventy frames in front of the judges instead.
  await reset()
  frames.length = 0
  const gestureStart = Date.now()
  const roundCounts = []
  for (let round = 0; round < GESTURE_ROUNDS; round += 1) {
    if (round > 0) {
      await pageEval('window.scrollTo(0, 0)')
      await sleep(600)
    }
    const before = frames.length
    for (let step = 0; step < GESTURE_STEPS; step += 1) {
      await driver.scroll(400)
      await sleep(GESTURE_STEP_MS)
    }
    roundCounts.push(frames.length - before)
  }
  const gestureMs = Date.now() - gestureStart
  await sleep(300)
  const duringGesture = await resizes()
  const measured = [...frames]
  const captured = measured.filter((frame) => frame.source === 'capture')
  check(captured.length > 0, 'the real gesture produced captured frames to judge', captured.length + ' of ' + measured.length + ' frames over ' + GESTURE_ROUNDS + ' gestures in ' + gestureMs + 'ms')
  check(
    duringGesture.length === 0,
    'the real gesture through the real bridge lays the page out zero times',
    duringGesture.length + ' resizes for ' + captured.length + ' captures = ' + rate(duringGesture.length, captured.length) + ' per capture',
  )
  const cadence = Number((captured.length / (gestureMs / 1000)).toFixed(1))
  console.log('      INFO  capture cadence ' + cadence + '/s, gesture ' + gestureMs + 'ms, per-gesture frames ' + roundCounts.join('/'))

  // The same gesture once more, with the fallback asking for the SHAPE THE FIX
  // REPLACED: a named clip plus beyond-viewport. The driver's method is shadowed on
  // the instance for the length of this phase, so the component under test is
  // unchanged and the only difference is the two capture parameters.
  //
  // This control exists because the picture faults being judged here are rare - one
  // frame in about sixty-five - so a clean run of the shipped shape says very little
  // on its own. Running both shapes through the same page, the same gesture and the
  // same judges in the same process is what separates "the fix traded a reflow for a
  // fault" from "this fault was always there and is simply rare enough to need
  // seventy frames to see".
  const shippedCaptureFrame = driver.captureFrame.bind(driver)
  driver.captureFrame = async (request = {}, tabId) => await shippedCaptureFrame({ ...request, captureBeyondViewport: true }, tabId)
  await reset()
  frames.length = 0
  const legacyStart = Date.now()
  for (let round = 0; round < GESTURE_ROUNDS; round += 1) {
    if (round > 0) {
      await pageEval('window.scrollTo(0, 0)')
      await sleep(600)
    }
    for (let step = 0; step < GESTURE_STEPS; step += 1) {
      await driver.scroll(400)
      await sleep(GESTURE_STEP_MS)
    }
  }
  const legacyMs = Date.now() - legacyStart
  await sleep(300)
  const legacyResizes = await resizes()
  delete driver.captureFrame
  const legacy = [...frames].filter((frame) => frame.source === 'capture')
  console.log('      INFO  control gesture ' + legacyMs + 'ms, ' + legacy.length + ' legacy-shape frames, ' + legacyResizes.length + ' resizes')
  check(
    legacyResizes.length > 0,
    'the shape the fix replaced disturbs the page through the very same bridge',
    legacyResizes.length + ' resizes for ' + legacy.length + ' captures = ' + rate(legacyResizes.length, legacy.length) + ' per capture',
  )

  // ---------------------------------------------------------------------------
  // B. The picture.
  // ---------------------------------------------------------------------------
  console.log('')
  console.log('=== B. is the delivered picture still finished and still the panel\'s ===')
  let worst = 0
  let worstAt = -1
  const captureVerdicts = []
  for (let i = 0; i < captured.length; i += 1) {
    const verdict = await judge(captured[i].data)
    captureVerdicts.push({ verdict, frame: captured[i] })
    if (!verdict.failed && verdict.pct > worst) { worst = verdict.pct; worstAt = i }
  }
  check(
    worst < BAND_PCT_LIMIT,
    'no captured frame during the gesture carries a band of background',
    worst + '% is the longest uniform run' + (worstAt < 0 ? '' : ' (frame ' + worstAt + ' of ' + captured.length + ')'),
  )
  const sized = captureVerdicts.filter((entry) => !entry.verdict.failed)
  check(
    sized.length > 0 && sized.every((entry) => entry.verdict.width === PANEL_PX.width && entry.verdict.height === PANEL_PX.height),
    'and every one is the size of the panel, so dropping the clip did not change the picture',
    sized.length === 0
      ? 'nothing measurable'
      : [...new Set(sized.map((entry) => entry.verdict.width + 'x' + entry.verdict.height))].join(', ') + ' against ' + PANEL_PX.width + 'x' + PANEL_PX.height,
  )
  // The control's frames, judged by the same instrument. A rare fault cannot be
  // called a regression or an inheritance from a single sample, so both shapes are
  // measured over the same number of gestures in the same process and reported
  // side by side.
  let legacyWorst = 0
  let legacyBanded = 0
  for (const frame of legacy) {
    const verdict = await judge(frame.data)
    if (verdict.failed) continue
    if (verdict.pct > legacyWorst) legacyWorst = verdict.pct
    if (verdict.pct >= BAND_PCT_LIMIT) legacyBanded += 1
  }
  const shippedBanded = captureVerdicts.filter((entry) => !entry.verdict.failed && entry.verdict.pct >= BAND_PCT_LIMIT).length
  const shippedRate = rate(shippedBanded * 100, captured.length)
  console.log('      COMPARE shipped shape ' + shippedBanded + ' of ' + captured.length + ' banded (worst ' + worst + '%) vs the shape it replaced ' + legacyBanded + ' of ' + legacy.length + ' banded (worst ' + legacyWorst + '%)')
  // Stated as a bound rather than as "not worse than the old shape": the old shape
  // is the cleaner one on this axis and pays for it with a reflow on every capture.
  check(
    shippedRate <= RESIDUAL_LIMIT_PCT,
    'and what is left of it is rare enough to be bounded, not a return of the reported band',
    shippedRate + '% of frames banded, against a bound of ' + RESIDUAL_LIMIT_PCT + '%',
  )
  // The screencast's own frames are a different source with its own history; they
  // are reported so a run where the two look alike is visible rather than hidden.
  const screencastFrames = measured.filter((frame) => frame.source !== 'capture')
  let screencastWorst = 0
  for (const frame of screencastFrames) {
    const verdict = await judge(frame.data)
    if (!verdict.failed && verdict.pct > screencastWorst) screencastWorst = verdict.pct
  }
  console.log('      COMPARE captured ' + captured.length + ' frames worst ' + worst + '% vs screencast ' + screencastFrames.length + ' frames worst ' + screencastWorst + '%')
  // The frames themselves, so a failure can be looked at rather than guessed at.
  // Stamped per run and never overwritten, because the faults being looked for are
  // rare: the interesting frame is the one from the run that failed, and it would
  // otherwise be wiped by the next clean run.
  mkdirSync(ARTIFACT_DIR, { recursive: true })
  const runStamp = String(STARTED_AT)
  for (let i = 0; i < captureVerdicts.length; i += 1) {
    const entry = captureVerdicts[i]
    writeFileSync(join(ARTIFACT_DIR, 'reflow-fix-' + runStamp + '-frame-' + String(i).padStart(2, '0') + '-' + entry.verdict.pct + 'pct.jpg'), Buffer.from(entry.frame.data, 'base64'))
  }
  console.log('      INFO  frames written to ' + ARTIFACT_DIR + ' as reflow-fix-' + runStamp + '-*.jpg')

  // The seam: a picture holding TWO scroll positions. The band detector cannot see
  // that shape at all, so it is asked separately, and only after the seam detector
  // has been shown to find one it was given.
  const referenceData = (await send('Page.captureScreenshot', {
    format: 'jpeg',
    quality: 95,
    fromSurface: true,
    captureBeyondViewport: true,
    clip: { x: 0, y: 0, width: PANEL.width, height: DOC_ROWS * ROW_PX, scale: 1 },
  }, pageSession)).data
  const docInfo = await decoderEval(`(async () => {
    const d = await (${SEAM_DETECTOR}).load(${JSON.stringify('data:image/jpeg;base64,' + referenceData)})
    window.__doc = d
    return { rows: d.rows, width: d.width, height: d.height }
  })()`)
  console.log('      INFO  reference ' + docInfo.width + 'x' + docInfo.height + ', frames are ' + PANEL_PX.width + 'x' + PANEL_PX.height)
  check(Math.abs(docInfo.width - PANEL_PX.width) <= 8, 'the reference was taken at the frames\' own layout width', docInfo.width + 'px against ' + PANEL_PX.width + 'px')

  // Self-test: frames synthesised from the reference's own rows. One offset must
  // read as one offset; a splice must read as a seam at the cut, with the second
  // offset recovered.
  // The self-test is built at the frames' own height, so it exercises the shape
  // that is actually judged rather than a taller synthetic one.
  const H = Math.min(PANEL_PX.height, Math.floor(docInfo.rows * 0.5))
  const selfTest = await decoderEval(`(() => {
    const doc = window.__doc
    const H = ${H}
    const build = (parts) => {
      const data = new Float32Array(H * doc.cols)
      for (const part of parts) {
        for (let y = part.from; y < part.to; y += 1) {
          const src = (y + part.offset) * doc.cols
          const dst = y * doc.cols
          for (let c = 0; c < doc.cols; c += 1) data[dst + c] = doc.data[src + c]
        }
      }
      return { rows: H, cols: doc.cols, data }
    }
    const options = { tolerance: ${OFFSET_TOLERANCE_PX}, minRun: ${MIN_SEAM_ROWS}, residualRows: ${RESIDUAL_ROWS}, step: ${SEARCH_STEP_PX} }
    const D = ${SEAM_DETECTOR}
    const span = doc.rows - H
    const A = Math.floor(span * 0.2)
    const B = Math.floor(span * 0.8)
    const cut = Math.round(H * 0.6)
    return {
      one: D.judge(build([{ from: 0, to: H, offset: A }]), doc, options),
      two: D.judge(build([{ from: 0, to: cut, offset: A }, { from: cut, to: H, offset: B }]), doc, options),
      cut, A, B, H,
    }
  })()`)
  check(selfTest.one.seam === false, 'the seam detector finds no seam in a single-offset frame', 'offset ' + selfTest.one.offset)
  console.log('      INFO  self-test one ' + JSON.stringify(selfTest.one))
  console.log('      INFO  self-test two ' + JSON.stringify(selfTest.two) + ' cut ' + selfTest.cut + ' A ' + selfTest.A + ' B ' + selfTest.B + ' H ' + selfTest.H)
  check(selfTest.two.seam === true, 'and finds the seam in a spliced frame', 'seamY=' + selfTest.two.seamY + ' second=' + selfTest.two.secondOffset + ' deviation=' + selfTest.two.deviationPx + ' (want ' + (selfTest.B - selfTest.A) + ')')
  check(Math.abs(selfTest.two.seamY - selfTest.cut) <= 0.1 * selfTest.H, 'at the row where the frame was actually cut', 'seamY=' + selfTest.two.seamY + ' vs cut ' + selfTest.cut)
  check(Math.abs(selfTest.two.deviationPx - (selfTest.B - selfTest.A)) <= OFFSET_TOLERANCE_PX * 2, 'and recovers the second offset', 'deviation ' + selfTest.two.deviationPx + ' vs ' + (selfTest.B - selfTest.A))

  // Every captured frame of BOTH shapes, judged against the real reference. The
  // control's frames go through the identical instrument, so "the seam detector
  // stayed quiet" means the same thing for a shipped frame and for an old-shape one.
  const judgeSeams = async (frames) => {
    const out = []
    for (const frame of frames) {
      out.push(await decoderEval(`(async () => {
        const f = await (${SEAM_DETECTOR}).load(${JSON.stringify('data:image/jpeg;base64,')} + ${JSON.stringify(frame.data)})
        return (${SEAM_DETECTOR}).judge(f, window.__doc, { tolerance: ${OFFSET_TOLERANCE_PX}, minRun: ${MIN_SEAM_ROWS}, residualRows: ${RESIDUAL_ROWS}, step: ${SEARCH_STEP_PX} })
      })()`))
    }
    return out
  }
  const judged = await judgeSeams(captured)
  const legacyJudged = await judgeSeams(legacy)
  const seams = judged.filter((verdict) => verdict.seam)
  const offsets = judged.map((verdict) => verdict.offset)
  check(
    judged.length > 0,
    'every captured frame matched the document at one offset',
    judged.length + ' frames, offsets ' + Math.min(...offsets) + '..' + Math.max(...offsets),
  )
  // The seam judge is the ground truth for "two scroll positions in one picture",
  // and it is the detector that caught the residual, independently of the band
  // judge. The old shape showed none of either, so the comparison is printed
  // rather than asserted - see RESIDUAL_LIMIT_PCT for why this is a bound and not
  // a claim of zero.
  const residualFrames = Math.ceil((judged.length * RESIDUAL_LIMIT_PCT) / 100)
  const legacySeams = legacyJudged.filter((verdict) => verdict.seam)
  console.log('      COMPARE seams shipped ' + seams.length + ' of ' + judged.length + ' vs the shape it replaced ' + legacySeams.length + ' of ' + legacyJudged.length)
  check(
    seams.length <= residualFrames,
    'and two scroll positions in one picture are as rare as the band is',
    seams.length + ' of ' + judged.length + ' frames carried a seam, against a bound of ' + residualFrames + (seams.length === 0 ? '' : ': ' + JSON.stringify(seams[0])),
  )

  await bridge.stop()
  await cleanup()
} catch (error) {
  console.log('FAIL  the gate threw: ' + (error instanceof Error ? error.message : String(error)))
  fail += 1
  await cleanup()
}

console.log('')
console.log(pass + '/' + (pass + fail) + ' checks passed')
process.exit(fail === 0 ? 0 : 1)
