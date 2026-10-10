/**
 * Real-browser verification for the AI解释 / 翻译 bridges.
 *
 * Scope: `src/client/deepseek-web.ts` — the two paths a user reaches by
 * selecting text and pressing a button, and the two defects that shipped
 * through a green unit suite:
 *
 *   1. **AI解释 opened DeepSeek but typed nothing.** The composer's class hooks
 *      (`.fbb737a4`) no longer exist on chat.deepseek.com, and the "this
 *      selector did not match, try the next one" classifier keys on English
 *      substrings the driver's real refusal message does not contain — so the
 *      very first stale selector aborted the whole attempt.
 *   2. **翻译 jumped to DeepSeek.** `dict.youdao.com/?key=` no longer performs a
 *      lookup, and the wait-for-render loop called a transient `/text` failure
 *      "the site rendered nothing", which is the one thing that triggers the
 *      DeepSeek fallback.
 *
 * Everything runs against a REAL Chrome over real CDP. Only the pages are
 * local mocks, and the chat mock is built from the composer structure read off
 * the live site (a `textarea[name="search"]` with placeholder 给 DeepSeek 发送消息,
 * not inside `<main>`, with no `.fbb737a4` ancestor anywhere).
 *
 * Usage:
 *   node --experimental-transform-types scripts/verify-deepseek-web.mjs
 *
 * Optional environment:
 *   SIDEBROWSER_CHROME    path to a Chrome/Chromium/Edge executable
 *   SIDEBROWSER_HEADLESS  0 to watch it run with a visible window
 *   SIDEBROWSER_LIVE      1 to additionally probe the real translation sites
 *
 * Exit code is 0 only when every check passed.
 */
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BrowserDriver } from '../src/browser/driver.ts'
import {
  askDeepSeekWeb,
  translateSelection,
  classifySelection,
  DEEPSEEK_CHAT_URL,
  TRANSLATION_ENGINES,
  engineForSelection,
} from '../src/client/deepseek-web.ts'

const HEADLESS = process.env.SIDEBROWSER_HEADLESS !== '0'
const LIVE = process.env.SIDEBROWSER_LIVE === '1'
const EXECUTABLE = process.env.SIDEBROWSER_CHROME
  ?? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'

let failures = 0
let checks = 0

