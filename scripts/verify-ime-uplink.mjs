/**
 * Does a real click on the panel reach the page inside it?
 *
 * The unit suite cannot answer this. jsdom applies no stylesheet and does not
 * synthesise 'pointer-events' from one either, so 'pointer-events: none' is
 * invisible to every test that runs in it - the box behaves identically whether
 * the rule is there or not. This script puts the shipped panel into a real
 * Chrome, over the real gateway, and clicks it with real CDP input, so the
 * browser's own hit testing decides what happens. That is the only way the
 * defect below can be observed at all.
 *
 * ## The defect this exists for
 *
 * 'LiveSurface' carries 'data-live', and the stylesheet turns the false case into
 * 'pointer-events: none'. The attribute is what stops an empty transparent box
 * swallowing clicks aimed at the shell behind it. It used to be computed from the
 * live socket alone - 'socket.frame !== undefined' - and the panel has TWO ways
 * to show the page: a live frame, and the polled screenshot underneath. On the
 * Desktop shell there is no socket at all (the GUI is served from the dsh-app
 * scheme, which yields no socket URL), so the polled screenshot is the only
 * picture there ever is, the attribute was false for the entire session, and the
 * press went straight through the box: the page's own field was never focused and
 * nothing was ever sent. The user's report was
 *
 *   "我的输入法调用成功了，但是页面里面的输入框却一点反应也没有"
 *
 * - the candidate window still appeared, because it belongs to the operating
 * system and knows nothing about any of this.
 *
 * ## Self-verification
 *
 * A check that cannot fail is not a check. SIDEBROWSER_IME_MUTATION rewrites the
 * panel's own expression before bundling - the two forms that were shipped - and
 * the whole script is expected to go RED for each:
 *
 *   SIDEBROWSER_IME_MUTATION=no-picture   hasPicture={false}
 *   SIDEBROWSER_IME_MUTATION=socket-only  hasPicture={socket.frame !== undefined}
 *
 * ## Safety
 *
 * Its own mkdtemp profile, loopback pages only, headless only, and every tab it
 * opened is closed on the way out - including on the failure path. It never
 * touches the profile the user is signed in to.
 *
 * @module scripts/verify-ime-uplink
 */
import { createServer } from 'node:http'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { WebSocket } from 'ws'
import { createLiveGateway, setLiveScreencastSource } from '../src/host/live-gateway.ts'
import { makeSidebrowserRoutes } from '../src/host/routes.ts'
import { BrowserDriver } from '../src/browser/driver.ts'
import { ScreencastBridge } from '../src/browser/screencast-bridge.ts'
import { ScreenshotStream } from '../src/browser/screenshot-stream.ts'
import { check, section, tally, sleep, EXECUTABLE, HEADLESS } from './verify-live-harness.mjs'

// The bundler whose output the plugin runs in, resolved through the package
// that actually depends on it rather than from here. `rolldown` is a dependency
// of the build tool and not of the plugin, so it is deliberately not a top-level
// entry in package.json - importing it by name would work on one pnpm layout and
// fail on the next. This asks the build tool for its own copy.
const require_ = createRequire(import.meta.url)
const rolldownEntry = createRequire(require_.resolve('tsdown/package.json')).resolve('rolldown')
const { rolldown } = await import(pathToFileURL(rolldownEntry).href)

/** The expression the panel passes, and the forms this defect took. */
const EXPRESSION = 'hasPicture={socket.frame !== undefined || live.frame !== undefined}'
const MUTATIONS = {
  'no-picture': 'hasPicture={false}',
  'socket-only': 'hasPicture={socket.frame !== undefined}',
}
/**
 * The mutation to apply to the panel's expression, if any.
 *
 * Absent is the shipped build and must pass. The other two must fail; see the
 * module comment.
 */
const MUTATION = process.env.SIDEBROWSER_IME_MUTATION ?? ''
if (MUTATION !== '' && MUTATIONS[MUTATION] === undefined) {
  console.error('unknown SIDEBROWSER_IME_MUTATION: ' + MUTATION)
  process.exit(2)
}

/**
 * Rewrite the panel's own source on the way into the bundle.
 *
 * Deliberately a source rewrite rather than a prop injected by the fixture: the
 * question is whether the SHIPPED expression is right, and a fixture that could
 * choose its own answer would be measuring the fixture.
 */
const mutationPlugin = {
  name: 'ime-mutation',
  transform(code, id) {
    if (MUTATION === '' || !id.endsWith('panel.tsx')) return null
    if (!code.includes(EXPRESSION)) {
      throw new Error('the panel no longer contains ' + EXPRESSION + '; update this script')
    }
    return { code: code.replace(EXPRESSION, MUTATIONS[MUTATION]), map: null }
  },
}

