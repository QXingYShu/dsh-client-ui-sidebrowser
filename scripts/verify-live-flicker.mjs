/**
 * Quantified reproduction of the four reported live-view defects, on real Chrome.
 *
 * This is the *measurement* run. It answers questions, prints tables and writes
 * artifacts to `.probe/runtime/`; it does not decide pass or fail. The gate that
 * decides is `verify-live-quality.mjs`, which asserts the same quantities so a
 * regression is caught by a command rather than by reading this output.
 *
 * What is measured, and why each number matters:
 *
 * 1. **Flicker.** A long-poll session with the panel size held constant, and
 *    the same session with the panel size wobbling. The counters are on the
 *    driver's own methods, so they are counts of CDP commands, not of anything
 *    this script decided to look at.
 * 2. **Resolution.** `devicePixelRatio` as the page reports it, the panel box
 *    in CSS pixels, and the frame's true pixel size read out of the JPEG's own
 *    SOF marker - never the size the packet header claims, because the question
 *    is precisely whether those two agree.
 * 3. **JPEG quality.** The same frames at q=60/80/90: bytes on the wire, what
 *    survived the encoder (measured by decoding in Chrome and comparing against
 *    a lossless capture of the same page), and what it costs - frames per
 *    second on an animating page, plus this process's own CPU, to show that the
 *    encode happens in Chrome and the Host only forwards bytes.
 *
 * Usage:
 *   node --experimental-transform-types scripts/verify-live-flicker.mjs
 *
 * Optional environment:
 *   SIDEBROWSER_CHROME    path to a Chrome/Chromium/Edge executable
 *   SIDEBROWSER_HEADLESS  0 to run with a visible window (default headless)
 *   SIDEBROWSER_PHASE     comma list of phases: lab,prefix,overhead,steady,wobble,idle,scaleab,capture,resolution,quality
 *   SIDEBROWSER_SECONDS   seconds per timing phase (default 60)
 *   SIDEBROWSER_TRACE     1 to record the call site of every instrumented driver call
 *
 * Exit code is 0 when the run completes; a thrown error exits non-zero.
 */
import { BrowserDriver } from '../src/browser/driver.ts'
import { ScreencastBridge } from '../src/browser/screencast-bridge.ts'
import { setLiveScreencastSource, LIVE_FRAME_PATH } from '../src/host/live-gateway.ts'
import {
  ARTIFACT_DIR,
  PanelClient,
  PanelSize,
  TRACE,
  createHarness,
  ensureTab,
  grabLosslessFrame,
  jpegSize,
  check,
  readLab,
  readPageState,
  revisionStamp,
  waitForFirstFrame,
  section,
  sizeKey,
  sleep,
  summariseFrames,
  summariseOverrides,
} from './verify-live-harness.mjs'

/** The sidebar box the user's report describes, to the pixel. */
const PANEL_W = 750
const PANEL_H = 658
/** What a HiDPI panel reports; the user's picture came out 1x, so this is the case to test. */
const PANEL_DPR = 1

const SECONDS = Number(process.env.SIDEBROWSER_SECONDS ?? 60) * 1000
/**
 * Encoder settings to compare.
 *
 * Not just 60/80/90: the point of the sweep is to find where the bytes actually
 * start moving, and that is not where the obvious candidates say it is. The
 * low end brackets the shipped setting and the high end shows what a lossless-ish
 * encode would cost, which is the ceiling any recommendation can be argued against.
 */
const QUALITY_STEPS = [50, 60, 70, 75, 80, 85, 90, 95]
const PHASES = (process.env.SIDEBROWSER_PHASE ?? 'lab,prefix,overhead,steady,wobble,idle,scaleab,capture,resolution,quality').split(',').map(p => p.trim())

const results = {}

function run(title, body) {
  if (PHASES.length > 0 && !PHASES.includes(title)) return undefined
  section(title)
  return body()
}

/**
 * One timing phase: a fixed number of polls against a live page, with every
 * counter attributed to the window rather than to the whole process.
 * @param {object} harness - the running harness.
 * @param {{label: string, seconds: number, w: () => number, h: () => number, query: string}} plan - the window to run.
 * @returns {Promise<object>} the measurements.
 */