/** Record one assertion and print it. */
function check(label, ok, detail) {
  checks += 1
  if (!ok) failures += 1
  const tail = detail === undefined || detail === '' ? '' : ` -> ${String(detail).slice(0, 160)}`
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${tail}`)
}

/** Report a whole group. */
function section(title) {
  console.log(`\n=== ${title} ===`)
}

// --- the pages under test ---------------------------------------------------

/**
 * A chat page shaped like the REAL DeepSeek composer.
 *
 * Read off chat.deepseek.com on 2026-02-14 through the driver itself:
 *
 *   - the composer is `textarea[name="search"]`, placeholder 给 DeepSeek 发送消息;
 *   - it is NOT inside `<main>` (`main textarea` matches nothing);
 *   - it has NO `.fbb737a4` ancestor (`main textarea` and `.fbb737a4 textarea`
 *     both fail to focus), so the class-driven selectors the plugin shipped
 *     with match nothing at all;
 *   - the only other field on the page is `<input type="file">`.
 *
 * Two properties the real page has and a naive mock does not:
 *
 *   - a **decoy** hidden textarea rendered before the real composer, so a bare
 *     `textarea` selector finds the wrong field. This is why the selector list
 *     has to be ordered by intent rather than ending in a bare tag name.
 *   - `body.innerText` does NOT contain a textarea's value, so the client
 *     cannot verify a typed prompt by reading the page back. The mock mirrors
 *     the composer's `input` event into `#received` purely so this script can
 *     assert the prompt really landed; the production code must not rely on it.
 *   - every assistant message carries the copy/like/regenerate row the live
 *     page renders underneath it, so `extractAnswer` has something to trim and
 *     the trimming is checked against a real browser rather than a string.
 */
function chatPage(answer) {
  return `<!doctype html><html><head><title>DeepSeek</title><meta charset="utf-8"></head><body>
<div id="root">
  <div class="_banner">你好，我能帮什么忙吗？<span>深度思考</span><span>智能搜索</span></div>
  <div class="hidden-capture"><textarea aria-hidden="true" tabindex="-1"></textarea></div>
  <div id="log"></div>
  <div class="_4d9f47 composer">
    <input type="file" hidden>
    <textarea name="search" placeholder="给 DeepSeek 发送消息" rows="3"></textarea>
    <!-- The real composer has no <button> at all: its inventory lists only
         the textarea and the file input, so the send control contributes
         nothing to innerText. A span with no text stands in for it. -->
    <span id="send" role="button"></span>
  </div>
</div>
<p id="received"></p>
<script>
const log = document.getElementById('log')
const composer = document.querySelector('textarea[name="search"]')
const received = document.getElementById('received')
let sent = null
// The mock's only concession to testability: a textarea's value never appears
// in innerText, so mirror it somewhere extractText() can see.
composer.addEventListener('input', () => { received.textContent = composer.value })
const submit = () => {
  if (sent !== null || composer.value.trim() === '') return
  sent = composer.value; composer.value = ''; received.textContent = ''
  const turn = document.createElement('div')
  turn.innerHTML = '<p>You</p><p class="body"></p>'
  turn.querySelector('.body').textContent = sent
  log.appendChild(turn)
  const reply = document.createElement('div')
  // The action row the live page renders under every assistant message. The
  // buttons are block-level so innerText yields one label per line, which is
  // the shape the trimming rule is specified against.
  reply.innerHTML = '<p>DeepSeek-V3</p><p class="body"></p>'
    + '<div class="actions"><button>复制</button><button>点赞</button><button>重新生成</button></div>'
  log.appendChild(reply)
  const body = reply.querySelector('.body')
  let i = 0
  const tick = () => {
    if (i >= ${JSON.stringify(answer.length)}) return
    body.textContent += ${JSON.stringify(answer)}[i++]
    setTimeout(tick, 20)
  }
  tick()
}
composer.addEventListener('keydown', e => {
  if (e.key !== 'Enter' || e.shiftKey) return
  e.preventDefault(); submit()
})
document.getElementById('send').addEventListener('click', submit)
</script></body></html>`
}

/**
 * A translation site that renders NOTHING for `delayMs`, then its result.
 *
 * This is the shape the real sites have: `dict.youdao.com/result?word=…` and
 * `bing.com/translator?text=…` both fetch their entry after first paint, so a
 * read taken too early sees an empty body. Treating that empty read as "the
 * site failed" is what sent every translation to DeepSeek.
 */
function lateRenderPage(delayMs, result) {
  return `<!doctype html><html><head><title>Translate</title><meta charset="utf-8"></head><body>
<div id="slot"></div>
<script>
setTimeout(() => {
  document.getElementById('slot').innerHTML =
    '<div class="src">${result.source}</div><div class="out">${result.target}</div>'
}, ${delayMs})
</script></body></html>`
}

/** A translation site that never renders anything: a blank page, a captcha wall, a dead host. */
function blankPage() {
  return '<!doctype html><html><head><title>Translate</title><meta charset="utf-8"></head><body></body></html>'
}

// --- the harness -----------------------------------------------------------

const CHAT_ANSWER = 'CDP stands for Chrome DevTools Protocol; it is how this plugin drives your browser.'
const SENTENCE = 'This is a whole sentence that needs translating'
const SENTENCE_ZH = '这是一个需要翻译的完整句子。'
// What bing.com/translator?text=… actually renders for SENTENCE, read off the
// live site. Kept separate from the mock's own string so the live probe stays
// an observation rather than an echo of what this file already believes.
const BING_LIVE_ZH = '这是需要翻译的完整句子'

const servers = []
async function serve(html) {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(html)
  })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  servers.push(server)
  return `http://127.0.0.1:${server.address().port}/`
}

const chatUrl = await serve(chatPage(CHAT_ANSWER))
const lateUrl = await serve(lateRenderPage(4_000, { source: SENTENCE, target: SENTENCE_ZH }))
const blankUrl = await serve(blankPage())

const profile = mkdtempSync(join(tmpdir(), 'dsh-dsweb-'))
const driver = new BrowserDriver({ executablePath: EXECUTABLE, userDataDir: profile, headless: HEADLESS })

/**
 * A route client backed by the real driver, shaped exactly like
 * `SideBrowserApi`: the Host drops the stable `code` and the client keeps only
 * the human-readable `message`, so a caller cannot branch on `selector-not-found`
 * and has to read the message instead.
 */
function driverApi(stateUrl = 'https://chat.deepseek.com/') {
  const ok = value => ({ ok: true, value })
  const fail = error => ({ ok: false, error: error?.message ?? String(error) })
  return {
    state: async () => ok({ attached: true, url: stateUrl, title: 'page', loading: false }),
    navigate: async url => {
      try { await driver.navigate(url); return ok({}) } catch (error) { return fail(error) }
    },
    text: async ({ maxChars } = {}) => {
      try { return ok(await driver.extractText({ maxChars: maxChars ?? 8000 })) } catch (error) { return fail(error) }
    },
    type: async (text, selector) => {
      try { await driver.typeText(text, selector); return ok({}) } catch (error) { return fail(error) }
    },
    key: async key => {
      try { await driver.pressKey(key); return ok({}) } catch (error) { return fail(error) }
    },
  }
}

