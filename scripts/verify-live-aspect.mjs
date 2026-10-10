/**
 * Acceptance gate for the live view: the picture must not be distorted.
 *
 * ## The defect this exists to catch
 *
 * The panel mirrors a real Chrome page into the sidebar box and draws the frame
 * with `object-fit: fill` (`src/client/sidebrowser.module.css`, `.liveFrame`).
 * `fill` is the right choice *only* while the picture's proportions are the
 * box's: one CSS pixel of the box is then the same number of page pixels
 * horizontally and vertically, so the scale is uniform and nothing is stretched.
 * The moment the two ratios disagree, `fill` becomes a distortion — which is
 * exactly what the user reported, and the loudest thing they reported:
 * **比例拉伸严重** (the picture is badly stretched) and **不会动态调整比例**
 * (the ratio does not adjust by itself).
 *
 * `docs/SESSION-HANDOFF.md` §6.1 traces the shipped case to a widened *width*
 * announced with an un-scaled *height*: the page was laid out 1280 x 800 while
 * the frame was stretched into a 564 x 900 box — 1.6:1 forced into 0.63:1, a
 * 127% error. The fix is `layoutViewportFor` in
 * `src/client/panel/live-surface.tsx`, which scales **both** dimensions by the
 * same factor so the announced ratio equals the box's.
 *
 * ## Why the existing gate could not see it
 *
 * `verify-live-quality.mjs` asserts resolution, flicker, cadence and JPEG
 * quality, and it passes 24/24 against a frame of *any* shape: a 1280 x 800
 * frame on a 564 x 900 box satisfies every one of its checks, because not one of
 * them compares the picture's proportions with the box's. That is the gap this
 * file fills. Its resolution check is deliberately re-asserted here in an
 * independent form (below), so a regression that "fixes" the ratio by shrinking
 * the capture fails two gates rather than zero.
 *
 * ## What is asserted
 *
 * 1. **Aspect agreement.** For each panel box, the delivered frame's true pixel
 *    size is read from the JPEG's own SOF marker — never from the packet header
 *    the Host believes it sent — and `frameWidth / frameHeight` must equal
 *    `boxWidth / boxHeight` within {@link ASPECT_TOLERANCE}. This is the direct
 *    assertion that `object-fit: fill` cannot distort.
 * 2. **Device pixels.** The frame must be the announced viewport multiplied by
 *    the panel's `dpr`, **exactly**. A ratio "fixed" by capturing smaller would
 *    show up as a ratio error here even if check 1 still passed, because the box
 *    the user sees did not get smaller.
 * 3. **The widening path.** The page is served a fixture wider than any layout
 *    width it can be given, so the Host reports a `contentWidth` beyond the box.
 *    The panel's widened announcement for that case —
 *    `layoutViewportFor({564, 900}, 1280)` = 1280 x 2043, the pair pinned in
 *    `tests/viewport-geometry.test.ts` — must still deliver the box's aspect
 *    ratio. A widened width with the *old* height is the exact regression that
 *    shipped, so a control scenario drives that pre-fix pair and asserts that
 *    this file's own arithmetic rejects it.
 * 4. **DPI variation.** The reported box is measured at dpr 1 and dpr 2, in a
 *    browser each, and the page's own `devicePixelRatio` is read back rather than
 *    assumed.
 *
 * ## Running it
 *
 *   pnpm run verify:live:aspect
 *
 * Exit code is 0 only when every check passed. Optional environment:
 *   SIDEBROWSER_CHROME    path to a Chrome/Chromium/Edge executable
 *
 * Headless only, by the project's hard rule (`docs/SESSION-HANDOFF.md` §12): this
 * gate must never put a window on the screen. `SIDEBROWSER_HEADLESS=0` is
 * deliberately not offered here.
 *
 * @module scripts/verify-live-aspect
 */
