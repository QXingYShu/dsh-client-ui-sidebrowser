/**
 * The upload boundary, exercised against a real filesystem.
 *
 * Every case here is a file that really exists, in a temporary tree built for
 * the test: a root with a file and a subdirectory in it, a sibling directory
 * whose name merely starts with the root's, a directory outside both, and links
 * between them. Nothing is mocked. The guard's whole job is to ask the
 * filesystem what a path really is, so a test that answered that question with
 * a stub would be testing the stub - and the cases that decide the boundary (a
 * link that leaves the root, a drive spelled in the other case) are exactly the
 * ones a stub would get right by accident.
 *
 * Links are created on a best-effort basis, because Windows refuses a file
 * symlink without the privilege or developer mode (EPERM) while a directory
 * junction needs neither. The escape case is therefore built twice, once as a
 * file link and once as a directory link, and skips per case rather than
 * taking the whole file red on a host that permits only one of them. That way
 * the second comparison - the one a link has to survive - is covered wherever
 * this runs, and the gap is named rather than silent.
 *
 * @module
 */

import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { checkUploadPath, parseUploadRoots } from '../src/host/upload-guard.ts'

/** The temporary tree every case runs in. */
let base = ''
/** The configured upload root. */
let root = ''
/** A directory no root covers. */
let outside = ''
/** A directory whose name starts with the root's, and is not the root. */
let sibling = ''

/** `<root>/escape.txt`, a file link to `<outside>/secret.txt`, or `''`. */
let escapeFile = ''
/** Why `escapeFile` is missing, or `''` when it exists. */
let escapeFileGap = ''
/** `<root>/escape-dir`, a directory link to `<outside>`, or `''`. */
let escapeDir = ''
/** Why `escapeDir` is missing, or `''` when it exists. */
let escapeDirGap = ''
/** `<root>/nested-link`, a directory link to `<root>/nested`, or `''`. */
let insideLink = ''
/** Why `insideLink` is missing, or `''` when it exists. */
let insideLinkGap = ''

/**
 * Create a link, and report the reason if the host refused.
 *
 * The type is passed through rather than inferred: `'junction'` is what makes a
 * directory link work on Windows without any privilege, and Node ignores the
 * argument on other platforms, where it becomes an ordinary directory symlink.
 * @param target - what the link points at.
 * @param at - where to create it.
 * @param type - `'file'` or `'junction'`.
 * @returns `''` on success, otherwise a sentence naming the system error.
 */
async function link(target: string, at: string, type: 'file' | 'junction'): Promise<string> {
  try {
    await symlink(target, at, type)
    return ''
  } catch (error) {
    return `this host would not create a ${type} link (${(error as NodeJS.ErrnoException).code ?? 'unknown'})`
  }
}

beforeAll(async () => {
  base = await mkdtemp(join(tmpdir(), 'dsh-upload-guard-'))
  root = join(base, 'upload-root')
  outside = join(base, 'outside')
  sibling = join(base, 'upload-root-evil')
  await mkdir(join(root, 'nested'), { recursive: true })
  await mkdir(outside, { recursive: true })
  await mkdir(sibling, { recursive: true })
  await writeFile(join(root, 'note.txt'), 'hello')
  await writeFile(join(root, 'nested', 'deep.txt'), 'deep')
  await writeFile(join(outside, 'secret.txt'), 'secret')
  await writeFile(join(sibling, 'a.txt'), 'a')

  escapeFile = join(root, 'escape.txt')
  escapeFileGap = await link(join(outside, 'secret.txt'), escapeFile, 'file')
  escapeDir = join(root, 'escape-dir')
  escapeDirGap = await link(outside, escapeDir, 'junction')
  insideLink = join(root, 'nested-link')
  insideLinkGap = await link(join(root, 'nested'), insideLink, 'junction')
})

afterAll(async () => {
  if (base !== '') await rm(base, { recursive: true, force: true })
})

describe('parseUploadRoots', () => {
  it('splits on every separator a settings field collects', () => {
    // A plugin settings form has no list widget, so the value is one text
    // field: semicolons from a shell habit, commas from a CSV habit, newlines
    // when the field is used as a column.
    expect(parseUploadRoots('E:\\work;E:\\photos,D:\\docs\nE:\\shared'))
      .toEqual(['E:\\work', 'E:\\photos', 'D:\\docs', 'E:\\shared'])
  })

  it('keeps a Windows drive letter whole', () => {
    // A colon is part of every Windows absolute path, so splitting on it would
    // turn E:\work into 'E' and '\\work' and leave the boundary pointing at a
    // drive root nobody configured.
    expect(parseUploadRoots('E:\\work')).toEqual(['E:\\work'])
  })

  it('trims whitespace and drops blank entries', () => {
    // A trailing or doubled separator is the normal result of editing a text
    // field by hand, and must not become a root that is the empty string.
    expect(parseUploadRoots('  E:\\work ;;  , E:\\photos ,\n\n')).toEqual(['E:\\work', 'E:\\photos'])
  })

  it('drops a root listed twice', () => {
    // A duplicate would be listed twice in every refusal message, which reads
    // as two directories and is the kind of detail a model reasons about.
    expect(parseUploadRoots('E:\\work;E:\\work')).toEqual(['E:\\work'])
  })

  it('returns nothing for an empty setting', () => {
    expect(parseUploadRoots('')).toEqual([])
    expect(parseUploadRoots('   ')).toEqual([])
  })
})

