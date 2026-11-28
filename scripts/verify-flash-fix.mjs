// Does the shipped pipeline still flash? Runs the real ScreenshotStream against
// a real Chrome and asks the screencast what the panel would have been shown.
//
// The fault being hunted: the 1 Hz PNG capture made Chrome rasterise the page
// to serve a beyond-viewport clip, and the screencast pushed that half-drawn
// surface to the panel - cards white, layout intact. On an idle page that was
// 16 of 32 frames. This script is the same measurement against the shipped
// code, and it also proves it has a denominator: the pre-fix shape must still
// produce thin frames in the very same run, or a zero here means nothing.

import { spawn } from 'node:child_process'
import { mkdirSync, rmSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readFile } from 'node:fs/promises'
import WebSocket from 'ws'
import { ScreenshotStream } from '../src/browser/screenshot-stream.ts'
import { BrowserDriver } from '../src/browser/driver.ts'

const OUT = join(process.cwd(), '.probe', 'runtime', 'flash-fix')
mkdirSync(OUT, { recursive: true })
const CHROME = process.env.SIDEBROWSER_CHROME ?? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const PAGE = process.env.PAGE ?? 'https://cn.bing.com/'
const PHASE_MS = Number(process.env.PHASE_MS ?? 14_000)
const DSF = 1.5
const VIEW = { width: 512, height: 302 }
const sleep = ms => new Promise(r => setTimeout(r, ms))

const checks = []
const check = (ok, label, detail) => {
  checks.push({ ok, label, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail === undefined ? '' : `  | ${detail}`}`)
}

class Cdp {
  #ws; #id = 0; #pending = new Map(); #listeners = new Set()
  static async open(url) {
    const c = new Cdp()
    c.#ws = new WebSocket(url, { perMessageDeflate: false, maxPayload: 256 * 1024 * 1024 })
    await new Promise((res, rej) => { c.#ws.once('open', res); c.#ws.once('error', rej) })
    c.#ws.on('message', raw => {
      const f = JSON.parse(raw.toString())
      if (f.id !== undefined) {
        const p = c.#pending.get(f.id); if (p === undefined) return
        c.#pending.delete(f.id)
        if (f.error !== undefined) p.reject(new Error(`${f.error.message} (${f.error.code})`)); else p.resolve(f.result ?? {})
        return
      }
      for (const l of c.#listeners) l(f)
    })
    return c
  }
  send(method, params = {}, sessionId) {
    const id = ++this.#id
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject })
      this.#ws.send(JSON.stringify({ id, method, params, ...(sessionId === undefined ? {} : { sessionId }) }))
    })
  }
  on(l) { this.#listeners.add(l) }
  off(l) { this.#listeners.delete(l) }
  close() { this.#ws.close() }
}

const profile = mkdtempSync(join(tmpdir(), 'dsh-flash-fix-'))
const child = spawn(CHROME, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
  '--no-first-run', '--no-default-browser-check', `--force-device-scale-factor=${DSF}`, 'about:blank'], { stdio: 'ignore' })

async function endpoint() {
  for (let i = 0; i < 200; i += 1) {
    try {
      const [port, path] = (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).trim().split('\n')
      return { port: Number(port), url: `ws://127.0.0.1:${port}${path}` }
    } catch { /* not yet */ }
    await sleep(100)
  }
  throw new Error('no debugging port')
}

