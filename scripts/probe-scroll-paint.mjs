/**
 * Does fast scrolling make the SCREENCAST capture unpainted area?
 *
 * ## Why this exists
 *
 * The user's screenshots were measured rather than eyeballed, and they say something
 * specific: the dark region is a SINGLE flat colour covering ~99% of each row it
 * occupies, starting at the top of the live viewport and growing downward until it has
 * swallowed the view. A photograph of a scrolled page cannot look like that — scrolled
 * content moves, it does not flatten into one uniform value.
 *
 * A flat rectangle where content should be is the signature of a compositor tile that has
 * not been rasterised yet. Chrome's screencast captures the compositor's surface as it is,
 * so a fast scroll that outruns rasterisation can hand the encoder an area that is still
 * the surface's clear colour.
 *
 * ## Why the earlier probe missed it
 *
 * It scrolled four notches, slept 400 ms, and then looked at the NEWEST frame — which is
 * always the settled one. The defect is transient by nature: it exists only while the
 * compositor is behind. This probe instead captures EVERY frame that arrives during a
 * sustained fast scroll and reports the distribution, so a single bad frame among fifty
 * good ones cannot hide.
 *
 * ## What each outcome means
 *
 * - **Bad frames present** -> the fault is upstream of the panel, in the screencast path,
 *   and the fix belongs in the Host (pace the scroll, or wait for a settled frame).
 * - **No bad frames** -> the frames are fine and the panel is drawing them wrong, which
 *   points at the client's own compositing.
 *
 * Usage:
 *   node --experimental-transform-types scripts/probe-scroll-paint.mjs
 *
 * Optional environment:
 *   SIDEBROWSER_STEPS   scroll bursts (default 10)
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
  sleep,
} from './verify-live-harness.mjs'

/** A page whose raster work is heavy enough to fall behind a fast scroll. */
function heavyPage() {
  // A large inline SVG is deliberate: it forces real rasterisation on every scroll step
  // rather than a cheap texture blit, which is what makes the compositor fall behind.
  const rows = Array.from({ length: 400 }, (_, i) => {
    const hue = (i * 7) % 360
    return `<section style="height:120px;background:hsl(${hue} 60% 45%);border-bottom:2px solid #000">
      <svg width="100%" height="118" xmlns="http://www.w3.org/2000/svg">
        <defs><pattern id="p${i}" width="24" height="24" patternUnits="userSpaceOnUse">
          <circle cx="12" cy="12" r="9" fill="hsl(${(hue + 180) % 360} 70% 30%)"/>
          <rect x="2" y="2" width="6" height="6" fill="#fff" opacity="0.7"/>
        </pattern></defs>
        <rect width="100%" height="100%" fill="url(#p${i})"/>
        <text x="20" y="70" font-size="44" fill="#000">row ${i}</text>
      </svg></section>`
  }).join('')
  return `<!doctype html><html><head><meta charset="utf-8"><title>heavy</title>
<style>html,body{margin:0;padding:0;background:#14161a}</style></head><body>${rows}</body></html>`
}

const STEPS = Number(process.env.SIDEBROWSER_STEPS ?? 10)

let harness
let disposeTap
try {
  harness = await createHarness({ quality: 80, pages: { '/heavy': heavyPage() } })
  const { driver } = harness
  await driver.open(`${harness.origin}/heavy`)
  await sleep(1200)

  /** Every frame that arrives while the feet are down, with its bytes. */
  const captured = []
  let capturing = false
  disposeTap = driver.onScreencastFrame(event => {
    if (!capturing) return
    captured.push({ jpeg: Buffer.from(event.data, 'base64'), at: Date.now() })
  })

  const size = new PanelSize({ w: 564, h: 900, dpr: 1 })
  const client = new PanelClient(harness.origin, () => size.hello())
  client.start()
  await sleep(1000)

  const dir = join(ARTIFACT_DIR, 'scroll-paint')
  mkdirSync(dir, { recursive: true })

  /** Fraction of rows in the middle band that are a single flat colour. */
  const flatness = (jpeg) => {
    // Cheap proxy on the compressed bytes: a frame that is mostly ONE flat colour
    // compresses to far fewer bytes than the same area full of pattern.
    return jpeg.length
  }

  for (let burst = 1; burst <= STEPS; burst += 1) {
    capturing = true
    // Six fast notches with almost no gap: the compositor is given no time to settle.
    for (let notch = 0; notch < 6; notch += 1) {
      await driver.dispatchMouse({ type: 'mouseWheel', x: 280, y: 400, deltaX: 0, deltaY: 400, button: 'none' })
      await sleep(16)
    }
    await sleep(120)
    capturing = false
    await sleep(700)

    if (captured.length === 0) { console.log(`burst ${burst}: no frames`); continue }
    const sizes = captured.map(c => flatness(c.jpeg))
    const min = Math.min(...sizes)
    const max = Math.max(...sizes)
    const smallest = captured[sizes.indexOf(min)]
    const name = `burst${String(burst).padStart(2, '0')}-min.jpg`
    writeFileSync(join(dir, name), smallest.jpeg)
    // A frame carrying a large unpainted area compresses far below its neighbours.
    const suspect = min < max * 0.45
    console.log(`burst ${String(burst).padStart(2)}: ${captured.length} frames, bytes ${min}..${max}`
      + (suspect ? `  <-- SUSPECT (${name})` : ''))
    captured.length = 0
  }

  client.stop()
  console.log('frames written to: ' + dir)
} catch (error) {
  console.error(error instanceof Error ? error.stack : String(error))
  process.exitCode = 1
} finally {
  try { disposeTap?.() } catch { /* already gone */ }
  try { await harness?.stop() } catch { /* already gone */ }
}