async function timingPhase(harness, plan) {
  const { driver, probes } = harness
  const size = new PanelSize({ w: PANEL_W, h: PANEL_H, dpr: PANEL_DPR })
  const client = new PanelClient(harness.origin, () => size.hello(), {
    turnaroundMs: plan.turnaroundMs ?? 0,
    afterPoll: plan.afterPoll,
  })

  await driver.navigate(`${harness.origin}/${plan.query}`)
  await sleep(600)
  await ensureTab(driver, `${harness.origin}/${plan.query}`)
  probes.reset()
  client.start()
  await sleep(1500) // let the first handshake and the first frames land

  const startAt = performance.now()
  probes.reset()
  const before = await readPageState(driver)
  const cpuBefore = process.cpuUsage()

  // Inject the size wobble *below* the panel's own epsilon + debounce, exactly
  // as a ResizeObserver would deliver it.
  let wobbleTimer
  if (plan.w !== undefined) {
    let phase = 0
    wobbleTimer = setInterval(() => {
      phase += 1
      size.observe(plan.w(phase), plan.h(phase))
    }, 250)
  }

  // The Host's own view of how many viewers it believes are attached. A count
  // that never reaches zero is the difference between "the idle window fired"
  // and "the idle window never got the chance".
  const viewerSamples = []
  const viewerTimer = setInterval(() => { viewerSamples.push(harness.gateway.viewerCount) }, 250)

  await sleep(plan.seconds)
  if (wobbleTimer !== undefined) clearInterval(wobbleTimer)
  clearInterval(viewerTimer)
  const endAt = performance.now()
  const cpuAfter = process.cpuUsage(cpuBefore)
  const after = await readPageState(driver)
  client.stop()

  const overrides = probes.log.overrides.filter(e => e.at >= startAt)
  const clears = probes.log.clears.filter(e => e.at >= startAt)
  const starts = probes.log.starts.filter(e => e.at >= startAt)
  const stops = probes.log.stops.filter(e => e.at >= startAt)
  const frames = summariseFrames(probes.log.frames, startAt)
  const polls = client.responses.filter(r => r.at >= startAt)
  const served = client.frames.filter(f => f.at >= startAt)

  const tally = summariseOverrides(overrides, { clears: clears.length, starts: starts.length, stops: stops.length })
  const elapsed = (endAt - startAt) / 1000
  // `process.cpuUsage(previous)` already returns the difference.
  const nodeCpuMs = (cpuAfter.user + cpuAfter.system) / 1000

  // The page's own view of the same window: a viewport override that re-runs
  // layout shows up here even when the resulting pixels are identical.
  const pageResizes = (after.resizes ?? 0) - (before.resizes ?? 0)

  const measured = {
    label: plan.label,
    seconds: elapsed,
    panel: { w: PANEL_W, h: PANEL_H, dpr: PANEL_DPR },
    viewerCounts: [...new Set(viewerSamples)].sort(),
    viewerCountMax: Math.max(0, ...viewerSamples),
    polls: polls.length,
    pollRate: polls.length / elapsed,
    pollErrors: client.errors,
    statusCounts: polls.reduce((acc, r) => { acc[r.status] = (acc[r.status] ?? 0) + 1; return acc }, {}),
    viewportOverrides: tally,
    overridesPerSecond: tally.total / elapsed,
    redundantPerSecond: tally.redundant / elapsed,
    screencastRestarts: Math.min(starts.length, stops.length),
    frames: {
      count: frames.count,
      fps: frames.count / elapsed,
      meanBytes: frames.meanBytes,
      medianGapMs: frames.medianGap,
      p95GapMs: frames.p95Gap,
      maxGapMs: frames.maxGap,
    },
    servedFrames: served.length,
    servedFps: served.length / elapsed,
    pageResizes,
    page: { before, after },
    nodeCpuMs: (cpuAfter.user + cpuAfter.system) / 1000,
  }
  return { measured, client, size, polls, overrides, clears, starts, stops }
}

/**
 * The pipeline as it was before the redundant-apply and idle-window fixes.
 *
 * Both changes are already in the Host, so the "before" numbers cannot simply be
 * re-read by checking out an old commit: the working tree is shared and moving.
 * Instead the two conditions are reproduced deliberately and explicitly:
 *
 * - `idleStopMs: 250` is the old idle window, restored as a construction option;
 * - the old `applyViewport` is replayed after every poll, driving the driver and
 *   then the source, and the source calling the driver again - two byte-identical
 *   `Emulation.setDeviceMetricsOverride` commands per poll, exactly what the wire
 *   saw before.
 *
 * Everything else - the driver, the bridge, the gateway, the client cadence - is
 * the shipping code, so the difference between this phase and `steady` is the
 * fixes and nothing else.
 */
async function prefixPhase(seconds, query = '') {
  const harness = await createHarness({ quality: 60, idleStopMs: 250 })
  const bridge = new ScreencastBridge(harness.driver, { quality: 60 })
  try {
    await harness.openText()
    // The old `applyViewport`, reproduced from outside the now-fixed gateway:
    // the driver is told, and then the source is told, and the source calls the
    // driver again - two byte-identical `Emulation.setDeviceMetricsOverride`
    // commands per poll, which is exactly what the wire saw before.
    const afterPoll = async () => {
      const viewport = { width: PANEL_W, height: PANEL_H, deviceScaleFactor: PANEL_DPR }
      await harness.driver.setDeviceMetrics(viewport)
      await bridge.setViewport(viewport)
    }
    const r = await timingPhase(harness, { label: 'prefix', seconds, query, afterPoll })
    row(['metric', 'value'])
    row(['-------', '-----'])
    row(['polls', r.measured.polls])
    row(['polls/s', r.measured.pollRate.toFixed(2)])
    row(['viewport overrides sent', r.measured.viewportOverrides.total])
    row(['  ... identical to the one in force', r.measured.viewportOverrides.redundant])
    row(['overrides/s', r.measured.overridesPerSecond.toFixed(2)])
    row(['viewport clears (page handed its real size back)', r.measured.viewportOverrides.clears])
    row(['screencast start/stop', `${r.measured.viewportOverrides.starts}/${r.measured.viewportOverrides.stops}`])
    row(['source restarts', r.measured.screencastRestarts])
    row(['frames pushed by chrome', r.measured.frames.count])
    row(['frames delivered to panel', r.measured.servedFrames])
    row(['poll errors', r.measured.pollErrors])
    row(['page resize events', r.measured.pageResizes])
    row(['frame gap p95 / max (ms)', `${r.measured.frames.p95GapMs.toFixed(1)} / ${r.measured.frames.maxGapMs.toFixed(1)}`])
    row(['node cpu (ms)', r.measured.nodeCpuMs.toFixed(0)])
    row(['host viewer count (distinct)', JSON.stringify(r.measured.viewerCounts)])
    console.log(`statuses: ${JSON.stringify(r.measured.statusCounts)}`)
    if (TRACE) {
      console.log('\n  first stop call site:  ' + (r.stops[0]?.where ?? '-'))
      console.log('  first clear call site: ' + (r.clears[0]?.where ?? '-'))
      console.log('  first start call site: ' + (r.starts[0]?.where ?? '-'))
    }
    return { ...r.measured, stops: r.stops.length, clears: r.clears.length }
  } finally {
    await harness.stop()
  }
}