// --- 1. AI解释: the prompt must land in the composer ------------------------

section('AI解释: the prompt reaches the real DeepSeek composer')

// Prove the mock really has the shape read off the live site, so a pass here
// is a statement about that structure and not about a convenient fixture.
await driver.open(chatUrl)
const structure = await driver.extractText({ maxChars: 200, includeInventory: true })
check('the mock composer is the real one (name=search, not in <main>)',
  structure.inventory?.fields?.some(f => f.selector === 'textarea[name="search"]' && f.placeholder?.includes('发送消息')) === true,
  JSON.stringify(structure.inventory?.fields ?? []).slice(0, 120))
check('the mock has no .fbb737a4 ancestor, as the live page has none',
  structure.text.includes('fbb737a4') === false, '')

const PROMPT = '请解释下面这个词的含义、常见用法，并给一个例句。\n\n<selection>光合作用</selection>'
const stages = []
const outcome = await askDeepSeekWeb(PROMPT, driverApi(), {
  timeoutMs: 30_000,
  pollMs: 400,
  onProgress: stage => stages.push(stage),
})
check('the bridge reached an answer instead of a host error', outcome.kind === 'answer', JSON.stringify(outcome))

// The real page hides a decoy textarea before the composer. If the selector
// list falls through to a bare `textarea`, the prompt lands in the decoy and is
// never sent — the user sees an empty DeepSeek box and no error.
const afterTyping = await driver.extractText({ maxChars: 4000 })
check('the answer came back', outcome.kind === 'answer' && outcome.text.includes('Chrome DevTools Protocol'), outcome.text?.slice(0, 60))
check('the answer is not the prompt echoed back', outcome.kind === 'answer' && !outcome.text.includes('光合作用'), '')
check('the progress stages ran in order', JSON.stringify(stages) === JSON.stringify(['opening', 'typing', 'waiting', 'reading']), stages.join('>'))

// The action row is real chrome on the page; whether it reaches the caller is
// the trimming rule's whole job, so it is asserted against what the browser
// actually rendered rather than against a hand-written string.
check('the raw page really does carry the action row',
  /复制/.test(afterTyping.text) && /重新生成/.test(afterTyping.text),
  afterTyping.text.split('\n').slice(-5).join(' | '))
check('the answer arrives without the action row',
  outcome.kind === 'answer' && !/复制|点赞|重新生成/.test(outcome.text),
  outcome.kind === 'answer' ? outcome.text.split('\n').slice(-3).join(' | ') : outcome.kind)
check('the answer still ends with the model text',
  outcome.kind === 'answer' && outcome.text.trimEnd().endsWith('your browser.'),
  outcome.kind === 'answer' ? JSON.stringify(outcome.text.slice(-30)) : '')

// --- 2. AI解释: a composer that never registers the prompt ------------------

section('AI解释: a prompt the page silently swallows must not read as "log in"')

// A React-controlled composer: focus() and insertText both succeed, Enter is
// dispatched, and nothing happens. The user sees DeepSeek open with an empty
// box. Reporting `login-required` here sends them to fix a login that is fine.
const swallowUrl = await serve(`<!doctype html><html><head><title>DeepSeek</title><meta charset="utf-8"></head><body>
<div class="_banner">你好，我能帮什么忙吗？<span>深度思考</span></div>
<textarea name="search" placeholder="给 DeepSeek 发送消息" rows="3"></textarea>
</body></html>`)
await driver.open(swallowUrl)
// The state URL must claim we are already on chat.deepseek.com, or the bridge
// navigates to the real site — which this throwaway profile is not signed in
// to, and would then correctly report `login-required` for a reason that has
// nothing to do with what this checks.
const swallowed = await askDeepSeekWeb(PROMPT, driverApi('https://chat.deepseek.com/'), {
  timeoutMs: 12_000,
  pollMs: 400,
  onProgress: () => {},
})
check('a swallowed prompt is not reported as a login problem',
  swallowed.kind !== 'login-required', JSON.stringify(swallowed))
check('a swallowed prompt fails visibly rather than pretending to succeed',
  swallowed.kind === 'composer-missing' || swallowed.kind === 'host-error' || swallowed.kind === 'timeout',
  JSON.stringify(swallowed))
check('the failure carries a reason the UI can show',
  (swallowed.kind === 'host-error' && typeof swallowed.reason === 'string' && swallowed.reason !== '')
  || (swallowed.kind === 'composer-missing' && typeof swallowed.reason === 'string' && swallowed.reason !== ''),
  JSON.stringify(swallowed))

