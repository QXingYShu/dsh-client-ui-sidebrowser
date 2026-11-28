/**
 * Readable tab names, so a model can say "close the bing tab" instead of "close tab-7".
 *
 * @module dsh-sidebrowser/browser/tab-name
 *
 * ## Why this exists
 *
 * The driver mints ids as `tab-1`, `tab-2`, ... and has to keep doing so: an id
 * is what the routes, the tests and the CDP bookkeeping index a tab by, it has to
 * survive a rename, and it has to exist while the new target is still loading.
 * But an id is a poor handle for a model. It cannot be guessed from the request
 * ("open bing and read it"), it says nothing in a refusal ("no tab with id
 * tab-7"), and a model that has to carry one across two calls gets it wrong more
 * often than it gets a name wrong.
 *
 * So a tab carries both. `id` stays the machine key; `name` is the handle a model
 * reads, writes and says out loud. A name is unique among live tabs
 * (case-insensitively), at most {@link TAB_NAME_MAX} characters, and derived from
 * the URL when the caller does not supply one - `bing`, `chat-deepseek-com`,
 * `github-com-repo` - which is what makes "close the bing tab" work without the
 * model having read anything first.
 *
 * ## Why nothing here throws
 *
 * This module is pure string work and knows nothing about the driver's error
 * type, deliberately: importing `BrowserError` here would make `driver.ts` and
 * this file import each other. A caller that needs a refusal (the driver does,
 * for an explicit name with no letters in it) turns `undefined` into its own
 * typed error, and can then name the rule in its own words.
 */

/** Longest name this module will produce, in code points. */
export const TAB_NAME_MAX = 24

/** Name used when the target yields nothing usable (a blank page, an empty string). */
const FALLBACK_NAME = 'tab'

/** Name for a fresh, not-yet-navigated tab. */
const BLANK_NAME = 'new-tab'

/** Everything that is not a letter, a digit or an underscore separates name parts. */
const NAME_SEPARATOR = /[^\p{L}\p{N}_]+/gu

/** Leading and trailing separators, which a slug must not carry. */
const EDGE_SEPARATOR = /^-+|-+$/gu

/** Targets that mean "a tab with nothing in it yet", which all slug to one name. */
const BLANK_PREFIXES = [
  'about:blank',
  'chrome://newtab',
  'chrome://new-tab-page',
  'edge://newtab',
  'edge://new-tab-page',
] as const

/** Options for {@link tabSlug}. */
export interface TabSlugOptions {
  /**
   * Shortcut names mapped to their urls, so a target that IS a shortcut key keeps
   * the key as its name (`deepseek`, `bing`) instead of slugging the host.
   */
  shortcuts?: Readonly<Record<string, string>>
  /** Names already in use; the result never collides with one, case-insensitively. */
  taken?: Iterable<string>
}

/**
 * Cap a string to {@link TAB_NAME_MAX} code points and trim the separator that
 * truncation can leave behind.
 * @param value - the candidate name.
 * @returns the capped name, possibly empty.
 */
function cap(value: string): string {
  const points = [...value]
  const sliced = points.length <= TAB_NAME_MAX ? value : points.slice(0, TAB_NAME_MAX).join('')
  return sliced.replace(EDGE_SEPARATOR, '')
}

/**
 * Turn a caller-supplied name into the form a tab stores.
 *
 * Letters and digits of any script survive, so a Chinese name is a legal name;
 * runs of anything else (spaces, punctuation, emoji) become one hyphen, because
 * the name also has to be cheap to type in a tool argument.
 * @param raw - the name as the caller wrote it.
 * @returns the normalized name, or undefined when nothing usable is left.
 */
export function normalizeTabName(raw: string): string | undefined {
  const collapsed = raw.trim().replace(NAME_SEPARATOR, '-')
  const name = cap(collapsed.replace(EDGE_SEPARATOR, ''))
  return name === '' ? undefined : name
}