describe('checkUploadPath with no usable root', () => {
  it('refuses every upload and names the setting to fix', async () => {
    const decision = await checkUploadPath(join(root, 'note.txt'), [])
    expect(decision.code).toBe('upload-not-configured')
    expect(decision.path).toBeUndefined()
    // The refusal has to be actionable: the only thing a user can do about it
    // is edit this one setting.
    expect(decision.message).toContain('agentUploadRoots')
  })

  it('refuses when every configured root is relative', async () => {
    // A relative root would be resolved against the Host process's working
    // directory - a directory the user never named, and not reliably the same
    // one between runs. That is a typo, not a boundary, so it bounds nothing.
    const decision = await checkUploadPath(join(root, 'note.txt'), ['relative/dir'])
    expect(decision.code).toBe('upload-not-configured')
  })
})

describe('checkUploadPath refusals', () => {
  const roots = (): string[] => [root]

  it('refuses an empty path', async () => {
    const decision = await checkUploadPath('   ', roots())
    expect(decision.code).toBe('upload-not-found')
  })

  it('refuses a relative path and lists the roots', async () => {
    const decision = await checkUploadPath('note.txt', roots())
    expect(decision.code).toBe('upload-not-absolute')
    // Without the list, a caller can only guess where the file has to be.
    expect(decision.message).toContain(root)
  })

  it('refuses a file that does not exist', async () => {
    const decision = await checkUploadPath(join(root, 'missing.txt'), roots())
    expect(decision.code).toBe('upload-not-found')
  })

  it('refuses a sibling directory whose name starts with the root name', async () => {
    // The prefix trap: 'upload-root-evil' starts with 'upload-root', so a
    // string-prefix check would hand out every sibling whose name happens to
    // begin with the root's. Compared by path components, it is simply another
    // directory.
    const decision = await checkUploadPath(join(sibling, 'a.txt'), roots())
    expect(decision.code).toBe('upload-outside-roots')
    expect(decision.message).toContain(root)
  })

  it('refuses a path that climbs out of the root with dot-dot', async () => {
    // Spelled out by hand, because join() would normalize the traversal away
    // and the guard would never see the '..' it has to resolve.
    const candidate = root + sep + '..' + sep + 'outside' + sep + 'secret.txt'
    const decision = await checkUploadPath(candidate, roots())
    expect(decision.code).toBe('upload-outside-roots')
  })

  it('refuses a directory inside the root', async () => {
    const decision = await checkUploadPath(join(root, 'nested'), roots())
    expect(decision.code).toBe('upload-not-a-file')
    expect(decision.message).toContain('directory')
  })
})

describe('checkUploadPath allowances', () => {
  it('allows a file in the root and returns its real path', async () => {
    const decision = await checkUploadPath(join(root, 'note.txt'), [root])
    expect(decision.code).toBeUndefined()
    expect(decision.path).toBe(await realpath(join(root, 'note.txt')))
  })

  it('allows a file in a subdirectory', async () => {
    const decision = await checkUploadPath(join(root, 'nested', 'deep.txt'), [root])
    expect(decision.path).toBe(await realpath(join(root, 'nested', 'deep.txt')))
  })

  it('allows a root written with a trailing separator', async () => {
    // The trailing slash is how a directory is spelled in a shell, so it is
    // what people paste; resolve() has to normalize it before comparing.
    const decision = await checkUploadPath(join(root, 'note.txt'), [root + sep])
    expect(decision.path).toBe(await realpath(join(root, 'note.txt')))
  })

  it('treats a root that names a file as that one file', async () => {
    // A root is a directory in every sane configuration, but a user can paste a
    // file path, and resolve() normalizes it like any other: it then contains
    // itself and nothing beside it.
    const file = join(root, 'note.txt')
    const allowed = await checkUploadPath(file, [file])
    expect(allowed.path).toBe(await realpath(file))

    const refused = await checkUploadPath(join(root, 'nested', 'deep.txt'), [file])
    expect(refused.code).toBe('upload-outside-roots')
  })

  it.skipIf(process.platform !== 'win32')('allows a root spelled in the other case on Windows', async () => {
    // Windows resolves both spellings to the same file, so a case-sensitive
    // comparison would refuse a file the user had configured a root for, with
    // no visible cause.
    const decision = await checkUploadPath(join(root.toLowerCase(), 'note.txt'), [root.toUpperCase()])
    expect(decision.path).toBe(await realpath(join(root, 'note.txt')))
  })
})

describe('checkUploadPath and links', () => {
  it('refuses a file link inside the root that points outside it', async (ctx) => {
    if (escapeFileGap !== '') ctx.skip(escapeFileGap)
    // The path looks like a file in the root, and only realpath disagrees -
    // which is why the comparison is made twice.
    expect(await realpath(escapeFile)).toBe(await realpath(join(outside, 'secret.txt')))
    const decision = await checkUploadPath(escapeFile, [root])
    expect(decision.code).toBe('upload-outside-roots')
    expect(decision.path).toBeUndefined()
  })

  it('refuses a directory link inside the root that points outside it', async (ctx) => {
    if (escapeDirGap !== '') ctx.skip(escapeDirGap)
    // The same escape by another route, and the one that works on a Windows
    // host with no symlink privilege: a junction needs none. The candidate is
    // spelled inside the root and every component but the last is a link.
    const candidate = join(escapeDir, 'secret.txt')
    const decision = await checkUploadPath(candidate, [root])
    expect(decision.code).toBe('upload-outside-roots')
    expect(decision.path).toBeUndefined()
  })

  it('allows a link inside the root that stays inside it', async (ctx) => {
    if (insideLinkGap !== '') ctx.skip(insideLinkGap)
    // Refusing every link would be simpler and would break the ordinary case of
    // a project directory reached through one, so the rule is where the link
    // lands, not whether it is a link.
    const decision = await checkUploadPath(join(insideLink, 'deep.txt'), [root])
    expect(decision.path).toBe(await realpath(join(root, 'nested', 'deep.txt')))
  })
})
