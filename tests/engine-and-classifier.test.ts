// @vitest-environment jsdom
/**
 * Two rules that have drifted once each, pinned so they cannot again.
 *
 * Both failures looked identical from the outside — "translation stops working"
 * — and neither was caught by a test. The defaults differed across two files
 * that had no shared constant, and a classifier was copied into a second module
 * where an unscoped `\p{L}` quietly matched Han.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'
import { Config } from '../src/index.ts'
import {
  AUTO_ENGINE_ID,
  TRANSLATION_ENGINES,
  classifySelection,
} from '../src/client/deepseek-web.ts'
import { DEFAULT_SETTINGS, validate } from '../src/client/settings-card.tsx'

describe('the translation engine default', () => {
  it('is the same value on both sides of the wire', () => {
    // The client reads `/config`, and falls back to its own compiled-in default
    // when it cannot. Those two defaults were `'youdao'` and `'auto'`, so a
    // client that never reached the Host silently sent every sentence to one
    // site — and because the dropdown had no `auto` option, a user who touched it
    // could never get back.
    //
    // Read through the Host schema rather than through `Config.translationEngine`:
    // a volatile field changes the schema's output type, so its `.default` is not
    // reachable that way, and a value read the wrong way is not a comparison.
    const hostSide = Config({}) as unknown as Record<string, { get(): unknown } | undefined>
    const hostDefault = hostSide.translationEngine?.get()
    expect(hostDefault).toBe(AUTO_ENGINE_ID)
    expect(DEFAULT_SETTINGS.translationEngine).toBe(hostDefault)
  })

  it('offers automatic, and accepts it as a real choice', () => {
    // `validate` treats a value it does not recognise as invalid, so an option
    // missing from this side is one the card would also refuse to save.
    expect(validate('translationEngine', AUTO_ENGINE_ID)).toBe(AUTO_ENGINE_ID)
    // Every engine id is still accepted.
    for (const engine of TRANSLATION_ENGINES) {
      expect(validate('translationEngine', engine.id)).toBe(engine.id)
    }
    // And a mistyped id is still refused, which is the whole reason the settings
    // API refuses silently-defaulting to the first engine.
    expect(validate('translationEngine', 'yodao')).toBeUndefined()
  })
})

describe('selection classification', () => {
  it('does not call a short Chinese sentence a word', () => {
    // The drift: `selection.ts` carried its own copy with an unscoped `\p{L}`,
    // and `\p{L}` matches Han. So "今天天气不错" — six characters, no spaces —
    // was a "word", which made the popup say 选中了一个词 and sent AI解释 the
    // prompt for explaining a *word*.
    const sentence = '今天天气不错'
    expect(Array.from(sentence).length).toBeLessThanOrEqual(24)
    expect(classifySelection(sentence)).toBe('phrase')
  })

  it('still calls a single word a word, in either script', () => {
    expect(classifySelection('photosynthesis')).toBe('word')
    expect(classifySelection('你好')).toBe('word')
    // A long Chinese sentence, and anything with a space, are phrases.
    expect(classifySelection('这是一个很长的中文句子用来测试分类器')).toBe('phrase')
    expect(classifySelection('hello there')).toBe('phrase')
  })
})
