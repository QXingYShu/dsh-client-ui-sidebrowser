/**
 * Gate: a gesture must end with a picture of a page that has finished painting.
 *
 * The fault (the user's third defect in the same report): a wheel gesture leaves the
 * panel permanently showing a half-painted frame — a band of the page's own background
 * across the top whose height equals the wheel's delta. Measured by the lead, not
 * re-investigated here: the band is Chrome's surface not yet having rasterised the newly
 * exposed region, it appears only inside ~60 ms of a wheel, and — the part that makes it
 * permanent — a still page makes the screencast push nothing at all, so whatever frame was
 * published last during the gesture stays on the panel forever.
 *
 * This gate measures the two things the fix changes, through the REAL `ScreencastBridge`
 * on a real Chrome driven by real wheels:
 *
 *   A. no capture is even *requested* inside a wheel's paint window (60 ms), because a
 *      request then can only produce a picture of a page mid-paint;
 *   B. one frame is published after the wheels stop, and it is a picture of the page as it
 *      now stands — i.e. the frame the user is left looking at is a finished one.
 *
 * The pre-fix behaviour runs in a child process of this same file via
 * `SIDEBROWSER_SCROLL_MODE=0` (the shipped off switch). Without that arm, "the last frame
 * was clean" and "this gate cannot see a dirty one" would be indistinguishable.
 *
 * Run: node --experimental-transform-types scripts/verify-scroll-settle.mjs
 *
 * HONEST LIMIT, measured while writing this gate: on a local page the CAPTURE path does
 * not band at all — 0 of ~13 frames per round across many rounds, on a cheap page and on a
 * deliberately expensive one (blurred, blended, backdrop-filtered layers), headless and
 * headed, CPU throttled x1/x4/x8/x10, under single wheels and under 20-wheel storms. The
 * band reproduces on the SCREENCAST path in this same mount (the shipped
 * `scripts/verify-live-scroll.mjs` sees it: 1 of 23 frames, 36.5%), which is what the
 * control arm exercises. So band frequency is not a stick to measure the capture fix with:
 * what the fix governs is *when a picture is asked for and what is published last*, and
 * those are measured directly. The control arm still hunts for a real banded frame over
 * every frame of every round and reports UNPROVEN rather than PASS if this run produces
 * none — a red gate there would be reporting the weather.
 */
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'

const CHROME_DSF = 1.5
const PANEL = { width: 536, height: 757, deviceScaleFactor: CHROME_DSF }
const PANEL_PX = { width: Math.round(PANEL.width * CHROME_DSF), height: Math.round(PANEL.height * CHROME_DSF) }

/** A wheel moving the page this far exposes this much that Chrome has not painted yet. */
const GESTURE_STEP_PX = 400
const GESTURE_STEPS = 14
const GESTURE_STEP_MS = 90
/** Rounds of the whole gesture; the card asks for at least 8. */
const GESTURE_ROUNDS = 8
/** How long after the last wheel to wait before calling the gesture over. */
const AFTER_WHEELS_MS = 800
/** Within this of a wheel, a capture can only be a picture of a page mid-paint. */
const PAINT_WINDOW_MS = 60
/**
 * Inside this much of a wheel, a request is the driver's own latency rather than something
 * the bridge allowed: the driver stamps a wheel when its dispatch returns, so a beat that
 * fires during that round trip is asked for before the bridge can know (measured 0-1 ms).
 */
const PAINT_RACE_MARGIN_MS = 5
/** A uniform run worth this much of the frame is the reported fault, not a header. */
const BAND_PCT_LIMIT = 15
/**
 * Per cent of the frames published mid-gesture that may carry a band.
 *
 * Measured after the fix over four runs of ~95 frames: 0, 1, 2 and 3 banded = 0-3.2%. It is a
 * quality guard, not the discriminating check: disabling the paint-window guard on this page
 * made the loop ask inside the window 63 times without producing a single banded frame, so a
 * band cannot be reliably produced here at all. What IS reproducible is the difference this
 * fix makes to the frame left on the panel — see the closing-frame checks below.
 */
