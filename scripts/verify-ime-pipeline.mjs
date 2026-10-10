/**
 * Does the panel's composition sequence actually type Chinese into a page?
 *
 * The client half of the input path decides WHAT to send; this measures what the
 * Host half does with it, against a real Chrome over real CDP. A real input
 * method cannot be driven from a script — the candidate list belongs to the
 * operating system and never enters any process here — so its recorded event
 * sequence is replayed instead: `Input.dispatchKeyEvent` and
 * `Input.imeSetComposition` go through the same browser input pipeline a physical
 * keystroke does, and the page reports what the DOM actually produced.
 *
 * Three sequences, and the third is what makes the other two mean something:
 *
 * 1. **The fixed one** — a press carrying its text, then the preedit, the
 *    retraction and the composition. The field must end up holding the chosen
 *    character and nothing else.
 * 2. **Ordinary typing** — a key carrying its text with no composition after it.
 *    The field must hold exactly those characters, because a fix that broke Latin
 *    typing would be worse than the bug it fixes.
 * 3. **The regression it replaced** — the press forwarded with its text AND the
 *    input method's own preedit on top of it. This one must still show the doubled
 *    pinyin. It is asserted, not just printed: a check that cannot tell the two
 *    sequences apart is not a check at all.
 *
 * ## Safety
 *
 * The harness gives every run its own `mkdtemp` profile, serves only loopback
 * pages, and closes every tab it opened. It never touches the user's Chrome and
 * never opens a window.
 *
 * @module scripts/verify-ime-pipeline
 */
import { createHarness, check, section, tally, sleep } from './verify-live-harness.mjs'

/** Key names to Windows virtual key codes, as the client derives them. */
const VK = { n: 78, i: 73, Backspace: 8 }

/**
 * One keyDown, exactly as the client's `keyPayload` builds it.
 * @param {import('../src/browser/driver.ts').BrowserDriver} driver - the driver.
 * @param {string} key - the key name.
 * @param {string} [text] - the character it inserts, or nothing for a bare press.
 */
function keyDown(driver, key, text) {
  return driver.dispatchKey({
    type: 'keyDown',
    key,
    code: key === 'Backspace' ? 'Backspace' : 'Key' + key.toUpperCase(),
    windowsVirtualKeyCode: VK[key],
    nativeVirtualKeyCode: VK[key],
    ...(text === undefined ? {} : { text }),
  })
}

/**
 * One keyUp, which never carries text: a text-bearing release types twice.
 * @param {import('../src/browser/driver.ts').BrowserDriver} driver - the driver.
 * @param {string} key - the key name.
 */
function keyUp(driver, key) {
  return driver.dispatchKey({
    type: 'keyUp',
    key,
    code: key === 'Backspace' ? 'Backspace' : 'Key' + key.toUpperCase(),
    windowsVirtualKeyCode: VK[key],
    nativeVirtualKeyCode: VK[key],
  })
}

/**
 * One composition step, as the Host's `setComposition` takes it.
 * @param {import('../src/browser/driver.ts').BrowserDriver} driver - the driver.
 * @param {'update'|'commit'|'cancel'} action - what the input method is doing.
 * @param {string} text - the composed text.
 * @param {number} [caret] - caret offset inside it.
 */
function ime(driver, action, text, caret = text.length) {
  return driver.setComposition({ action, text, selectionStart: caret, selectionEnd: caret })
}

/**
 * The page: a textarea, and a readout of its own value and event log.
 *
 * The readout is set as the `<pre>`'s text rather than returned over CDP, because
 * the driver exposes exactly one way to read a page back — `extractText`, which is
 * `body.innerText` — and using it keeps this script measuring the shipped path.
 */
function imePage() {
  // Joined with newlines, not with nothing: these are separate statements, and
  // `}" )var out = ...` is a syntax error that silently leaves the page showing
  // its placeholder — which reads exactly like a measurement of zero.
  return [
    '<!doctype html><html><head><meta charset="utf-8"><title>ime</title></head>',
    '<body style="margin:0;font:16px system-ui">',
    '<textarea id="box" style="width:420px;height:60px"></textarea>',
    '<pre id="out">pending</pre>',
    '<script>',
    'var box = document.getElementById("box")',
    'var out = document.getElementById("out")',
    'var log = []',
    'function note(kind, e) {',
    '  log.push(kind + (e && e.data ? ":" + e.data : ""))',
    '  out.textContent = "VALUE=" + JSON.stringify(box.value) + " LOG=" + log.join(",")',
    '}',
    'box.addEventListener("keydown", function (e) { note("keydown:" + e.key, null) })',
    'box.addEventListener("compositionstart", function (e) { note("compositionstart", e) })',
    'box.addEventListener("compositionupdate", function (e) { note("compositionupdate", e) })',
    'box.addEventListener("compositionend", function (e) { note("compositionend", e) })',
    'box.addEventListener("input", function (e) { note("input" + (e.isComposing ? "(composing)" : ""), e) })',
    'box.focus()',
    'note("ready", null)',
    '<\/script></body></html>',
  ].join('\n')
}