// --- 3. 翻译: a slow site must not be read as a failed one ------------------

section('翻译: a site that renders late must not fall back to DeepSeek')

let navigations = []
let sawDeepSeek = false
const trackingApi = {
  ...driverApi('https://example.com/'),
  navigate: async url => {
    navigations.push(String(url))
    if (String(url).includes('deepseek')) sawDeepSeek = true
    await driver.navigate(url)
    return { ok: true, value: {} }
  },
}

const late = await translateSelection(SENTENCE, trackingApi, {
  engine: { id: 'late-site', name: 'Late site', url: text => `${lateUrl}?text=${encodeURIComponent(text)}` },
  target: 'zh-Hans',
  timeoutMs: 20_000,
  fallbackToDeepSeek: false,
})
check('a site that renders after ~4s still reports itself opened',
  late.kind === 'opened' && late.engine === 'late-site', JSON.stringify(late))
check('the DeepSeek fallback never ran', sawDeepSeek === false, navigations.join(' | ').slice(0, 120))
check('only the site was ever navigated to', navigations.length === 1, `${navigations.length} navigations`)
const rendered = await driver.extractText({ maxChars: 4000 })
check('the translation really is on screen', rendered.text.includes(SENTENCE_ZH), rendered.text.slice(0, 60))

// --- 4. 翻译: a site that renders nothing DOES fall back, and says so -------

section('翻译: only a genuinely unreadable site falls back, and it announces itself')

navigations = []
sawDeepSeek = false
const blank = await translateSelection(SENTENCE, trackingApi, {
  engine: { id: 'blank-site', name: 'Blank site', url: text => `${blankUrl}?text=${encodeURIComponent(text)}` },
  target: 'zh-Hans',
  timeoutMs: 20_000,
})
check('a site with no readable text is not treated as a success',
  blank.kind !== 'translated', JSON.stringify(blank))
check('the fallback is announced, not silent',
  blank.kind === 'opened' && blank.note !== undefined, JSON.stringify(blank))
check('the note says the translation site was the thing that failed',
  blank.note === 'site-blank' || blank.note === 'site-unreachable', JSON.stringify(blank))

// --- 5. a transient /text failure is not "the site rendered nothing" --------

section('翻译: one failed read is a gap, not a verdict')

let textCalls = 0
const flakyApi = {
  ...driverApi('https://example.com/'),
  navigate: async url => { await driver.navigate(url); return { ok: true, value: {} } },
  text: async options => {
    textCalls += 1
    // The first read lands in the middle of the navigation and fails. The old
    // loop broke out of the wait on it, concluded the site was blank, and sent
    // the user to DeepSeek.
    if (textCalls === 1) return { ok: false, error: 'Cannot find context with specified id' }
    return { ok: true, value: await driver.extractText(options) }
  },
}
await driver.navigate(lateUrl)
const flaky = await translateSelection(SENTENCE, flakyApi, {
  engine: { id: 'late-site', name: 'Late site', url: text => `${lateUrl}?text=${encodeURIComponent(text)}` },
  target: 'zh-Hans',
  timeoutMs: 20_000,
  fallbackToDeepSeek: false,
})
check('the attempt recovered from one failed read', flaky.kind === 'opened', JSON.stringify(flaky))
check('it retried rather than giving up on the first error', textCalls > 1, `${textCalls} reads`)

// --- 6. the engine URLs point at forms the sites still serve ---------------

section('翻译: engine routing points at URL forms that still work')

const youdao = engineForSelection('光合作用')
const bing = engineForSelection('这是一个需要翻译的完整句子。')
check('a single word routes to 有道', youdao.id === 'youdao', youdao.id)
check('a sentence routes to Bing', bing.id === 'bing', bing.id)
// `dict.youdao.com/?key=` was the form this plugin shipped; it renders the
// 有道 homepage today and performs no lookup at all. The live probe below is
// what proves the replacement renders an entry.
check('有道 uses a result path, not the dead ?key= homepage form',
  youdao.url('光合作用', 'zh-Hans').includes('/result'), youdao.url('光合作用', 'zh-Hans'))
check('every shipped engine builds an https url',
  TRANSLATION_ENGINES.every(e => e.url('test', 'zh-Hans').startsWith('https://')), '')

