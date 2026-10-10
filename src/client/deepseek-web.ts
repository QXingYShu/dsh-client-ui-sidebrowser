/**
 * Ask DeepSeek a question through the DeepSeek **web page**, not an API key.
 *
 * The user asked for this explicitly: their DeepSeek web login, their quota,
 * their existing conversation history. So there is no model call here at all.
 * What happens instead is a small remote-control sequence against the Host's
 * Chrome window over {@link SideBrowserApi}:
 *
 * 1. navigate to `https://chat.deepseek.com/` if not already there;
 * 2. type the prompt into the composer and press Enter;
 * 3. poll the page text until the answer stops growing;
 * 4. extract the last assistant turn and return it.
 *
 * ## Why it is defensive rather than optimistic
 *
 * The page belongs to a third party. It can be signed out, it can be showing a
 * modal, its DOM can change, and the network can be slow. Every one of those
 * cases is reported as a typed outcome the caller renders as one honest line —
 * never as an empty answer and never as an unbounded wait. A caller must never
 * present "I could not do it" as though it were the model's reply, because the
 * difference matters: the first is the user fixing a login, the second is
 * misinformation.
 *
 * "Defensive" has to include reporting *which* step failed. This module used to
 * abort on the first selector that did not match, with a message about a CSS
 * class, after opening DeepSeek for the user and typing nothing into it — the
 * page opened, the box stayed empty, and the reason was a sentence about an
 * element. So each stage keeps its own outcome, and the ones that mean "the
 * page changed under us" carry the selectors that were tried.
 *
 * ## Why the extraction is approximate
 *
 * The Host route returns the page's visible text, not its React tree. The
 * answer is therefore located structurally — "everything after the last user
 * turn marker, up to the composer" — with generous fallbacks. When every
 * fallback comes up empty, the module says so instead of guessing.
 *
 * @module
 */

import type { SideBrowserApi } from './api.ts'

/** Where the DeepSeek chat lives. */
export const DEEPSEEK_CHAT_URL = 'https://chat.deepseek.com/'

/** The origin of the DeepSeek chat, for recognising the page across its routes. */
const DEEPSEEK_ORIGIN = 'https://chat.deepseek.com'

/**
 * How long an action waits for its turn on the tab before taking it anyway.
 *
 * Bounded on purpose. AI解释 legitimately spends up to its whole deadline
 * reading an answer, and a gate that waited for that would make 翻译 look
 * broken for longer than the race it replaces was visible. See {@link withTheTab}.
 */
const TAB_HANDOFF_MS = 5_000

/**
 * The tail of the FIFO of page actions waiting for the tab.
 *
 * Chained rather than a single in-flight flag so the actions run in the order
 * the user pressed them: the second press visibly follows the first instead of
 * overtaking it halfway.
 */
let tabQueue: Promise<unknown> = Promise.resolve()

/**
 * Run one page action with exclusive, ordered, time-boxed use of the tab.
 *
 * ## Why a gate at all
 *
 * Two actions racing for one tab produce a result neither asked for. Measured,
 * pressing 翻译 while AI解释 is still typing sends AI解释's keystrokes to the
 * translation page, and it then reports a DeepSeek composer that "does not
 * exist" — a page it never looked at. The failure is not in the page; it is in
 * the interleaving.
 *
 * ## Why the wait is bounded
 *
 * The gate covers the **hand-off**, the short window in which an action takes
 * the tab, and gives up after {@link TAB_HANDOFF_MS}. A holder that is overtaken
 * discovers it from the URL and reports that the page moved, which is an honest
 * answer; silently dropping the second action instead would be a button that
 * appears to do nothing, which is the worse failure.
 * @param run - the action to serialise.
 * @returns whatever the action returns.
 */
async function withTheTab<T>(run: () => Promise<T>): Promise<T> {
  const previous = tabQueue
  let release!: () => void
  tabQueue = new Promise<void>(resolve => { release = resolve })
  const timer = setTimeout(() => undefined, TAB_HANDOFF_MS) as unknown as { unref?: () => void }
  timer.unref?.()
  // Wait our turn, or stop waiting — whichever comes first.
  await Promise.race([
    previous.then(() => undefined),
    new Promise<void>(resolve => { setTimeout(resolve, TAB_HANDOFF_MS) }),
  ])
  try {
    return await run()
  } finally {
    release()
  }
}

/**
 * Whether two URLs address the same page.
 *
 * Origin and path only: a translation site redirects (`bing.com` →
 * `cn.bing.com`, Baidu → `/mtpe-individual/…`) and the query carries the words
 * being translated, so comparing anything finer would report a redirect as
 * "the tab moved". The question being asked is "is this still that site?", and
 * a redirect never changes the answer.
 * @param a - the first URL.
 * @param b - the second URL.
 * @returns whether both point at the same origin and path.
 */
function sameTarget(a: string, b: string): boolean {
  try {
    const left = new URL(a)
    const right = new URL(b)
    return left.origin === right.origin && left.pathname === right.pathname
  } catch {
    return a === b
  }
}

/**
 * Selectors for the DeepSeek composer's input, newest markup first.
 *
 * ## What the live page actually looks like
 *
 * Read off `chat.deepseek.com` through this plugin's own driver, because the
 * class hooks this module originally shipped with are all dead there:
 *
 * - the composer is `textarea[name="search"]`, placeholder 给 DeepSeek 发送消息;
 * - it is **not** inside `<main>` — `main textarea` focuses nothing;
 * - it has **no** `.fbb737a4` ancestor — `.fbb737a4 textarea` and
 *   `div.fbb737a4 input` both fail to focus;
 * - the page's only other field is `<input type="file">`.
 *
 * So the list leads with the attributes that survived, keeps the class hooks
 * for older revisions in case they come back, and puts the bare tag names last.
 * The order matters beyond tidiness: the page also carries decoy fields — a
 * hidden capture textarea ahead of the real composer — and a bare `textarea`
 * finds the *decoy*. A prompt typed into the decoy is not the prompt, and
 * DeepSeek then sits there with an empty box, which is the exact symptom a user
 * reports when "AI解释 opens DeepSeek but never types anything".
 *
 * @see SELECTOR_MISS for why a stale entry must not abort the whole attempt.
 */
const COMPOSER_SELECTORS: readonly string[] = [
  'textarea[name="search"]',
  'textarea[placeholder*="DeepSeek"]',
  'textarea[placeholder*="发送消息"]',
  'div[contenteditable="true"][role="textbox"]',
  '.fbb737a4 textarea',
  'div.fbb737a4 input',
  'main textarea',
  'textarea',
  '[contenteditable="true"]',
]

