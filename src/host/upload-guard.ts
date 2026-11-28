/**
 * Which host files an upload may name, and where they really are.
 *
 * @module dsh-sidebrowser/host/upload-guard
 *
 * ## Why this exists
 *
 * `browser_act` with `action: "upload"` hands a file from this machine to a page
 * that is, by construction, remote: whatever the site does with the bytes happens
 * off this machine and cannot be taken back. Every other verb in this plugin
 * moves *data about* a page. This one moves *data off the machine*, and the
 * model decides which bytes leave. The most dangerous thing an agent can be
 * talked into is therefore one line long - read `~/.ssh/id_rsa`, upload it into
 * the form on the page it was asked to fill in - and a prompt injection on a
 * half-read page is enough to ask for exactly that. Nothing downstream would
 * look wrong: the upload succeeds, the page reports success, the conversation
 * moves on.
 *
 * So the boundary is a list of directories the user wrote down in settings, and
 * the rule is that a file must sit inside one of them. The check is made against
 * the file's *real* location, after every link and every `..` has been resolved,
 * because the path a caller writes is a claim about where a file is, and the
 * filesystem is the only authority on whether that claim is true.
 *
 * ## Why it is a pure module
 *
 * No CDP, no Chrome, no plugin state: two functions over strings and the
 * filesystem. That is what makes the cases that matter testable without a
 * browser - a symlink that leaves the root, a sibling directory whose name
 * merely *starts* with the root's, a root spelled in the other case - and those
 * cases are exactly the ones that decide whether the boundary holds. A guard
 * that could only be exercised through a live page is a guard nobody dares
 * change.
 *
 * ## Why the path is checked twice
 *
 * First lexically: resolve the candidate and the roots and compare them, which
 * answers `..` traversal and the prefix trap (`E:\work-evil` is not `E:\work`)
 * without touching the disk. Only a path that survives that is resolved with
 * `realpath`, and the result is compared again - the second comparison is what
 * catches a symlink inside the root that points out of it.
 *
 * The order is not cosmetic. Resolving first would mean calling `realpath` on
 * arbitrary paths a model asked about, and the difference between its errors
 * would tell the caller which paths exist on this host: a filesystem probe by
 * proxy, one tool result at a time. Refusing on the cheap comparison first keeps
 * "outside the roots" the answer for everything outside, whether or not it
 * happens to exist.
 */

import { realpath, stat } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'

/** What the caller turns into an `ok: false` tool result. */
export interface UploadDecision {
  /** Allowed: the absolute path to upload, with every link resolved. */
  path?: string
  /** Refused: a stable code the tool layer branches on. */
  code?: string
  /** Refused: why, in one English sentence that says how to fix it. */
  message?: string
}

/** One separator, or a run of them, between directories in the settings string. */
const SEPARATORS = /[;,\r\n]+/

/** A configured root, in the spelling the user gave and the one on disk. */
interface RootForms {
  /** `path.resolve` of the configured string: the directory the user named. */
  declared: string
  /** Its real path, or `declared` when it does not exist. */
  physical: string
}

/**
 * Compare two paths the way this platform compares them.
 *
 * Windows resolves `E:\Work\a.txt` and `e:\work\a.txt` to the same file, so a
 * comparison that disagreed would refuse a file the user had configured a root
 * for, in a way with no visible cause. `toLowerCase` and not
 * `toLocaleLowerCase`: a filesystem's folding is not locale-dependent, and under
 * a `tr-TR` process the locale-aware one turns `I` into a dotless `ı` and breaks
 * the path outright.
 * @param value - a path, or any string being compared as one.
 * @returns the string as this platform compares it.
 */
function fold(value: string): string {
  return process.platform === 'win32' ? value.toLowerCase() : value
}

/**
 * Whether one path is the other, or sits below it.
 *
 * Compared by components, never by string prefix: `E:\work-evil` starts with
 * `E:\work` and is a different directory, so a `startsWith` here would hand a
 * model every sibling whose name happened to begin with the root's.
 * @param parent - the directory that is supposed to contain the path.
 * @param child - the path being judged.
 * @returns true when `child` is `parent` itself or something inside it.
 */
