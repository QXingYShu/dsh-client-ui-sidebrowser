/**
 * The detector a scroll gate measures frames with, and the frame-facts reader.
 *
 * ## Why this criterion, and not a byte count
 *
 * The reported fault is a frame that is not a finished picture: a band of the
 * page's own background where content has not been drawn, sometimes with two
 * scroll positions visible at once. It is not necessarily a SMALL frame — the
 * user's own screenshots were 74 kB and 197 kB — so size alone cannot see it.
 * What can is the shape of the pixels: a run of consecutive rows that are each
 * one uniform colour, carrying the same colour across the whole run. A page
 * being scrolled cannot produce one, because scrolled content has detail.
 *
 * This is the same criterion the user's screenshots were measured with, copied
 * out of `.probe/banddetect-expr.js` rather than rewritten: `.probe/` is
 * gitignored machine-local scratch, so a gate may not reference it, and a
 * re-typed detector would be a different measurement wearing the same name.
 *
 * ## It must be self-tested before it is trusted
 *
 * A detector that reports "no band" is worthless until it has been shown to
 * report a band when one is present: several rounds of this investigation were
 * spent on measurements that could not fail. {@link bandDetectorSelfTest} is
 * therefore the first thing a caller runs, and it feeds the detector frames with
 * known answers.
 *
 * @module
 */

/**
 * Decode a base64 JPEG held in `window.__src` and measure its longest uniform run.
 *
 * Evaluated INSIDE a page, because decoding a JPEG is what a browser is for and
 * this process has no image decoder. Sampled every few columns rather than every
 * pixel: a band is a full-width feature and column sampling cannot miss one that
 * a human eye can see.
 */
export const BAND_DETECTOR_EXPRESSION = `(async () => {
  const img = new Image()
  img.src = window.__src
  try { await img.decode() } catch (e) { return JSON.stringify({ decodeFailed: true }) }
  const W = img.naturalWidth, H = img.naturalHeight
  const c = new OffscreenCanvas(W, H)
  const g = c.getContext('2d', { willReadFrequently: true })
  g.drawImage(img, 0, 0)
  const data = g.getImageData(0, 0, W, H).data
  const at = (x, y) => { const i = (y * W + x) * 4; return [data[i], data[i + 1], data[i + 2]] }
  const rowFlat = (y) => {
    const first = at(4, y)
    const stepX = Math.max(1, Math.floor(W / 60))
    let n = 0
    for (let x = 4; x < W - 4; x += stepX) {
      const p = at(x, y)
      if (Math.abs(p[0] - first[0]) > 2 || Math.abs(p[1] - first[1]) > 2 || Math.abs(p[2] - first[2]) > 2) return null
      n += 1
    }
    return n > 20 ? first : null
  }
  let best = { len: 0, from: 0, to: 0, colour: null }
  let runStart = -1, runColour = null, runLen = 0
  for (let y = 0; y < H; y += 1) {
    const col = rowFlat(y)
    if (col === null) { runStart = -1; runLen = 0; runColour = null; continue }
    const same = runColour !== null && Math.abs(col[0] - runColour[0]) <= 2 && Math.abs(col[1] - runColour[1]) <= 2 && Math.abs(col[2] - runColour[2]) <= 2
    if (runStart < 0 || !same) { runStart = y; runColour = col; runLen = 1 } else { runLen += 1 }
    if (runLen > best.len) best = { len: runLen, from: runStart, to: y, colour: runColour }
  }
  return JSON.stringify({ w: W, h: H, flatRun: best.len, from: best.from, to: best.to, colour: best.colour, pct: +(100 * best.len / H).toFixed(1) })
})()`

/** What the detector says about one frame. */
export class BandVerdict {
  /** Frame width in pixels, as the decoded image reports it. */
  width = 0
  /** Frame height in pixels. */
  height = 0
  /** The longest run of consecutive uniform rows, in rows. */
  run = 0
  /** That run as a percentage of the frame's height. */
  pct = 0
  /** The colour the run carried, as `[r, g, b]`, or null when there was none. */
  colour = null
  /** True when the image could not be decoded at all. */
  failed = false
}

/**
 * Build a judge that measures one base64 frame at a time.
 *
 * The judge drives a page through two evaluations per frame — set `window.__src`,
 * then run the detector — which is why it takes the page's `evaluate` rather than
 * a transport: a caller that already has a CDP session should not have to build
 * a second one to ask about pixels.
 * @param evaluate - runs one expression in the detector page and returns its value.
 * @returns a function measuring one base64 JPEG.
 */