import {
  EXECUTABLE,
  HEADLESS,
  PanelClient,
  check,
  createHarness,
  ensureTab,
  readPageState,
  revisionStamp,
  section,
  sleep,
  tally,
  textPage,
  waitForFirstFrame,
} from './verify-live-harness.mjs'
import { LIVE_FRAME_PATH } from '../src/host/live-gateway.ts'

/**
 * The box the defect was reported on.
 *
 * 564 x 900 is the case in `docs/SESSION-HANDOFF.md` §6.1: the box the page was
 * stretched into, and the reason a widened 1280-wide layout with an un-scaled
 * 900 height was visible as distortion at all. It is the report's own number, so
 * it is the one this gate is anchored to.
 */
const REPORTED_BOX = { width: 564, height: 900 }

/**
 * The measured sidebar, from `docs/SESSION-HANDOFF.md` §10.1 and the existing
 * quality gate. A second, differently-shaped box is here because a ratio bug can
 * cancel out at one shape: 750 x 658 is 1.14:1 and 564 x 900 is 0.63:1, and a
 * single wrong constant cannot satisfy both.
 */
const MEASURED_BOX = { width: 750, height: 658 }

/**
 * The widest layout the panel will ask for: `MAX_LAYOUT_WIDTH_PX` in
 * `src/client/panel/live-surface.tsx`, an ordinary laptop width.
 */
const LAYOUT_WIDTH = 1280

/**
 * What the shipped panel announces for {@link REPORTED_BOX} once a page has been
 * given room: `900 * 1280 / 564 = 2042.55…`, rounded up the way
 * `layoutViewportFor` rounds.
 *
 * Restated rather than imported, and deliberately: that module is a `.tsx`
 * component tree with a CSS-module import, and this Node script cannot load it
 * (verified: `ERR_UNKNOWN_FILE_EXTENSION`). The function's own unit test is
 * `tests/viewport-geometry.test.ts`, which pins this exact pair. If that function
 * ever changes, this is the one constant to re-derive — and check 3 below is what
 * fails in the meantime, because it asserts the *ratio*, not this pair.
 */
const WIDENED = { width: 1280, height: 2043 }

/**
 * The pair the code shipped with before the fix: the widened width with the box's
 * original height. Driven as a **control**, never as an expectation — see the
 * widening section below.
 */
const PRE_FIX_PAIR = { width: 1280, height: 900 }

/**
 * How far the two ratios may disagree, as a fraction.
 *
 * Not a round number picked for comfort. The frame's height is
 * `round(boxHeight * width / boxWidth)` device pixels, so the largest honest
 * disagreement is the integer rounding of that height: up to half a pixel, which
 * is 0.5/2043 = 0.024% at the widened height and 0.5/900 = 0.056% for the box
 * itself. The run that established this gate measured exactly that: 0.022% on
 * the widened 1280x2043 frame (1280/2043 = 0.62653 against the box's 564/900 =
 * 0.62667), and 0.000% on every frame whose size the announcement named exactly.
 * 0.5% is about ten times that, which leaves room for a stray pixel of widget
 * sizing while staying nowhere near the shipped defect — that was off by **127%**,
 * and is driven as a control below precisely so the gap is a measurement rather
 * than a claim. A fraction of a percent, not the 5% that would let the real thing
 * through.
 */
const ASPECT_TOLERANCE = 0.005

/**
 * The ratios the reported box is measured at, each with the scenario that drives
 * it. A `dpr` change on a running screencast does not reach the encoder
 * (`docs/RUNTIME-FINDINGS.md` §2.3), so the two are two scenarios and therefore
 * two browsers.
 */
const DP_RATIOS = [
  { dpr: 1, scenario: 'reported' },
  { dpr: 2, scenario: 'reported@2x' },
]