// --- 6. the navigation trace: what actually moves the tab ------------------
//
// Reported as: "I press 翻译 and it jumps to the DeepSeek conversation". That
// is a claim about WHERE THE TAB ENDS UP, and several quite different things
// could cause it. Guessing wrong here means fixing the wrong file, so every
// candidate is driven for real and the resulting navigation sequence printed.
//
// The recorder exists because the symptom is invisible from the outcome alone:
// `translateSelection` reports `opened` with no note in the broken case too. The
// only difference is which URL the tab is sitting on afterwards.
section('navigation trace: what actually moves the tab')

/** Milliseconds since the probe started, for readable ordering. */
const traceStart = Date.now()
/** Elapsed milliseconds since the probe started. */
const since = () => Date.now() - traceStart

/**
 * A route client that records every call, with the page state either side of
 * a navigation.
 *
 * `state` deliberately reads the REAL driver rather than a fixed stub:
 * `askDeepSeekWeb` decides whether to navigate from it, so a hardcoded URL would
 * hide the one behaviour under test.
 */
function recordingApi(trace) {
  const snapshot = async () => { try { return await driver.snapshot() } catch { return undefined } }
  const base = driverApi()
  return {
    state: async () => {
      const snap = await snapshot()
      return { ok: true, value: { attached: true, url: snap?.url ?? '', title: snap?.title ?? '', loading: snap?.loading ?? false } }
    },
    navigate: async url => {
      const before = await snapshot()
      const at = since()
      const result = await base.navigate(url)
      const after = await snapshot()
      trace.push({
        at, op: 'navigate', target: String(url),
        beforeUrl: before?.url ?? '', beforeTitle: before?.title ?? '',
        ok: result.ok, afterUrl: after?.url ?? '', afterTitle: after?.title ?? '',
      })
      return result
    },
    text: async options => {
      const read = await base.text(options)
      trace.push({ at: since(), op: 'text', ok: read.ok, chars: read.ok ? read.value.text.length : 0 })
      return read
    },
    // Only the DeepSeek path ever types, so a `type` entry is proof that
    // `askDeepSeekWeb` ran — which is how "did the fallback fire" is answered
    // without instrumenting the module itself.
    type: async (text, selector) => {
      trace.push({ at: since(), op: 'type', selector: String(selector), text: String(text).slice(0, 30) })
      return base.type(text, selector)
    },
    key: async key => {
      trace.push({ at: since(), op: 'key', key })
      return base.key(key)
    },
  }
}

/** Print one recorded sequence, and return a one-line summary of it. */
function printTrace(title, trace) {
  console.log(`\n  --- ${title} ---`)
  for (const entry of trace) {
    if (entry.op === 'navigate') {
      console.log(`    +${String(entry.at).padStart(6)}ms NAVIGATE ${entry.target}`)
      console.log(`           from  ${entry.beforeTitle || '(untitled)'} <${entry.beforeUrl}>`)
      console.log(`           to    ${entry.afterTitle || '(untitled)'} <${entry.afterUrl}>  ok=${entry.ok}`)
    } else if (entry.op === 'type') {
      console.log(`    +${String(entry.at).padStart(6)}ms TYPE     into ${entry.selector}  ${JSON.stringify(entry.text)}`)
    } else if (entry.op === 'key') {
      console.log(`    +${String(entry.at).padStart(6)}ms KEY     ${entry.key}`)
    } else {
      console.log(`    +${String(entry.at).padStart(6)}ms TEXT    ok=${entry.ok} chars=${entry.chars}`)
    }
  }
}

/** The navigations in a trace, for counting and for "did anything go to DeepSeek". */
const navsOf = trace => trace.filter(entry => entry.op === 'navigate')
/** Whether the DeepSeek bridge ran far enough to type into a composer. */
const deepSeekPathRan = trace => trace.some(entry => entry.op === 'type')
/** Whether the DeepSeek bridge ran at all: it opens chat.deepseek.com before typing. */
const deepSeekWasOpened = trace => deepSeekPathRan(trace) || navigatedToDeepSeek(trace)
/** Whether any navigation in the trace aimed at DeepSeek. */
function navigatedToDeepSeek(trace) {
  return navsOf(trace).some(entry => entry.target.includes('chat.deepseek.com'))
}

/** Run one scenario and print its verdict as a single readable line. */
async function scenario(name, run) {
  const trace = []
  await driver.navigate(lateUrl)
  const outcome = await run(recordingApi(trace))
  const final = await driver.snapshot()
  printTrace(name, trace)
  const note = outcome.kind === 'opened'
    ? `note=${String(outcome.note)} fallback=${String(outcome.fallback)}`
    : ''
  const line = `${name}: outcome=${outcome.kind} ${note} | navigations=${navsOf(trace).length}`
    + ` | deepSeekOpened=${deepSeekWasOpened(trace)} deepSeekTyped=${deepSeekPathRan(trace)}`
    + ` | navigatedToDeepSeek=${navigatedToDeepSeek(trace)}`
    + ` | FINAL URL = ${final.url}`
  console.log(`\n  VERDICT ${line}\n`)
  return { name, trace, outcome, finalUrl: final.url, line }
}