/** One row of a small text table. */
function row(cells) {
  const width = Math.max(...cells.map(cell => String(cell).length)) + 2
  console.log(cells.map(cell => String(cell).padEnd(width)).join(''))
}

/**
 * What one redundant, identical viewport override actually costs.
 *
 * This is the micro-benchmark behind the headline number. It deliberately issues
 * the same `Emulation.setDeviceMetricsOverride` the old code issued on every
 * poll - same parameters, same rate - so the cost can be measured against the
 * same page whether or not the Host still does it. Everything reported here is
 * per-command, so it multiplies out against any poll rate.
 */
async function overheadPhase(harness) {
  const { driver, probes } = harness
  await driver.navigate(`${harness.origin}/`)
  await sleep(700)
  await driver.setDeviceMetrics({ width: PANEL_W, height: PANEL_H, deviceScaleFactor: 1 })
  await sleep(900)

  const repetitions = 20
  const before = await readPageState(driver)
  probes.reset()
  const t0 = performance.now()
  const roundTrips = []
  for (let i = 0; i < repetitions; i += 1) {
    const started = performance.now()
    await driver.setDeviceMetrics({ width: PANEL_W, height: PANEL_H, deviceScaleFactor: 1 })
    roundTrips.push(performance.now() - started)
  }
  const elapsed = performance.now() - t0
  await sleep(700)
  const after = await readPageState(driver)
  const frames = summariseFrames(probes.log.frames, t0)

  // And the cost of the whole cycle a restart performs: release the override,
  // then put it back. This is what the panel sees when the source is torn down.
  const cycleFramesBefore = frames.count
  probes.reset()
  const c0 = performance.now()
  await driver.setDeviceMetrics(undefined)
  await sleep(300)
  const cleared = await readPageState(driver)
  await driver.setDeviceMetrics({ width: PANEL_W, height: PANEL_H, deviceScaleFactor: 1 })
  await sleep(500)
  const restored = await readPageState(driver)
  const cycleFrames = probes.log.frames.filter(f => f.at >= c0)
  const cycleGaps = []
  for (let i = 1; i < cycleFrames.length; i += 1) cycleGaps.push(cycleFrames[i].at - cycleFrames[i - 1].at)

  const measured = {
    repetitions,
    meanRoundTripMs: roundTrips.reduce((s, v) => s + v, 0) / roundTrips.length,
    totalMs: elapsed,
    framesCaused: Math.max(0, frames.count - cycleFramesBefore),
    pageResizes: (after.resizes ?? 0) - (before.resizes ?? 0),
    pageStillLaidOutAt: `${after.width}x${after.height}`,
    releaseCycle: {
      viewportWhenCleared: `${cleared.width}x${cleared.height}`,
      viewportWhenRestored: `${restored.width}x${restored.height}`,
      framesCaused: cycleFrames.length,
      longestGapMs: cycleGaps.length === 0 ? 0 : Math.max(...cycleGaps),
      pageResizes: (restored.resizes ?? 0) - (cleared.resizes ?? 0),
    },
  }
  row(['measurement', 'value'])
  row(['---------', '-----'])
  row(['identical overrides issued', measured.repetitions])
  row(['mean CDP round trip (ms)', measured.meanRoundTripMs.toFixed(2)])
  row(['frames Chrome pushed, for 0 visible change', measured.framesCaused])
  row(['page resize events fired', measured.pageResizes])
  row(['page viewport after them', measured.pageStillLaidOutAt])
  row(['--- release + re-apply cycle ---', '---'])
  row(['page viewport while cleared', measured.releaseCycle.viewportWhenCleared])
  row(['page viewport once re-applied', measured.releaseCycle.viewportWhenRestored])
  row(['frames that cycle caused', measured.releaseCycle.framesCaused])
  row(['page resize events in the cycle', measured.releaseCycle.pageResizes])
  return measured
}