/**
 * Whether a refused `type` means "that selector did not apply here", as opposed
 * to "the browser would not accept the command at all".
 *
 * The Host answers a failure with the driver's **message** and drops the stable
 * `selector-not-found` code, so this has to recognise the message. The driver's
 * actual refusals — from `BrowserDriver.typeText` and `BrowserDriver.click` —
 * are:
 *
 * - `could not focus an element matching "…"`
 * - `no element matched selector "…"`
 * - `the element matching "…" is not visible`
 *
 * The previous pattern (`no such element|no element|not found|找不到`) matched
 * **none** of them. A single stale selector therefore aborted the whole attempt
 * on its first try, with the remaining selectors never attempted and nothing
 * typed into the page that had just been opened for the user.
 */
const SELECTOR_MISS =
  /selector-not-found|could not focus|no such element|no element|not found|is not visible|找不到|未找到|没有找到/i

/**
 * Markers that end a user turn in the rendered conversation, so the answer can
 * be cut from everything that follows the last one. Matched case-insensitively
 * against the extracted page text.
 */
const USER_TURN_MARKERS: readonly string[] = ['You', '你']

/** How the attempt ended. */
export type DeepSeekWebOutcome =
  /** The page answered and its text was extracted. */
  | { kind: 'answer'; text: string }
  /** The page needs a signed-in session before it will accept a prompt. */
  | { kind: 'login-required' }
  /**
   * The prompt never reached the page's composer.
   *
   * Two distinct ways to get here, both of which used to be reported as
   * something else: no selector matched any part of the composer, or the page
   * took the keystrokes and never showed the prompt as a message. `reason`
   * says which, so the caller can show the user a sentence instead of a blank
   * result.
   */
  | { kind: 'composer-missing'; reason: string }
  /** The prompt was sent but no complete answer arrived inside the deadline. */
  | { kind: 'timeout'; elapsedMs: number }
  /** A route call failed; `reason` is its readable message. */
  | { kind: 'host-error'; reason: string }

/** Tunables for one {@link askDeepSeekWeb} call. */
export interface AskDeepSeekWebOptions {
  /**
   * How long to wait for a completed answer. DeepSeek reasons before it
   * answers, so the default is generous; a caller that must stay snappy should
   * lower it and treat `timeout` as a retryable outcome.
   */
  timeoutMs?: number
  /**
   * How often to re-read the page while waiting. Fast enough that a short
   * answer feels immediate, slow enough not to hammer the Host.
   */
  pollMs?: number
  /**
   * Report progress (page opened, prompt sent, answer growing) so a popup can
   * show the user that something is happening instead of one frozen label.
   */
  onProgress?: (stage: DeepSeekWebStage, detail?: string) => void
}

/** Progress stages the bridges report. */
export type DeepSeekWebStage = 'opening' | 'typing' | 'waiting' | 'reading'

/** Every stage a bridge can be in; a translation adds its own by mapping onto these. */
export type BridgeStage = DeepSeekWebStage

/** How many consecutive unchanged reads count as "the answer has stopped growing". */
const QUIET_POLLS = 3

/**
 * How long to wait for the chat page to show the prompt as a turn before
 * concluding it never accepted it.
 *
 * A logged-out chat still renders a composer, so the text can be typed and
 * Enter pressed without complaint; the prompt simply never becomes part of the
 * conversation. Short, because the answer to "why did nothing happen" should be
 * "you are not logged in", not a minute of silence.
 */
const ACCEPT_PROBE_MS = 6_000

/** Default overall deadline. */
const DEFAULT_TIMEOUT_MS = 120_000

/** Default poll interval. */
const DEFAULT_POLL_MS = 1_500

/**
 * How much page text one poll reads.
 *
 * `document.body.innerText` is in document order and DeepSeek's composer sits
 * at the **bottom** of a conversation, so a cap that is too small truncates the
 * page before the newest turn. The two consequences are both silent: the prompt
 * never looks "accepted" (so the attempt is declared a login problem), and the
 * answer is never reached. 20k characters covers a long conversation without
 * hauling the whole transcript across on every poll.
 */
const PAGE_READ_CHARS = 20_000

/**
 * Drop every whitespace run, so rendered text can be compared against typed text.
 *
 * `innerText` re-flows what the page laid out: a paragraph break in the source
 * can arrive as one newline or two, and a soft-wrapped line arrives with
 * indentation the prompt never had. Comparing the strings as typed therefore
 * reports a prompt the page visibly contains as one it never received.
 * @param value - the text to normalise.
 * @returns the same text with all whitespace removed.
 */
function collapseWhitespace(value: string): string {
  return value.replace(/\s+/g, '')
}

/**
 * Sleep, as a promise.
 * @param ms - milliseconds to wait.
 */
function delay(ms: number): Promise<void> {
  return new Promise(resolve => { setTimeout(resolve, ms) })
}

/**
 * Compose the prompt for a selected word or phrase.
 *
 * A single word and a passage need genuinely different instructions: a word
 * asks for meaning and usage, while a passage asks what the passage claims.
 * Folding the selection into a delimited block keeps a selection that itself
 * contains instruction-like text from being read as part of the request.
 * @param selection - the text the user selected.
 * @param kind - whether the selection is one word or a longer passage.
 * @param language - the language to answer in, when the caller wants one.
 * @returns the prompt to send.
 */
export function buildExplainPrompt(
  selection: string,
  kind: 'word' | 'phrase',
  language?: string,
): string {
  const suffix = language === undefined ? '' : `\n请用${language}回答。`
  if (kind === 'word') {
    return `请解释下面这个词的含义、常见用法，并给一个例句。\n\n<selection>${selection}</selection>${suffix}`
  }
  return `请解释下面这段话在说什么，逐句说明，并指出其中的关键结论。\n\n<selection>${selection}</selection>${suffix}`
}

/**
 * Compose the prompt for a translation.
 * @param selection - the text to translate.
 * @param language - the target language, already a human-readable name.
 * @returns the prompt to send.
 */
export function buildTranslatePrompt(selection: string, language: string): string {
  return `请把下面这段文字翻译成${language}，只输出译文，不要解释。\n\n<selection>${selection}</selection>`
}

/**
 * Longest run of space-less characters still treated as a single word.
 *
 * Four is a reading, not a measurement: it covers the great majority of modern
 * Chinese compounds (光合作用, 人工智能) while keeping an ordinary clause of six
 * or more characters on the passage side, which is the split that matters for
 * choosing the prompt.
 */
