/**
 * Where, exactly, does a real input-method composition stop on its way to the page?
 *
 * ## The question
 *
 * Reported symptom: "我的输入法候选词那个框的位置都是对的，但是输不进页面里面".
 * The candidate window being in the right place proves the operating system has
 * a real editing host with a real caret rect. Everything BEFORE the sink is
 * therefore working, and the break - if there is one - is in the chain from the
 * editing host inwards:
 *
 *     sink composition event
 *       -> pushComposition()                 (src/client/panel/live-surface.tsx)
 *       -> inputChannel.deliver()            (installed by src/client/panel.tsx)
 *       -> sendInOrder(() => api.liveComposition(update, enter))
 *       -> api.post -> fetch                 (src/client/api.ts)
 *       -> POST /api/sidebrowser/live/composition
 *       -> applyCompositionMessage -> driver.setComposition -> Input.imeSetComposition
 *
 * Every link in that chain is SILENT on success, and the fourth is silent on
 * failure too: 'sendInOrder' is
 *
 *     inputChainRef.current.then(async () => { await send().catch(() => undefined) })
 *
 * so if 'api.liveComposition' is missing, or throws, or the route is not
 * registered, or the Host refuses the body, the keyboard simply does nothing and
 * nothing anywhere says so. This script measures each link directly rather than
 * inferring from any of that silence:
 *
 * - **the editing host**: a capture-phase listener on 'document', installed from
 *   outside React, records every composition event the sink itself produced.
 * - **the wire**: 'window.fetch' is wrapped, so every request the panel issues is
 *   recorded with method, URL, status and body.
 * - **the sink's value**: watched on a timer, because the shipped 'onChange'
 *   empties the editing host whenever it is not composing.
 * - **the page**: the target page's own readout, which is the only ground truth.
 *
 * ## The instrument is proven before it is trusted
 *
 * "No POST was issued" is evidence only if this instrument can see a POST when
 * there is one, so three things are checked on every run:
 *
 * 1. A **self-test fetch** is issued from the page at install time and in each
 *    measurement window; the run fails if it is not recorded.
 * 2. A **heartbeat** and a **load id** are kept, so "the recorder saw nothing"
 *    can be told apart from "the page reloaded and the recorder was replaced".
 * 3. The **shipped build must be fully green** - every link, including the page
 *    value - and SIDEBROWSER_IME2_MUTATION must then turn it RED:
 *
 *        no-method   the api the panel is handed has no liveComposition
 *        throws      liveComposition throws (what '.catch(() => undefined)' eats)
 *        no-post     liveComposition resolves ok without posting anything
 *
 *    'no-method' is the hypothesis under test; 'no-post' is the control for the
 *    instrument, because it creates a break the instrument must be able to see.
 *
 * ## Why a real browser
 *
 * jsdom applies no stylesheet and implements no hit testing, so 'pointer-events'
 * and the focus model are invisible to it. The panel is bundled from its REAL
 * source with the real bundler and mounted in a real Chrome over the real
 * gateway with the real stylesheet; none of it is re-implemented here.
 *
 * ## Safety
 *
 * Its own mkdtemp profile (never the signed-in one), loopback pages only,
 * headless only, every tab it opened closed on the way out including on the
 * failure path, profile deleted. It never touches
 * '%TEMP%\dsh-sidebrowser-18002'. It drives its own browser and never the user's.
 *
 * @module scripts/verify-ime-uplink2
 */
import { createServer } from 'node:http'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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

/** Where the generated panel entry is written, relative to the repository root. */
const ENTRY_PATH = join('.probe', 'ime-uplink2-entry.tsx')

/** The ways this script breaks the chain, and what each one proves. */
const MUTATIONS = {
  'no-method': 'api.liveComposition = undefined',
  throws: 'api.liveComposition = () => { throw new Error("simulated liveComposition failure") }',
  'no-post': 'api.liveComposition = async () => ({ ok: true })',
}
const MUTATION = process.env.SIDEBROWSER_IME2_MUTATION ?? ''
if (MUTATION !== '' && MUTATIONS[MUTATION] === undefined) {
  console.error('unknown SIDEBROWSER_IME2_MUTATION: ' + MUTATION)
  process.exit(2)
}

const require_ = createRequire(import.meta.url)
const rolldownEntry = createRequire(require_.resolve('tsdown/package.json')).resolve('rolldown')
const { rolldown } = await import(pathToFileURL(rolldownEntry).href)

