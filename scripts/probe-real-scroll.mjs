/**
 * Reproduce the "black curtain" on a REAL page, at the user's own dpr.
 *
 * ## What has been established by measurement, not by looking
 *
 * From the user's own screenshots, decoded pixel by pixel:
 *
 * - The dark region is **exactly one colour**, `rgb(56,56,56)`, with **zero** variation
 *   (100% of sampled pixels inside it carry that one value).
 * - It starts at a **hard edge** at the top of the mirrored viewport — the rows
 *   immediately above are pure white, with no gradient and no border.
 * - It spans the **full width** of the live viewport.
 * - It **grows downward** as the wheel is turned, eventually covering everything.
 *
 * A photograph of a scrolled page cannot have those properties. Scrolled content carries
 * detail; a flat, hard-edged, full-width rectangle is something PAINTED. So the question
 * is no longer "does the page scroll correctly" but "which layer paints that colour".
 *
 * ## Why the previous reproduction missed it
 *
 * An earlier probe scrolled the harness's own synthetic page, at dpr 1, waited 400 ms,
 * and inspected the newest frame — which is always the settled one. Its frames were
 * clean, and that result was reported as "the band is not in the frame". That conclusion
 * was drawn too early: it does not follow from a clean frame on a synthetic page that no
 * frame is ever bad on a real one.
 *
 * This probe removes each of those three differences in turn: a real site, the user's
 * dpr of 1.5, and EVERY frame captured during a sustained scroll rather than the last.
 *
 * @module
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ARTIFACT_DIR, createHarness, sleep } from './verify-live-harness.mjs'
import { BrowserDriver } from '../src/browser/driver.ts'

const URL_TO_TRY = process.env.SIDEBROWSER_URL ?? 'https://cn.bing.com/'
const DPR = Number(process.env.SIDEBROWSER_DPR ?? 1.5)
const STEPS = Number(process.env.SIDEBROWSER_STEPS ?? 6)

let harness
let driver
let disposeTap
try {
  // The harness exists for its HTTP plumbing; the browser it starts is unused here.
  harness = await createHarness({ quality: 80 })
  await harness.stop()
  harness = undefined

  // A browser of our own, at the user's dpr, with a throwaway profile.
  const { mkdtempSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const profile = mkdtempSync(join(tmpdir(), 'dsh-real-scroll-'))
  driver = new BrowserDriver({
    headless: true,
    deviceScaleFactor: DPR,
    userDataDir: profile,
    extraArgs: ['--window-size=564,900'],
  })
  await driver.ensureAttached()
  await driver.open(URL_TO_TRY)
  await sleep(4000)

  await driver.setDeviceMetrics({ width: 564, height: 900, deviceScaleFactor: DPR })
  await sleep(2500)

  const frames = []
  let capturing = false
  disposeTap = driver.onScreencastFrame(event => {
    if (!capturing) return
    frames.push(Buffer.from(event.data, 'base64'))
  })
  await driver.startScreencast({ format: 'jpeg', quality: 80 })
  await sleep(1200)

  let disposeSettle
  const dir = join(ARTIFACT_DIR, 'real-scroll')
  mkdirSync(dir, { recursive: true })

  for (let burst = 1; burst <= STEPS; burst += 1) {
    capturing = true
    for (let notch = 0; notch < 8; notch += 1) {
      await driver.dispatchMouse({ type: 'mouseWheel', x: 280, y: 450, deltaX: 0, deltaY: 300, button: 'none' })
      await sleep(20)
    }
    await sleep(150)
    capturing = false
    // THE DISTINCTION THAT MATTERS: give the compositor time to finish, then capture one
    // more frame. If the settled frame is normal and the mid-scroll ones are flat, this is
    // a capture-timing artifact. If the settled frame is ALSO flat, the page is stuck
    // unpainted and the cause is elsewhere.
    await sleep(1500)
    let settled = undefined
    disposeSettle = driver.onScreencastFrame(event => { settled = Buffer.from(event.data, 'base64') })
    await driver.dispatchMouse({ type: 'mouseWheel', x: 280, y: 450, deltaX: 0, deltaY: 1, button: 'none' })
    await sleep(900)
    disposeSettle?.()
    disposeSettle = undefined

    if (frames.length === 0) { console.log(`burst ${burst}: no frames`); continue }
    // Save the smallest and the largest: a large flat region compresses to far fewer
    // bytes than the same area of real content, so the outlier is the suspect.
    const sorted = [...frames].sort((a, b) => a.length - b.length)
    const smallest = sorted[0]
    const largest = sorted[sorted.length - 1]
    const tag = 'burst' + String(burst).padStart(2, '0')
    writeFileSync(join(dir, tag + '-small.jpg'), smallest)
    writeFileSync(join(dir, tag + '-large.jpg'), largest)
    if (settled !== undefined) writeFileSync(join(dir, tag + '-settled.jpg'), settled)
    console.log(`burst ${String(burst).padStart(2)}: ${frames.length} frames  bytes ${smallest.length}..${largest.length}`
      + `  | settled ${settled === undefined ? 'none' : settled.length + 'B'}`)
    frames.length = 0
  }

  console.log('frames written to: ' + dir)
} catch (error) {
  console.error(error instanceof Error ? error.stack : String(error))
  process.exitCode = 1
} finally {
  try { disposeTap?.() } catch { /* gone */ }
  try { await driver?.dispose() } catch { /* gone */ }
  try { await harness?.stop() } catch { /* gone */ }
}