const CJK_WORD_MAX_CHARS = 4

/** Longest Latin token still treated as one word. */
const LATIN_WORD_MAX_CHARS = 24

/**
 * Decide whether a selection is one word or a passage.
 *
 * Whitespace alone cannot decide this: Chinese and Japanese are written without
 * spaces, so "contains no whitespace" would call an entire ordinary sentence a
 * word and send DeepSeek the wrong prompt. Nor can a generic `\p{L}` run, which
 * covers Han and would swallow every space-less Chinese run up to its length
 * bound — the CJK length rule below then never runs. So the two scripts are
 * decided separately:
 *
 * - **CJK** — a word is a short run (at most {@link CJK_WORD_MAX_CHARS}); past
 *   that it is a phrase regardless of the absence of spaces.
 * - **Latin and other space-delimited scripts** — a word is a single token under
 *   {@link LATIN_WORD_MAX_CHARS}, optionally carrying internal apostrophes and
 *   hyphens so `don't` and `well-known` stay words.
 *
 * A run that is neither script (say emoji, or a formula) is decided by the CJK
 * rule, which is the conservative reading: a longer run is a phrase.
 * @param selection - the selected text.
 * @returns the classification the prompt builder keys on.
 */
export function classifySelection(selection: string): 'word' | 'phrase' {
  const trimmed = selection.trim()
  if (trimmed === '') return 'phrase'
  if (/\s/.test(trimmed)) return 'phrase'
  // Scoped to the Latin script on purpose: an unscoped \p{L} would match Han
  // and make the CJK rule below unreachable.
  if (new RegExp(`^[\\p{Script=Latin}\\p{N}'’-]{1,${LATIN_WORD_MAX_CHARS}}$`, 'u').test(trimmed)) return 'word'
  // Space-less scripts: a short run is a word, anything longer is a phrase.
  if (Array.from(trimmed).length <= CJK_WORD_MAX_CHARS) return 'word'
  return 'phrase'
}

/**
 * The labels DeepSeek renders on the action row under an assistant message.
 *
 * A fixed set, deliberately. Anything shaped like "drop the last N characters"
 * or "drop the last N lines" deletes a different N every time the page's markup
 * shifts, and the damage lands in the user's own answer. A list of known labels
 * fails the opposite way: a label the page grows that nobody listed simply stops
 * the walk, so the answer keeps one extra line instead of losing one.
 * Over-deletion is silent and eats a sentence; under-deletion shows up as
 * chrome sitting in the popup.
 */
const ACTION_LABELS: readonly string[] = [
  '复制', '点赞', '重新生成', '分享',
  'Copy', 'Like', 'Regenerate', 'Share',
]

/**
 * Whether one line of extracted page text is an action row rather than content.
 *
 * ## Why whole-line composition and not whole-line equality
 *
 * `innerText` does not reliably give one button per line. Measured in a real
 * Chrome against a row of three adjacent `<button>`s, it produced the single
 * run `复制点赞重新生成` — no separator at all — so "trimmed line equals exactly
 * one label" matches nothing and the rule silently does nothing. Whether the
 * live page renders one label per line (a flex row blockifies its children) or
 * as one run depends on CSS that cannot be read without loading a conversation,
 * so the test has to hold for both.
 *
 * So a line counts as an action row when its whitespace-free text is composed
 * **entirely** of known labels. This is still a containment test against a fixed
 * set rather than a rule about how much to delete, and it is if anything
 * stricter than equality: a single unrecognised word anywhere in the line stops
 * the walk, so the answer keeps a little chrome rather than losing a sentence.
 *
 * No label is a prefix of another, so the greedy match below is unambiguous.
 * @param line - a single line, untrimmed.
 * @returns whether the line holds nothing but action labels.
 */
function isActionLabel(line: string): boolean {
  let rest = line.replace(/\s+/g, '')
  // An empty line is a separator, not a row: without this the loop below would
  // never run and would report every blank line as an action row.
  if (rest === '') return false
  while (rest !== '') {
    const label = ACTION_LABELS.find(candidate => rest.startsWith(candidate))
    if (label === undefined) return false
    rest = rest.slice(label.length)
  }
  return true
}

/**
 * Remove the action row DeepSeek renders underneath an assistant message.
 *
 * ## What gets removed
 *
 * The action row survives into `innerText` in whichever shape the page's CSS
 * produces — one label per line, or all of them run together as
 * `复制点赞重新生成`. Either way {@link isActionLabel} recognises it, and the
 * **whole** run goes, not just its last line. Walking backwards one label at a
 * time would stop the moment the line above is no longer a label, which leaves
 * the first label glued to the answer — and that leftover is exactly the chrome
 * this exists to remove.
 *
 * ## The direction it fails in
 *
 * A label nobody listed ends the walk immediately, so the answer keeps a little
 * more than it should; that is the safe direction. The one way this
 * over-deletes is an answer whose final line is exactly the word "复制" — for an
 * explanation or a translation that is a fair trade against losing a paragraph,
 * and it is the only way the rule can eat user text.
 * @param answer - the answer as cut from the page.
 * @returns the answer without its trailing action row; the input unchanged when
 * there is no action row.
 */
function trimActionRow(answer: string): string {
  const lines = answer.split('\n')
  let end = lines.length
  while (end > 0 && isActionLabel(lines[end - 1]!)) end -= 1
  // No label at the tail: nothing to remove, and the answer comes back
  // untouched rather than merely equivalent to itself.
  if (end === lines.length) return answer
  // Consuming the run can uncover the blank line the page put between the
  // answer and the row. A blank separator is structure, never a sentence, so
  // it goes too — and only on this path, so a normal answer keeps its spacing.
  while (end > 0 && lines[end - 1]!.trim() === '') end -= 1
  return lines.slice(0, end).join('\n')
}

/**
 * Cut the assistant's answer out of the DeepSeek page text.
 *
 * DeepSeek renders the conversation as alternating user and assistant turns,
 * so the answer is the tail that follows the last user marker. Three passes,
 * most specific first:
 *
 * 1. after the last user marker, if one is recognisable;
 * 2. after a `deepseek`/`DeepSeek` attribution line, which is how a logged-out
 *    render labels the reply;
 * 3. the last non-empty block, when the page has a single turn.
 *
 * A pass that finds nothing falls through to the next rather than returning an
 * empty answer, and an all-empty page returns an empty string so the caller
 * reports "no answer read" instead of showing a blank box.
 *
 * Whatever those passes produce is finally handed to {@link trimActionRow},
 * because every one of them lands on the **whole** assistant turn — which on the
 * live page includes the copy/like/regenerate row rendered under the message.
 * Trimming inside each pass instead would mean three copies of the same rule
 * drifting apart the first time a label is added.
 * @param pageText - the visible text of the page.
 * @returns the extracted answer, possibly empty.
 */