/**
 * The name a target would get if the caller does not choose one.
 *
 * A url becomes its host plus a short last path segment (`github-com-repo`),
 * which is stable for the page the model asked for and tells two tabs of the same
 * site apart. A shortcut key is used as written, because `deepseek` is a better
 * handle than `chat-deepseek-com` for the page the model named that way.
 * @param target - a url, a shortcut name, or `about:blank`.
 * @param options - shortcut table and names already taken.
 * @returns a unique, normalized name.
 */
export function tabSlug(target: string, options: TabSlugOptions = {}): string {
  const trimmed = target.trim()
  const taken = options.taken ?? []
  if (trimmed === '') return uniqueTabName(FALLBACK_NAME, taken)
  if (isBlankTarget(trimmed)) return uniqueTabName(BLANK_NAME, taken)
  const isShortcut = options.shortcuts?.[trimmed] !== undefined
  const base = normalizeTabName(isShortcut ? trimmed : hostSlug(trimmed)) ?? FALLBACK_NAME
  return uniqueTabName(base, taken)
}

/**
 * Append a counter until the name is unused.
 * @param base - the preferred name, already normalized.
 * @param taken - names in use.
 * @returns a name not in `taken`, compared case-insensitively.
 */
export function uniqueTabName(base: string, taken: Iterable<string> = []): string {
  const used = new Set<string>()
  for (const name of taken) used.add(name.toLowerCase())
  if (!used.has(base.toLowerCase())) return base
  // The bound exists so a caller cannot hang the Host by passing thousands of
  // colliding names; 999 tabs of one host is already past any cap we ship.
  for (let counter = 2; counter < 1000; counter += 1) {
    const suffix = `-${counter}`
    const head = cap([...base].slice(0, TAB_NAME_MAX - suffix.length).join(''))
    const candidate = `${head === '' ? FALLBACK_NAME : head}${suffix}`
    if (!used.has(candidate.toLowerCase())) return candidate
  }
  return cap(`${FALLBACK_NAME}${Date.now() % 100000}`)
}

/**
 * Whether two names refer to the same tab, the way a lookup does.
 * @param a - one name.
 * @param b - the other.
 * @returns true when they match case-insensitively.
 */
export function sameTabName(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase()
}

/**
 * Whether a target is a blank page rather than a real destination.
 * @param target - the url the caller asked for.
 * @returns true for the browser's own empty pages.
 */
export function isBlankTarget(target: string): boolean {
  const lower = target.trim().toLowerCase()
  return BLANK_PREFIXES.some(prefix => lower.startsWith(prefix))
}

/**
 * Parse a url, tolerating the scheme-less form a model sometimes writes.
 * @param target - the url text.
 * @returns the parsed url, or undefined when it is not one.
 */
function parseUrl(target: string): URL | undefined {
  try {
    return new URL(target)
  } catch {
    try {
      return new URL(`https://${target}`)
    } catch {
      return undefined
    }
  }
}

/**
 * Whether a path segment is worth putting in a name.
 *
 * A search or session path is a query blob (`/search?q=...` yields no segment,
 * `/c/abc123.../uuid` yields a uuid) and makes a name that no human or model can
 * recognize, so only short, word-shaped segments are used.
 * @param segment - one decoded path segment.
 * @returns true when the segment reads as a word.
 */
function isSlugWorthy(segment: string): boolean {
  return segment.length <= 20 && /^[\p{L}\p{N}._-]+$/u.test(segment) && segment.includes('.') === false
}

/**
 * The host-and-tail part of a slug.
 * @param target - the url.
 * @returns a slug-shaped string, or the target itself when it is not a url.
 */
function hostSlug(target: string): string {
  const url = parseUrl(target)
  if (url === undefined) return target
  const host = url.hostname.replace(/^www\./u, '')
  if (host === '') return target
  const segments = url.pathname.split('/').filter(segment => segment !== '')
  const last = segments.at(-1)
  return last !== undefined && isSlugWorthy(last) ? `${host}-${last}` : host
}
