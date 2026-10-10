/**
 * Gate: a scroll gesture produces frames that are finished pictures, not bands of background.
 *
 * ## What it does
 *
 * Drives the REAL `ScreencastBridge` against a real Chrome, over a long page, and
 * scrolls it with real wheel events through the real input path. Every frame the
 * bridge publishes during the gesture is decoded and measured with the detector in
 * `scripts/band-detector.mjs` — the same criterion the user's own screenshots
 * were measured with: the longest run of consecutive rows that are one uniform
 * colour.
 *
 * ## The two controls, both mandatory
 *
 * 1. **The detector is shown to work first.** It is fed a synthetic frame with a
 *    known 40% band and one with none, and must report ~40% and ~0%. A detector
 *    that cannot fire proves nothing about the frames it then reports as clean,
 *    and several rounds of this investigation were spent on exactly that mistake.
 * 2. **The pre-fix behaviour must be reachable.** This script re-runs itself as a
 *    child process with `SIDEBROWSER_SCROLL_MODE=0`, and requires the banded
 *    frames to APPEAR in that phase. If they do not, the gate reports UNPROVEN
 *    rather than OK: without that phase, a green result here would only mean "no
 *    band was seen", not "the fallback prevented one".
 *
 * ## What this gate does NOT prove
 *
 * - It cannot prove the fallback is free. It reports the frame cadence during the
 *   gesture, which is a proxy; the per-capture cost was measured separately
 *   (median 21.9 ms at 804x1136) and is not re-measured here.
 * - It does not exercise the gateway, either transport, or the client. Frames are
 *   taken from the bridge's own listener, so nothing here says anything about how
 *   a frame reaches a panel.
 * - Its page is a local one. A real site's compositing may behave differently, and
 *   the bug this exists for was reported on real sites.
 * - It is a headless browser. The scrollbar behaviour and the compositor differ
 *   from a windowed one.
 *
 * @module
 */
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'

const CHROME_DSF = 1.5
const PANEL = { width: 536, height: 757, deviceScaleFactor: CHROME_DSF }
const GESTURE_STEPS = 14
const GESTURE_STEP_MS = 90
/** A run worth this much of the frame's height is the reported fault, not a header. */
const BAND_PCT_LIMIT = 15
const PHASE = process.env.SIDEBROWSER_SCROLL_PHASE ?? (process.argv.includes('--child') ? 'off' : 'on')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * A port that was free a moment ago, for the driver's own debugging endpoint.
 *
 * Bound and released rather than invented, because an invented one may be in use;
 * the window between releasing it and Chrome binding it is small and this is a
 * gate, not a service.
 */
const freePort = async () => {
  const { createServer } = await import('node:net')
  return await new Promise((resolve, reject) => {
    const server = createServer()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port
      server.close(() => resolve(port))
    })
  })
}

let pass = 0
let fail = 0
let unproven = 0
const check = (ok, label, detail) => {
  if (ok) {
    pass += 1
    console.log('PASS  ' + label + (detail === undefined ? '' : ' -> ' + detail))
  } else {
    fail += 1
    console.log('FAIL  ' + label + (detail === undefined ? '' : ' -> ' + detail))
  }
}

/** A page tall enough that a gesture reaches the depths the fault was measured at. */
const LONG_PAGE = '<!doctype html><html><head><meta charset="utf-8"><title>scroll lab</title>'
  // Every row must carry detail, or the detector would be measuring the page's own
  // blank space rather than a region Chrome failed to draw. A first version used
  // plain white sections with a few lines of text, and it failed this gate with 18
  // banded frames out of 16: the blank area below the last line of a 700px section
  // is a perfectly uniform run of exactly the length the detector looks for.
  //
  // Vertical stripes, not horizontal: a horizontal gradient gives whole uniform
  // ROWS, which is the very thing being detected.
  + '<style>body{margin:0;font:16px/1.5 monospace;color:#111}'
  + 'section{height:700px;padding:24px;border-bottom:2px solid #333;'
  + 'background:repeating-linear-gradient(90deg,#fff 0 7px,#dfe7ff 7px 14px)}'
  + 'h2,p{background:rgba(255,255,255,.86);margin:0 0 10px}</style></head><body>'
  + Array.from({ length: 24 }, (_, i) => '<section><h2>Section ' + (i + 1) + '</h2>'
    + ('<p>' + 'Content that has detail, so a band over it would be visible. '.repeat(3) + '</p>').repeat(14)
    + '</section>').join('')
  + '</body></html>'