export function extractAnswer(pageText: string): string {
  return trimActionRow(cutAssistantTurn(pageText))
}

/**
 * The structural cut, before the action row is taken off.
 * @param pageText - the visible text of the page.
 * @returns the assistant turn as the page rendered it, possibly empty.
 */
function cutAssistantTurn(pageText: string): string {
  const trimmed = pageText.trim()
  if (trimmed === '') return ''

  // Both anchors are positions in the rendered text, and the assistant's own
  // attribution is the better one: a user turn is rendered as its label ("You")
  // followed by the message body, so cutting at the label necessarily swallows
  // the user's own message. The assistant turn is labelled with the model name
  // and its text follows that label directly.
  const userIndex = lastMarkerIndex(trimmed, USER_TURN_MARKERS)
  const attributionIndex = lastAttributionIndex(trimmed)

  const anchor = attributionIndex > userIndex ? attributionIndex : userIndex
  if (anchor >= 0) {
    const tail = trimmed.slice(anchor).trim()
    // A label with no body yet means the answer has not arrived. Returning it
    // would show the user a popup reading "DeepSeek-V3" and, because the text
    // never changes, the caller would treat it as a finished answer.
    if (tail !== '' && !isTurnLabel(tail)) return tail
  }
  // An anchor that yields nothing usable (a trailing label with an empty body)
  // must not end the attempt: fall through to the block heuristic below.
  const blocks = trimmed.split(/\n{2,}/).filter(block => block.trim() !== '')
  const last = blocks.length === 0 ? '' : (blocks[blocks.length - 1] ?? '').trim()
  return isTurnLabel(last) ? '' : last
}

/**
 * Whether a block is only a turn label rather than a message.
 *
 * A conversation whose last block is "DeepSeek-V3" or "You" has a turn that was
 * rendered without a body yet, which is not an answer.
 * @param block - the trimmed text of one block.
 * @returns whether it is a bare label.
 */
function isTurnLabel(block: string): boolean {
  return /^(?:you|你|deepseek[\w.-]*)$/i.test(block)
}

/**
 * Index just past the last whole-line occurrence of any user-turn marker.
 * @param text - the page text.
 * @returns the end index of the marker, or -1 when no marker is on its own line.
 */
function lastMarkerIndex(text: string, markers: readonly string[]): number {
  let best = -1
  for (const marker of markers) {
    const index = lastIndexOfMarker(text, marker)
    if (index >= 0 && index + marker.length > best) best = index + marker.length
  }
  return best
}

/**
 * Index just past the end of the last assistant label in the page text.
 *
 * The label is the model name ("DeepSeek-V3", "DeepSeek-R1"), so matching only
 * the word and cutting there would leave the version suffix ("-V3") welded onto
 * the first word of the answer. The scan therefore takes the whole
 * whitespace-delimited word the match landed in.
 * @param text - the page text.
 * @returns the index just past the label word, or -1 when there is none.
 */
function lastAttributionIndex(text: string): number {
  const attribution = /deepseek[\w.-]*/gi
  let match: RegExpExecArray | null = attribution.exec(text)
  let last = -1
  while (match !== null) {
    last = match.index + match[0].length
    match = attribution.exec(text)
  }
  return last
}

/**
 * Find the last occurrence of a line that is exactly a user-turn marker.
 *
 * A whole-line match is what keeps the word "you" inside an answer from being
 * mistaken for the start of a new user turn.
 * @param text - the page text.
 * @param marker - the marker to find.
 * @returns the index of the match, or -1.
 */
function lastIndexOfMarker(text: string, marker: string): number {
  const pattern = new RegExp(`(?:^|\\n)${escapeRegExp(marker)}(?:\\n|$)`, 'g')
  let found = -1
  let match: RegExpExecArray | null = pattern.exec(text)
  while (match !== null) {
    found = match.index + (match[0].startsWith('\n') ? 1 : 0)
    match = pattern.exec(text)
  }
  return found
}

/**
 * Escape a string for literal use inside a `RegExp`.
 * @param value - the raw string.
 * @returns the escaped string.
 */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Whether the page text looks like a signed-out DeepSeek.
 *
 * The login surface is the one state in which typing into a composer would be
 * silently useless: the field is present, the send button works, and the
 * answer never comes because the session is anonymous.
 * @param pageText - the visible page text.
 * @returns true when the page is asking the user to sign in.
 */
export function looksSignedOut(pageText: string): boolean {
  const text = pageText.toLowerCase()
  if (!/登录|log in|login|sign in|sign up/.test(text)) return false
  // A signed-in conversation also shows the login link in a menu; require that
  // the page carries no conversation content before calling it signed out.
  return !/\bdeepthink\b|\bthinking\b/i.test(pageText) || text.length < 400
}

/** How the caller wants a translation performed. */
export type TranslationStrategy = 'site' | 'deepseek'

/** A translation engine this plugin can drive through the host browser. */
export interface TranslationEngine {
  /** Stable id, stored in settings and used in the panel's engine picker. */
  id: string
  /** Human-readable name, shown in the popup's status line. */
  name: string
  /**
   * Build the URL for one translation request.
   *
   * Each engine is a site that accepts the text and the language pair as URL
   * parameters, so the result is on screen without any interaction and without
   * the Host needing a per-site DOM hook — which matters, because third-party
   * markup changes without notice and a stale selector would silently stop
   * working where a URL keeps working.
   */
  url: (text: string, target: string) => string
}

/**
 * 有道's dictionary.
 *
 * `/result?word=` is the path that still performs a lookup.
 * `dict.youdao.com/?key=…` — the form this shipped with — renders the 有道
 * **homepage** and ignores the parameter entirely, so a word lookup produced a
 * page of navigation links and no entry at all, with nothing in the page text to
 * show that the lookup had not happened.
 *
 * `lang=en` is deliberate and not a typo. It is the only value that returns an
 * entry for both scripts — a Chinese word gets its English definitions, an
 * English word gets its Chinese ones — because 有道 keys that parameter off which
 * side of the entry it is rendering. `lang=zh` renders a header and then nothing.
 *
 * This is the DICTIONARY, not the sentence translator: a single word is an
 * explanation request and `dict.youdao.com` answers it with entries, phonetics
 * and examples. The sentence translator at fanyi.youdao.com does not carry a
 * whole sentence usefully through its URL form, which is why a phrase goes to Bing.
 */