let cdp
let driver
try {
  const found = await endpoint()
  cdp = await Cdp.open(found.url)
  const { targetInfos } = await cdp.send('Target.getTargets')
  const page = targetInfos.find(t => t.type === 'page')
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: page.targetId, flatten: true })
  await cdp.send('Page.enable', {}, sessionId)
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: VIEW.width, height: VIEW.height, deviceScaleFactor: DSF, mobile: false }, sessionId)
  await cdp.send('Page.navigate', { url: PAGE }, sessionId)
  await sleep(8_000)

  const frames = []
  const onFrame = f => {
    if (f.method !== 'Page.screencastFrame') return
    frames.push(Buffer.from(f.params.data, 'base64'))
    void cdp.send('Page.screencastFrameAck', { sessionId: f.params.sessionId }, sessionId).catch(() => {})
  }
  cdp.on(onFrame)
  await cdp.send('Page.startScreencast', {
    format: 'jpeg', quality: 85, maxWidth: VIEW.width * DSF, maxHeight: VIEW.height * DSF, everyNthFrame: 1,
  }, sessionId)
  await sleep(1_200)

  // The real driver, the real stream: this is the shipped 1 Hz pipeline.
  driver = new BrowserDriver({ port: found.port, userDataDir: profile, headless: true, executablePath: CHROME })
  // A fresh driver has no tab until it attaches; without this the stream throws
  // `no-tab` on every tick and records no frames at all.
  await driver.ensureAttached()
  const tabs = await driver.listTabs()
  check(tabs.length > 0, 'the driver attached to the page it should capture', `${tabs.length} tab(s)`)
  const stream = new ScreenshotStream(driver, { intervalMs: 1_000, scale: 1, onError: () => undefined })
  frames.length = 0
  stream.start()
  const started = Date.now()
  while (Date.now() - started < PHASE_MS) await sleep(200)
  stream.stop()

  const sizes = frames.map(b => b.length).sort((a, b) => a - b)
  const median = sizes.length ? sizes[Math.floor(sizes.length / 2)] : 0
  const thin = frames.filter(b => b.length < median * 0.7)
  console.log(`shipped pipeline: ${frames.length} frames, median ${median} B, thin ${thin.length}`)
  check(frames.length >= 5, 'the shipped pipeline produced frames to judge', `${frames.length} frames`)
  check(thin.length === 0, 'the shipped 1 Hz capture no longer hands the panel half-drawn frames', `${thin.length} of ${frames.length} thin (median ${median} B)`)
  if (thin.length) writeFileSync(join(OUT, 'thin-shipped.jpg'), thin[0])

  // Denominator: the shape it replaced must still misbehave in this same run,
  // or the zero above is a zero about nothing.
  const legacy = async () => {
    frames.length = 0
    const until = Date.now() + 9_000
    let timer
    timer = setInterval(() => {
      void cdp.send('Page.captureScreenshot', {
        format: 'png', fromSurface: true, captureBeyondViewport: true,
        clip: { x: 0, y: 0, width: VIEW.width, height: VIEW.height, scale: 1 },
      }, sessionId).catch(() => {})
    }, 1_000)
    timer.unref?.()
    while (Date.now() < until) await sleep(200)
    clearInterval(timer)
    await sleep(400)
    return frames.slice()
  }
  const legacyFrames = await legacy()
  const lsizes = legacyFrames.map(b => b.length).sort((a, b) => a - b)
  const lmedian = lsizes.length ? lsizes[Math.floor(lsizes.length / 2)] : 0
  const lthin = legacyFrames.filter(b => b.length < lmedian * 0.7)
  console.log(`the shape it replaced: ${legacyFrames.length} frames, median ${lmedian} B, thin ${lthin.length}`)
  check(legacyFrames.length >= 3, 'the comparison shape produced frames too', `${legacyFrames.length} frames`)
  check(lthin.length > 0, 'and it still mangles them, so the zero above is a measurement', `${lthin.length} of ${legacyFrames.length} thin`)
  if (lthin.length) writeFileSync(join(OUT, 'thin-legacy.jpg'), lthin[0])

  const failed = checks.filter(c => !c.ok).length
  console.log('')
  console.log(failed === 0 ? `ALL ${checks.length} CHECKS PASSED` : `${failed} CHECK(S) FAILED`)
  process.exitCode = failed === 0 ? 0 : 1
} finally {
  try { await driver?.dispose() } catch { /* adopted nothing */ }
  try { cdp?.close() } catch { /* gone */ }
  child.kill()
  await sleep(700)
  try { rmSync(profile, { recursive: true, force: true }) } catch { /* locked */ }
  console.log('[cleaned]')
}
