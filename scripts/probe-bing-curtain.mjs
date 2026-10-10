/**
 * Does scrolled Bing produce a flat capture, and is the PAGE empty there or not?
 *
 * The user reproduces the reported curtain on Bing by scrolling: the simplest case is Bing,
 * where scrolling a certain amount brings it on. That makes it measurable on demand.
 *
 * A flat capture has two possible meanings needing opposite responses: the page genuinely is
 * a large empty dark area, or the renderer stopped painting while its DOM still holds
 * content. So each step records the capture AND what the DOM says at five heights of the
 * same viewport, and prints them together, with the two cases labelled separately.
 *
 * @module
 */
import { mkdtempSync, readFileSync, rmSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { WebSocket } from 'ws'

const here = dirname(fileURLToPath(import.meta.url))
const DETECT = readFileSync(join(here, '..', '.probe', 'colorexpr.js'), 'utf8')
const CHROME = process.env.SIDEBROWSER_CHROME ?? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const URL_TO_TRY = process.env.SIDEBROWSER_URL ?? 'https://cn.bing.com/'
const DPR = 1.5, W = 558, H = 831
const dir = '.probe/runtime/bing-curtain'
mkdirSync(dir, { recursive: true })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const profile = mkdtempSync(join(tmpdir(), 'dsh-bing-curtain-'))
const child = spawn(CHROME, ['--headless=new', '--remote-debugging-port=0', '--user-data-dir=' + profile,
  '--no-first-run', '--no-default-browser-check', '--force-device-scale-factor=' + DPR,
  '--window-size=1200,1400', 'about:blank'], { stdio: 'ignore' })
let wsUrl
const portFile = join(profile, 'DevToolsActivePort')
for (let i = 0; i < 200 && !wsUrl; i += 1) {
  await sleep(250)
  try {
    const port = readFileSync(portFile, 'utf8').split('\n')[0].trim()
    wsUrl = (await (await fetch('http://127.0.0.1:' + port + '/json/version')).json()).webSocketDebuggerUrl
  } catch {}
}
if (!wsUrl) { child.kill(); console.log('browser never started'); process.exit(1) }
const ws = new WebSocket(wsUrl)
let nextId = 1; const pending = new Map()
ws.on('message', (raw) => { const m = JSON.parse(raw.toString()); if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.reject(new Error(JSON.stringify(m.error))) : p.resolve(m.result) } })
const send = (method, params = {}, sid) => new Promise((res, rej) => {
  const id = nextId++; pending.set(id, { resolve: res, reject: rej })
  ws.send(JSON.stringify(sid ? { id, method, params, sessionId: sid } : { id, method, params }))
  setTimeout(() => { if (pending.delete(id)) rej(new Error(method + ' timeout')) }, 25000)
})
await new Promise((r) => ws.on('open', r))
const targets = await send('Target.getTargets')
const att = await send('Target.attachToTarget', { targetId: targets.targetInfos.find((x) => x.type === 'page').targetId, flatten: true })
const sid = att.sessionId
await send('Page.enable', {}, sid)
await send('Runtime.enable', {}, sid)
const read = async (e) => (await send('Runtime.evaluate', { expression: e, returnByValue: true }, sid)).result?.value

await send('Emulation.setScrollbarsHidden', { hidden: true }, sid).catch(() => {})
await send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: DPR, mobile: false }, sid)
await send('Page.navigate', { url: URL_TO_TRY }, sid)

for (let i = 0; i < 40; i += 1) {
  await sleep(1000)
  const s = await read('JSON.stringify({ h: document.documentElement.scrollHeight, t: document.body.innerText.length })')
  if (typeof s === 'string') {
    const d = JSON.parse(s)
    if (i % 8 === 7) console.log('  waiting... docH=' + d.h + ' text=' + d.t)
    if (d.h > H * 2.5) { console.log('feed is tall: docH=' + d.h + ' text=' + d.t); break }
  }
}

const judge = async (b64) => {
  await send('Runtime.evaluate', { expression: 'window.__src = "data:image/jpeg;base64,' + b64 + '"' }, sid)
  const o = await send('Runtime.evaluate', { expression: DETECT, awaitPromise: true, returnByValue: true }, sid)
  return typeof o.result?.value === 'string' ? JSON.parse(o.result.value) : null
}

const DOM = [
  '(() => {',
  '  const at = (y) => {',
  '    const e = document.elementFromPoint(Math.round(innerWidth / 2), Math.round(y))',
  '    if (!e) return null',
  '    const cs = getComputedStyle(e)',
  '    const hasText = (e.textContent || "").trim().length > 0',
  '    return e.tagName + "[" + cs.backgroundColor + "]" + (hasText ? "+" : "-")',
  '  }',
  '  return JSON.stringify({',
  '    vis: document.visibilityState,',
  '    docH: document.documentElement.scrollHeight,',
  '    text: document.body.innerText.length,',
  '    samples: [0.05, 0.25, 0.5, 0.75, 0.95].map((f) => at(Math.round(innerHeight * f))),',
  '  })',
  '})()',
].join('\n')

console.log('')
console.log('scrollY  capture   flat%  | vis      docH  text | DOM at 5 heights (+ = has text)')
let flatSteps = 0, emptySteps = 0, badSteps = 0, steps = 0
for (let step = 1; step <= 14; step += 1) {
  await send('Runtime.evaluate', { expression: 'window.scrollBy(0, 900)' }, sid)
  await sleep(900)
  const y = await read('Math.round(scrollY)')
  const cap = await send('Page.captureScreenshot', { format: 'jpeg', quality: 80 }, sid)
  const bytes = Buffer.from(cap.data, 'base64')
  const d = await judge(cap.data)
  const domRaw = await read(DOM)
  const dom = typeof domRaw === 'string' ? JSON.parse(domRaw) : null
  if (d === null || dom === null) continue
  steps += 1
  const flat = d.pct56 >= 25
  const empty = dom.text < 400
  if (flat) flatSteps += 1
  if (empty) emptySteps += 1
  if (flat) writeFileSync(join(dir, 'flat-' + String(y) + '.jpg'), bytes)
  console.log(String(y).padStart(7) + '  ' + String(bytes.length).padStart(7) + 'B  ' + String(d.pct56).padStart(5) + '%'
    + '  | ' + String(dom.vis).padEnd(8) + String(dom.docH).padStart(6) + String(dom.text).padStart(6)
    + ' | ' + dom.samples.join('  '))
  if (flat && !empty) { badSteps += 1; console.log('         ^^^ FLAT CAPTURE OVER A DOM WITH CONTENT: the renderer is not painting') }
  if (flat && empty) console.log('         ^^^ flat capture AND an almost-empty DOM: the page itself has nothing here')
}

ws.close(); child.kill()
await sleep(500)
try { rmSync(profile, { recursive: true, force: true }) } catch {}
console.log('')
console.log('steps: ' + steps + '   flat: ' + flatSteps + '   page-almost-empty: ' + emptySteps)
console.log('flat-with-content (a real fault): ' + badSteps)
console.log('frames in ' + dir)