const YOUDAO_ENGINE: TranslationEngine = {
  id: 'youdao',
  name: '有道词典',
  url: text => `https://dict.youdao.com/result?${new URLSearchParams({ word: text, lang: 'en' })}`,
}

/** Bing's translator. */
const BING_ENGINE: TranslationEngine = {
  id: 'bing',
  name: 'Bing 翻译',
  url: (text, target) =>
    `https://www.bing.com/translator?${new URLSearchParams({ from: 'auto', to: target, text })}`,
}

/** Baidu's translator. */
const BAIDU_ENGINE: TranslationEngine = {
  id: 'baidu',
  name: '百度翻译',
  url: (text, target) =>
    `https://fanyi.baidu.com/?${new URLSearchParams({ from: 'auto', to: target, query: text })}`,
}

/** The engines offered out of the box. */
export const TRANSLATION_ENGINES: readonly TranslationEngine[] = [YOUDAO_ENGINE, BING_ENGINE, BAIDU_ENGINE]

/**
 * The stored setting value meaning "let the selection decide".
 *
 * Exported because it is currently spelled as a bare `'auto'` in at least three
 * places across the client, and the settings card's compiled default for it does
 * **not** match the Host schema's. Two spellings that must agree, one exported
 * name that cannot disagree.
 */
export const AUTO_ENGINE_ID = 'auto'

/**
 * Which engine each shape of selection goes to when the setting is `auto`.
 *
 * A map over the classification rather than a lookup by id string. The values
 * are the engine objects themselves, so a renamed or dropped engine is a
 * compile error rather than a runtime miss — and the old fallback on a miss
 * returned the **first** engine in the list, which is 有道. Any id typo
 * therefore turned every sentence in the plugin into a dictionary lookup, which
 * is exactly the reported shape of "even a very long sentence goes to 有道".
 */
const AUTO_ENGINES: Readonly<Record<'word' | 'phrase', TranslationEngine>> = {
  word: YOUDAO_ENGINE,
  phrase: BING_ENGINE,
}

/**
 * The target languages offered in the settings card, as the codes the
 * translation sites expect.
 *
 * A short list on purpose: each entry maps to a code every supported engine
 * accepts, so a chosen language never produces a request the site rejects.
 */
export const TARGET_LANGUAGES: readonly { code: string; name: string }[] = [
  { code: 'zh-Hans', name: '简体中文' },
  { code: 'zh-Hant', name: '繁體中文' },
  { code: 'en', name: 'English' },
  { code: 'ja', name: '日本語' },
  { code: 'ko', name: '한국어' },
  { code: 'fr', name: 'Français' },
  { code: 'de', name: 'Deutsch' },
  { code: 'es', name: 'Español' },
  { code: 'ru', name: 'Русский' },
]

/**
 * Translate a selection.
 *
 * ## Why the translation site is the default
 *
 * A translation site returns in one to three seconds, costs no quota, and
 * leaves the DeepSeek conversation untouched. The DeepSeek web page produces
 * better prose for a sentence but takes ten seconds or more, spends the user's
 * chat quota, and leaves the transcript full of throwaway questions. So the
 * site path is the default and the DeepSeek path is the fallback, and the
 * fallback exists because a translation site can lose a race with its own
 * captcha — in which case asking DeepSeek still answers.
 *
 * ## What counts as "the site failed"
 *
 * Only one thing: the site produced **no readable text at all** once it had been
 * given a real chance to render. Two earlier definitions both sent ordinary
 * translations to DeepSeek:
 *
 * - "the page text was long enough". A dictionary entry or a one-word result is
 *   short, so a perfectly good lookup was judged a failure and the fallback
 *   navigated away from the page the user was reading.
 * - "the first read came back empty, or failed". A prefilled translation site
 *   paints a shell and fetches its entry afterwards, so the first second or two
 *   of its life is legitimately empty, and the first read after a navigation
 *   routinely fails outright. Reading that as a verdict is what made 翻译 look
 *   like it "jumps to DeepSeek".
 *
 * {@link waitForSiteRender} replaces both with the signal that actually means
 * "rendered": the page text holding still, for long enough that a slow site is
 * not mistaken for a dead one. Whatever happens, the fallback is announced in
 * the outcome's `note` — the user watches the page change under them, and a
 * silent change is indistinguishable from a bug.
 *
 * ## What the main tab should be showing when this returns
 *
 * The translation site. Not DeepSeek, and not whatever else arrived while the
 * site was loading. Anything that moved the command target in the meantime is
 * put back by {@link ensureSiteIsShowing}, and if that fails the outcome says
 * so with a `site-moved` note rather than reporting a result nobody can see.
 * @param text - the selection to translate.
 * @param api - the route client.
 * @param options - engine, target language, and the DeepSeek fallback.
 * @returns what happened, including the text when it could be read back.
 */
export async function translateSelection(
  text: string,
  api: SideBrowserApi,
  options: TranslateOptions = {},
): Promise<TranslationOutcome> {
  return await withTheTab(() => runTranslateSelection(text, api, options))
}

/**
 * The translation attempt itself, without the tab gate.
 * @param text - the selection to translate.
 * @param api - the route client.
 * @param options - engine, target language, and the DeepSeek fallback.
 * @returns what happened, including the text when it could be read back.
 */
