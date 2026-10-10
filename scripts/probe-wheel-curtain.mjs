/**
 * Where does the "black curtain" come from when the wheel is scrolled?
 *
 * ## The report
 *
 * 「向下滚动鼠标滚轮时，有概率出现这种情况，滚滚轮导致把页面滚没了。」
 * The screenshots are unambiguous: the picture does not simply scroll up. It acquires a
 * growing dark band along its TOP edge, and the band then swallows the whole view. The
 * panel chrome around it — toolbar, tab strip, the 「已连接」 line — does not move. That
 * single observation rules out the explanation the previous fix was built on: nothing in
 * the surrounding document is scrolling, so making `preventDefault` unconditional cannot
 * have been addressing this symptom.
 *
 * ## The candidates this probe separates
 *
 * 1. **In the frame.** The screencast itself produces a picture with a dark band, because
 *    the page is scrolled somewhere Chrome composites unpainted tiles while the newly
 *    exposed area fills in.
 * 2. **In the panel.** The frame is correct and the surface draws it wrong — an image
 *    taller than its box, a stale `object-fit`, a compositing layer the crossfade left
 *    behind.
 *
 * ## Method
 *
 * The wheel is dispatched through the same driver path the panel uses, and at every step
 * the newest frame's JPEG is written to disk so the picture can be LOOKED at rather than
 * only counted. Alongside it, the page reports where it actually scrolled to.
 *
 * A frame with a band and a page whose `scrollY` is sane together mean the fault is in the
 * encoder or the compositor; a frame with no band means the fault is in the panel, and the
 * saved JPEGs say which without anyone having to reproduce it by hand.
 *
 * Usage:
 *   node --experimental-transform-types scripts/probe-wheel-curtain.mjs
 *
 * Optional environment:
 *   SIDEBROWSER_CHROME    path to a Chrome/Chromium/Edge executable
 *   SIDEBROWSER_STEPS     scroll steps to take (default 8)
 *
 * @module
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  ARTIFACT_DIR,
  PanelClient,
  PanelSize,
  createHarness,
  jpegSize,
  sleep,
} from './verify-live-harness.mjs'

const STEPS = Number(process.env.SIDEBROWSER_STEPS ?? 8)

/** Mean brightness of a JPEG without decoding it, as a cheap banding signal. */
const meanByte = (buf) => {
  let sum = 0
  for (let i = 0; i < buf.length; i += 1) sum += buf[i]
  return sum / buf.length
}

let harness
let disposeTap
try {
  harness = await createHarness({ quality: 80 })
  const { driver } = harness
  await driver.open(`${harness.origin}/`)
  await sleep(700)

  // Subscribe to the raw stream so the BYTES are available: a second CDP session
  // receives the same notification with no payload, so this tap is the only place the
  // picture exists before the gateway re-encodes it into its own packet.
  let latest = undefined
  disposeTap = driver.onScreencastFrame(event => {
    latest = { jpeg: Buffer.from(event.data, 'base64'), metadata: event.metadata, at: Date.now() }
  })

  // The panel's own discipline, so the Host lays the page out as it does in production.
  const size = new PanelSize({ w: 564, h: 900, dpr: 1 })
  const client = new PanelClient(harness.origin, () => size.hello())
  client.start()
  await sleep(900)

  const dir = join(ARTIFACT_DIR, 'wheel-curtain')
  mkdirSync(dir, { recursive: true })

  /** Ask the page where it thinks it is. */
  const scrollState = async () => {
    const value = await driver.evaluate('({ y: Math.round(window.scrollY), h: document.documentElement.scrollHeight, vh: window.innerHeight })')
      .catch(() => undefined)
    return value ?? { y: -1, h: -1, vh: -1 }
  }

  const rows = []
  for (let step = 0; step <= STEPS; step += 1) {
    if (step > 0) {
      // Four notches per step: the shape a real wheel produces.
      for (let notch = 0; notch < 4; notch += 1) {
        await driver.dispatchMouse({ type: 'mouseWheel', x: 280, y: 400, deltaX: 0, deltaY: 240, button: 'none' })
        await sleep(80)
      }
      await sleep(400)
    }

    const state = await scrollState()
    if (latest === undefined) { console.log(`step ${step}: no frame yet, scrollY=${state.y}`); continue }
    const jpeg = latest.jpeg
    const encoded = jpegSize(jpeg)
    const file = join(dir, `step${String(step).padStart(2, '0')}.jpg`)
    writeFileSync(file, jpeg)
    rows.push({ step, bytes: jpeg.length, encoded, mean: Math.round(meanByte(jpeg)), ...state, file })
    console.log(`step ${String(step).padStart(2)}: jpeg ${encoded?.width}x${encoded?.height} ${jpeg.length}B mean=${Math.round(meanByte(jpeg))} scrollY=${state.y}/${state.h} vh=${state.vh}`)
  }

  client.stop()
  const out = join(ARTIFACT_DIR, 'wheel-curtain.json')
  writeFileSync(out, JSON.stringify({ rows }, null, 2))
  console.log('recorded: ' + out)
  console.log('frames written to: ' + dir)
} catch (error) {
  console.error(error instanceof Error ? error.stack : String(error))
  process.exitCode = 1
} finally {
  try { disposeTap?.() } catch { /* already gone */ }
  try { await harness?.stop() } catch { /* already gone */ }
}