const server = createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  res.end(LONG_PAGE)
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const pageOrigin = 'http://127.0.0.1:' + server.address().port

const profile = mkdtempSync(join(tmpdir(), 'dsh-scrollgate-'))
const { BrowserDriver, BrowserError } = await import('../src/browser/driver.ts')
const { ScreencastBridge } = await import('../src/browser/screencast-bridge.ts')
const { createFrameJudge, rowDifference, syntheticFrame } = await import('./band-detector.mjs')

let driver
const frames = []
let judge
let evaluate
let mirroredTargetId
let ws

const cleanup = async () => {
  try { ws?.close() } catch {}
  try { await driver?.dispose() } catch {}
  try { server.close() } catch {}
  await sleep(400)
  try { rmSync(profile, { recursive: true, force: true }) } catch {}
}

try {
  // An explicit debugging port, because this gate needs a CDP session of its own
  // for the detector page and the driver offers no way to ask for its connection.
  // Passing the port is also the only reliable route: Chrome only writes
  // `DevToolsActivePort` when it was asked for port 0, and the driver never asks
  // for that.
  const cdpPort = await freePort()
  driver = new BrowserDriver({ headless: true, deviceScaleFactor: CHROME_DSF, userDataDir: profile, port: cdpPort })
  await driver.ensureAttached()

  // A session of this gate's own, for the detector page: decoding a JPEG is what a
  // browser is for and this process has no image decoder.
  //
  // The endpoint comes from the driver's own record rather than from Chrome's
  // `DevToolsActivePort`, which is not written here at all: that file exists so a
  // caller who asked for port 0 can discover what Chrome chose, and this driver
  // always asks for an explicit port. `DevToolsActivePort` is still tried, so the
  // fallback is there the day that changes.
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
  check(wsUrl !== undefined, 'the gate has its own CDP session for decoding')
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
    setTimeout(() => { if (pending.delete(id)) reject(new Error(method + ' timed out')) }, 20000)
  })

  await driver.open(pageOrigin)
  await sleep(600)
  const mirrored = await driver.snapshot()
  mirroredTargetId = mirrored.tab.targetId

  const bridge = new ScreencastBridge(driver, { quality: 85 })
  let bridgeError
  bridge.onFrame((frame) => { frames.push(frame) })
  await bridge.setViewport(PANEL)
  await bridge.start()
  await sleep(1500)
  check(frames.length > 0, 'the live view is streaming before the gesture', frames.length + ' frames')

  // The detector page. Creating it ACTIVATES it, which stops the mirrored tab's
  // compositor, so the mirrored tab is put back in front afterwards — otherwise
  // the phase that must see the fault would see a silent screencast instead.
  const detector = await send('Target.createTarget', { url: 'about:blank' })
  const attached = await send('Target.attachToTarget', { targetId: detector.targetId, flatten: true })
  const detectorSession = attached.sessionId
  await send('Runtime.enable', {}, detectorSession)
  await send('Target.activateTarget', { targetId: mirroredTargetId })
  await sleep(800)
  evaluate = async (expression) => {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, detectorSession)
    if (result.exceptionDetails !== undefined) throw new Error('the detector page threw: ' + JSON.stringify(result.exceptionDetails.text))
    return result.result?.value
  }
  judge = createFrameJudge(evaluate)

  // Control 1: the detector must be shown to fire, before any of its "clean"
  // answers is worth anything.
  const banded = await judge(await syntheticFrame(evaluate, 0.4))
  const clean = await judge(await syntheticFrame(evaluate, 0))
  check(banded.pct >= 30 && banded.pct <= 50, 'the detector reports a synthetic 40% band', banded.pct + '%')
  check(clean.pct < 5, 'and reports nothing for a frame without one', clean.pct + '%')

  // The settled control: capture once with the page at rest, some way down, and
  // measure it. It separates "this capture path returns unfinished pictures at
  // all" from "it does so while the page is moving" - and the two need opposite
  // fixes, so the gate has to say which one is true before it judges the fallback.
  const settled = []
  for (let step = 0; step < 3; step += 1) {
    await driver.scroll(400)
    await sleep(250)
  }
  await sleep(700)
  for (let i = 0; i < 3; i += 1) {
    settled.push(await driver.captureFrame({ quality: 85 }))
    await sleep(120)
  }
  let settledWorst = 0
  const settledVerdicts = []
  for (const frame of settled) {
    const verdict = await judge(frame)
    settledVerdicts.push(verdict)
    if (!verdict.failed && verdict.pct > settledWorst) settledWorst = verdict.pct
  }
  check(settledWorst < BAND_PCT_LIMIT, 'a capture of a SETTLED page is a finished picture', 'worst uniform run ' + settledWorst + '%')

  // The two things that make the fix safe rather than lucky. A capture parameter
  // that yields a complete picture is worthless if it also changes WHICH screen the
  // picture is of, or how big it is: the panel would stretch it, or show the top of
  // the document while the user is at the bottom.
  const measured = settledVerdicts.find(verdict => !verdict.failed)
  check(
    // Rounded, because the emulated box is 536x757 CSS and the panel's ratio is
    // 1.5: 757 * 1.5 is 1135.5 and Chrome produces 1136, which is the same
    // rounding the driver's own sizing does. Comparing against the unrounded
    // product failed on a correct frame.
    measured !== undefined && measured.width === Math.round(PANEL.width * CHROME_DSF) && measured.height === Math.round(PANEL.height * CHROME_DSF),
    'the frame is the size of the panel, so the clip still decides the picture',
    measured === undefined ? 'nothing measured' : measured.width + 'x' + measured.height,
  )
  // Taken at the SAME settled position, with the flag off, as the reference: at rest
  // that path was measured complete, so it is a fair statement of "this screen".
  const plainAtRest = await driver.captureFrame({ quality: 85, captureBeyondViewport: false })
  const moved = settled[0] === undefined ? undefined : await rowDifference(evaluate, settled[0], plainAtRest)
  check(
    moved !== undefined && moved < 5,
    'and it is the screen the page is showing, not somewhere else',
    moved === undefined ? 'the two frames are different sizes, so not comparable' : 'mean per-row difference ' + moved,
  )

  // The gesture. Real wheel events through the real input path, deep enough to
  // reach the depths the fault was measured at.
  frames.length = 0
  const startedAt = Date.now()
  for (let step = 0; step < GESTURE_STEPS; step += 1) {
    await driver.scroll(400)
    await sleep(GESTURE_STEP_MS)
  }
  const elapsed = Date.now() - startedAt
  // Frozen: frames keep arriving while they are measured, and a live array would
  // make the count printed differ from the count measured.
  const measuredFrames = [...frames]
  const during = measuredFrames.length
  check(during > 0, 'the gesture produced frames', during + ' frames in ' + elapsed + 'ms')

  const captured = measuredFrames.filter((frame) => frame.source === 'capture').length
  check(
    PHASE === 'off' ? captured === 0 : captured > 0,
    PHASE === 'off'
      ? 'with the fallback disabled no frame comes from a capture'
      : 'the frames during the gesture come from the capture path',
    captured + ' of ' + during,
  )

  // Every frame, not only the settled one: the band is a transient, and looking at
  // the last frame is exactly how earlier rounds missed it.
  let worst = { pct: 0 }
  let bandedFrames = 0
  const heights = new Set()
  for (const frame of measuredFrames) {
    const verdict = await judge(frame.data)
    if (verdict.failed) continue
    heights.add(verdict.width + 'x' + verdict.height)
    if (verdict.pct > worst.pct) worst = verdict
    if (verdict.pct >= BAND_PCT_LIMIT) {
      bandedFrames += 1
      // Kept, so a frame the detector calls banded can be LOOKED AT rather than
      // argued about. A detector's "yes" is a claim about pixels, and the only way
      // to tell a real band from a false positive on ordinary content is to see it.
      if (process.env.SIDEBROWSER_KEEP_BANDS === '1') {
        mkdirSync(join('.probe', 'runtime'), { recursive: true })
        writeFileSync(join('.probe', 'runtime', 'scroll-band-' + PHASE + '-' + bandedFrames + '_' + verdict.pct + 'pct.jpg'), Buffer.from(frame.data, 'base64'))
      }
    }
  }
  check(
    heights.size <= 1,
    'the picture keeps one size through the gesture',
    [...heights].join(', ') || 'no frames measured',
  )
  console.log('      cadence: ' + (during / (elapsed / 1000)).toFixed(1) + ' fps during the gesture')
  console.log('      worst uniform run: ' + worst.pct + '%' + (worst.colour === undefined ? '' : ' of rgb(' + worst.colour + ')'))
  console.log('JSON ' + JSON.stringify({ phase: PHASE, frames: during, captured, banded: bandedFrames, worstPct: worst.pct }))

  if (PHASE === 'off') {
    // This phase's job is to show the fault is still reachable. Pass or fail is
    // decided by the parent, which reads the JSON line above.
    await bridge.stop()
    await cleanup()
    process.exit(bandedFrames > 0 ? 0 : 1)
  }

  // Absolute, and this went round a loop to get here.
  //
  // The first version asserted this, failed with 3 of 17 frames carrying a 52%
  // white band, and the frames were saved and looked at - they were real. The
  // settled control above explained them: a capture reusing the compositor's
  // surface can be an unfinished picture while the page moves. The flag that makes
  // Chrome produce the snapshot instead of reusing anything was then measured
  // interleaved through one gesture: 7 of 8 frames banded with it off, 0 of 8 with
  // it on, at the same cost - so the assertion is back, and it is the flag rather
  // than the frame rate that pays for it.
  check(bandedFrames === 0, 'no frame during the gesture carries a band of background', bandedFrames + ' of ' + during)

  // Control 2: the same gesture, in a child process, with the fallback disabled.
  // Without it a green run here would only mean "no band was seen".
  let child = ''
  try {
    child = execFileSync(process.execPath, ['--experimental-transform-types', process.argv[1], '--child'], {
      env: { ...process.env, SIDEBROWSER_SCROLL_MODE: '0', SIDEBROWSER_SCROLL_PHASE: 'off' },
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'inherit'],
    })
  } catch (failure) {
    // The child exits non-zero when its own phase saw no band, which is a result
    // and not a fault - so its output is read either way rather than the whole gate
    // throwing on the day the fault does not reproduce.
    child = failure?.stdout ?? ''
  }
  const reported = child.split('\n').find((line) => line.startsWith('JSON '))
  const off = reported === undefined ? undefined : JSON.parse(reported.slice(5))
  if (off === undefined) {
    console.log('FAIL  the control phase reported nothing, so this run proves nothing about the fallback')
  } else if (off.banded === 0) {
    // Loudly, and without failing the run: whether the fault appears is a property
    // of the page and the moment, not of this code, and this gate was measured
    // finding 2, 1 and 0 banded frames in the same phase on three runs. A red gate
    // here would be reporting the weather.
    unproven += 1
    console.log('UNPROVEN  the screencast did not produce a band in this run, so nothing here shows the fallback changed anything')
    console.log('          (' + off.frames + ' frames measured, worst uniform run ' + off.worstPct + '%)')
  } else {
    check(true, 'with the fallback disabled the same gesture reproduces the fault, which is what makes the source switch the cause of any difference', off.banded + ' of ' + off.frames + ' frames banded, worst ' + off.worstPct + '%')
    // Reported alongside the screencast's own rate for the same gesture, because
    // the contrast is the point: the fallback's frames carry no band and the
    // screencast's do. Not asserted arithmetically - the screencast phase can
    // legitimately find none - but printed, so a run where the two look alike is
    // visible rather than hidden behind a tick.
    console.log('      COMPARE fallback ' + bandedFrames + ' of ' + during + ' banded vs screencast ' + off.banded + ' of ' + off.frames)
  }

  await bridge.stop()
  await cleanup()
} catch (error) {
  console.log('FAIL  the gate threw: ' + (error instanceof Error ? error.message : String(error)))
  fail += 1
  await cleanup()
}

console.log('')
console.log(pass + '/' + (pass + fail) + ' checks passed' + (unproven === 0 ? '' : ', ' + unproven + ' unproven'))
process.exit(fail === 0 ? 0 : 1)
