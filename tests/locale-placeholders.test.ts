// A key that reads as a template carries `{name}` placeholders that `t()`
// fills from its second argument. Call that key with no second argument and the
// placeholder is printed as itself — which is what the panel did with
// `panel.connection.unavailable`, whose copy the user saw as
// "主机上没有可用的浏览器窗口：{error}".
//
// Two separate things have to hold, and this file pins both:
//
//  * the copy on that path has nothing to fill in, because nothing on that path
//    has an error to give it (`/api/sidebrowser/state` carries no error field;
//    the real error is rendered separately, from `shownError`);
//  * no OTHER template in the client is called without its arguments — the
//    general shape of the bug, so a new one cannot be introduced quietly.

import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { en, t, zh } from '../src/client/locales.ts'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const CLIENT = join(ROOT, 'src', 'client')

const PLACEHOLDER = /\{[a-zA-Z]+\}/g

/** Every TypeScript source under src/client: the scan must not miss a file. */
function clientSources(): string[] {
  const found: string[] = []
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (/\.tsx?$/.test(entry.name)) found.push(path)
    }
  }
  walk(CLIENT)
  return found
}

/** The keys whose template carries a placeholder, and so needs parameters. */
function placeholderKeys(): Set<string> {
  const keys = new Set<string>()
  for (const line of readFileSync(join(CLIENT, 'locales.ts'), 'utf8').split('\n')) {
    const match = /^\s*'([\w.]+)':\s*'([^']*)'/.exec(line)
    if (match !== null && PLACEHOLDER.test(match[2] ?? '')) keys.add(match[1] ?? '')
    PLACEHOLDER.lastIndex = 0
  }
  return keys
}

/** Every `t('some.key')` call in the client that passes no second argument. */
function noArgCallSites(): Array<{ file: string, key: string }> {
  const found: Array<{ file: string, key: string }> = []
  for (const file of clientSources()) {
    const source = readFileSync(file, 'utf8')
    const pattern = /t\(\s*'([\w.]+)'\s*\)/g
    let match: RegExpExecArray | null
    while ((match = pattern.exec(source)) !== null) {
      found.push({ file: relative(ROOT, file), key: match[1] ?? '' })
    }
  }
  return found
}

describe('locale templates and the calls that fill them', () => {
  it('has no template with a placeholder that is called without arguments', () => {
    // The grep, as a test: the bug was a call site and a template drifting
    // apart, and this is the check that they stay together.
    const needsArguments = placeholderKeys()
    const offenders = noArgCallSites().filter(site => needsArguments.has(site.key))
    expect(offenders).toEqual([])
  })

  it('gives the no-browser sentence nothing to fill in, in both languages', () => {
    // Nothing on that path has an error to hand it, so the sentence must not
    // ask for one. An empty-string fill would satisfy `t()` and print a
    // dangling colon, which is why the placeholder is gone rather than fed.
    expect(zh['panel.connection.unavailable']).toBe('主机上没有可用的浏览器窗口')
    expect(en['panel.connection.unavailable']).toBe('No browser window is available on the host')
    expect(t('panel.connection.unavailable')).not.toMatch(PLACEHOLDER)
  })

  it('still fills the templates that do take arguments', () => {
    // The other half of the contract: removing the placeholder must not have
    // been done by making `t` stop substituting. Which dictionary answers
    // depends on the document language, so this asserts the substitution
    // itself rather than the words around it.
    const filled = t('panel.live.summary.count', { transport: 'long poll', count: '3' })
    expect(filled).not.toMatch(PLACEHOLDER)
    expect(filled).toContain('long poll')
    expect(filled).toContain('3')
    expect(filled).not.toBe(t('panel.live.summary.count'))
  })
})