/**
 * Read the page's own account of the field: its value, and what the DOM raised.
 *
 * The readout is written without spaces on purpose. `extractText` returns
 * `body.innerText`, and innerText is laid out text — a `<pre>` is rendered, not
 * serialised, so anything a stylesheet or the renderer might fold away between
 * the tokens is a parsing hazard that says nothing about what happened.
 * @param {import('../src/browser/driver.ts').BrowserDriver} driver - the driver.
 * @returns {Promise<{value: string, log: string}>} the field's value and event log.
 */
async function readField(driver) {
  const text = await driver.extractText({ maxChars: 20_000 })
  const value = /VALUE=("(?:[^"\\]|\\.)*")/.exec(text.text)
  const log = /LOG=([^\n]*)/.exec(text.text)
  return {
    value: value === null ? '<no readout>' : JSON.parse(value[1]),
    log: log === null ? '' : log[1],
  }
}

/**
 * Open the mock page and put the caret in its field.
 *
 * Checked rather than assumed: every measurement below is a read of this page's
 * readout, so a page that failed to run would turn every one of them into a
 * confident zero instead of an error.
 * @param {object} harness - the runtime harness.
 * @param {string} origin - the mock server's origin.
 */
async function reset(harness, origin) {
  await harness.driver.navigate(origin + '/ime')
  await sleep(400)
  const text = await harness.driver.extractText({ maxChars: 20_000 })
  if (!text.text.includes('ready')) {
    throw new Error('the mock page did not load; it says: ' + JSON.stringify(text.text.slice(0, 400)))
  }
}

const harness = await createHarness({ pages: { '/ime': imePage() } })
let outcome = { failures: 1 }
try {
  const { origin } = harness
  const driver = harness.driver

  section('1. the fixed sequence: press, preedit, retraction, commit')
  await reset(harness, origin)
  // The press carries its text, exactly as the panel sends it, so a character
  // typed into the page is never late.
  await keyDown(driver, 'n', 'n')
  await keyUp(driver, 'n')
  // The input method claims it on the next event. The panel closes the preedit,
  // takes the stray character back, and only then composes and commits.
  await ime(driver, 'update', '')
  await keyDown(driver, 'Backspace')
  await keyUp(driver, 'Backspace')
  await ime(driver, 'update', 'n', 1)
  await ime(driver, 'update', 'ni', 2)
  await ime(driver, 'commit', '\u4f60')
  await sleep(300)
  const fixed = await readField(driver)
  console.log('    field: ' + JSON.stringify(fixed.value))
  console.log('    log:   ' + fixed.log)
  check('the chosen character is in the page', fixed.value === '\u4f60', JSON.stringify(fixed.value))
  check('the retracted letter is NOT, and nothing was doubled', !fixed.value.includes('n'), JSON.stringify(fixed.value))

  section('2. ordinary Latin typing is unaffected')
  await reset(harness, origin)
  await keyDown(driver, 'n', 'n')
  await keyUp(driver, 'n')
  await keyDown(driver, 'i', 'i')
  await keyUp(driver, 'i')
  await sleep(250)
  const plain = await readField(driver)
  console.log('    field: ' + JSON.stringify(plain.value))
  console.log('    log:   ' + plain.log)
  check('both letters were typed, exactly once each', plain.value === 'ni', JSON.stringify(plain.value))

  section('3. the sequence this replaced must still look wrong')
  await reset(harness, origin)
  await keyDown(driver, 'n', 'n')
  await keyUp(driver, 'n')
  await ime(driver, 'update', 'n', 1)
  await ime(driver, 'update', 'ni', 2)
  await ime(driver, 'commit', '\u4f60')
  await sleep(300)
  const broken = await readField(driver)
  console.log('    field: ' + JSON.stringify(broken.value))
  console.log('    log:   ' + broken.log)
  check('the doubled pinyin prefix is still reproducible', broken.value === 'n\u4f60', JSON.stringify(broken.value))
  check('and it differs from the fixed sequence, so the check above can fail', broken.value !== fixed.value)

  section('4. the retraction really is what removes the letter')
  await reset(harness, origin)
  await keyDown(driver, 'n', 'n')
  await keyUp(driver, 'n')
  await sleep(200)
  const stray = await readField(driver)
  check('with no composition at all, the letter is typed', stray.value === 'n', JSON.stringify(stray.value))
  await ime(driver, 'update', '')
  await keyDown(driver, 'Backspace')
  await keyUp(driver, 'Backspace')
  await sleep(150)
  const taken = await readField(driver)
  check('and the Backspace the retraction sends removes it', taken.value === '', JSON.stringify(taken.value))

  outcome = tally()
} finally {
  await harness.stop()
}
process.exit(outcome.failures === 0 ? 0 : 1)