/**
 * The panel entry, generated rather than shipped as a fixture.
 *
 * It has to reach the real 'panel.tsx' through the real module graph, so what is
 * measured is the code that ships. Written with an explicit '.tsx' extension in
 * its imports and served through the bundler's own resolver, which resolves
 * 'panel.tsx' from 'src/' - the same arrangement 'scripts/fixtures' uses.
 * @param mutation - the statement to apply to the api object, or '' for shipped.
 * @returns the module source.
 */
function entrySource(mutation) {
  return [
    '/** Generated by scripts/verify-ime-uplink2.mjs; not part of the build. */',
    "import { createElement } from 'react'",
    "import * as ReactDOMClient from 'react-dom/client'",
    "import { SideBrowserPanel } from '../src/client/panel.tsx'",
    "import { SideBrowserApi } from '../src/client/api.ts'",
    '',
    'const client = ReactDOMClient',
    'const createRoot = (typeof client.createRoot === "function" ? client.createRoot : client.default.createRoot)',
    '',
    '// The Desktop shell defining property: the GUI is served from dsh-app://, so',
    '// no socket URL can be derived and the panel long-polls. That is what makes a',
    '// composition a separate POST rather than a socket frame - the deployment the',
    '// user is in, and the one the hypothesis is about.',
    'const api = new SideBrowserApi()',
    'api.liveSocketUrl = () => undefined',
    '',
    'const shapeBefore = {',
    '  liveComposition: typeof api.liveComposition,',
    '  liveInput: typeof api.liveInput,',
    '  liveFrame: typeof api.liveFrame,',
    '  onPrototype: Object.prototype.hasOwnProperty.call(SideBrowserApi.prototype, "liveComposition"),',
    '}',
    '',
    mutation === '' ? '// shipped: the api object is handed over untouched' : mutation,
    '',
    'window.__ime2Shape = {',
    '  before: shapeBefore,',
    '  after: { liveComposition: typeof api.liveComposition },',
    '  mutation: ' + JSON.stringify(mutation) + ',',
    '}',
    '',
    "const seat = document.getElementById('seat')",
    'const root = createRoot(seat)',
    'root.render(createElement(SideBrowserPanel, {',
    '  api,',
    '  pollIntervalSeconds: 1,',
    '  extraShortcuts: [],',
    '  visible: true,',
    '  signal: new AbortController().signal,',
    '  bindCommands: () => () => {},',
    '}))',
    'window.__mounted = true',
    '',
  ].join('\n')
}
writeFileSync(ENTRY_PATH, entrySource(MUTATION === '' ? '' : MUTATIONS[MUTATION]), 'utf8')

const bundle = await rolldown({
  input: { panel: './' + ENTRY_PATH.replace(/\\/g, '/') },
  platform: 'browser',
  resolve: { extensions: ['.ts', '.tsx', '.js', '.json'] },
  transform: { jsx: { runtime: 'automatic' } },
  plugins: [{
    // The two modules that cannot exist in a browser bundle: the stylesheet
    // (served separately, and its class names are used verbatim by the real CSS,
    // which is what 'keyboardSink' in a readout refers to) and the locale table.
    name: 'stub',
    resolveId: id => (id.endsWith('.css') ? '\u0000css' : id.endsWith('locales.ts') ? '\u0000loc' : null),
    load: id => {
      if (id === '\u0000css') return 'const css = new Proxy({}, { get: (_, k) => String(k) }); export default css'
      if (id === '\u0000loc') return 'export const t = k => k'
      return null
    },
  }],
})
const generated = await bundle.generate({ format: 'esm' })
const panelSource = generated.output.find(out => out.type === 'chunk').code

/** The page the panel is pointed at: one field, and its own account of events. */
function targetPage() {
  return [
    '<!doctype html><html><head><meta charset="utf-8"><title>uplink2 target</title></head>',
    '<body style="margin:0;font:14px system-ui;background:#fff">',
    '<input id="box" style="position:absolute;left:24px;top:24px;width:260px;height:28px">',
    '<pre id="out" style="position:absolute;left:24px;top:70px">pending</pre>',
    '<script>',
    'var box = document.getElementById("box")',
    'var out = document.getElementById("out")',
    'window.__log = []',
    'function emit() { out.textContent = JSON.stringify({ value: box.value, active: (document.activeElement && (document.activeElement.id || document.activeElement.tagName)) || "", vis: document.visibilityState, docH: document.documentElement.clientHeight, log: window.__log }) }',
    'function note(k, e) { window.__log.push(k + (e && e.data ? "/" + e.data : "")); emit() }',
    '["focus", "keydown", "input", "beforeinput", "compositionstart", "compositionupdate", "compositionend"].forEach(function (n) {',
    '  box.addEventListener(n, function (e) { note(n + (e.isComposing === true ? "(composing)" : ""), e) })',
    '})',
    'note("ready")',
    '<\/script></body></html>',
  ].join('\n')
}