async function runTranslateSelection(
  text: string,
  api: SideBrowserApi,
  options: TranslateOptions = {},
): Promise<TranslationOutcome> {
  const trimmed = text.trim()
  if (trimmed === '') return { kind: 'empty' }
  // Word vs sentence picks the site: see engineForSelection. A caller that
  // pinned an engine keeps it.
  const engine = engineForSelection(trimmed, options.engine)
  const target = options.target ?? 'zh-Hans'
  const timeoutMs = options.timeoutMs ?? 15_000

  /**
   * Ask DeepSeek instead, and say why the site was passed over.
   *
   * The DeepSeek path navigates away from the translation site, so whatever
   * this returns has to explain the change the user is about to see. The site
   * reason wins over DeepSeek's own failure: a blank site plus a signed-out
   * DeepSeek is still "the translation site gave me nothing", and that is the
   * half the user can act on.
   */
  const fallBack = async (siteReason: TranslationNote): Promise<TranslationOutcome> => {
    if (options.fallbackToDeepSeek === false) {
      return { kind: 'host-error', reason: `The translation site produced no readable text (${siteReason})` }
    }
    const outcome = await viaDeepSeek(trimmed, target, api, options.onProgress, options.timeoutMs)
    if (outcome.kind === 'translated') return outcome
    if (outcome.kind === 'host-error') return outcome
    // Both halves are worth saying. `note` is why the translation site was
    // passed over — the reason the page under the user changed — and `fallback`
    // is why DeepSeek, which the user is now looking at, produced nothing
    // either. Reporting only the second half is what made the jump look
    // arbitrary.
    const fallback = outcome.kind === 'login-required' || outcome.kind === 'composer-missing' || outcome.kind === 'timeout'
      ? outcome.kind
      : undefined
    return {
      kind: 'opened',
      engine: engine.id,
      note: siteReason,
      ...(fallback === undefined ? {} : { fallback }),
    }
  }

  options.onProgress?.('opening', engine.name)
  const navigated = await api.navigate(engine.url(trimmed, target))
  if (!navigated.ok) {
    // A navigation failure means the site is not reachable at all, which the
    // DeepSeek bridge can still answer around — so it gets the fallback, with
    // the site named as the thing that failed.
    if (options.fallbackToDeepSeek === false) return { kind: 'host-error', reason: navigated.error }
    return await fallBack('site-unreachable')
  }

  // Where we actually ended up, redirects included. This is the page the user
  // asked for, and the thing the tab must still be showing when we are done.
  const landed = await api.state()
  const landedUrl = landed.ok && landed.value.url !== '' ? landed.value.url : engine.url(trimmed, target)

  const site = await waitForSiteRender(api, timeoutMs)

  // Only a site that produced no readable text at all falls back.
  if (!site.rendered) return await fallBack('site-blank')

  // The site rendered. Put it back on screen if something took the tab meanwhile.
  //
  // This is the reported bug: pressing 翻译 also reveals the sidebar, and the
  // panel navigates the command target to its own default URL (chat.deepseek.com)
  // whenever it mounts. That navigation races this one, and when it wins the
  // user watches 有道 open and then get replaced by a chat page — while this
  // function reports plain success, because from here nothing went wrong. The
  // translation site loaded; it just stopped being what was on screen.
  if (await ensureSiteIsShowing(api, landedUrl, timeoutMs)) {
    return { kind: 'opened', engine: engine.id }
  }
  // The site was produced and something else is still holding the tab. Say so
  // rather than reporting a result the user cannot see.
  return { kind: 'opened', engine: engine.id, note: 'site-moved' }
}

/**
 * Put the translation site back on screen if something navigated away from it.
 *
 * One attempt, and only once. A tab that is re-checked forever would fight a
 * user who deliberately clicked elsewhere while a slow site was loading, which
 * is a worse outcome than telling them the tab moved.
 * @param api - the route client.
 * @param landedUrl - the URL the translation actually landed on, redirects included.
 * @param timeoutMs - the budget for the retry.
 * @returns whether the site is on screen when this returns.
 */
async function ensureSiteIsShowing(api: SideBrowserApi, landedUrl: string, timeoutMs: number): Promise<boolean> {
  const here = await api.state()
  // An unreadable state is not evidence that the tab moved, so leave it alone
  // rather than navigating on a guess.
  if (!here.ok) return true
  if (sameTarget(here.value.url, landedUrl)) return true
  const again = await api.navigate(landedUrl)
  if (!again.ok) return false
  const site = await waitForSiteRender(api, timeoutMs)
  if (!site.rendered) return false
  const settled = await api.state()
  return !settled.ok || sameTarget(settled.value.url, landedUrl)
}

/** How long a translation page must be given before an empty body is believed. */
const SITE_SETTLE_MS = 3_500

/** Consecutive unchanged reads that mean a page has finished rendering. */
const SITE_QUIET_POLLS = 2

/** How often the translation page is re-read while it settles. */
const SITE_POLL_MS = 800

/** Consecutive failed reads tolerated before the read itself is called broken. */
const SITE_READ_FAILURES = 3

/** What a translation site did once it had been given time to render. */
interface SiteRender {
  /** True when the page carried readable text, which is the success case. */
  rendered: boolean
  /** The last read error, when the page could not be read at all. */
  detail?: string
}

/**
 * Wait for a prefilled translation site to finish rendering, and say whether it did.
 *
 * ## Why "stopped changing" rather than "is non-empty"
 *
 * A translation site is an ordinary web page: it paints a shell and fetches its
 * entry afterwards. Its body is therefore legitimately empty for the first
 * second or two, and the first read after a navigation routinely **fails**
 * outright because it lands inside the navigation. Both were read as "the site
 * produced nothing", which is the one condition that sends a translation to
 * DeepSeek — so an ordinary lookup got replaced by a chat page and the user was
 * told nothing about why.
 *
 * So the completion signal is the same one the DeepSeek bridge already uses,
 * applied to the site: the page text **holds still**. A blank page is also
 * still, so it is not believed until {@link SITE_SETTLE_MS} has passed — long
 * enough that a slow site is never mistaken for a dead one — and a failed read
 * is a gap in the observation, never a verdict on the page.
 *
 * The success case is deliberately generous: any readable text means the user
 * is looking at a live page and can read the result from the sidebar themselves.
 * Only a body that never carried a single word falls back to DeepSeek.
 * @param api - the route client.
 * @param timeoutMs - the whole budget for the site, shared with the caller.
 * @returns whether the site rendered, plus any read failure worth reporting.
 */
async function waitForSiteRender(api: SideBrowserApi, timeoutMs: number): Promise<SiteRender> {
  const started = Date.now()
  const deadline = started + timeoutMs
  let previous: string | undefined
  let quiet = 0
  let failures = 0
  let detail: string | undefined
  while (Date.now() < deadline) {
    await delay(Math.min(SITE_POLL_MS, Math.max(0, deadline - Date.now())))
    const read = await api.text({ maxChars: 6_000, fromEnd: true })
    if (!read.ok) {
      // A gap in the observation, not a verdict on the page. Only a sustained
      // run of failures means the page cannot be read at all.
      failures += 1
      detail = read.error
      if (failures >= SITE_READ_FAILURES) return { rendered: false, detail }
      continue
    }
    failures = 0
    const text = read.value.text
    if (text === previous) quiet += 1
    else {
      quiet = 0
      previous = text
    }
    // An empty body is never a success and never a verdict; keep waiting.
    if (text === '') continue
    if (quiet >= SITE_QUIET_POLLS && Date.now() - started >= SITE_SETTLE_MS) return { rendered: true }
  }
  // Out of time. Anything the page ever carried is a result the user is already
  // reading in the sidebar, so only a body that stayed empty counts as failed.
  return { rendered: previous !== undefined && previous !== '', ...(detail === undefined ? {} : { detail }) }
}