async function main() {
  const harness = await createHarness({ quality: 60 })
  const revision = revisionStamp()
  console.log(`source:  git ${revision.git}${revision.dirty ? ' (working tree modified)' : ''}`)
  console.log(`digests: ${Object.entries(revision.files).map(([k, v]) => `${k.split('/').pop()}=${v}`).join(' ')}`)
  console.log(`chrome: ${harness.executable}`)
  console.log(`mode:   ${harness.headless ? 'headless' : 'headed (real window)'}   profile: ${harness.profile}`)
  console.log(`panel:  ${PANEL_W}x${PANEL_H} css px @ dpr ${PANEL_DPR}`)
  console.log(`phase seconds: ${SECONDS / 1000}`)

  try {
    await harness.openText()

    // A smoke test for the analysis page itself: it decodes images in the same
    // real Chrome the panel uses, and a lab that is quietly broken would turn
    // every readability number in this report into a silent zero.
    const labSmoke = await run('lab', async () => {
      const png = Buffer.from(await harness.driver.captureScreenshot(false, undefined, 1), 'base64')
      const url = harness.publish(png, 'image/png', 'smoke.png')
      const parsed = await readLab(harness, `/lab?images=${encodeURIComponent(url)}`, 20000)
      if (parsed === undefined) return { ok: false }
      check('the in-browser image lab decodes a real capture', Array.isArray(parsed.images) && parsed.images.length === 1 && parsed.images[0].hf > 0, JSON.stringify(parsed).slice(0, 160))
      return parsed
    })
    if (labSmoke !== undefined) results.labSmoke = labSmoke

    // -----------------------------------------------------------------------
    const prefix = await run('prefix', async () => prefixPhase(SECONDS))
    if (prefix !== undefined) results.prefix = prefix

    // -----------------------------------------------------------------------
    const overhead = await run('overhead', async () => overheadPhase(harness))
    if (overhead !== undefined) results.overhead = overhead

    // -----------------------------------------------------------------------
    const steady = await run('steady', async () => {
      console.log('panel size held constant, page static, one poll in flight at a time')
      const r = await timingPhase(harness, { label: 'steady', seconds: SECONDS, query: '' })
      row(['metric', 'value'])
      row(['-------', '-----'])
      row(['polls', r.measured.polls])
      row(['polls/s', r.measured.pollRate.toFixed(2)])
      row(['viewport overrides sent', r.measured.viewportOverrides.total])
      row(['  ... identical to the one in force', r.measured.viewportOverrides.redundant])
      row(['  ... genuinely different', r.measured.viewportOverrides.changed])
      row(['overrides/s', r.measured.overridesPerSecond.toFixed(2)])
      row(['redundant/s', r.measured.redundantPerSecond.toFixed(2)])
      row(['viewport clears', r.measured.viewportOverrides.clears])
      row(['screencast start/stop', `${r.measured.viewportOverrides.starts}/${r.measured.viewportOverrides.stops}`])
      row(['distinct viewports applied', JSON.stringify(r.measured.viewportOverrides.distinct)])
      row(['frames pushed by chrome', r.measured.frames.count])
      row(['frames delivered to panel', r.measured.servedFrames])
      row(['page resize events', r.measured.pageResizes])
      row(['frame gap p95 / max (ms)', `${r.measured.frames.p95GapMs.toFixed(1)} / ${r.measured.frames.maxGapMs.toFixed(1)}`])
      row(['node cpu (ms)', r.measured.nodeCpuMs.toFixed(0)])
      console.log(`statuses: ${JSON.stringify(r.measured.statusCounts)}`)
      if (process.env.SIDEBROWSER_TRACE === '1') {
        console.log('\n  first stop call site:   ' + (r.stops[0]?.where ?? '-'))
        console.log('  first start call site:  ' + (r.starts[0]?.where ?? '-'))
        console.log('  first clear call site:  ' + (r.clears[0]?.where ?? '-'))
        console.log('  first override site:    ' + (r.overrides[0]?.where ?? '-'))
      }
      return r.measured
    })
    if (steady !== undefined) results.steady = steady

    // -----------------------------------------------------------------------
    const wobble = await run('wobble', async () => {
      console.log('panel size wobbles +/-3 css px at 4 Hz; the panel\'s 2 px epsilon + 150 ms debounce are applied first')
      const r = await timingPhase(harness, {
        label: 'wobble',
        seconds: SECONDS,
        query: '',
        w: phase => PANEL_W + Math.round(Math.sin(phase / 2) * 3),
        h: phase => PANEL_H + Math.round(Math.cos(phase / 3) * 3),
      })
      row(['metric', 'value'])
      row(['-------', '-----'])
      row(['polls', r.measured.polls])
      row(['viewport overrides sent', r.measured.viewportOverrides.total])
      row(['  ... identical to the one in force', r.measured.viewportOverrides.redundant])
      row(['  ... genuinely different', r.measured.viewportOverrides.changed])
      row(['overrides/s', r.measured.overridesPerSecond.toFixed(2)])
      row(['redundant/s', r.measured.redundantPerSecond.toFixed(2)])
      row(['distinct viewports applied', JSON.stringify(r.measured.viewportOverrides.distinct.length) + ' sizes'])
      row(['screencast start/stop', `${r.measured.viewportOverrides.starts}/${r.measured.viewportOverrides.stops}`])
      row(['frames pushed by chrome', r.measured.frames.count])
      row(['frames delivered to panel', r.measured.servedFrames])
      row(['page resize events', r.measured.pageResizes])
      row(['frame gap p95 / max (ms)', `${r.measured.frames.p95GapMs.toFixed(1)} / ${r.measured.frames.maxGapMs.toFixed(1)}`])
      return r.measured
    })
    if (wobble !== undefined) results.wobble = wobble

    // -----------------------------------------------------------------------
    // The idle window. One poll, then silence: a panel that goes quiet for
    // longer than the Host's idle window is a viewer that has genuinely left,
    // and the source is torn down and rebuilt, the viewport released and
    // re-applied, once per departure. Run against the old window and the
    // shipping one so the difference is a number rather than an assertion.
    const idle = await run('idle', async () => {
      // The quantity that decides everything is the gap between one poll ending
      // and the next beginning. Cross the window and the source is torn down,
      // the viewport is released, and the page is handed its real size back and
      // then taken away from it again - two reflows the user can see. So: one
      // poll, then a measured silence, repeated; count the tears.
      const silences = [50, 150, 250, 400, 900]
      const measured = {}
      for (const idleStopMs of [250, 5000]) {
        const h = await createHarness({ quality: 60, idleStopMs })
        try {
          await h.openText()
          await sleep(1200)
          for (const silenceMs of silences) {
            h.probes.reset()
            const before = await readPageState(h.driver)
            for (let i = 0; i < 3; i += 1) {
              await fetch(`${h.origin}${LIVE_FRAME_PATH}?since=0&wait=200&w=${PANEL_W}&h=${PANEL_H}&dpr=${PANEL_DPR}`, { headers: { Origin: h.origin } }).then(r => r.arrayBuffer())
              await sleep(silenceMs)
            }
            const after = await readPageState(h.driver)
            measured[`${idleStopMs}/${silenceMs}`] = {
              idleStopMs,
              silenceMs,
              cycles: 3,
              clears: h.probes.log.clears.length,
              starts: h.probes.log.starts.length,
              stops: h.probes.log.stops.length,
              restarts: Math.min(h.probes.log.starts.length, h.probes.log.stops.length),
              pageResizes: (after.resizes ?? 0) - (before.resizes ?? 0),
            }
          }
        } finally {
          await h.stop()
        }
      }
      row(['idle window', 'client silence', 'restarts / 3 cycles', 'viewport clears', 'page resize events'])
      for (const key of Object.keys(measured)) {
        const m = measured[key]
        row([`${m.idleStopMs} ms`, `${m.silenceMs} ms`, m.restarts, m.clears, m.pageResizes])
      }
      return measured
    })
    if (idle !== undefined) results.idle = idle

    // -----------------------------------------------------------------------
    // Which knob actually buys device pixels.
    //
    // The page honours `deviceScaleFactor` - `devicePixelRatio` in the page says
    // 2 - but that is a statement about the *renderer's* scale, not about what
    // `Page.startScreencast` encodes. These four combinations separate the two,
    // because the answer decides whether the panel can ever stop upscaling.
    const capture = await run('capture', async () => {
      const { BrowserDriver } = await import('../src/browser/driver.ts')
      const { ScreencastBridge: Bridge } = await import('../src/browser/screencast-bridge.ts')
      const { createLiveGateway: makeGateway, setLiveScreencastSource: setSource, LIVE_FRAME_PATH: FRAME_PATH } = await import('../src/host/live-gateway.ts')

      const cases = [
        { dpr: 1, scale: 1, quality: 60 },
        { dpr: 2, scale: 1, quality: 60 },
        { dpr: 1, scale: 2, quality: 60 },
        { dpr: 2, scale: 2, quality: 60 },
        { dpr: 2, scale: 1, quality: 90 },
        { dpr: 2, scale: 1, quality: 95 },
      ]
      const measured = []
      for (const testCase of cases) {
        const h = await createHarness({ quality: testCase.quality })
        const maxWidth = testCase.scale === 2 ? PANEL_W * 2 : undefined
        const maxHeight = testCase.scale === 2 ? PANEL_H * 2 : undefined
        try {
          setSource(new Bridge(h.driver, {
            quality: testCase.quality,
            ...(maxWidth === undefined ? {} : { maxWidth }),
            ...(maxHeight === undefined ? {} : { maxHeight }),
          }))
          await h.openText()
          const size = new PanelSize({ w: PANEL_W, h: PANEL_H, dpr: testCase.dpr })
          const client = new PanelClient(h.origin, () => size.hello())
          client.start()
          await sleep(2500)
          const page = await readPageState(h.driver)
          // Give the encoder time to settle; a scale change swaps the surface.
          await sleep(1500)
          const frame = client.frames.at(-1)
          const entry = {
            dprSent: testCase.dpr,
            quality: testCase.quality,
            maxWidth: maxWidth ?? 'unset',
            maxHeight: maxHeight ?? 'unset',
            pageDpr: page.dpr,
            pageViewport: `${page.width}x${page.height}`,
            packetHeader: frame === undefined ? undefined : `${frame.declared.width}x${frame.declared.height}`,
            jpegSof: frame?.encoded === undefined ? undefined : `${frame.encoded.width}x${frame.encoded.height}`,
            bytes: frame?.bytes,
            cssToPixel: frame?.encoded === undefined ? undefined : frame.encoded.width / PANEL_W,
          }
          if (client.lastJpeg !== undefined) {
            entry.artifact = h.publish(client.lastJpeg, 'image/jpeg', `d${testCase.dpr}s${testCase.scale}q${testCase.quality}.jpg`)
          }
          measured.push(entry)
          client.stop()
        } finally {
          setSource(undefined)
          await h.stop()
        }
      }
      row(['dpr', 'quality', 'maxWidth x maxHeight', 'page dpr', 'packet header', 'JPEG SOF', 'css->px', 'bytes'])
      for (const m of measured) {
        row([m.dprSent, m.quality, `${m.maxWidth} x ${m.maxHeight}`, m.pageDpr, m.packetHeader ?? '-', m.jpegSof ?? '-', m.cssToPixel?.toFixed(2) ?? '-', m.bytes ?? '-'])
      }
      void BrowserDriver; void makeGateway; void FRAME_PATH

      // The same question asked of a screencast that is ALREADY running, which
      // is the only situation a real panel is ever in: the panel mounts, sends
      // dpr=1, and only later reports dpr=2 (a zoom change, a monitor change, a
      // window dragged between displays).
      const h2 = await createHarness({ quality: 90 })
      try {
        const size = new PanelSize({ w: PANEL_W, h: PANEL_H, dpr: 1 })
        const client = new PanelClient(h2.origin, () => size.hello())
        await h2.openText()
        client.start()
        await sleep(2500)
        const before = client.frames.at(-1)?.encoded
        size.observe(PANEL_W, PANEL_H)
        size.current.dpr = 2
        // Generous: a scale change is implemented by relaunching Chrome with a
        // different command line, and the new browser has to open a page and
        // start streaming again before there is a frame to measure.
        await sleep(12000)
        await sleep(4000)
        const after = client.frames.at(-1)?.encoded
        const pageAfter = await readPageState(h2.driver)
        const live = {
          frameAtDpr1: before === undefined ? undefined : `${before.width}x${before.height}`,
          frameAfterPanelSaidDpr2: after === undefined ? undefined : `${after.width}x${after.height}`,
          pageDprAfter: pageAfter.dpr,
          framesSinceSwitch: client.frames.filter(f => f.at > (client.frames.find(x => x.encoded?.width === before?.width)?.at ?? 0)).length,
        }
        console.log(`\n  live screencast, panel switches dpr 1 -> 2 without restarting:`)
        row(['  frame while dpr=1', live.frameAtDpr1 ?? '-'])
        row(['  frame after the panel said dpr=2', live.frameAfterPanelSaidDpr2 ?? '-'])
        row(['  the page itself now reports dpr', live.pageDprAfter])
        results.live = live
        client.stop()
      } finally {
        setSource(undefined)
        await h2.stop()
      }
      return { cases: measured, live: results.live }
    })
    if (capture !== undefined) results.capture = capture

    // -----------------------------------------------------------------------
    // The A/B, done at the level the variable actually lives.
    //
    // `--force-device-scale-factor` is a launch flag the driver composes, so a
    // measurement that goes through the bridge cannot claim to have turned it
    // off - it only knows that the end-to-end result changed. These two drivers
    // differ in exactly one constructor field and nothing else, so the frame
    // size difference is attributable to the flag and to nothing else.
    //
    // And every row is checked against its own falsifier before it is believed:
    // a row claiming "2x" that reports css->px 1.00 is a broken premise, not a
    // surprising result, and the run says so rather than reporting it.
    const scaleab = await run('scaleab', async () => {
      const cases = [
        { flag: undefined, label: 'no flag (chrome default)' },
        { flag: 1, label: '--force-device-scale-factor=1' },
        { flag: 2, label: '--force-device-scale-factor=2' },
      ]
      const measured = []
      for (const testCase of cases) {
        const h = await createHarness({ quality: 60, driverScaleFactor: testCase.flag })
        try {
          await h.openText()
          // Emulation is applied identically in all three rows. It is the only
          // thing the panel does that could be mistaken for the flag.
          await h.driver.setDeviceMetrics({ width: PANEL_W, height: PANEL_H, deviceScaleFactor: 2 })
          await sleep(600)
          let grabbed
          const dispose = h.driver.onScreencastFrame(event => { grabbed = grabbed ?? event })
          await h.driver.startScreencast({ quality: 60 })
          await h.driver.scroll(1)
          await sleep(400)
          await h.driver.scroll(-1)
          await sleep(600)
          dispose()
          await h.driver.stopScreencast().catch(() => undefined)
          const jpeg = grabbed === undefined ? undefined : Buffer.from(grabbed.data, 'base64')
          const sof = jpeg === undefined ? undefined : jpegSize(jpeg)
          const page = await readPageState(h.driver)
          const cssToPixel = sof === undefined ? undefined : sof.width / PANEL_W
          const claimed = testCase.flag === undefined ? 1 : testCase.flag
          measured.push({
            label: testCase.label,
            flag: testCase.flag ?? 'absent',
            pageDpr: page.dpr,
            pageLayout: `${page.width}x${page.height}`,
            frame: sof === undefined ? undefined : `${sof.width}x${sof.height}`,
            cssToPixel,
            // The self-consistency check: the page may believe any ratio it
            // likes through emulation, but the frame is the thing the panel
            // shows, and it has to agree with the flag under test.
            consistent: cssToPixel === claimed,
          })
        } finally {
          await h.stop()
        }
      }
      row(['launch flag', 'page dpr', 'page layout', 'JPEG SOF', 'css->px', 'self-consistent'])
      for (const m of measured) {
        row([m.label, m.pageDpr, m.pageLayout, m.frame ?? '-', m.cssToPixel?.toFixed(2) ?? '-', m.consistent ? 'yes' : 'NO - premise broken'])
      }
      const noFlag = measured.find(m => m.flag === 'absent')
      const flag2 = measured.find(m => m.flag === 2)
      check(
        'with no launch flag the frame stays at css size',
        noFlag !== undefined && noFlag.cssToPixel === 1,
        noFlag === undefined ? 'missing' : `frame ${noFlag.frame} (${noFlag.cssToPixel}x), page reported dpr ${noFlag.pageDpr}`,
      )
      check(
        'with --force-device-scale-factor=2 the frame is exactly 2x',
        flag2 !== undefined && flag2.cssToPixel === 2,
        flag2 === undefined ? 'missing' : `frame ${flag2.frame} (${flag2.cssToPixel}x)`,
      )
      return measured
    })
    if (scaleab !== undefined) results.scaleab = scaleab

    // -----------------------------------------------------------------------
    // What the encoder itself does, with the bridge's clamp taken out of the
    // way.
    //
    // `ScreencastBridge` clamps quality into a band, so anything measured
    // through it is the *effective* value - a flat range there could be the
    // encoder or could be the clamp, and those demand opposite conclusions.
    // This drives `Page.startScreencast` directly, which is the only place the
    // number actually reaches Chrome, so the answer is about the encoder.
    const rawq = await run('rawq', async () => {
      const steps = [40, 50, 60, 70, 75, 80, 85, 90, 95]
      const h = await createHarness({ quality: 60 })
      const measured = []
      try {
        await h.openText()
        await h.driver.setDeviceMetrics({ width: PANEL_W, height: PANEL_H, deviceScaleFactor: 1 })
        await sleep(700)
        for (const quality of steps) {
          let grabbed
          const dispose = h.driver.onScreencastFrame(event => { grabbed = grabbed ?? event })
          await h.driver.startScreencast({ quality })
          await h.driver.scroll(1)
          await sleep(300)
          await h.driver.scroll(-1)
          await sleep(500)
          dispose()
          await h.driver.stopScreencast().catch(() => undefined)
          const jpeg = grabbed === undefined ? undefined : Buffer.from(grabbed.data, 'base64')
          measured.push({
            requested: quality,
            bytes: jpeg?.length,
            sof: jpeg === undefined ? undefined : jpegSize(jpeg),
          })
        }
        row(['requested quality', 'KiB/frame', 'vs the q=40 baseline', 'JPEG SOF'])
        const baseline = measured.find(m => m.bytes !== undefined)?.bytes ?? 0
        for (const m of measured) {
          row([
            m.requested,
            m.bytes === undefined ? '-' : (m.bytes / 1024).toFixed(1),
            m.bytes === undefined || baseline === 0 ? '-' : `${(m.bytes / baseline).toFixed(3)}x`,
            m.sof === undefined ? '-' : `${m.sof.width}x${m.sof.height}`,
          ])
        }
        // The encoder's own step structure: group the requests by identical size.
        const groups = new Map()
        for (const m of measured) {
          if (m.bytes === undefined) continue
          const key = String(m.bytes)
          groups.set(key, [...(groups.get(key) ?? []), m.requested])
        }
        const stepsFound = [...groups.values()].map(list => list.join('/')).sort((a, b) => Number(a.split('/')[0]) - Number(b.split('/')[0]))
        console.log(`  distinct sizes across ${steps.length} settings: ${stepsFound.length} -> ${stepsFound.join('  ')}`)
        return { measured, distinctSizes: stepsFound }
      } finally {
        await h.stop()
      }
    })
    if (rawq !== undefined) results.rawq = rawq

    // -----------------------------------------------------------------------
    const resolution = await run('resolution', async () => {
      console.log(`panel box ${PANEL_W}x${PANEL_H} css px`)
      const measured = {}
      for (const dpr of [1, 2]) {
        const size = new PanelSize({ w: PANEL_W, h: PANEL_H, dpr })
        const client = new PanelClient(harness.origin, () => size.hello())
        harness.probes.reset()
        client.start()
        await sleep(2500)
        const page = await readPageState(harness.driver)
        const frames = client.frames.slice(-5)
        const frame = frames.at(-1)
        const declared = frame?.declared
        const encoded = frame?.encoded
        const inForce = client.responses.at(-1)?.viewport
        const cssToPixelX = encoded === undefined ? undefined : encoded.width / PANEL_W
        measured[`dpr${dpr}`] = {
          dprSent: dpr,
          pageViewport: `${page.width}x${page.height}`,
          pageDpr: page.dpr,
          hostReported: inForce,
          packetHeader: declared === undefined ? undefined : `${declared.width}x${declared.height}`,
          jpegSof: encoded === undefined ? undefined : `${encoded.width}x${encoded.height}`,
          jpegBytes: frame?.bytes,
          cssToPixelRatioX: cssToPixelX,
          upscaleToDisplay: cssToPixelX === undefined ? undefined : PANEL_DPR / cssToPixelX,
        }
        // Keep the frame for the lab, so "is it really blurry" is measured and not asserted.
        if (client.lastJpeg !== undefined) measured[`dpr${dpr}`].artifact = harness.publish(client.lastJpeg, 'image/jpeg', `dpr${dpr}.jpg`)
        client.stop()
        await sleep(400)
      }
      row(['dpr sent', 'page viewport', 'page dpr', 'packet header', 'JPEG SOF', 'css->px', 'bytes'])
      for (const key of ['dpr1', 'dpr2']) {
        const m = measured[key]
        if (m === undefined) continue
        row([
          m.dprSent,
          m.pageViewport,
          m.pageDpr,
          m.packetHeader ?? '-',
          m.jpegSof ?? '-',
          m.cssToPixelRatioX?.toFixed(2) ?? '-',
          m.jpegBytes ?? '-',
        ])
      }
      // Decode both captures and compare how much detail each carries.
      const urls = Object.values(measured).filter(m => m.artifact).map(m => m.artifact)
      if (urls.length >= 2) {
        const parsed = await readLab(harness, `/lab?images=${urls.join(',')}`)
        if (parsed !== undefined) {
          for (const image of parsed.images ?? []) {
            const key = image.url.includes('dpr1') ? 'dpr1' : 'dpr2'
            if (measured[key] !== undefined) measured[key].decoded = image
          }
        }
      }
      for (const key of ['dpr1', 'dpr2']) {
        const m = measured[key]
        if (m?.decoded !== undefined) console.log(`${key}: hf=${m.decoded.hf?.toFixed(3)} lapVar=${m.decoded.lapVar?.toFixed(1)} pixels=${m.decoded.w}x${m.decoded.h}`)
      }
      return measured
    })
    if (resolution !== undefined) results.resolution = resolution

    // -----------------------------------------------------------------------
    const quality = await run('quality', async () => {
      // Each quality gets its own browser.
      //
      // Swapping the source on a live gateway looks like the cheaper way to do
      // this and is not: attach() calls the outgoing bridge's stop(), whose
      // Page.stopScreencast is issued without being awaited, so it can land
      // AFTER the incoming bridge has already started - and then nothing is
      // streaming at all. That is a real finding about the plugin rather than
      // about this measurement; see the report. A fresh harness per setting
      // measures the encoder instead of the swap.
      const rows = []
      let referenceBytes
      for (const quality of QUALITY_STEPS) {
        const q = await createHarness({ quality })
        try {
          const size = new PanelSize({ w: PANEL_W, h: PANEL_H, dpr: 1 })
          const client = new PanelClient(q.origin, () => size.hello())
          await q.openText()
          client.start()
          const warm = await waitForFirstFrame(client, 20000)
          if (!warm) { rows.push({ quality, warm: false }); continue }
          await sleep(800)

          // Bytes on a page that is NOT changing, so the only thing that differs
          // between rows is the encoder. The frame has to be caused, though: a
          // page sitting still emits nothing, and the newest picture on hand
          // would then still be from before the measurement started.
          const samples = []
          for (let i = 0; i < 3; i += 1) {
            const seenAt = client.lastJpegAt
            await q.driver.scroll(1)
            await sleep(260)
            await q.driver.scroll(-1)
            await sleep(400)
            if (client.lastJpegAt !== seenAt && client.lastJpeg !== undefined) samples.push(client.lastJpeg.length)
          }
          const staticBytes = samples.length === 0 ? 0 : samples.reduce((a, b) => a + b, 0) / samples.length
          const jpeg = client.lastJpeg === undefined ? undefined : Buffer.from(client.lastJpeg)

          // A lossless frame from the same pipeline at the same pixel size: the
          // ground truth for "how much did the encoder throw away". Taken while
          // the client is still attached, because a panel that stops polling is
          // a departure and a departure releases the viewport override - which
          // would hand the reference the browser's natural window size instead
          // of the panel's.
          if (referenceBytes === undefined) referenceBytes = await grabLosslessFrame(q.driver)

          // Throughput on a page repainting at ~30 Hz. This is where an expensive
          // encode shows up: Chrome only produces the next frame after the
          // previous one has been encoded and acknowledged, so a heavier quality
          // costs frames per second, not Host CPU.
          await q.driver.navigate(`${q.origin}/?anim`)
          await sleep(1800)
          q.probes.reset()
          const fpsStart = performance.now()
          const cpuStart = process.cpuUsage()
          await sleep(5000)
          const fpsEnd = performance.now()
          const cpuEnd = process.cpuUsage(cpuStart)
          const animFrames = q.probes.log.frames.filter(f => f.at >= fpsStart && f.at <= fpsEnd)
          const animBytes = animFrames.reduce((s, f) => s + f.bytes, 0) / Math.max(1, animFrames.length)
          const gaps = []
          for (let i = 1; i < animFrames.length; i += 1) gaps.push(animFrames[i].at - animFrames[i - 1].at)
          gaps.sort((a, b) => a - b)
          rows.push({
            quality,
            warm: true,
            stillSamples: samples.length,
            meanBytes: Math.round(staticBytes),
            bytesPerCssPx: staticBytes / (PANEL_W * PANEL_H),
            animFrames: animFrames.length,
            animFps: animFrames.length / ((fpsEnd - fpsStart) / 1000),
            animMeanBytes: Math.round(animBytes),
            animP95GapMs: gaps[Math.min(gaps.length - 1, Math.floor(gaps.length * 0.95))] ?? 0,
            nodeCpuMsOver5s: (cpuEnd.user + cpuEnd.system) / 1000,
            jpeg,
          })
          client.stop()
        } finally {
          await q.stop()
        }
      }

      // Decode everything at once, against the lossless capture, in the same
      // real Chrome that will decode it for the panel.
      const measured = rows
      const lab = await createHarness({ quality: 60 })
      try {
        const refUrl = referenceBytes === undefined ? undefined : lab.publish(referenceBytes, 'image/png', 'reference.png')
        const urls = []
        for (const m of measured) {
          if (m.jpeg === undefined) continue
          urls.push(lab.publish(m.jpeg, 'image/jpeg', `q${m.quality}.jpg`))
        }
        const parsed = refUrl === undefined || urls.length === 0
          ? undefined
          : await readLab(lab, `/lab?ref=${encodeURIComponent(refUrl)}&images=${urls.join(',')}`)
        if (parsed !== undefined) {
          for (const image of parsed.images ?? []) {
            const quality = Number(/q(\d+)\.jpg/.exec(image.url)?.[1])
            const entry = measured.find(m => m.quality === quality)
            if (entry === undefined) continue
            entry.decoded = image
            entry.hfRatioVsLossless = parsed.refHf > 0 ? image.hf / parsed.refHf : undefined
            entry.lapVarRatioVsLossless = parsed.refLapVar > 0 ? image.lapVar / parsed.refLapVar : undefined
          }
          measured.reference = { bytes: parsed.ref?.bytes, hf: parsed.refHf, lapVar: parsed.refLapVar, w: parsed.ref?.w, h: parsed.ref?.h }
        }

        row(['q', 'still KiB/frame', 'KiB/css-px', 'anim fps', 'anim KiB', 'p95 gap ms', 'HF vs lossless', 'PSNR dB', 'node cpu ms/5s'])
        for (const m of measured) {
          if (m.quality === undefined) continue
          if (m.warm !== true) {
            row([m.quality, 'NO FRAMES - the encoder was never measured', '', '', '', '', '', '', ''])
            continue
          }
          row([
            m.quality,
            (m.meanBytes / 1024).toFixed(1),
            m.bytesPerCssPx.toFixed(4),
            m.animFps.toFixed(1),
            (m.animMeanBytes / 1024).toFixed(1),
            m.animP95GapMs.toFixed(1),
            m.hfRatioVsLossless?.toFixed(3) ?? '-',
            m.decoded?.psnrVsRef?.toFixed(1) ?? '-',
            m.nodeCpuMsOver5s.toFixed(0),
          ])
        }
        if (measured.reference !== undefined && measured.reference.hf !== undefined) {
          console.log(`lossless reference: ${measured.reference.w}x${measured.reference.h}, ${(measured.reference.bytes / 1024).toFixed(1)} KiB, hf=${measured.reference.hf.toFixed(3)}, lapVar=${measured.reference.lapVar.toFixed(1)}`)
        }
        return measured
      } finally {
        await lab.stop()
      }
    })
    if (quality !== undefined) results.quality = quality
  } finally {
    const file = harness.writeArtifact('live-runtime.json', {
      recordedAt: new Date().toISOString(),
      revision,
      chrome: harness.executable,
      headless: harness.headless,
      panel: { w: PANEL_W, h: PANEL_H, dpr: PANEL_DPR },
      phaseSeconds: SECONDS / 1000,
      results,
    })
    console.log(`\nartifacts: ${ARTIFACT_DIR}`)
    console.log(`recorded:  ${file}`)
    await harness.stop()
  }
}

await main()