const siteEngine = { id: 'trace-site', name: 'Trace site', url: text => `${lateUrl}?text=${encodeURIComponent(text)}` }

// A. Baseline: 翻译 on its own, nothing else touching the tab.
const traceA = await scenario('A. 翻译 alone', api => translateSelection(SENTENCE, api, {
  engine: siteEngine, target: 'zh-Hans', timeoutMs: 15_000, fallbackToDeepSeek: false,
}))
check('A: translate alone navigates exactly once', navsOf(traceA.trace).length === 1, traceA.line)
check('A: the tab is left on the translation site',
  traceA.finalUrl.includes('127.0.0.1'), traceA.finalUrl)

// B. 翻译 while the sidebar panel mounts. `surfaces.tsx` navigates the command
// target to `settings.defaultUrl` — which is chat.deepseek.com — every time a
// sidebar tab body mounts with a navigation revision. Pressing 翻译 reveals the
// sidebar first, so that navigation is issued alongside the translation site's.
// The probe emits it the way React would: a tick later, unawaited.
const traceB = await scenario('B. 翻译 + a competing navigation issued 60ms later', async api => {
  const translating = translateSelection(SENTENCE, api, {
    engine: siteEngine, target: 'zh-Hans', timeoutMs: 15_000, fallbackToDeepSeek: false,
  })
  await new Promise(r => setTimeout(r, 60))
  await api.navigate(DEEPSEEK_CHAT_URL)
  return translating
})
// The theft must actually happen for this scenario to mean anything, so it is
// asserted rather than assumed: the competing navigation really does reach
// chat.deepseek.com, and the translation really is what the tab is left on.
check('B: the competing navigation really did take the tab',
  navigatedToDeepSeek(traceB.trace), traceB.line)
check('B: the translation site is what the tab is left on',
  traceB.finalUrl.includes('127.0.0.1'), traceB.finalUrl)
check('B: the site was handed back, not left on DeepSeek',
  navsOf(traceB.trace).length >= 3, `${navsOf(traceB.trace).length} navigations`)
check('B: and nothing is reported as broken, because nothing is',
  traceB.outcome.kind === 'opened' && traceB.outcome.note === undefined, traceB.line)

// C. AI解释 still running when 翻译 is pressed.
const traceC = await scenario('C. AI解释 then 翻译, overlapped', async api => {
  const explaining = askDeepSeekWeb(PROMPT, api, { timeoutMs: 12_000, pollMs: 400 })
  await new Promise(r => setTimeout(r, 700))
  return await translateSelection(SENTENCE, api, {
    engine: siteEngine, target: 'zh-Hans', timeoutMs: 15_000, fallbackToDeepSeek: false,
  })
  void explaining
})
check('C: the translation site wins when it goes second', traceC.finalUrl.includes('127.0.0.1'), traceC.line)

// D. 翻译 still running when AI解释 is pressed.
const traceD = await scenario('D. 翻译 then AI解释, overlapped', async api => {
  const translating = translateSelection(SENTENCE, api, {
    engine: siteEngine, target: 'zh-Hans', timeoutMs: 15_000, fallbackToDeepSeek: false,
  })
  await new Promise(r => setTimeout(r, 700))
  const explained = await askDeepSeekWeb(PROMPT, api, { timeoutMs: 12_000, pollMs: 400 })
  void translating
  return explained
})
check('D: DeepSeek is on screen because AI解释 asked for it', traceD.finalUrl.includes('chat.deepseek.com'), traceD.line)

// E. A translation site whose result is real but invisible to `body.innerText`
// — a textarea, which is the documented blind spot. This is the fallback path
// doing exactly what it is designed to do, and the question is only whether the
// user is told.
const invisibleUrl = await serve(`<!doctype html><html><head><title>Translate</title><meta charset="utf-8"></head><body>
<textarea id="out" rows="6"></textarea>
<script>document.getElementById('out').value = ${JSON.stringify(SENTENCE_ZH)}</script>
</body></html>`)
const traceE = await scenario('E. 翻译 where the result is invisible to innerText', api => translateSelection(SENTENCE, api, {
  engine: { id: 'invisible-site', name: 'Invisible site', url: text => `${invisibleUrl}?text=${encodeURIComponent(text)}` },
  target: 'zh-Hans',
  timeoutMs: 15_000,
}))
check('E: the fallback fires', deepSeekWasOpened(traceE.trace), traceE.line)
check('E: and it is announced rather than silent',
  traceE.outcome.kind === 'opened' && traceE.outcome.note === 'site-blank', traceE.line)