/**
 * The panel host page.
 *
 * 'window.__ime2' is the instrument, and every recorder in it is installed from
 * OUTSIDE the panel - the question is what the panel did, not what it reports.
 * The heartbeat and the load id exist so "nothing was recorded" cannot be
 * mistaken for "the recorder was replaced by a reload".
 */
function panelHostPage() {
  return [
    '<!doctype html><html><head><meta charset="utf-8"><title>uplink2 panel host</title>',
    '<link rel="stylesheet" href="/panel.css">',
    '<style>html,body{margin:0;height:100%;background:#1b1b1b} #seat{position:absolute;inset:0}</style></head>',
    '<body><div id="seat"></div>',
    '<script src="/__instrument.js"></script>',
    '<script>',
    '/* The recorders live in .probe/ime-uplink2-instrument.js, loaded above as a file so that a syntax error in them is caught by node --check instead of silently leaving no instrument - which reads exactly like the failure this script is trying to detect. This only asserts that it ran. */',
    'window.__ime2Proof = { markerRan: typeof window.__ime2 === "object" && window.__ime2 !== null && window.__ime2.markerRan === true, wrapper: window.__ime2 && window.__ime2.fetchWrapperInstalled === true, selfTest: typeof window.__ime2SelfTest === "function", mark: typeof window.__ime2Mark === "function" }',
    '<\/script>',
    '<script type="module" src="/__panel.js"></script>',
    '</body></html>',
  ].join('\n')
}

let gateway
let allRoutes = []
const server = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1')
  const send = (type, body) => { res.writeHead(200, { 'content-type': type }); res.end(body) }
  if (url.pathname === '/__panel.js') return send('text/javascript', panelSource)
  if (url.pathname === '/__instrument.js') return send('text/javascript', readFileSync('.probe/ime-uplink2-instrument.js', 'utf8'))
  if (url.pathname === '/panel.css') return send('text/css', readFileSync('src/client/sidebrowser.module.css', 'utf8'))
  if (url.pathname === '/panel') return send('text/html; charset=utf-8', panelHostPage())
  if (url.pathname === '/target') return send('text/html; charset=utf-8', targetPage())
  const route = allRoutes.find(r => r.path === url.pathname)
  if (route !== undefined) { void route.handler(req, res); return }
  res.writeHead(404); res.end('not found ' + url.pathname)
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const origin = 'http://127.0.0.1:' + server.address().port

/** A debug port nobody else is using, asked for by binding and releasing one. */
async function freePort() {
  const probe = createServer()
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve))
  const port = probe.address().port
  await new Promise(resolve => probe.close(resolve))
  return port
}
const debugPort = await freePort()

const profile = mkdtempSync(join(tmpdir(), 'dsh-ime-uplink2-'))
const driver = new BrowserDriver({ executablePath: EXECUTABLE, headless: HEADLESS, userDataDir: profile, port: debugPort })
gateway = createLiveGateway({ driver })
setLiveScreencastSource(new ScreencastBridge(driver))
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
  if (result.exceptionDetails !== undefined) throw new Error('eval failed: ' + JSON.stringify(result.exceptionDetails).slice(0, 400))
  return result.result.value
}
const panelEval = expression => evalIn(panelSession, expression)
const probe = async () => JSON.parse(await panelEval('JSON.stringify(window.__ime2)'))
const shape = async () => JSON.parse(await panelEval('JSON.stringify(window.__ime2Shape)'))
const selfTest = async label => JSON.parse(await panelEval('window.__ime2SelfTest(' + JSON.stringify(label) + ').then(function (r) { return JSON.stringify(r) })'))
const mark = async name => panelEval('window.__ime2Mark(' + JSON.stringify(name) + ')')
const pageState = async () => JSON.parse(await evalIn(targetSession, 'JSON.stringify(JSON.parse(document.getElementById("out").textContent))'))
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
  '    href: location.pathname,',
  '  }',
  '})())',
].join('\n')))
/** The panel page's own CDP-visible location, to catch a reload under our feet. */
const panelHref = async () => JSON.parse(await panelEval('JSON.stringify({href: location.pathname, focus: document.hasFocus(), vis: document.visibilityState, docH: document.documentElement.clientHeight})'))
const compositionPosts = log => log.filter(entry => entry.url.indexOf('/live/composition') >= 0)
const bodyOf = entry => { try { return JSON.parse(entry.body) } catch { return entry.body } }
const wire = log => log.map(e => e.at + ' ' + e.method + ' ' + e.url.replace(/^.*\/api\/sidebrowser/, '') + ' -> ' + e.status)