/**
 * Choose the engine for a selection.
 *
 * The two things a user selects want different sites. A single word is really an
 * "explain this word" request, and 有道's dictionary entry answers that far
 * better than a sentence-level translator does. A sentence is a real
 * translation request, and 有道's URL form does not carry one — it answers a
 * phrase lookup with nothing useful — so a phrase goes to Bing.
 *
 * An engine the user pinned in settings always wins — that is why a user whose
 * setting is anything other than {@link AUTO_ENGINE_ID} sees 有道 for *every*
 * selection, long sentences included, and no amount of changing this rule will
 * move them. The rule only decides when the setting lets it decide.
 * @param selection - the selected text.
 * @param preferred - the configured engine, when the user set one.
 * @returns the engine to use.
 */
export function engineForSelection(selection: string, preferred?: TranslationEngine): TranslationEngine {
  if (preferred !== undefined) return preferred
  return AUTO_ENGINES[classifySelection(selection)]
}

/** Options for one {@link translateSelection} call. */
export interface TranslateOptions {
  /** The site to try first; the first entry of {@link TRANSLATION_ENGINES} by default. */
  engine?: TranslationEngine
  /** Target language code the site understands. */
  target?: string
  /** How long to wait for the site's own result before falling back. */
  timeoutMs?: number
  /** Whether to ask DeepSeek when the site yields nothing; default true. */
  fallbackToDeepSeek?: boolean
  /** Progress reporting, shared with the DeepSeek bridge. */
  onProgress?: (stage: DeepSeekWebStage, detail?: string) => void
}

/**
 * Ask DeepSeek to translate, as the fallback path.
 *
 * Calls the ungated core: this runs *inside* {@link translateSelection}, which
 * already holds the tab, so going back through {@link askDeepSeekWeb} would
 * queue behind the action that is running it and wait out the whole handoff
 * timeout before asking anything.
 * @param text - the selection.
 * @param target - the target language name.
 * @param api - the route client.
 * @param onProgress - progress reporting.
 * @param timeoutMs - the DeepSeek bridge's own deadline.
 * @returns the DeepSeek outcome, with an `engine` marker added on success.
 */
async function viaDeepSeek(
  text: string,
  target: string,
  api: SideBrowserApi,
  onProgress: ((stage: DeepSeekWebStage, detail?: string) => void) | undefined,
  timeoutMs: number | undefined,
): Promise<TranslationOutcome> {
  const outcome = await runAskDeepSeekWeb(buildTranslatePrompt(text, target), api, { onProgress, timeoutMs })
  return outcome.kind === 'answer' ? { kind: 'translated', text: outcome.text, engine: 'deepseek' } : outcome
}

/**
 * Why a translation attempt ended up on a page other than the translation site.
 *
 * The DeepSeek fallback **navigates away from** whatever the translation site
 * showed, so a caller has to be able to say why — without that, the swap is
 * silent and looks arbitrary, which is exactly the report this exists to fix:
 * "I pressed 翻译 and it jumped to DeepSeek".
 *
 * `site-*` names the **translation site** as the thing that failed, which is the
 * half the user can act on and the half that used to be lost: the outcome
 * described DeepSeek's trouble, never the site that sent them there. The rest
 * describe a fallback that was tried and produced no text either. An `empty`
 * selection can never reach this branch, so it is excluded from the union
 * rather than being a note the caller cannot explain.
 */
export type TranslationNote =
  /** The translation site could not be opened at all. */
  | 'site-unreachable'
  /** The site opened but never rendered a single readable character. */
  | 'site-blank'
  /**
   * The translation site was produced, but something else is on screen.
   *
   * The commonest source is the sidebar panel: it navigates the command target
   * to its own default URL whenever it mounts, and pressing 翻译 reveals the
   * sidebar. The tab is handed back once, and this note is what the user gets
   * when it could not be kept.
   */
  | 'site-moved'
  /** The fallback needed a signed-in DeepSeek session and did not have one. */
  | 'login-required'
  /** The fallback could not get the prompt into DeepSeek's composer. */
  | 'composer-missing'
  /** The fallback asked DeepSeek and ran out of time. */
  | 'timeout'

/** What a translation attempt produced. */
export type TranslationOutcome =
  /** A translation was read back; `engine` names where it came from. */
  | { kind: 'translated'; text: string; engine: string }
  /**
   * The site is open in the sidebar and its result is on screen there.
   *
   * `note` is present exactly when the DeepSeek fallback was used instead, and
   * says why the translation site was passed over — which is why the page under
   * the user is no longer the page this asked for. `fallback` adds why the
   * fallback produced no text either, so a caller can tell "DeepSeek fixed it"
   * from "DeepSeek could not help and the site still has nothing".
   */
  | { kind: 'opened'; engine: string; note?: TranslationNote; fallback?: TranslationNote }
  /** The selection was empty. */
  | { kind: 'empty' }
  /** DeepSeek needs a signed-in session. */
  | { kind: 'login-required' }
  /** DeepSeek's composer was not found. */
  | { kind: 'composer-missing' }
  /** No complete answer in time. */
  | { kind: 'timeout'; elapsedMs: number }
  /** A route call failed. */
  | { kind: 'host-error'; reason: string }

/**
 * Ask DeepSeek a question, taking exclusive use of the tab while it does.
 *
 * The serialisation is here rather than inside the work so that
 * {@link translateSelection}, which calls the same work from inside its own
 * hold on the tab, cannot queue behind itself. See {@link withTheTab}.
 * @param prompt - the full prompt to type.
 * @param api - the route client.
 * @param options - deadlines and progress reporting.
 * @returns what the attempt produced.
 */
export async function askDeepSeekWeb(
  prompt: string,
  api: SideBrowserApi,
  options: AskDeepSeekWebOptions = {},
): Promise<DeepSeekWebOutcome> {
  return await withTheTab(() => runAskDeepSeekWeb(prompt, api, options))
}

/**
 * The DeepSeek attempt itself, without the tab gate.
 * @param prompt - the full prompt to type.
 * @param api - the route client.
 * @param options - deadlines and progress reporting.
 * @returns what the attempt produced.
 */
