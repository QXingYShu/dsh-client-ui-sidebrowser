/**
 * Gate: a streamed tab that Chrome stops compositing produces no frames, and activating it
 * restores them - and a frozen page provides the control that makes that zero meaningful.
 *
 * ## What this gate does NOT prove
 *
 * It cannot show that a zero means "backgrounded". A static page in the foreground also
 * yields ~0 frames, which is why the final check freezes the page and requires the count to
 * fall. An earlier version of this gate asserted only "background => 0" and so passed for a
 * reason unrelated to the claim it appeared to support.
 *
 * This is the measured cause of the reported black screen. Chrome stops a background tab's
 * screencast entirely while still answering Page.captureScreenshot for it, and the panel is
 * fed by the screencast - so the gateway is left re-sending the last frame it received. That
 * last frame was measured on the user's own browser as 6484 bytes of pure rgb(56,56,56), the
 * page's own background with nothing painted, and a full-screen DOM overlay could not change
 * it. Activating the tab restored the stream at once.
 *
 * The distinction matters and is why an earlier version of this gate was inadequate: a check
 * built on captureScreenshot passes happily on a hidden tab, so it could never have caught
 * this. The gate streams, backgrounds the tab, and requires the frame count to fall to zero
 * and to recover - three assertions that can each fail.
 *
 * @module
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'

const CHROME = process.env.SIDEBROWSER_CHROME ?? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let pass = 0, fail = 0
const check = (ok, label, detail) => {
  if (ok) { pass += 1; console.log('PASS  ' + label + (detail === undefined ? '' : ' -> ' + detail)) }
  else { fail += 1; console.log('FAIL  ' + label + (detail === undefined ? '' : ' -> ' + detail)) }
}

const profile = mkdtempSync(join(tmpdir(), 'dsh-streamgate-'))
const child = spawn(CHROME, ['--headless=new', '--remote-debugging-port=0', '--user-data-dir=' + profile,
  '--no-first-run', '--no-default-browser-check', '--force-device-scale-factor=1.5', 'about:blank'], { stdio: 'ignore' })

let wsUrl
for (let i = 0; i < 200 && !wsUrl; i += 1) {
  await sleep(250)
  try {
    const port = readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0].trim()
    wsUrl = (await (await fetch('http://127.0.0.1:' + port + '/json/version')).json()).webSocketDebuggerUrl
  } catch {}
}
check(wsUrl !== undefined, 'a headless browser started for the check')
if (wsUrl === undefined) { child.kill(); process.exit(1) }

const { WebSocket } = await import('ws')
const ws = new WebSocket(wsUrl)
const pending = new Map()
let nextId = 1
let frameCount = 0
ws.on('message', (raw) => {
  const m = JSON.parse(raw.toString())
  if (m.method === 'Page.screencastFrame') {
    frameCount += 1
    ws.send(JSON.stringify({ id: nextId++, method: 'Page.screencastFrameAck', params: { sessionId: m.params.sessionId }, sessionId: m.sessionId }))
    return
  }
  if (m.id && pending.has(m.id)) { const q = pending.get(m.id); pending.delete(m.id); m.error ? q.reject(new Error(JSON.stringify(m.error))) : q.resolve(m.result) }
})
await new Promise((r) => ws.on('open', r))
const send = (method, params = {}, sid) => new Promise((res, rej) => {
  const id = nextId++; pending.set(id, { resolve: res, reject: rej })
  ws.send(JSON.stringify(sid ? { id, method, params, sessionId: sid } : { id, method, params }))
  setTimeout(() => { if (pending.delete(id)) rej(new Error(method + ' timeout')) }, 15000)
})

// A page that repaints constantly, so "frames arrived" is about the stream and not about
// whether the page happened to change.
const page = '<!doctype html><html><head><meta charset="utf-8"></head>'
  + '<body style="margin:0;background:#fff">'
  + '<div id="t" style="font:60px monospace;background:#000;color:#0f0;padding:20px">0</div>'
  + '<canvas id="c" width="700" height="1100"></canvas>'
  + '<script>let n=0;const g=document.getElementById("c").getContext("2d");'
  + 'window.__frozen=false;setInterval(()=>{if(window.__frozen)return;n++;document.getElementById("t").textContent=String(n);'
  + 'g.fillStyle="hsl("+(n*37%360)+" 90% 50%)";g.fillRect(0,0,700,1100);'
  + 'g.fillStyle="#000";g.font="80px monospace";g.fillText(String(n),30,120)},100)</script></body></html>'
const created = await send('Target.createTarget', { url: 'data:text/html,' + encodeURIComponent(page) })
const pageTargetId = created.targetId
await sleep(2000)
const att = await send('Target.attachToTarget', { targetId: pageTargetId, flatten: true })
const sid = att.sessionId
await send('Runtime.enable', {}, sid)
await send('Page.enable', {}, sid)
const read = async (e) => (await send('Runtime.evaluate', { expression: e, returnByValue: true }, sid)).result?.value

const countOver = async (ms) => {
  const before = frameCount
  await sleep(ms)
  return frameCount - before
}

await send('Page.startScreencast', { format: 'jpeg', quality: 85, everyNthFrame: 1 }, sid)
await sleep(2500)
// The page must be REPAINTING while the count is taken, or a zero says nothing.
//
// Measured: a static page in the FOREGROUND also yields ~0-1 frames in 5s, so a bare
// '0 frames while backgrounded' cannot distinguish 'Chrome stopped streaming' from 'the
// page had nothing to draw'. The page under test animates continuously (the counter and the
// canvas both change every 100ms), and the earlier phase asserts frames ARE arriving, which
// together make the zero in the middle phase a statement about the background rather than
// about a still picture.
const front = await countOver(4000)
check(front > 0, 'a streamed tab that is in front produces frames', front + ' frames in 4s')

// Background it. The blank tab must be created SECOND: Target.createTarget activates the tab
// it creates, so the other order would leave the page in front and prove nothing.
await send('Target.createTarget', { url: 'about:blank' })
await sleep(2500)
check((await read('document.visibilityState')) === 'hidden', 'the streamed tab is now in the background')

const hidden = await countOver(4000)
check(hidden === 0, 'and Chrome stops streaming it entirely, which is the frozen picture', hidden + ' frames in 4s')

// The mechanism the fix relies on: activation must restore the stream.
await send('Target.activateTarget', { targetId: pageTargetId })
await sleep(2500)
const after = await countOver(4000)
check(after > 0, 'activating the tab restores the stream, which is what the fix relies on', after + ' frames in 4s')

// The control that keeps this gate honest: freeze the page and measure again. If a frozen
// page also gives ~0, then the gate's middle assertion is only meaningful BECAUSE the page
// animates - which is stated here rather than assumed by a future reader.
await send('Runtime.evaluate', { expression: 'window.__frozen = true' }, sid)
await sleep(1200)
const frozenInFront = await countOver(4000)
check(frozenInFront < front, 'a frozen page produces far fewer frames than an animating one, which is the control this gate needs',
  'animating ' + front + ' frames/4s vs frozen ' + frozenInFront + ' frames/4s')

await send('Page.stopScreencast', {}, sid).catch(() => {})
ws.close()
child.kill()
await sleep(600)
try { rmSync(profile, { recursive: true, force: true }) } catch {}

console.log('')
console.log(pass + '/' + (pass + fail) + ' checks passed')
process.exit(fail === 0 ? 0 : 1)