export function createFrameJudge(evaluate) {
  return async (base64) => {
    await evaluate('window.__src = "data:image/jpeg;base64,' + base64 + '"')
    const raw = await evaluate(BAND_DETECTOR_EXPRESSION)
    const measured = JSON.parse(raw)
    const verdict = new BandVerdict()
    if (measured.decodeFailed === true) {
      verdict.failed = true
      return verdict
    }
    verdict.width = measured.w
    verdict.height = measured.h
    verdict.run = measured.flatRun
    verdict.pct = measured.pct
    verdict.colour = measured.colour
    return verdict
  }
}

/**
 * The mean per-channel difference between two frames, sampled, in RGB units.
 *
 * The measurement that answers "is this the same screen?". A capture parameter
 * that makes pictures complete is worthless if it also changes WHICH screen they
 * are of, and the two frames cannot be told apart by their size alone. Near zero
 * means the same screen — measured 0.9 between a settled capture and a
 * `captureBeyondViewport` capture at scrollY 2400 — while a different region of a
 * page like this one gives tens of units.
 *
 * Sampled every 8th row and every 4th column, which is plenty: the question is
 * "same screen or not", not "identical bytes".
 * @param evaluate - runs one expression in the detector page.
 * @param first - base64 JPEG of one frame.
 * @param second - base64 JPEG of the other.
 * @returns the mean difference as a number, or `undefined` when the two frames
 *   are not the same size and so cannot be compared at all.
 */
export async function rowDifference(evaluate, first, second) {
  await evaluate('window.__a = "data:image/jpeg;base64,' + first + '"')
  await evaluate('window.__b = "data:image/jpeg;base64,' + second + '"')
  const measured = await evaluate(`(async () => {
    const load = async (src) => { const i = new Image(); i.src = src; await i.decode(); return i }
    const [ia, ib] = [await load(window.__a), await load(window.__b)]
    if (ia.naturalWidth !== ib.naturalWidth || ia.naturalHeight !== ib.naturalHeight) return 'SIZE-MISMATCH'
    const W = ia.naturalWidth, H = ia.naturalHeight
    const c = new OffscreenCanvas(W, H)
    const g = c.getContext('2d', { willReadFrequently: true })
    g.drawImage(ia, 0, 0)
    const A = g.getImageData(0, 0, W, H).data
    g.clearRect(0, 0, W, H)
    g.drawImage(ib, 0, 0)
    const B = g.getImageData(0, 0, W, H).data
    let total = 0, rows = 0
    for (let y = 0; y < H; y += 8) {
      rows += 1
      for (let x = 0; x < W; x += 4) {
        const i = (y * W + x) * 4
        total += Math.abs(A[i] - B[i])
      }
    }
    return (total / rows / (W / 4)).toFixed(1)
  })()`)
  return measured === 'SIZE-MISMATCH' ? undefined : Number(measured)
}

/**
 * Draw a frame with a known band in it, for the detector's self-test.
 *
 * Synthesised in the page rather than shipped as a fixture image, so the "band"
 * the detector is asked to find is a band by construction and not a claim about
 * a file. The top `bandFraction` of the frame is one flat colour; everything
 * below it is noise, so a detector that reported the whole frame as flat would
 * fail this test as loudly as one that reported nothing.
 * @param evaluate - runs one expression in the detector page.
 * @param bandFraction - how much of the frame's height the band covers, 0..1.
 * @returns the frame as base64 JPEG.
 */
export async function syntheticFrame(evaluate, bandFraction) {
  const expression = `(() => {
    const W = 400, H = 800
    const c = new OffscreenCanvas(W, H)
    const g = c.getContext('2d')
    g.fillStyle = '#f8f8f8'
    g.fillRect(0, 0, W, Math.round(H * ${bandFraction}))
    const band = Math.round(H * ${bandFraction})
    for (let y = band; y < H; y += 4) {
      for (let x = 0; x < W; x += 4) {
        g.fillStyle = 'rgb(' + ((x * 7 + y * 13) % 256) + ',' + ((x * 11 + y * 3) % 256) + ',' + ((x * 5 + y * 17) % 256) + ')'
        g.fillRect(x, y, 4, 4)
      }
    }
    g.fillStyle = '#000'
    g.font = '20px monospace'
    g.fillText('content below the band', 12, H - 20)
    return c.convertToBlob({ type: 'image/jpeg', quality: 0.9 }).then(b => new Promise((resolve) => {
      const reader = new FileReader()
      reader.onload = () => resolve(String(reader.result).split(',')[1])
      reader.readAsDataURL(b)
    }))
  })()`
  return await evaluate(expression)
}