const BANDED_FRAME_LIMIT_PCT = 5
/** Mean per-row difference under which two frames are the same picture. */
const SAME_PICTURE_LIMIT = 5
const ARTIFACT_DIR = join(process.cwd(), '.probe', 'runtime')
const PHASE = process.env.SIDEBROWSER_SCROLL_PHASE ?? (process.argv.includes('--child') ? 'off' : 'on')
const IS_CHILD = process.argv.includes('--child')
const KEEP_FRAMES = process.env.SIDEBROWSER_KEEP_BANDS === '1'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const freePort = async () => {
  const { createServer: createNetServer } = await import('node:net')
  return await new Promise((resolve, reject) => {
    const server = createNetServer()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port
      server.close(() => resolve(port))
    })
  })
}

/**
 * The page. Every row carries detail, because the band detector looks for a uniform run: a
 * page with blank areas would have the detector measuring the page's own whitespace rather
 * than a region Chrome failed to draw — the shipped gate records that exact mistake
 * (18 banded frames out of 16 on a plain-white page). Vertical stripes, not a horizontal
 * gradient, because a horizontal gradient makes whole rows uniform, which is the very
 * thing being detected.
 */
const PARAGRAPH = '<p>Content that has detail, so a band over it would be visible. x3</p>'
const LONG_PAGE =
  '<!doctype html><html><head><meta charset="utf-8"><style>' +
  'body{margin:0;font:16px/1.5 monospace;color:#111}' +
  'section{height:700px;padding:24px;border-bottom:2px solid #333;' +
  'background:repeating-linear-gradient(90deg,#fff 0 7px,#dfe7ff 7px 14px)}' +
  'h2,p{background:rgba(255,255,255,.86);margin:0 0 10px}' +
  '</style></head><body>' +
  Array.from({ length: 40 }, (_, index) =>
    '<section><h2>Section ' + (index + 1) + '</h2>' + PARAGRAPH.repeat(14) + '</section>',
  ).join('') +
  '</body></html>'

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
const unprovenCheck = (label, detail) => {
  unproven += 1
  console.log('UNPROVEN  ' + label + (detail === undefined ? '' : ' -> ' + detail))
}
const section = (title) => {
  console.log('')
  console.log('== ' + title + ' ==')
}