// The real panel, the real route client, and the real stylesheet: this measures
// the code that ships, not a re-implementation of it.
const bundle = await rolldown({
  input: { panel: './scripts/fixtures/ime-panel-entry.tsx' },
  platform: 'browser',
  resolve: { extensions: ['.ts', '.tsx', '.js', '.json'] },
  transform: { jsx: { runtime: 'automatic' } },
  plugins: [
    mutationPlugin,
    {
      // The two modules that cannot exist in a browser bundle: the stylesheet
      // (served separately, and its class names are used verbatim by the real
      // CSS) and the locale table (this script runs in English).
      name: 'stub',
      resolveId: id => (id.endsWith('.css') ? '\u0000css' : id.endsWith('locales.ts') ? '\u0000loc' : null),
      load: id => {
        if (id === '\u0000css') return 'const css = new Proxy({}, { get: (_, k) => String(k) }); export default css'
        if (id === '\u0000loc') return 'export const t = k => k'
        return null
      },
    },
  ],
})
const generated = await bundle.generate({ format: 'esm' })
const panelSource = generated.output.find(out => out.type === 'chunk').code

/** The page the panel is pointed at: one field, and its own account of events. */
function targetPage() {
  return [
    '<!doctype html><html><head><meta charset="utf-8"><title>uplink target</title></head>',
    '<body style="margin:0;font:14px system-ui;background:#fff">',
    '<input id="box" style="position:absolute;left:24px;top:24px;width:260px;height:28px">',
    '<pre id="out" style="position:absolute;left:24px;top:70px">pending</pre>',
    '<script>',
    'var box = document.getElementById("box")',
    'var out = document.getElementById("out")',
    'window.__log = []',
    'function emit() { out.textContent = JSON.stringify({ value: box.value, active: (document.activeElement && (document.activeElement.id || document.activeElement.tagName)) || "", vis: document.visibilityState, log: window.__log }) }',
    // The readout carries no spaces: it is read back through CDP evaluation, and
    // keeping it compact keeps it unambiguous.
    'function note(k, e) { window.__log.push(k + (e && e.data ? "/" + e.data : "")); emit() }',
    '["focus", "keydown", "input", "compositionstart", "compositionupdate", "compositionend"].forEach(function (n) {',
    '  box.addEventListener(n, function (e) { note(n + (e.isComposing === true ? "(composing)" : ""), e) })',
    '})',
    'note("ready")',
    '<\/script></body></html>',
  ].join('\n')
}

let gateway
/** The gateway's routes plus the panel's own, which is what the shipped Host serves. */
let allRoutes = []
const server = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1')
  const send = (type, body) => { res.writeHead(200, { 'content-type': type }); res.end(body) }
  if (url.pathname === '/__panel.js') return send('text/javascript', panelSource)
  if (url.pathname === '/panel.css') return send('text/css', readFileSync('src/client/sidebrowser.module.css', 'utf8'))
  if (url.pathname === '/panel') return send('text/html; charset=utf-8', readFileSync('scripts/fixtures/ime-panel-host.html', 'utf8'))
  if (url.pathname === '/target') return send('text/html; charset=utf-8', targetPage())
  const route = allRoutes.find(r => r.path === url.pathname)
  if (route !== undefined) { void route.handler(req, res); return }
  res.writeHead(404); res.end('not found ' + url.pathname)
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const origin = 'http://127.0.0.1:' + server.address().port

/**
 * A debug port nobody else is using, asked for by binding and releasing one.
 *
 * An explicit port rather than Chrome's own choice, because the driver always
 * launches with an explicit one: Chrome writes its `DevToolsActivePort` file only
 * for `--remote-debugging-port=0`, so a script that waited for that file would
 * wait forever. The driver's own comment records that measurement.
 * @returns a port number that was free a moment ago.
 */
async function freePort() {
  const probe = createServer()
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve))
  const port = probe.address().port
  await new Promise(resolve => probe.close(resolve))
  return port
}
const debugPort = await freePort()