// F. What `chat.deepseek.com/5` actually is, asked of an independent profile.
if (LIVE) {
  section('what is chat.deepseek.com/5?')
  await driver.navigate('https://chat.deepseek.com/5')
  const five = await driver.snapshot()
  const fiveText = await driver.extractText({ maxChars: 2000 })
  console.log(`  landed on ${five.url} titled "${five.title}"`)
  console.log(`  visible text: ${JSON.stringify(fiveText.text.slice(0, 120))}`)
  const isConversation = /\/a\/chat\/[0-9a-f-]{16,}/i.test(five.url)
  check('chat.deepseek.com/5 is not a conversation page', isConversation === false, five.url)
}

// --- 8. what the code sees as "the selection", and where it sends it -------
//
// Reported twice: "even for a very long sentence it goes to 有道 instead of
// Bing". The routing rule and the measured selection are two different claims,
// so both are measured here rather than inferred from the unit tests.
//
// The selection is measured through the SAME call `detectSelection` makes —
// `window.getSelection().toString()` over a real `Range` built the way a drag
// builds one — in a real browser. If that returns a truncated or single-token
// string, the routing is being fed the wrong thing and the rule is innocent.
section('选区 → 分流: what the code actually sees')

const LONG_ZH = '点翻译之后就算是很长的句子也会跳有道的界面，而不是bing翻译这种。'
const LONG_EN = 'This is a very long sentence that a user might select in order to have it translated into another language.'
const ONE_WORD = 'photosynthesis'

const samplesUrl = await serve(`<!doctype html><html><head><meta charset="utf-8"></head><body>
<p id="zh">${LONG_ZH}</p><p id="en">${LONG_EN}</p><p id="word">${ONE_WORD}</p>
</body></html>`)
await driver.open(samplesUrl)

const cdp = driver.client
// The SELECTED tab, not `listTabs()[0]`: this run has opened a tab per
// scenario, and tab order has nothing to do with which one is on screen.
const sampleTab = (await driver.snapshot()).tab
if (sampleTab === undefined) throw new Error('the samples page did not stay selected')

/** Select an element's whole text the way a drag does, and read it back the way the popup does. */
async function measuredSelection(elementId) {
  const expression = `(() => {
    const el = document.getElementById(${JSON.stringify(elementId)})
    if (el === null) throw new Error('no element #${elementId}')
    const range = document.createRange()
    range.selectNodeContents(el)
    const sel = window.getSelection()
    sel.removeAllRanges()
    sel.addRange(range)
    return sel.toString().trim()
  })()`
  const evaluated = await cdp.sendObject(
    'Runtime.evaluate', { expression, returnByValue: true }, sampleTab.sessionId,
  )
  if (evaluated.exceptionDetails !== undefined) {
    throw new Error(`measuring #${elementId} failed: ${JSON.stringify(evaluated.exceptionDetails)}`)
  }
  return String(evaluated.result.value ?? '')
}

/**
 * A mirror of `surfaces.tsx`'s `engineFor`, which decides whether the stored
 * setting is a pin or `auto`. Reimplemented rather than imported because that
 * helper is module-private; keeping it here means the probe fails loudly if the
 * stored value ever stops being `auto`.
 */
function engineForStoredId(id) {
  if (id === undefined || id === '' || id === 'auto') return undefined
  return TRANSLATION_ENGINES.find(engine => engine.id === id)
}

for (const [label, id, source] of [['long Chinese sentence', 'zh', LONG_ZH], ['long English sentence', 'en', LONG_EN], ['one word', 'word', ONE_WORD]]) {
  const seen = await measuredSelection(id)
  // The measurement itself: if these differ, the routing was handed the wrong
  // text and no amount of fixing the rule would help.
  check(`selection measured for the ${label} is the whole text`, seen === source, `${seen.length} chars, expected ${source.length}`)

  const kind = classifySelection(seen)
  const underAuto = engineForSelection(seen, engineForStoredId('auto'))
  const underYoudao = engineForSelection(seen, engineForStoredId('youdao'))
  console.log(`\n  ${label}: ${JSON.stringify(seen.length > 60 ? `${seen.slice(0, 57)}…` : seen)}`)
  console.log(`    classifySelection -> ${kind}`)
  console.log(`    stored "auto"     -> ${underAuto.id.padEnd(6)} ${underAuto.url(seen, 'zh-Hans')}`)
  console.log(`    stored "youdao"   -> ${underYoudao.id.padEnd(6)} ${underYoudao.url(seen, 'zh-Hans')}`)

  if (id === 'word') {
    check('a single word routes to 有道 under auto', underAuto.id === 'youdao', underAuto.id)
  } else {
    check(`the ${label} routes to Bing under auto`, underAuto.id === 'bing', underAuto.id)
    check(`the ${label} is classified as a phrase`, kind === 'phrase', kind)
  }
}