async function runAskDeepSeekWeb(
  prompt: string,
  api: SideBrowserApi,
  options: AskDeepSeekWebOptions = {},
): Promise<DeepSeekWebOutcome> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS
  const deadline = Date.now() + timeoutMs
  const onProgress = options.onProgress

  onProgress?.('opening')
  const state = await api.state()
  if (!state.ok) return { kind: 'host-error', reason: state.error }

  // No attached browser means nothing can be typed at all, which is a different
  // problem from being signed out of DeepSeek and deserves its own report.
  if (!state.value.attached) {
    return { kind: 'host-error', reason: 'no browser is attached to this DSH instance' }
  }

  const alreadyThere = state.value.url.startsWith('https://chat.deepseek.com')
  if (!alreadyThere) {
    const navigated = await api.navigate(DEEPSEEK_CHAT_URL)
    if (!navigated.ok) return { kind: 'host-error', reason: navigated.error }
  }

  // Give the chat page a moment to mount its composer after a navigation.
  await delay(pollMs)
  const beforeText = await api.text({ maxChars: 4_000 })
  if (!beforeText.ok) return { kind: 'host-error', reason: beforeText.error }
  if (looksSignedOut(beforeText.value.text)) return { kind: 'login-required' }

  // Is DeepSeek still the page on screen?
  //
  // Between opening DeepSeek and typing into it there is a window in which
  // something else can take the tab — the sidebar panel navigates the command
  // target to its own default URL whenever it mounts, which is exactly what
  // happens when pressing a button reveals the sidebar. Without this check the
  // attempt types the prompt into whatever page won that race and then reports
  // a DeepSeek composer that "does not exist", which is a page it never looked
  // at. Read from `/state` rather than from the page text, because a redirect
  // or a locale variant must not read as the tab having moved.
  const where = await api.state()
  if (where.ok && !where.value.url.startsWith(DEEPSEEK_ORIGIN)) {
    return {
      kind: 'composer-missing',
      reason: `the tab moved to ${where.value.url} before the prompt could be typed`,
    }
  }

  onProgress?.('typing')
  let typed = false
  // Every selector's refusal is kept, so a failure is a diagnosis rather than
  // a shrug: "the input box is not there" and "the browser refused the
  // command" send a user to two completely different places.
  const attempts: string[] = []
  for (const selector of COMPOSER_SELECTORS) {
    const entered = await api.type(prompt, selector)
    if (entered.ok) {
      typed = true
      break
    }
    attempts.push(`${selector} → ${entered.error}`)
    // A refusal that is about the element is the expected outcome for all but
    // one entry, so the next selector gets its turn. Anything else — a dead
    // tab, a Host that is not answering — is a real problem and must not be
    // retried against eight more selectors.
    if (!SELECTOR_MISS.test(entered.error)) {
      return { kind: 'host-error', reason: entered.error }
    }
  }
  if (!typed) {
    return {
      kind: 'composer-missing',
      reason: `DeepSeek's composer was not found; tried ${attempts.length} selectors: ${attempts.join('; ')}`,
    }
  }

  const sent = await api.key('Enter')
  if (!sent.ok) return { kind: 'host-error', reason: sent.error }

  onProgress?.('waiting')
  let previousLength = -1
  let quiet = 0
  // Whether the page has ever shown the prompt as a turn. Tracked across the
  // whole attempt because running out of time without ever having asked is not
  // a slow model — it is a question that was never asked, and saying "timed
  // out" sends the user to wait for a reply that was never requested.
  let accepted = false
  // How long to keep waiting for the page to ACCEPT the prompt before concluding
  // it never will. Clamped to just inside the caller's own deadline, so a short
  // deadline still gets the verdict as soon as it can rather than only at the end.
  const acceptBy = Date.now() + Math.min(ACCEPT_PROBE_MS, Math.max(0, timeoutMs - pollMs))
  // Compared whitespace-insensitively: the prompt is matched against rendered
  // text, where paragraph breaks and indentation are re-flowed by the browser
  // and need not match the characters that were typed.
  const needle = collapseWhitespace(prompt.trim().slice(0, 40))
  while (Date.now() < deadline) {
    await delay(Math.min(pollMs, Math.max(0, deadline - Date.now())))
    const read = await api.text({ maxChars: PAGE_READ_CHARS, fromEnd: true })
    if (!read.ok) {
      // A read that failed once is usually a mid-navigation gap; only a
      // sustained failure should end the attempt, and the next iteration will
      // find out.
      quiet = 0
      continue
    }
    const pageText = read.value.text
    if (looksSignedOut(pageText)) return { kind: 'login-required' }
    // The page never showed the prompt as a turn. Typing and Enter both
    // "succeed" against a chat that will not take the text, so the only honest
    // reading is that the page did not accept it. This is NOT a login problem:
    // the loop above has already returned `login-required` for a page that
    // looks signed out, so reaching here means the session is fine and the
    // composer simply swallowed the keystrokes. Reporting "log in" anyway sent
    // the user to fix a login that was never broken, and left the real cause
    // (a controlled composer whose state never saw the input) unnamed.
    accepted = needle !== '' && collapseWhitespace(pageText).includes(needle)
    if (!accepted) {
      if (Date.now() > acceptBy) {
        return {
          kind: 'composer-missing',
          reason: 'the text reached the page, but DeepSeek never showed the question as a message',
        }
      }
      // Until the prompt is a turn there is no answer to read, only the page's
      // own furniture — the greeting, the mode toggles, whatever else is on a
      // fresh chat page. That text is stable, so settling on it would return a
      // "reply" the model never wrote.
      continue
    }
    const answer = extractAnswer(pageText)
    // Before the assistant types anything, the page ends with the user's own
    // turn, and the cut from there is the prompt that was just sent. Treating
    // it as an answer is stable, so the poll loop would settle on it and the
    // popup would show the user their own selection back as DeepSeek's reply.
    // An answer identical to what we typed is therefore not yet an answer.
    const isEcho = answer !== '' && answer === prompt.trim()
    if (answer !== '' && !isEcho) {
      if (answer.length === previousLength) {
        quiet += 1
        if (quiet >= QUIET_POLLS) {
          onProgress?.('reading', answer)
          return { kind: 'answer', text: answer }
        }
      } else {
        quiet = 0
        previousLength = answer.length
      }
    }
  }
  // Out of time. A page that never showed the prompt never had a question
  // asked of it, so the honest report is the composer, not the clock.
  return accepted
    ? { kind: 'timeout', elapsedMs: timeoutMs }
    : {
        kind: 'composer-missing',
        reason: 'the text reached the page, but DeepSeek never showed the question as a message',
      }
}