function within(parent: string, child: string): boolean {
  const step = relative(fold(parent), fold(child))
  // The directory itself. Allowed here and refused later by the file check, so
  // that naming a directory reads as "that is a directory" rather than as an
  // escape.
  if (step === '') return true
  // `..` and `..<sep>...` are ancestors. Tested component-wise rather than with
  // `startsWith('..')`, because a file may legitimately be named `..notes.txt`
  // and refusing it would be a rule the user cannot see the reason for.
  if (step === '..' || step.startsWith('..' + sep)) return false
  // An absolute result means the two paths share no root at all - another
  // volume, another drive - which `relative` reports by handing the child back.
  return !isAbsolute(step)
}

/**
 * The roots that can bound an upload at all.
 * @param roots - the parsed setting.
 * @returns the entries that are absolute paths, trimmed, in configured order.
 */
function usableRoots(roots: readonly string[]): string[] {
  const kept: string[] = []
  for (const root of roots) {
    if (typeof root !== 'string') continue
    const trimmed = root.trim()
    // A relative entry would be resolved against the Host process's working
    // directory - a directory the user never named, and not reliably the same
    // one between runs. That is a typo, not a boundary, so it bounds nothing.
    if (trimmed === '' || !isAbsolute(trimmed)) continue
    kept.push(trimmed)
  }
  return kept
}

/**
 * Resolve each root for comparison, keeping the spelling the user used.
 * @param roots - usable roots, already known to be absolute.
 * @returns one entry per root, with its real path where the directory exists.
 */
async function rootForms(roots: readonly string[]): Promise<RootForms[]> {
  const forms: RootForms[] = []
  for (const root of roots) {
    const declared = resolve(root)
    let physical = declared
    try {
      physical = await realpath(declared)
    } catch {
      // A configured root that does not exist yet cannot contain anything, and
      // saying so here would refuse uploads the user is about to make valid by
      // creating the directory. It simply matches nothing.
    }
    forms.push({ declared, physical })
  }
  return forms
}

/**
 * Render the allowed roots for a refusal.
 * @param roots - the roots, as configured.
 * @returns one line naming every directory the caller may use.
 */
function rootList(roots: readonly string[]): string {
  return roots.map((root) => resolve(root)).join('; ')
}

/**
 * Refusal for a plugin with no directory to upload from.
 * @returns the decision.
 */
function notConfigured(): UploadDecision {
  return {
    code: 'upload-not-configured',
    message: 'no upload directory is configured, so no file on this machine can be uploaded; '
      + 'add one or more absolute directories to the agentUploadRoots setting, separated by semicolons',
  }
}

/**
 * Refusal for a path that does not name something uploadable.
 * @param reason - what is wrong with the path, in a sentence that starts lower-case.
 * @param roots - the roots, for the remedy.
 * @returns the decision.
 */
function notFound(reason: string, roots: readonly string[]): UploadDecision {
  return {
    code: 'upload-not-found',
    message: `${reason}; only files that exist inside these directories can be uploaded: ${rootList(roots)}`,
  }
}

/**
 * Refusal for a path that is not absolute.
 * @param given - the path as the caller wrote it.
 * @param roots - the roots, for the remedy.
 * @returns the decision.
 */
function notAbsolute(given: string, roots: readonly string[]): UploadDecision {
  return {
    code: 'upload-not-absolute',
    message: `"${given}" is a relative path; pass the absolute path of the file to upload, inside one of: ${rootList(roots)}`,
  }
}

/**
 * Refusal for a path outside every configured root.
 * @param given - the path, resolved, as the caller effectively asked for it.
 * @param roots - the roots, for the remedy.
 * @param viaLink - whether the escape was found only after resolving a link.
 * @returns the decision.
 */
function outside(given: string, roots: readonly string[], viaLink: boolean): UploadDecision {
  const where = viaLink
    ? `"${given}" resolves through a link to a location outside the upload directories`
    : `"${given}" is outside the upload directories`
  return {
    code: 'upload-outside-roots',
    message: `${where}, so it cannot be uploaded; copy the file into one of them, or add its directory to the agentUploadRoots setting: ${rootList(roots)}`,
  }
}