const server = createServer((request, response) => {
  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  response.end(LONG_PAGE)
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const pageOrigin = 'http://127.0.0.1:' + server.address().port

const profile = mkdtempSync(join(tmpdir(), 'dsh-settlegate-'))
const { BrowserDriver } = await import('../src/browser/driver.ts')
const { ScreencastBridge } = await import('../src/browser/screencast-bridge.ts')
const { createFrameJudge, rowDifference, syntheticFrame } = await import('./band-detector.mjs')

let driver
let bridge
let ws

const cleanup = async () => {
  try { await bridge?.stop() } catch {}
  try { await driver?.dispose() } catch {}
  try { ws?.close() } catch {}
  try { server.close() } catch {}
  await sleep(400)
  try { rmSync(profile, { recursive: true, force: true }) } catch {}
}

try {
  section('mount: a real browser, the real bridge, real wheels (' + PHASE + ')')

  const cdpPort = await freePort()
  driver = new BrowserDriver({
    headless: true,
    deviceScaleFactor: CHROME_DSF,
    userDataDir: profile,
    // Explicit, because this gate needs a CDP session of its own for the detector page and
    // the driver offers no way to ask for its connection. Bound-and-released rather than
    // invented: an invented port may already be in use.
    port: cdpPort,
  })
  await driver.ensureAttached()

  const { WebSocket } = await import('ws')
  let wsUrl
  for (let attempt = 0; attempt < 80 && wsUrl === undefined; attempt += 1) {
    try {
      const answer = await fetch('http://127.0.0.1:' + cdpPort + '/json/version')
      const body = await answer.json()
      if (typeof body.webSocketDebuggerUrl === 'string') wsUrl = body.webSocketDebuggerUrl
    } catch {}
    if (wsUrl === undefined) await sleep(250)
  }
  check(wsUrl !== undefined, 'the gate has its own CDP session for decoding')
  if (wsUrl === undefined) throw new Error('the browser never reported a debugging endpoint')

  ws = new WebSocket(wsUrl)
  const pending = new Map()
  let nextId = 1
  ws.on('message', (raw) => {
    const message = JSON.parse(raw.toString())
    if (message.id === undefined) return
    const waiter = pending.get(message.id)
    if (waiter === undefined) return
    pending.delete(message.id)
    if (message.error === undefined) waiter.resolve(message.result)
    else waiter.reject(new Error(JSON.stringify(message.error)))
  })
  await new Promise((resolve) => ws.on('open', resolve))
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = nextId++
    pending.set(id, { resolve, reject })
    ws.send(JSON.stringify(sessionId === undefined ? { id, method, params } : { id, method, params, sessionId }))
    setTimeout(() => {
      if (pending.delete(id)) reject(new Error(method + ' timed out'))
    }, 20000)
  })

  await driver.open(pageOrigin)
  await sleep(600)
  const mirrored = await driver.snapshot()
  const mirroredTargetId = mirrored.tab.targetId

  bridge = new ScreencastBridge(driver, { quality: 85 })
  const frames = []
  bridge.onFrame((frame) => {
    frames.push({ at: Date.now(), data: frame.data, source: frame.source })
  })
  await bridge.setViewport(PANEL)
  await bridge.start()
  await sleep(1500)
  check(frames.length > 0, 'the live view is streaming before the gesture', frames.length + ' frames')

  // The detector page. Creating it ACTIVATES it, which stops the mirrored tab's
  // compositor, so the mirrored tab is put back in front afterwards — otherwise the gesture
  // would be scrolling a tab nobody is compositing.
  const detector = await send('Target.createTarget', { url: 'about:blank' })
  const attached = await send('Target.attachToTarget', { targetId: detector.targetId, flatten: true })
  const detectorSession = attached.sessionId
  await send('Runtime.enable', {}, detectorSession)
  await send('Target.activateTarget', { targetId: mirroredTargetId })
  await sleep(800)
  const evaluate = async (expression) => {
    const result = await send(
      'Runtime.evaluate',
      { expression, returnByValue: true, awaitPromise: true },
      detectorSession,
    )
    if (result.exceptionDetails !== undefined) {
      throw new Error('the detector page threw: ' + JSON.stringify(result.exceptionDetails.text))
    }
    return result.result?.value
  }
  const judge = createFrameJudge(evaluate)

  section('the instrument sees bands, and only bands')
  const syntheticBanded = await judge(await syntheticFrame(evaluate, 0.4))
  check(
    syntheticBanded.pct >= 30 && syntheticBanded.pct <= 50,
    'the detector reports a synthetic 40% band',
    syntheticBanded.pct + '%',
  )
  const syntheticClean = await judge(await syntheticFrame(evaluate, 0))
  check(syntheticClean.pct < 5, 'and reports nothing for a frame without one', syntheticClean.pct + '%')

  // Instrument the moment a picture is ASKED FOR, which is what fix A governs. A frame's
  // publish time is a different instant: a capture requested legally at +70 ms can land at
  // +95 ms, after the next wheel, and judging by publish time would call that a mid-paint
  // request when it was not.
  const requestedAt = []
  const shippedCaptureFrame = driver.captureFrame.bind(driver)
  driver.captureFrame = async (request = {}, tabId) => {
    requestedAt.push(Date.now())
    return await shippedCaptureFrame(request, tabId)
  }


  // Self-test of that instrument, before trusting a zero from it: ask for a capture 10 ms
  // after a wheel on purpose. If the counter cannot see this, a zero later means nothing.
  await driver.scroll(GESTURE_STEP_PX)
  const deliberateWheelAt = Date.now()
  await sleep(10)
  requestedAt.length = 0
  // Through the instrumented method, not the raw one, or this would be testing nothing.
  await driver.captureFrame({ quality: 85 })
  const deliberateRequests = [...requestedAt]
  const deliberateInWindow = deliberateRequests.filter(
    (requested) => requested >= deliberateWheelAt && requested - deliberateWheelAt < PAINT_WINDOW_MS,
  ).length
  check(
    deliberateInWindow === 1,
    'the instrument counts a request made inside a paint window',
    'deliberate request at +' + (deliberateRequests[0] - deliberateWheelAt) + ' ms seen as ' + deliberateInWindow,
  )
  await sleep(800)

  section('gestures (' + GESTURE_ROUNDS + ' rounds of ' + GESTURE_STEPS + ' wheels, ' + GESTURE_STEP_MS + ' ms apart)')
  console.log(
    '  round  frames  captured  requestedInPaintWindow  framesAfterWheelsStop  bandedFrames  worstPct  lastPct  lastIsStillPage',
  )
  const rounds = []
  let totalRequests = 0
  let totalRaced = 0
  for (let round = 1; round <= GESTURE_ROUNDS; round += 1) {
    // Back to the top, so every round scrolls into territory Chrome has not painted rather
    // than running out of page part way down.
    await driver.scroll(-400000)
    await sleep(800)
    frames.length = 0
    requestedAt.length = 0
    // The window is measured from when the wheel's dispatch BEGAN, not from when it returned.
    // The bridge stamps `lastWheelAt` from inside that dispatch, so its clock starts after
    // this instant: a request the bridge allowed at (its stamp + 60 ms) is at least
    // (startedAt + 60 ms), so this origin cannot flag a request the bridge permitted. The
    // other direction — measuring from the return — was tried and flagged one allowed request
    // per ~96, because the bridge's stamp precedes the return by the dispatch's own latency.
    const wheelAt = []
    for (let step = 0; step < GESTURE_STEPS; step += 1) {
      const startedAt = Date.now()
      await driver.scroll(GESTURE_STEP_PX)
      wheelAt.push(startedAt)
      await sleep(GESTURE_STEP_MS)
    }
    const lastWheelAt = wheelAt.at(-1)
    await sleep(AFTER_WHEELS_MS)

    const taken = [...frames]
    const requested = [...requestedAt]
    // Two populations, and only one of them is a defect. A request made well after a wheel
    // began is the tick the bridge let through that it should have refused — that is the
    // measure of the fix. A request made 0-1 ms after a wheel began is the driver's stamp
    // lagging its own dispatch (it records a wheel when `Input.dispatchMouseEvent` returns),
    // so the request was made BEFORE the bridge could know, and the picture it returns is of
    // the frame the panel was already showing — the pre-wheel, painted one. Measured on this
    // page: those requests produced no banded frame in any round. Both numbers are printed so
    // neither can hide behind the other.
    const withLag = requested.map((at) => {
      const wheel = wheelAt.find((entry) => at >= entry && at - entry < PAINT_WINDOW_MS)
      return { at, lag: wheel === undefined ? -1 : at - wheel }
    })
    const raced = withLag.filter((entry) => entry.lag >= 0 && entry.lag < PAINT_RACE_MARGIN_MS)
    const refusedTooLate = withLag.filter((entry) => entry.lag >= PAINT_RACE_MARGIN_MS)
    for (const entry of refusedTooLate) {
      console.log('  round ' + round + ': a request came ' + entry.lag + ' ms after a wheel began')
    }
    const inWindowCount = refusedTooLate.length
    const racedCount = raced.length
    // A closing frame is published by definition after the wheels stopped. The margin
    // clears the paint window so a late mid-gesture frame cannot count as one.
    //
    // Capture-sourced only, and that is not a detail: with the closing capture disabled the
    // screencast resumes the moment the fallback stands down and pushes a frame of the by
    // then still page, which satisfied an earlier version of this filter and made mutation B
    // look green. The frame part B exists to publish is a CAPTURE, so that is what is counted.
    const afterStop = taken.filter(
      (frame) => frame.source === 'capture' && frame.at > lastWheelAt + PAINT_WINDOW_MS + 150,
    )

    const verdicts = []
    for (const frame of taken) {
      const verdict = await judge(frame.data)
      if (!verdict.failed) verdicts.push(verdict)
    }
    const pcts = verdicts.map((verdict) => verdict.pct)
    const bandedFrames = pcts.filter((pct) => pct >= BAND_PCT_LIMIT).length
    const worstPct = pcts.length === 0 ? 0 : Math.max(...pcts)

    const last = taken.at(-1)
    const lastVerdict = last === undefined ? undefined : await judge(last.data)
    let lastIsStillPage
    if (last !== undefined) {
      const stillPage = await shippedCaptureFrame({ quality: 85 })
      const difference = await rowDifference(evaluate, last.data, stillPage)
      lastIsStillPage = difference !== undefined && difference < SAME_PICTURE_LIMIT
      if (KEEP_FRAMES && lastVerdict !== undefined && lastVerdict.pct >= BAND_PCT_LIMIT) {
        mkdirSync(ARTIFACT_DIR, { recursive: true })
        writeFileSync(
          join(ARTIFACT_DIR, 'settle-' + PHASE + '-r' + round + '-' + lastVerdict.pct + 'pct.jpg'),
          Buffer.from(last.data, 'base64'),
        )
      }
    }

    totalRequests += requested.length
    totalRaced += racedCount
    rounds.push({
      round,
      frames: taken.length,
      captured: taken.filter((frame) => frame.source === 'capture').length,
      inPaintWindow: inWindowCount,
      raced: racedCount,
      afterStop: afterStop.length,
      bandedFrames,
      worstPct,
      lastPct: lastVerdict?.pct ?? null,
      lastIsStillPage,
      sizes: [...new Set(verdicts.map((verdict) => verdict.width + 'x' + verdict.height))],
    })
    const row = rounds.at(-1)
    console.log(
      '  ' + String(row.round).padStart(5) +
      '  ' + String(row.frames).padStart(6) +
      '  ' + String(row.captured).padStart(8) +
      '  ' + String(row.inPaintWindow).padStart(22) +
      '  ' + String(row.afterStop).padStart(21) +
      '  ' + String(row.bandedFrames).padStart(12) +
      '  ' + String(row.worstPct).padStart(8) +
      '  ' + String(row.lastPct).padStart(7) +
      '  ' + String(row.lastIsStillPage).padStart(15),
    )
  }

  driver.captureFrame = shippedCaptureFrame

  const totalFrames = rounds.reduce((sum, round) => sum + round.frames, 0)
  const totalInWindow = rounds.reduce((sum, round) => sum + round.inPaintWindow, 0)
  const totalBanded = rounds.reduce((sum, round) => sum + round.bandedFrames, 0)
  const worstPct = Math.max(0, ...rounds.map((round) => round.worstPct))
  const roundsWithClosingFrame = rounds.filter((round) => round.afterStop > 0).length
  const roundsEndingOnTheStillPage = rounds.filter((round) => round.lastIsStillPage === true).length
  const roundsEndingClean = rounds.filter((round) => (round.lastPct ?? 0) < BAND_PCT_LIMIT).length
  check(totalFrames > 0, 'the gestures published frames at all', totalFrames + ' frames in ' + GESTURE_ROUNDS + ' rounds')

  section('measured (' + PHASE + ')')
  if (PHASE === 'off') {
    // The control arm must show the pre-fix behaviour, or this run proves nothing about the
    // fix: with no closing capture the last frame of a gesture is the last MID-GESTURE
    // frame, and because a still page makes the screencast push nothing, that is the frame
    // that stays on the panel — banded, if the band happened to be there.
    check(
      roundsWithClosingFrame === 0,
      'pre-fix behaviour reproduces: nothing is published once the wheels stop',
      roundsWithClosingFrame + ' of ' + GESTURE_ROUNDS + ' rounds published one',
    )
    if (totalBanded > 0) {
      check(
        true,
        'and a real banded frame appears in this run, so the control is watching a page that faults',
        totalBanded + ' of ' + totalFrames + ' frames, worst ' + worstPct + '%',
      )
    } else {
      unprovenCheck(
        'no real banded frame appeared in the control arm on this run, so the band itself is not shown here',
        '0 of ' + totalFrames + ' frames banded',
      )
    }
  } else {
    check(
      totalInWindow === 0,
      "A: the capture loop never asks for a picture of a page inside its paint window",
      totalInWindow + ' of ' + totalRequests + ' requests across ' + GESTURE_ROUNDS + ' rounds were made ' +
        PAINT_RACE_MARGIN_MS + '+ ms after a wheel began (' + totalRaced +
        ' more began inside the wheel own dispatch and photographed the pre-wheel frame)',
    )
    // Deliberately an outcome check rather than a second timing check: a capture asked for
    // legitimately later in a gesture can still finish after the NEXT wheel begins, so
    // judging publication by the clock would fail a correct frame.
    //
    // Bounded rather than zero. Four runs after the fix banded 0, 1, 2 and 3 of ~95 frames at
    // a worst of 28.2%, so bands still reach the panel from captures that the paint window
    // entitled the bridge to make — the compositor's tail is evidently longer than 60 ms some
    // of the time on this page. A check demanding zero would be reporting the weather. What
    // the fix does guarantee is the thing the user actually sees: before it, whatever
    // mid-gesture frame happened to be last stayed on the panel for good, because nothing is
    // published once the page is still; after it, the last frame is always an extra capture of
    // the settled page. The closing-frame checks below are that guarantee.
    check(
      totalBanded * 100 <= totalFrames * BANDED_FRAME_LIMIT_PCT,
      'and a banded picture is rare among the frames published mid-gesture',
      totalBanded + ' of ' + totalFrames + ' frames banded, worst ' + worstPct + '%, limit ' +
        BANDED_FRAME_LIMIT_PCT + '%',
    )
    check(
      roundsWithClosingFrame === GESTURE_ROUNDS,
      'B: every gesture ends with a frame published after the wheels stop',
      roundsWithClosingFrame + ' of ' + GESTURE_ROUNDS + ' rounds',
    )
    check(
      roundsEndingOnTheStillPage === GESTURE_ROUNDS,
      'and that frame is the page as it now stands, not a mid-gesture moment',
      roundsEndingOnTheStillPage + ' of ' + GESTURE_ROUNDS + ' rounds matched a fresh settled capture',
    )
    check(
      roundsEndingClean === GESTURE_ROUNDS,
      'and the frame the user is left looking at carries no band',
      roundsEndingClean + ' of ' + GESTURE_ROUNDS + ' rounds, worst ' + Math.max(0, ...rounds.map((round) => round.lastPct ?? 0)) + '%',
    )
  }

  section('the picture itself')
  const sizes = [...new Set(rounds.flatMap((round) => round.sizes))]
  check(
    sizes.length === 1 && sizes[0] === PANEL_PX.width + 'x' + PANEL_PX.height,
    'frames stay the size of the panel right through the gesture',
    sizes.join(', ') + ' against ' + PANEL_PX.width + 'x' + PANEL_PX.height,
  )

  await bridge.stop()
  await cleanup()

  section('control: the same gestures with the pre-fix behaviour')
  if (PHASE === 'on' && !IS_CHILD) {
    let childOutput = ''
    let childFailed = false
    try {
      childOutput = execFileSync(process.execPath, ['--experimental-transform-types', process.argv[1], '--child'], {
        env: { ...process.env, SIDEBROWSER_SCROLL_MODE: '0', SIDEBROWSER_SCROLL_PHASE: 'off' },
        encoding: 'utf8',
        maxBuffer: 32 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'inherit'],
      })
    } catch (error) {
      // The child exits non-zero when its own arm fails, which is a result, not a fault.
      childOutput = typeof error?.stdout === 'string' ? error.stdout : ''
      childFailed = true
    }
    for (const line of childOutput.split('\n')) {
      if (line.startsWith('PASS') || line.startsWith('FAIL') || line.startsWith('UNPROVEN')) {
        console.log('  ' + line)
      }
    }
    const reported = childOutput.split('\n').find((line) => line.startsWith('SETTLE '))
    check(reported !== undefined, 'the control arm reported its own result')
    if (reported !== undefined) {
      const control = JSON.parse(reported.slice('SETTLE '.length))
      check(
        control.roundsWithClosingFrame === 0,
        'the pre-fix behaviour publishes nothing once the wheels stop, which is what makes a banded frame permanent',
        control.roundsWithClosingFrame + ' of ' + control.rounds + ' rounds published one',
      )
    }
    if (childFailed) {
      console.log('  (the control child exited non-zero; that is its own verdict, reported above)')
    }
  }

  console.log('')
  console.log(pass + '/' + (pass + fail) + ' checks passed' + (unproven === 0 ? '' : ', ' + unproven + ' unproven'))
  if (IS_CHILD) {
    // The parent parses this rather than trusting an exit code alone.
    console.log('SETTLE ' + JSON.stringify({
      rounds: GESTURE_ROUNDS,
      frames: totalFrames,
      roundsWithClosingFrame,
      bandedFrames: totalBanded,
      worstPct,
    }))
  }
  process.exit(fail === 0 ? 0 : 1)
} catch (error) {
  console.log('FAIL  the gate threw: ' + (error instanceof Error ? error.stack : String(error)))
  fail += 1
  try { await cleanup() } catch {}
  console.log('')
  console.log(pass + '/' + (pass + fail) + ' checks passed')
  process.exit(1)
}