/**
 * The page the widening scenarios are driven against.
 *
 * The harness expresses overflow nowhere: `textPage()` understands `?anim` and
 * nothing else (checked in the source, and confirmed by fetching `/?wide` — it
 * returns the anim-free text page). So the overflow is supplied here, through the
 * harness's own `pages` option, by taking the harness's `textPage()` and adding
 * one 1600-CSS-px block to it.
 *
 * 1600 rather than, say, 1000, so the page still overflows *after* the widening:
 * the layout is capped at 1280, a 1000-wide page would fit and the Host would
 * stop reporting `contentWidth`, and the "the page really is wider than the box"
 * evidence below would vanish for the widened case. The probe line, the resize
 * instrumentation and the fine-text body are the harness's own, unchanged, so
 * `readPageState` reads this page exactly as it reads the original.
 */
const WIDE_PAGE = textPage()
  .replace('</head>', '<style>#wide{width:1600px;height:60px;background:linear-gradient(90deg,#20242c,#2a2f3a)}</style></head>')
  .replace('<h1>', '<div id="wide"></div><h1>')

/**
 * The scenarios, in the order they run.
 *
 * One browser each, and that is not tidiness. Chrome fixes a screencast's frame
 * size when `Page.startScreencast` is issued, so a panel that changes size on a
 * *running* stream gets a re-laid-out page but not a re-encoded frame — measured
 * while building this gate: a panel that announced 700 x 400 mid-stream received
 * a 564 x 322 frame, i.e. the new page's proportions at the previous width. One
 * browser asked for two boxes would therefore report the first box's answer
 * twice, which is the same false negative the quality gate's resolution phase
 * exists to avoid (`docs/RUNTIME-FINDINGS.md` §2.3).
 */
const SCENARIOS = [
  {
    id: 'reported',
    label: 'reported box',
    box: REPORTED_BOX,
    announced: { width: REPORTED_BOX.width, height: REPORTED_BOX.height },
    dpr: 1,
    path: '/',
  },
  {
    id: 'measured',
    label: 'measured sidebar',
    box: MEASURED_BOX,
    announced: { width: MEASURED_BOX.width, height: MEASURED_BOX.height },
    dpr: 1,
    path: '/',
  },
  {
    id: 'widened',
    label: 'widened page',
    box: REPORTED_BOX,
    announced: WIDENED,
    dpr: 1,
    path: '/wide',
    pages: { '/wide': WIDE_PAGE },
  },
  {
    id: 'reported@2x',
    label: 'reported box at 2x',
    box: REPORTED_BOX,
    announced: { width: REPORTED_BOX.width, height: REPORTED_BOX.height },
    dpr: 2,
    path: '/',
  },
  {
    id: 'control',
    label: 'control: pre-fix pair',
    box: REPORTED_BOX,
    announced: PRE_FIX_PAIR,
    dpr: 1,
    path: '/wide',
    pages: { '/wide': WIDE_PAGE },
  },
]

/**
 * The relative disagreement between a frame's proportions and a box's.
 * @param {{width: number, height: number} | undefined} encoded - the frame's true SOF size.
 * @param {{width: number, height: number}} box - the panel box in CSS pixels.
 * @returns {number | undefined} `|frameRatio / boxRatio - 1|`, or undefined with no frame.
 */
function aspectError(encoded, box) {
  if (encoded === undefined || encoded.height === 0) return undefined
  return Math.abs((encoded.width / encoded.height) / (box.width / box.height) - 1)
}

/**
 * One line carrying the numbers the check is about, so a failure can be read
 * without opening anything.
 * @param {object} sample - one {@link measure} result.
 * @returns {string} the description.
 */
function describe(sample) {
  const head = `box ${sample.box.width}x${sample.box.height} css px @dpr ${sample.dpr}, announced ${sample.announced.width}x${sample.announced.height}`
  const encoded = sample.encoded
  if (encoded === undefined) return `${head}, NO FRAME`
  const frameRatio = encoded.width / encoded.height
  const boxRatio = sample.box.width / sample.box.height
  const distortion = (frameRatio / boxRatio - 1) * 100
  return `${head}, frame ${encoded.width}x${encoded.height} px, ratio ${frameRatio.toFixed(4)} vs ${boxRatio.toFixed(4)}, distortion ${distortion >= 0 ? '+' : ''}${distortion.toFixed(3)}%`
}