/**
 * Refusal for a path that is not a regular file.
 * @param given - the resolved path.
 * @param isDirectory - whether it is a directory, which is the common mistake.
 * @param roots - the roots, for the remedy.
 * @returns the decision.
 */
function notAFile(given: string, isDirectory: boolean, roots: readonly string[]): UploadDecision {
  const what = isDirectory
    ? `"${given}" is a directory, not a file; pass the path of the file itself`
    : `"${given}" is not a regular file, so there is nothing to upload`
  return {
    code: 'upload-not-a-file',
    message: `${what}, inside one of: ${rootList(roots)}`,
  }
}

/**
 * Split the configured roots into a list.
 *
 * The setting is a single text field, because a plugin settings form has no
 * other way to take a list from a user, so the separators are whichever ones
 * people type: `;` from a shell habit, `,` from a CSV habit, and a newline when
 * the field is used as a column. A colon is deliberately *not* one of them - on
 * Windows it is part of every absolute path, so splitting on it would turn
 * `E:\work` into `E` and `\work` and quietly drop the boundary the user wrote.
 *
 * Entries are trimmed and blank ones dropped, so a trailing separator or a
 * doubled one is harmless. Duplicates are dropped too: two spellings of one
 * directory would otherwise appear twice in every refusal message, which reads
 * as two directories and is the kind of detail a model will reason about.
 * @param raw - the setting as stored, possibly empty.
 * @returns the directories the user named, in the order they wrote them.
 */
export function parseUploadRoots(raw: string): string[] {
  if (typeof raw !== 'string') return []
  const roots: string[] = []
  const seen = new Set<string>()
  for (const part of raw.split(SEPARATORS)) {
    const trimmed = part.trim()
    if (trimmed === '') continue
    const key = fold(trimmed)
    if (seen.has(key)) continue
    seen.add(key)
    roots.push(trimmed)
  }
  return roots
}

/**
 * Judge one upload, and resolve it when allowed.
 *
 * Asynchronous because the answer is a property of the filesystem, not of the
 * string: whether `a.txt` is inside the root depends on what `a.txt` really is,
 * and only `realpath` knows that. A synchronous version could compare spellings
 * and would be wrong in exactly the case the guard exists for.
 * @param candidate - the path a caller wants uploaded, as written by a model.
 * @param roots - the configured directories, usually `parseUploadRoots(setting)`.
 * @returns `{path}` when the file may be uploaded, otherwise `{code, message}`.
 * @throws {never} every filesystem failure is a refusal, so there is no error
 * path for a caller to handle beyond the decision itself.
 */
export async function checkUploadPath(candidate: string, roots: readonly string[]): Promise<UploadDecision> {
  const configured = usableRoots(roots)
  // Before anything else: with no boundary there is no upload, and a caller
  // must not be told "that file is outside the roots" when the truth is that
  // there are no roots to be outside of.
  if (configured.length === 0) return notConfigured()

  const given = typeof candidate === 'string' ? candidate.trim() : ''
  if (given === '') return notFound('no file path was given', configured)
  if (!isAbsolute(given)) return notAbsolute(given, configured)

  const lexical = resolve(given)
  const forms = await rootForms(configured)
  const spelledInside = forms.some((form) => within(form.declared, lexical) || within(form.physical, lexical))
  if (!spelledInside) return outside(lexical, configured, false)

  let physical: string
  try {
    physical = await realpath(given)
  } catch {
    // Absent, or something the filesystem refuses to follow: a broken link, a
    // loop, a byte a path cannot contain. None of those is uploadable, and the
    // distinction between them is not something a caller can act on.
    return notFound(`"${lexical}" does not exist or cannot be read`, configured)
  }
  // The second comparison, and the one a symlink has to survive: the path may
  // have looked inside the root and led somewhere else entirely.
  if (!forms.some((form) => within(form.physical, physical))) return outside(physical, configured, true)

  try {
    const info = await stat(physical)
    if (!info.isFile()) return notAFile(physical, info.isDirectory(), configured)
  } catch {
    return notFound(`"${physical}" cannot be read`, configured)
  }
  return { path: physical }
}
