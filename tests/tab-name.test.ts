/**
 * Readable tab names, as a test.
 *
 * Two properties carry the feature and are pinned here: a name must be
 * *guessable* (a model that opened bing can say "bing" without having read
 * anything first) and *unique* (two bing tabs must not both answer to it, or a
 * close lands on whichever the map happened to yield). Everything else in the
 * module exists to keep those two true for the urls models actually ask for.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'
import {
  TAB_NAME_MAX,
  isBlankTarget,
  normalizeTabName,
  sameTabName,
  tabSlug,
  uniqueTabName,
} from '../src/browser/tab-name.ts'

describe('a name a caller supplies', () => {
  it('keeps letters and digits of any script', () => {
    expect(normalizeTabName('bing')).toBe('bing')
    expect(normalizeTabName('搜索结果')).toBe('搜索结果')
    expect(normalizeTabName('read later')).toBe('read-later')
  })

  it('collapses runs of separators instead of leaving empty parts', () => {
    expect(normalizeTabName('  my   tab  ')).toBe('my-tab')
    expect(normalizeTabName('a/b?c=d')).toBe('a-b-c-d')
  })

  it('refuses a name that is nothing but separators', () => {
    // Not an empty string: the driver turns undefined into a typed refusal, and
    // an empty name would instead be a tab nobody can address.
    expect(normalizeTabName('   ')).toBeUndefined()
    expect(normalizeTabName('///')).toBeUndefined()
  })

  it('caps length without leaving a trailing separator', () => {
    const name = normalizeTabName('a'.repeat(TAB_NAME_MAX) + '-tail')
    expect(name).toBe('a'.repeat(TAB_NAME_MAX))
    expect(name?.endsWith('-')).toBe(false)
  })
})

describe('a name derived from the target', () => {
  const shortcuts = { bing: 'https://www.bing.com/', deepseek: 'https://chat.deepseek.com/' }

  it('uses a shortcut key as written', () => {
    // The model asked for "deepseek"; a handle it can repeat beats a slug of the
    // host, and this is the whole reason the shortcut table is an input.
    expect(tabSlug('deepseek', { shortcuts })).toBe('deepseek')
    expect(tabSlug('bing', { shortcuts })).toBe('bing')
  })

  it('slugs a host without its www prefix', () => {
    expect(tabSlug('https://www.bing.com/')).toBe('bing-com')
    expect(tabSlug('https://example.com/')).toBe('example-com')
  })

  it('keeps one word-shaped path segment so two tabs of a site differ', () => {
    // Capped at TAB_NAME_MAX like every other name, which is why this one loses
    // its last two letters: a long handle costs tokens on every later call.
    const name = tabSlug('https://github.com/QXingYShu/dsh-sidebrowser')
    expect(name.startsWith('github-com-dsh')).toBe(true)
    expect(name.length).toBeLessThanOrEqual(TAB_NAME_MAX)
    expect(tabSlug('https://example.com/docs')).toBe('example-com-docs')
  })

  it('drops a path segment that is a uuid, and keeps a word one', () => {
    // A uuid is a session key, not a word: naming a tab after it helps nobody.
    expect(tabSlug('https://chat.deepseek.com/a/chat/s/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b')).toBe('chat-deepseek-com')
    // "search" is a word, so a results page keeps it and says what it is.
    expect(tabSlug('https://www.bing.com/search?q=cats')).toBe('bing-com-search')
  })

  it('names a blank tab rather than slugging about:blank', () => {
    expect(tabSlug('about:blank')).toBe('new-tab')
    expect(tabSlug('chrome://newtab')).toBe('new-tab')
    expect(isBlankTarget('about:blank')).toBe(true)
    expect(isBlankTarget('https://example.com/')).toBe(false)
  })

  it('falls back to a usable name for a target that is not a url', () => {
    expect(tabSlug('not a url at all')).toBe('not-a-url-at-all')
    expect(tabSlug('')).toBe('tab')
  })
})

describe('uniqueness among live tabs', () => {
  it('leaves the first name alone and numbers the next one', () => {
    expect(uniqueTabName('bing', [])).toBe('bing')
    expect(uniqueTabName('bing', ['bing'])).toBe('bing-2')
    expect(uniqueTabName('bing', ['bing', 'bing-2'])).toBe('bing-3')
  })

  it('compares case-insensitively, because a lookup does', () => {
    expect(sameTabName('Bing', 'bing')).toBe(true)
    expect(uniqueTabName('Bing', ['bing'])).toBe('Bing-2')
  })

  it('keeps the numbered name within the cap', () => {
    const long = 'x'.repeat(TAB_NAME_MAX)
    const name = uniqueTabName(long, [long])
    expect(name.length).toBeLessThanOrEqual(TAB_NAME_MAX)
    expect(name.endsWith('-2')).toBe(true)
  })

  it('derives a unique name for two tabs of the same page', () => {
    const first = tabSlug('https://www.bing.com/')
    const second = tabSlug('https://www.bing.com/', { taken: [first] })
    expect(first).toBe('bing-com')
    expect(second).toBe('bing-com-2')
  })
})