/**
 * Run one scenario in its own browser and return everything measured.
 *
 * The panel's own hello is what is replayed: {@link PanelClient} announces the
 * scenario's pair on every poll, exactly as the shipped surface announces what
 * `layoutViewportFor` gives it.
 *
 * The frame measured is the newest one whose `x-dsh-viewport` header names the
 * announced viewport — not simply the newest. A screencast emits one frame when
 * it starts and then only when the page repaints, so the newest can predate the
 * emulation that was supposed to size it, and a frame produced at some earlier
 * size is not evidence about the announcement under test. The header is the right
 * key because it reports the viewport in force when the frame was *encoded*
 * (`frameHeaders` in `src/host/live-gateway.ts`), not the one asked for after it.
 *
 * The pixel size itself always comes from the JPEG's own SOF marker, never from
 * the packet header: the header is what the Host believes it sent, and the
 * question here is what the encoder did.
 * @param {object} scenario - one entry of {@link SCENARIOS}.
 * @returns {Promise<object>} the measurement.
 */
async function measure(scenario) {
  const harness = await createHarness({
    quality: 60,
    ...(scenario.pages === undefined ? {} : { pages: scenario.pages }),
  })
  try {
    const url = `${harness.origin}${scenario.path}`
    await harness.driver.navigate(url)
    await sleep(600)
    await ensureTab(harness.driver, url)
    const panel = new PanelClient(harness.origin, () => ({
      w: scenario.announced.width,
      h: scenario.announced.height,
      dpr: scenario.dpr,
    }))
    panel.start()
    const warm = await waitForFirstFrame(panel, 25000)
    // Settle, then attribute the frame to the announcement it belongs to.
    //
    // A screencast emits one frame when it starts and then only when the page
    // repaints, so the newest frame can predate the emulation that was supposed to
    // size it — and a frame produced at some earlier size is not evidence about
    // the announcement under test. Attributing it anyway is precisely the false
    // negative `docs/RUNTIME-FINDINGS.md` §2.3 warns about, so the newest frame
    // whose header names the announced viewport is the one measured. That header
    // is the right key because it reports the viewport in force when the frame was
    // encoded (`frameHeaders` in `src/host/live-gateway.ts`), not the one asked
    // for afterwards.
    await sleep(2500)
    const expectedViewport = `${scenario.announced.width}x${scenario.announced.height}@${scenario.dpr}`
    const frame = panel.frames.filter(f => f.viewport === expectedViewport).at(-1)
    const page = await readPageState(harness.driver)

    // The Host's own report that the page wants more room than the box has. This
    // is the number the shipped panel's widening decision consumes
    // (`nextLayoutWidth` reads `contentWidth`), so reading it is what makes "this
    // scenario really is a wider-than-the-box page" an observation rather than an
    // assumption.
    //
    // Sent with NO w/h/dpr of its own, on purpose. The gateway merges a partial
    // request against the metrics already in force, so naming the box size here
    // would re-lay the page out at the box and undo the very layout under test —
    // the header would then honestly report a page that no longer overflows.
    let contentWidth
    try {
      const res = await fetch(`${harness.origin}${LIVE_FRAME_PATH}?since=999999&wait=800`, { headers: { Origin: harness.origin } })
      const raw = res.headers.get('x-dsh-content-width')
      contentWidth = raw === null ? undefined : Number(raw)
    } catch {
      contentWidth = undefined
    }
    panel.stop()

    return {
      scenario,
      label: scenario.label,
      box: scenario.box,
      announced: scenario.announced,
      dpr: scenario.dpr,
      warm,
      frames: panel.frames.length,
      errors: panel.errors,
      encoded: frame?.encoded,
      declared: frame?.declared,
      bytes: frame?.bytes,
      viewport: frame?.viewport,
      expectedViewport,
      page,
      contentWidth,
    }
  } finally {
    await harness.stop()
  }
}