// A private profile, so this never contends with the user's own Chrome for the
// same user-data-dir lock and never touches the profile they are signed in to.
const profile = mkdtempSync(join(tmpdir(), 'dsh-ime-uplink-'))
const driver = new BrowserDriver({
  executablePath: EXECUTABLE,
  headless: HEADLESS,
  userDataDir: profile,
  port: debugPort,
})
gateway = createLiveGateway({ driver })
setLiveScreencastSource(new ScreencastBridge(driver))
// The panel's own picture route. It is NOT part of the live gateway - the Gateway
// serves the live transport, and this is the separate polled photograph the panel
// renders underneath - so a harness that only mounted the gateway would leave the
// panel with no picture from either source, which is a state no user is ever in.
// Both are served here, exactly as `src/index.ts` registers them.
const stream = new ScreenshotStream(driver, { intervalMs: 1_000, scale: 0.5, onError: () => undefined })
stream.start()
allRoutes = [...gateway.httpRoutes, ...makeSidebrowserRoutes(driver, stream)]

let ws
let panelSession
let targetSession
let nextId = 1
const waiting = new Map()
const rpc = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
  const id = nextId++
  waiting.set(id, { resolve, reject })
  ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }))
})
const evalIn = async (sessionId, expression) => {
  const result = await rpc('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId)
  if (result.exceptionDetails !== undefined) {
    throw new Error('eval failed: ' + JSON.stringify(result.exceptionDetails).slice(0, 400))
  }
  return result.result.value
}
const panelEval = expression => evalIn(panelSession, expression)
/** The page's own readout: what its DOM actually holds. */
const pageState = async () => JSON.parse(await evalIn(targetSession, 'JSON.stringify(JSON.parse(document.getElementById("out").textContent))'))
/** What the panel's own DOM says about the box the user clicks. */
const surfaceState = async () => JSON.parse(await panelEval([
  'JSON.stringify((function () {',
  '  var s = document.querySelector("[data-dsh-live-surface]")',
  '  if (!s) return { mounted: false }',
  '  var r = s.getBoundingClientRect()',
  '  return {',
  '    mounted: true,',
  '    live: s.getAttribute("data-live"),',
  '    sink: document.querySelector("[data-dsh-keyboard-sink]") !== null,',
  '    active: (document.activeElement && (document.activeElement.tagName + "." + document.activeElement.className)) || "",',
  '    box: { left: r.left, top: r.top, width: r.width, height: r.height },',
  '    picture: document.querySelector("[data-dsh-frame]") !== null,',
  '  }',
  '})())',
].join('\n')))

let failures = 1
try {
  // The target first, the panel second: opening focuses what it opens, and the
  // panel has to be the tab Chrome is looking at for a real click to reach it.
  await driver.open(origin + '/target')
  await sleep(900)
  await driver.open(origin + '/panel')
  await sleep(600)

  // Chrome is up by now - the two `open` calls above are what launched it - and
  // it is listening on the port this script chose. The browser endpoint is what
  // has to be attached to: `Input.dispatchMouseEvent` is browser-scoped, and the
  // point of this script is to click the panel through the same pipeline a real
  // mouse uses.
  const version = await (await fetch('http://127.0.0.1:' + debugPort + '/json/version')).json()
  ws = new WebSocket(version.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject) })
  ws.on('message', raw => {
    const message = JSON.parse(raw.toString())
    if (message.id && waiting.has(message.id)) {
      const pending = waiting.get(message.id)
      waiting.delete(message.id)
      message.error ? pending.reject(new Error(JSON.stringify(message.error))) : pending.resolve(message.result)
    }
  })

  const tabs = await driver.listTabs()
  const target = tabs.find(tab => tab.url.endsWith('/target'))
  const panel = tabs.find(tab => tab.url.endsWith('/panel'))
  if (target === undefined || panel === undefined) {
    throw new Error('the two pages did not open; tabs are ' + JSON.stringify(tabs.map(t => t.url)))
  }
  // The sidebar streams the target while the panel is the tab being clicked:
  // two different tabs on purpose, because that is the shipped arrangement.
  await driver.selectTab(target.id)
  await sleep(400)

  const infos = (await rpc('Target.getTargets')).targetInfos
  const attach = async needle => {
    const info = infos.find(t => t.type === 'page' && t.url.endsWith(needle))
    if (info === undefined) throw new Error('no page target for ' + needle)
    return (await rpc('Target.attachToTarget', { targetId: info.targetId, flatten: true })).sessionId
  }
  panelSession = await attach('/panel')
  targetSession = await attach('/target')
  await rpc('Runtime.enable', {}, panelSession)
  await rpc('Runtime.enable', {}, targetSession)

  // Give the panel its first polled picture. This is the whole premise: the user
  // is looking at a page, so there IS something on screen to click.
  await sleep(2_500)

  section('0. the panel is mounted, over a picture, with no live frames')
  const before = await surfaceState()
  console.log('    surface: ' + JSON.stringify(before))
  const startupLog = JSON.parse(await panelEval('JSON.stringify(window.__panelLog)'))
  console.log('    panel log: ' + JSON.stringify(startupLog).slice(0, 400))
  check('the panel mounted its surface', before.mounted === true)
  if (!before.mounted) throw new Error('the surface did not mount; the rest of this script would measure nothing')
  check('the editing host is present', before.sink === true)
  check('a picture of the page is on screen', before.picture === true)
  console.log('    data-live = ' + JSON.stringify(before.live) + ' (the host page deliberately serves no live frames)')

  section('1. a real click on the page inside the panel')
  // The target's field centre, mapped into the panel's own box through the same
  // one-to-one the viewport lock establishes.
  const field = JSON.parse(await evalIn(targetSession, [
    'JSON.stringify((function () {',
    '  var r = document.getElementById("box").getBoundingClientRect()',
    '  return { left: r.left, top: r.top, width: r.width, height: r.height }',
    '})())',
  ].join('\n')))
  const x = Math.round(before.box.left + field.left + field.width / 2)
  const y = Math.round(before.box.top + field.top + field.height / 2)
  await rpc('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }, panelSession)
  await rpc('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 }, panelSession)
  await rpc('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 }, panelSession)
  await sleep(900)

  const afterClick = await surfaceState()
  const pageAfterClick = await pageState()
  console.log('    clicked the panel at (' + x + ',' + y + ')')
  console.log('    panel activeElement: ' + JSON.stringify(afterClick.active))
  console.log('    page  activeElement: ' + JSON.stringify(pageAfterClick.active))
  console.log('    page  log: ' + JSON.stringify(pageAfterClick.log))
  check(
    'the press landed on the editing host, which is what the input method needs',
    afterClick.active.includes('keyboardSink'),
    afterClick.active,
  )
  check(
    'and on the page field behind it, which is what the user was typing into',
    pageAfterClick.active === 'box',
    pageAfterClick.active,
  )

  section('2. a real composition through the page, as the browser delivers one')
  // A real input method cannot be driven from a script - the candidate window
  // belongs to Windows and never enters this process - so its recorded sequence
  // is replayed through the same browser input pipeline a physical keystroke
  // uses. What is measured is what the page's DOM produced.
  await rpc('Input.imeSetComposition', { text: 'ni', selectionStart: 2, selectionEnd: 2 }, panelSession)
  await sleep(700)
  const preedit = await pageState()
  console.log('    page value after the preedit: ' + JSON.stringify(preedit.value))
  console.log('    page log: ' + JSON.stringify(preedit.log))
  check('the preedit reached the page field', preedit.value === 'ni', JSON.stringify(preedit.value))

  await rpc('Input.insertText', { text: '\u4f60\u597d' }, panelSession)
  await sleep(900)
  const committed = await pageState()
  console.log('    page value after the commit: ' + JSON.stringify(committed.value))
  console.log('    page log: ' + JSON.stringify(committed.log))
  check('and the committed text replaced it', committed.value === '\u4f60\u597d', JSON.stringify(committed.value))

  section('3. the panel really did carry the composition, not the raw event')
  const panelLog = JSON.parse(await panelEval('JSON.stringify(window.__panelLog)'))
  const composed = panelLog.filter(entry => String(entry.kind).startsWith('composition'))
  console.log('    composition events the panel itself saw: ' + JSON.stringify(composed))
  check(
    'the panel saw the composition in its own editing host',
    composed.some(entry => entry.kind === 'compositionupdate' && entry.cls === 'keyboardSink'),
    JSON.stringify(composed).slice(0, 200),
  )

  failures = tally().failures
} catch (error) {
  console.log('\nERROR ' + (error && error.stack ? error.stack : error))
} finally {
  // Everything this script opened, on both the success and the failure path.
  try {
    const open = await driver.listTabs().catch(() => [])
    for (const tab of open) await driver.closeTab(tab.id).catch(() => undefined)
  } catch { /* already gone */ }
  try { ws?.close() } catch { /* already closed */ }
  try { gateway?.dispose() } catch { /* already disposed */ }
  try { setLiveScreencastSource(undefined) } catch { /* already cleared */ }
  try { stream.stop() } catch { /* already stopped */ }
  await driver.dispose().catch(() => undefined)
  await new Promise(resolve => server.close(resolve))
  await sleep(400)
  try { rmSync(profile, { recursive: true, force: true, maxRetries: 3 }) } catch { /* a busy temp dir is not a failure */ }
}
console.log('\nmutation: ' + (MUTATION === '' ? '<shipped source>' : MUTATION))
process.exit(failures === 0 ? 0 : 1)