let failures = 1
try {
  await driver.open(origin + '/target')
  await sleep(900)
  await driver.open(origin + '/panel')
  await sleep(600)

  const version = await (await fetch('http://127.0.0.1:' + debugPort + '/json/version')).json()
  ws = new WebSocket(version.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject) })
  ws.on('message', raw => {
    const message = JSON.parse(raw.toString())
    if (message.id && waiting.has(message.id)) {
      const pending = waiting.get(message.id)
      waiting.delete(message.id)
      if (message.error) pending.reject(new Error(JSON.stringify(message.error)))
      else pending.resolve(message.result)
    }
  })

  const tabs = await driver.listTabs()
  const target = tabs.find(tab => tab.url.endsWith('/target'))
  const panel = tabs.find(tab => tab.url.endsWith('/panel'))
  if (target === undefined || panel === undefined) {
    throw new Error('the two pages did not open; tabs are ' + JSON.stringify(tabs.map(t => t.url)))
  }
  // The TARGET is selected and streamed: 'applyCompositionMessage' addresses the
  // SELECTED tab, so a harness that selected the panel would measure compositions
  // landing on the panel's own page.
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

  // Give the panel its first polled picture.
  await sleep(2_500)

  section('0. the panel, the api it was handed, and the instrument')
  const before = await surfaceState()
  const apiShape = await shape()
  const proof = JSON.parse(await panelEval('JSON.stringify(window.__ime2Proof ?? null)'))
  console.log('    surface:    ' + JSON.stringify(before))
  console.log('    api shape:  ' + JSON.stringify(apiShape))
  console.log('    page:       ' + JSON.stringify(await panelHref()))
  console.log('    instrument: ' + JSON.stringify(proof))
  console.log('    mutation:   ' + (MUTATION === '' ? '<shipped source>' : MUTATION))
  // The instrument first, and hard: without a working recorder every later
  // "nothing was recorded" would be a statement about this script rather than
  // about the panel, which is exactly the mistake this script exists to avoid.
  check('the instrument script ran at all', proof !== null && proof.markerRan === true, JSON.stringify(proof))
  check('it wrapped window.fetch before the panel loaded', proof !== null && proof.wrapper === true, JSON.stringify(proof))
  check('its self-test and mark entry points exist', proof !== null && proof.selfTest === true && proof.mark === true, JSON.stringify(proof))
  if (proof === null || proof.markerRan !== true || proof.wrapper !== true) {
    throw new Error('the instrument did not install; nothing measured below would mean anything')
  }
  const t0 = await selfTest('section-0')
  console.log('    self-test:  ' + JSON.stringify(t0))
  check('the panel mounted its surface', before.mounted === true)
  if (!before.mounted) throw new Error('the surface did not mount; the rest of this script would measure nothing')
  check('the editing host is present', before.sink === true)
  check('a picture of the page is on screen', before.picture === true)
  check('the panel was handed an api whose liveComposition is a function', apiShape.before.liveComposition === 'function', JSON.stringify(apiShape.before))
  check('the instrument recorded its own self-test request', t0.ok === true, JSON.stringify(t0))

  section('1. a real click on the page inside the panel')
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
  check('the press landed on the editing host', afterClick.active.indexOf('keyboardSink') >= 0, afterClick.active)
  check('and on the page field behind it', pageAfterClick.active === 'box', pageAfterClick.active)

  section('2. a real composition, through the panel\'s own editing host')
  // No index is reset: the whole log is kept and a MARK records where the
  // composition begins, so a recording cannot be lost by clearing it.
  await mark('before-composition')
  const t1 = await selfTest('section-2a')
  // 'Input.imeSetComposition' is what the operating system's input method makes
  // the browser do, and it addresses whichever element has focus - here the sink.
  // Nothing on this side calls into the panel: the chain has to run by itself.
  await rpc('Input.imeSetComposition', { text: 'ni', selectionStart: 2, selectionEnd: 2 }, panelSession)
  await sleep(1_000)
  const mid = await probe()
  const midPage = await pageState()
  const markIdx = mid.marks.find(m => m.name === 'before-composition')
  const sinceMark = f => f.filter(e => markIdx === undefined || e.at >= 0)
  console.log('    panel page now:  ' + JSON.stringify(await panelHref()))
  console.log('    load id:         ' + mid.loadId + '  heartbeat: ' + mid.heartbeat + '  (installed at ' + Math.round(mid.installedAt) + 'ms)')
  console.log('    self-test now:   ' + JSON.stringify(t1))
  console.log('    composition events the editing host itself produced:')
  for (const e of mid.comp) console.log('        ' + e.at + 'ms  ' + e.type + '  class=' + JSON.stringify(e.cls) + '  data=' + JSON.stringify(e.data) + '  isComposing=' + e.isComposing)
  if (mid.comp.length === 0) console.log('        (none)')
  console.log('    requests the panel issued since it loaded:')
  for (const line of wire(mid.fetch)) console.log('        ' + line)
  console.log('    sink value changes: ' + JSON.stringify(mid.wipes))
  console.log('    PREEDIT  page value: ' + JSON.stringify(midPage.value))
  console.log('    PREEDIT  page log:   ' + JSON.stringify(midPage.log))

  check(
    'the editing host produced a compositionstart (the OS reached the sink)',
    mid.comp.some(entry => entry.type === 'compositionstart' && entry.cls.indexOf('keyboardSink') >= 0),
    JSON.stringify(mid.comp.map(e => e.type + '@' + e.cls)),
  )
  check(
    'the panel POSTed the composition it had just seen',
    compositionPosts(mid.fetch).length > 0,
    JSON.stringify(wire(mid.fetch).slice(-6)),
  )
  check(
    'every composition POST was answered ok:true',
    compositionPosts(mid.fetch).length > 0 && compositionPosts(mid.fetch).every(entry => entry.status === 200 && String(entry.res || '').indexOf('"ok":true') >= 0),
    JSON.stringify(compositionPosts(mid.fetch).map(e => e.status + ' ' + e.res)),
  )
  check('the preedit reached the page field', midPage.value === 'ni', JSON.stringify(midPage.value))
  check(
    'the sink was not emptied during the composition',
    mid.wipes.filter(w => w.from !== '' && w.to === '').length === 0,
    JSON.stringify(mid.wipes),
  )

  await rpc('Input.insertText', { text: '\u4f60\u597d' }, panelSession)
  await sleep(1_200)
  const committed = await pageState()
  const committedProbe = await probe()
  console.log('    COMMIT   page value: ' + JSON.stringify(committed.value))
  console.log('    COMMIT   page log:   ' + JSON.stringify(committed.log))
  console.log('    COMMIT   composition POST bodies: ' + JSON.stringify(compositionPosts(committedProbe.fetch).map(e => bodyOf(e))))
  check('and the committed text replaced it', committed.value === '\u4f60\u597d', JSON.stringify(committed.value))

  section('3. the ledger: what the sink saw against what left the panel')
  const p = committedProbe
  const posts = compositionPosts(p.fetch)
  const inputPosts = p.fetch.filter(e => e.url.indexOf('/live/input') >= 0)
  const framePolls = p.fetch.filter(e => e.url.indexOf('/live/frame') >= 0)
  console.log('    editing host:  compositionstart=' + p.comp.filter(e => e.type === 'compositionstart').length
    + ' compositionupdate=' + p.comp.filter(e => e.type === 'compositionupdate').length
    + ' compositionend=' + p.comp.filter(e => e.type === 'compositionend').length)
  console.log('    wire:          composition POSTs=' + posts.length + '  input POSTs=' + inputPosts.length + '  frame polls=' + framePolls.length)
  console.log('    load id:       ' + p.loadId + '  heartbeat: ' + p.heartbeat)
  console.log('    client errors: ' + JSON.stringify(p.errors))
  console.log('    rejections:    ' + JSON.stringify(p.rejections))
  check('the instrument stayed installed and the page was not reloaded', p.loadId === mid.loadId && p.heartbeat > mid.heartbeat, p.loadId + '/' + mid.loadId + ' hb=' + mid.heartbeat + '->' + p.heartbeat)
  check('the panel issued composition POSTs', posts.length > 0, 'posts=' + posts.length)
  check('the panel issued key input POSTs for the press and its release', inputPosts.length >= 1, 'inputs=' + inputPosts.length)
  check(
    'the sink produced composition events and the wire carried them',
    p.comp.filter(e => e.type === 'compositionstart').length >= 1 && posts.length >= 1,
    'sink=' + p.comp.length + ' wire=' + posts.length,
  )

  failures = tally().failures
} catch (error) {
  console.log('\nERROR ' + (error && error.stack ? error.stack : error))
} finally {
  try { const open = await driver.listTabs().catch(() => []); for (const tab of open) await driver.closeTab(tab.id).catch(() => undefined) } catch { /* already gone */ }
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