const samples = new Map()
const run = async (id) => {
  const scenario = SCENARIOS.find(entry => entry.id === id)
  const sample = await measure(scenario)
  samples.set(id, sample)
  console.log(`  ${describe(sample)}`)
  return sample
}

try {
  const revision = revisionStamp()
  console.log(`source:  git ${revision.git}${revision.dirty ? ' (working tree modified)' : ''}`)
  console.log(`digests: ${Object.entries(revision.files).map(([k, v]) => `${k.split('/').pop()}=${v}`).join(' ')}`)
  console.log(`chrome:  ${EXECUTABLE}`)
  // Printed, not asserted: this is the project's hard rule and a run that broke it
  // should be visible in the log, but a deliberate headed run is the operator's call.
  console.log(`mode:    ${HEADLESS ? 'headless (nothing on screen)' : 'HEADED — a real window is on screen'}`)
  console.log(`panel:   reported ${REPORTED_BOX.width}x${REPORTED_BOX.height} css px, measured ${MEASURED_BOX.width}x${MEASURED_BOX.height} css px`)
  console.log(`layout:  widened to ${LAYOUT_WIDTH} css px -> ${WIDENED.width}x${WIDENED.height} css px (ratio preserved)`)

  // -----------------------------------------------------------------------
  // 1. Aspect agreement, on two differently-shaped boxes. This is the assertion
  //    that `object-fit: fill` cannot distort.
  section('aspect agreement: the frame must have the box\'s proportions')
  for (const id of ['reported', 'measured']) {
    const sample = await run(id)
    const encoded = sample.encoded
    const error = aspectError(encoded, sample.box)
    check(
      `${sample.label}: the pipeline is streaming before it is measured`,
      sample.warm && encoded !== undefined,
      `${sample.frames} frames, ${sample.errors} errors`,
    )
    check(
      `${sample.label}: a frame arrived carrying the announced viewport`,
      encoded !== undefined,
      encoded === undefined
        ? `no frame whose header names ${sample.expectedViewport} arrived (${sample.frames} frames total, ${sample.errors} errors)`
        : `frame ${encoded.width}x${encoded.height} carries ${String(sample.viewport)}`,
    )
    check(
      `${sample.label}: frame W/H equals box W/H within ${(ASPECT_TOLERANCE * 100).toFixed(1)}%`,
      error !== undefined && error <= ASPECT_TOLERANCE,
      encoded === undefined
        ? 'no frame arrived'
        : `frame ratio ${(encoded.width / encoded.height).toFixed(4)} vs box ratio ${(sample.box.width / sample.box.height).toFixed(4)}, off by ${((error ?? 1) * 100).toFixed(3)}% (bar ${(ASPECT_TOLERANCE * 100).toFixed(1)}%)`,
    )
    // The independent restatement of the quality gate's resolution check, so the
    // same regression is caught by two gates rather than none. Exact, no slack:
    // 1:1 into the panel's backbuffer means exactly the ratio the panel asked for.
    const expectedWidth = sample.announced.width * sample.dpr
    check(
      `${sample.label}: the frame carries the announced viewport's device pixels (${expectedWidth}px wide), not a shrunken capture`,
      encoded !== undefined && encoded.width === expectedWidth && encoded.height === sample.announced.height * sample.dpr,
      encoded === undefined
        ? 'no frame arrived'
        : `frame ${encoded.width}x${encoded.height}, expected ${expectedWidth}x${sample.announced.height * sample.dpr}`,
    )
    // The other half of the same honesty question, and the one §5.3 of the
    // handoff calls "the frame header was lying": the packet header is metadata
    // the Host writes, so it can disagree with the picture the encoder produced.
    // A panel that sizes its box from the header would then be told the wrong
    // shape even though the JPEG was fine.
    check(
      `${sample.label}: the packet header agrees with the encoded picture`,
      encoded !== undefined && sample.declared !== undefined && sample.declared.width === encoded.width && sample.declared.height === encoded.height,
      `header ${sample.declared?.width}x${sample.declared?.height} vs JPEG SOF ${encoded?.width}x${encoded?.height}`,
    )
  }

  // -----------------------------------------------------------------------
  // 2. The widening path. The regression that shipped was a widened width with an
  //    un-scaled height, so this is the most valuable check in the file.
  section('the widening path: a widened page must not stretch')
  const widened = await run('widened')
  const widenedEncoded = widened.encoded
  const widenedError = aspectError(widenedEncoded, widened.box)
  check(
    'the widening scenario really is a page wider than the box',
    widened.contentWidth !== undefined && widened.contentWidth > widened.box.width,
    `Host reported x-dsh-content-width ${String(widened.contentWidth)} against a ${widened.box.width}px box (1600px fixture)`,
  )
  check(
    'the widened frame arrived carrying the announced widened viewport',
    widenedEncoded !== undefined,
    widenedEncoded === undefined
      ? `no frame whose header names ${widened.expectedViewport} arrived (${widened.frames} frames total, ${widened.errors} errors)`
      : `frame ${widenedEncoded.width}x${widenedEncoded.height} carries ${String(widened.viewport)}`,
  )
  check(
    'the widened frame is wider than the box, so the layout was not silently shrunk back to it',
    widenedEncoded !== undefined && widenedEncoded.width >= widened.announced.width * widened.dpr,
    widenedEncoded === undefined
      ? 'no frame arrived'
      : `frame ${widenedEncoded.width}px wide vs announced ${widened.announced.width * widened.dpr}px and box ${widened.box.width}px`,
  )
  // THE regression check: the widened height has to have grown with the width, or
  // 1.42:1 is stretched into a 0.63:1 box by `object-fit: fill`.
  check(
    'a widened frame still has the box\'s aspect ratio (the height grew with the width)',
    widenedError !== undefined && widenedError <= ASPECT_TOLERANCE,
    widenedEncoded === undefined
      ? 'no frame arrived'
      : `frame ratio ${(widenedEncoded.width / widenedEncoded.height).toFixed(4)} vs box ratio ${(widened.box.width / widened.box.height).toFixed(4)}, off by ${((widenedError ?? 1) * 100).toFixed(3)}% (bar ${(ASPECT_TOLERANCE * 100).toFixed(1)}%)`,
  )
  check(
    'a widened frame still carries the announced viewport\'s device pixels',
    widenedEncoded !== undefined && widenedEncoded.width === widened.announced.width * widened.dpr,
    widenedEncoded === undefined
      ? 'no frame arrived'
      : `frame ${widenedEncoded.width}x${widenedEncoded.height}, expected ${widened.announced.width * widened.dpr}x${widened.announced.height * widened.dpr}`,
  )

  // The control. A gate is only worth its red when the thing it guards would
  // really have failed it, and the pre-fix pair is the exact defect — so it is
  // driven through the same browser, the same page and the same arithmetic, and
  // the check passes when the arithmetic *rejects* it. Nothing here asserts that
  // the pre-fix pair is shipped behaviour; it asserts that this file has teeth.
  const control = await run('control')
  const controlEncoded = control.encoded
  const controlError = aspectError(controlEncoded, control.box)
  check(
    'control: the pre-fix pair (widened width, original height) reached the encoder',
    controlEncoded !== undefined && controlEncoded.width === PRE_FIX_PAIR.width && controlEncoded.height === PRE_FIX_PAIR.height,
    controlEncoded === undefined
      ? `no frame whose header names ${control.expectedViewport} arrived (${control.frames} frames total, ${control.errors} errors)`
      : `frame ${controlEncoded.width}x${controlEncoded.height}, expected ${PRE_FIX_PAIR.width}x${PRE_FIX_PAIR.height}`,
  )
  check(
    'control: this gate\'s own arithmetic rejects the pre-fix pair',
    controlError !== undefined && controlError > ASPECT_TOLERANCE,
    controlEncoded === undefined
      ? 'no frame arrived'
      : `off by ${((controlError ?? 0) * 100).toFixed(3)}% (bar ${(ASPECT_TOLERANCE * 100).toFixed(1)}%) — the shipped defect, and this gate would have called it FAIL`,
  )

  // -----------------------------------------------------------------------
  // 4. DPI variation. A dpr change on a *running* screencast does not reach the
  //    encoder (`docs/RUNTIME-FINDINGS.md` §2.3), so each ratio is its own
  //    browser — and the page's own devicePixelRatio is read back rather than
  //    assumed, because "the frame got bigger" and "the page thinks it is at 2x"
  //    are two different facts and only the second one is what was asked for.
  section('dpi: the aspect must hold at dpr 1 and dpr 2')
  const oneX = samples.get('reported')
  const twoX = await run('reported@2x')
  const twoXEncoded = twoX.encoded
  const twoXError = aspectError(twoXEncoded, twoX.box)
  for (const entry of DP_RATIOS) {
    const sample = samples.get(entry.scenario)
    check(
      `at dpr=${entry.dpr} the aspect holds at that ratio`,
      sample !== undefined && aspectError(sample.encoded, sample.box) !== undefined && aspectError(sample.encoded, sample.box) <= ASPECT_TOLERANCE,
      sample === undefined
        ? `no sample for scenario ${entry.scenario}`
        : describe(sample),
    )
  }
  check(
    'at dpr=2 the page is emulated at 2x',
    twoX.page.dpr === 2,
    `the page reports devicePixelRatio ${String(twoX.page.dpr)}, laid out ${String(twoX.page.width)}x${String(twoX.page.height)}`,
  )
  check(
    'at dpr=2 the frame arrived carrying the announced viewport',
    twoXEncoded !== undefined,
    twoXEncoded === undefined
      ? `no frame whose header names ${twoX.expectedViewport} arrived (${twoX.frames} frames total, ${twoX.errors} errors)`
      : `frame ${twoXEncoded.width}x${twoXEncoded.height} carries ${String(twoX.viewport)}`,
  )
  check(
    'at dpr=2 frame W/H equals box W/H',
    twoXError !== undefined && twoXError <= ASPECT_TOLERANCE,
    twoXEncoded === undefined
      ? 'no frame arrived'
      : `frame ratio ${(twoXEncoded.width / twoXEncoded.height).toFixed(4)} vs box ratio ${(twoX.box.width / twoX.box.height).toFixed(4)}, off by ${((twoXError ?? 1) * 100).toFixed(3)}% (bar ${(ASPECT_TOLERANCE * 100).toFixed(1)}%)`,
  )
  check(
    'a 2x panel is not being shown a 1x picture stretched over it',
    twoXEncoded !== undefined && oneX?.encoded !== undefined && twoXEncoded.width === oneX.encoded.width * 2 && twoXEncoded.height === oneX.encoded.height * 2,
    twoXEncoded === undefined || oneX?.encoded === undefined
      ? 'a frame is missing from one of the two ratios'
      : `dpr1 ${oneX.encoded.width}x${oneX.encoded.height} -> dpr2 ${twoXEncoded.width}x${twoXEncoded.height}`,
  )
  check(
    'at dpr=2 the frame carries the announced viewport\'s device pixels',
    twoXEncoded !== undefined && twoXEncoded.width === twoX.announced.width * 2 && twoXEncoded.height === twoX.announced.height * 2,
    twoXEncoded === undefined
      ? 'no frame arrived'
      : `frame ${twoXEncoded.width}x${twoXEncoded.height}, expected ${twoX.announced.width * 2}x${twoX.announced.height * 2}`,
  )
} catch (error) {
  check('the run completed without throwing', false, error instanceof Error ? error.stack : String(error))
} finally {
  // Each scenario's browser is torn down inside `measure`'s own `finally`, so a
  // check that threw cannot leave a Chrome or a tab behind.
  const { failures } = tally()
  process.exit(failures === 0 ? 0 : 1)
}