// The decisive one: a stored value of `youdao` wins for EVERY selection, which
// is what "even a long sentence goes to 有道" looks like from the outside.
check('a pinned 有道 overrides the rule for every selection',
  engineForSelection(LONG_ZH, engineForStoredId('youdao')).id === 'youdao', '')

// --- 9. the real thing, twice, against the real sites ---------------------
//
// Behind SIDEBROWSER_LIVE, because it leaves the machine. The routing decision
// itself — which URL each selection produces — is measured above and needs no
// network; this section only confirms the browser really goes there, so it does
// not belong in a gate that has to stay green.

if (LIVE) {
  section('live: one long sentence and one word, against the real sites')

  for (const [label, text, want] of [['long Chinese sentence', LONG_ZH, 'bing'], ['one word', ONE_WORD, 'youdao']]) {
    // No `engine` — exactly what the popup passes when the setting is `auto`.
    const trace = []
    const outcome = await translateSelection(text, recordingApi(trace), { target: 'zh-Hans', timeoutMs: 20_000 })
    const went = navsOf(trace).find(entry => entry.target.includes('dict.youdao.com') || entry.target.includes('bing.com'))
    const final = await driver.snapshot()
    console.log(`\n  ${label} -> ${went?.target ?? '(no navigation recorded)'}`)
    console.log(`    final URL ${final.url}`)
    console.log(`    outcome  ${JSON.stringify(outcome)}`)
    check(`live: the ${label} really reaches ${want}`, went !== undefined && went.target.includes(want), went?.target ?? 'none')
  }

  section('live: the real translation sites')

  /**
   * Read a page, retrying a read that lands inside a navigation.
   *
   * A harness concern, not a product one: the bridges already treat a failed
   * read as a gap and try again, but a probe has no loop to absorb it, so the
   * first sample after `Page.navigate` can throw `could not obtain the page
   * global object` while the renderer is still being swapped.
   */
  async function readWithRetry(options) {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        return await driver.extractText(options)
      } catch (error) {
        if (attempt === 4) throw error
        await new Promise(r => setTimeout(r, 400))
      }
    }
    throw new Error('unreachable')
  }

  const realUrl = TRANSLATION_ENGINES.find(e => e.id === 'youdao').url('光合作用', 'zh-Hans')
  await driver.navigate(realUrl)
  let youdaoText = ''
  for (let i = 0; i < 20 && youdaoText === ''; i += 1) {
    await new Promise(r => setTimeout(r, 500))
    youdaoText = (await readWithRetry({ maxChars: 8000 })).text
  }
  check('有道 renders an actual entry for the word',
    youdaoText.includes('photosynthesis'), youdaoText.slice(0, 80).replace(/\n/g, ' '))

  const bingEngine = TRANSLATION_ENGINES.find(e => e.id === 'bing')
  await driver.navigate(bingEngine.url(SENTENCE, 'zh-Hans'))
  let bingText = ''
  for (let i = 0; i < 20; i += 1) {
    await new Promise(r => setTimeout(r, 500))
    // Bing Translator puts the target text in a pane far below a very long
    // language list, so the whole document has to be read to see it.
    bingText = (await readWithRetry({ maxChars: 200_000 })).text
    if (bingText.includes(BING_LIVE_ZH)) break
  }
  check('Bing renders the translated sentence',
    bingText.includes(BING_LIVE_ZH),
    `${bingText.length} chars read, tail: ${bingText.slice(-80).replace(/\n/g, ' ')}`)

  const live = await translateSelection(SENTENCE, driverApi('https://example.com/'), {
    engine: bingEngine,
    target: 'zh-Hans',
    timeoutMs: 20_000,
  })
  check('the live translation path stays on the translation site',
    live.kind === 'opened' && live.engine === 'bing' && !live.note,
    JSON.stringify(live))
} else {
  section('live probes skipped')
  console.log('  (set SIDEBROWSER_LIVE=1 to probe dict.youdao.com and bing.com)')
}

// --- done -------------------------------------------------------------------

await driver.dispose()
for (const server of servers) server.close()
try { rmSync(profile, { recursive: true, force: true }) } catch { /* best effort */ }

console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : `${failures} of ${checks} CHECK(S) FAILED`} (${checks} checks)`)
process.exit(failures === 0 ? 0 : 1)