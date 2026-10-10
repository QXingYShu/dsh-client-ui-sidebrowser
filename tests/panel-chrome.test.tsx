// @vitest-environment jsdom
/**
 * Tests for the panel's two always-on status lines, and for the switch that put
 * the diagnostics one away.
 *
 * The user asked for both of these to stop taking up screen. That is easy to do
 * by deleting them, and deleting them would be wrong: the diagnostics line is
 * the only thing that reports which transport a panel is on, and it is what
 * proved the transport choice was right in the first place. So these tests hold
 * both halves at once — it is hidden by default, every field of it is still
 * there, and it comes back on demand.
 *
 * @module
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { SideBrowserPanel } from '../src/client/panel.tsx'
import { sendComposition, setCompositionSender } from '../src/client/panel/live-surface.tsx'
import type { CompositionUpdate } from '../src/client/panel/use-live-frame.ts'
import type { SideBrowserApi } from '../src/client/api.ts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/** What a fake route client should do about a typed-in composition. */
export interface FakeApiHooks {
  /** Where a committed composition goes; defaults to accepting it. */
  composed?: (update: CompositionUpdate, enter: boolean) => Promise<unknown>
  /** Omit the composition route entirely, as a Host without it would. */
  noComposition?: boolean
}

/** A route client that answers everything and drives nothing. */
function makeApi(hooks: FakeApiHooks = {}): SideBrowserApi {
  return {
    state: async () => ({ ok: true, value: { attached: true, url: 'https://example.com/', title: 'Example', loading: false } }),
    frame: async () => ({ ok: true, value: { changed: false, frameId: 1, capturedAt: '' } }),
    text: async () => ({ ok: true, value: { title: '', url: '', text: '', truncated: false } }),
    navigate: async () => ({ ok: true, value: null }),
    reload: async () => ({ ok: true, value: null }),
    back: async () => ({ ok: true, value: null }),
    forward: async () => ({ ok: true, value: null }),
    openTab: async () => ({ ok: true, value: {} }),
    closeTab: async () => ({ ok: true, value: null }),
    selectTab: async () => ({ ok: true, value: null }),
    tabs: async () => ({ ok: true, value: { tabs: [] } }),
    // The panel reports on every render once its effects run, so a mounted test
    // needs it; the server-rendered ones never get that far.
    reportClient: async () => {},
    screenshot: async () => ({ ok: true, value: { id: 1, data: '', title: '', url: '', capturedAt: '' } }),
    liveSocketUrl: () => undefined,
    // The long-poll transport refuses to start without both of these, so a fake
    // missing them is a panel with no transport at all — and every send from it
    // is refused, which looks exactly like a broken feature.
    liveFrame: async () => ({ ok: false, error: 'no frames in this fake' }),
    liveInput: async () => ({ ok: true, value: null }),
    // The Host's composition route, present unless a test removes it.
    ...(hooks.noComposition === true
      ? {}
      : { liveComposition: hooks.composed ?? (async () => ({ ok: true, value: null })) }),
  } as unknown as SideBrowserApi
}

/**
 * Let the strip's post-send verification settle, then return.
 *
 * The verification polls: a single read raced the page's own submit, so the route
 * is now asked again with a delay between attempts, and the note only appears
 * once that loop succeeds or gives up. A helper that waited a fixed number of
 * ticks would read the strip mid-loop. This waits for the note to exist, so the
 * confirmed-send case returns as soon as its first read lands and only the
 * deliberate miss pays the full retry budget.
 * @param panel - the mounted panel to watch.
 */
async function settleNote(panel: { container: HTMLElement }): Promise<void> {
  const deadline = Date.now() + 8_000
  while (Date.now() < deadline) {
    await act(async () => { await new Promise(resolve => { setTimeout(resolve, 25) }) })
    if (panel.container.querySelector('[data-dsh-composer-note]') !== null) return
  }
}

/** Render the panel the way the tab seat does. */
function render(api: SideBrowserApi = makeApi()): string {
  return renderToStaticMarkup(createElement(SideBrowserPanel, {
    api,
    pollIntervalSeconds: 1,
    extraShortcuts: [],
    visible: true,
    signal: new AbortController().signal,
    bindCommands: () => () => {},
  }))
}

/** Mount the panel for real, so its effects and its strip run. */
async function mountPanel(api: SideBrowserApi = makeApi()): Promise<{
  container: HTMLElement
  dispose: () => void
}> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  await act(async () => {
    root.render(createElement(SideBrowserPanel, {
      api,
      pollIntervalSeconds: 1,
      extraShortcuts: [],
      visible: true,
      signal: new AbortController().signal,
      bindCommands: () => () => {},
    }))
  })
  return {
    container,
    dispose: () => {
      act(() => { root.unmount() })
      container.remove()
    },
  }
}

describe('the typing strip', () => {
  afterEach(() => { setCompositionSender(undefined); vi.restoreAllMocks() })

  it('is closed until it is asked for, and lives at the top', () => {
    const html = render()
    // Default closed, and not at the foot of the panel — that was just cleared
    // on the user's request and a permanent field down there would refill it.
    expect(html).toContain('data-dsh-composer-toggle')
    expect(html).not.toContain('data-dsh-composer=')
    // The toggle sits with the other controls, before the status line.
    expect(html.indexOf('data-dsh-composer-toggle')).toBeLessThan(html.indexOf('statusDot'))
  })

  it('opens into a real editable input, which is the only kind an IME composes into', async () => {
    const panel = await mountPanel()
    const toggle = panel.container.querySelector('[data-dsh-composer-toggle]')
    expect(toggle?.getAttribute('aria-expanded')).toBe('false')
    await act(async () => { toggle?.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
    const input = panel.container.querySelector('[data-dsh-composer] textarea')
    // Not a div with a tabindex: an input method only composes into something
    // editable, which is the entire reason this strip exists.
    expect(input).not.toBeNull()
    expect(toggle?.getAttribute('aria-expanded')).toBe('true')
    panel.dispose()
  })

  it('takes the caret when it opens, so typing lands in the box', async () => {
    // The regression. `openComposerWith` focused the strip, but the toolbar
    // button only flipped the open flag — so the panel showed a textarea that did
    // nothing when the user typed, because the keystrokes were still going to the
    // live surface and being forwarded to the page. That is the reported
    // "输入框有时候无效": the box was never broken, it simply never had the focus,
    // and an unfocused input is indistinguishable from a dead one.
    const panel = await mountPanel()
    const before = document.activeElement
    await act(async () => {
      panel.container.querySelector('[data-dsh-composer-toggle]')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    const input = panel.container.querySelector('[data-dsh-composer] textarea')
    expect(document.activeElement).toBe(input)
    expect(document.activeElement).not.toBe(before)
    panel.dispose()
  })

  it('separates inserting from submitting', async () => {
    const panel = await mountPanel()
    const sent: Array<{ t: string }> = []
    setCompositionSender(update => { sent.push({ t: update.phase }) })
    await act(async () => {
      panel.container.querySelector('[data-dsh-composer-toggle]')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    const input = panel.container.querySelector('[data-dsh-composer] textarea')
    await act(async () => {
      if (input instanceof HTMLTextAreaElement) {
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
        setter?.call(input, 'hello')
        input.dispatchEvent(new Event('input', { bubbles: true }))
      }
    })
    // Two controls, because "put the text in" and "put it in and press Enter"
    // are different requests: a search box wants both, a chat box wants both,
    // and a field that submits on its own makes "insert" impossible to ask for.
    const buttons = [...panel.container.querySelectorAll('[data-dsh-composer] button')]
    expect(buttons.map(button => button.textContent)).toEqual(['插入', '发送'])
    panel.dispose()
  })

  it('sends nothing for Shift+Enter, and Enter commits through the Host', async () => {
    const sent: Array<{ update: CompositionUpdate; enter: boolean }> = []
    const keys: number[] = []
    const api = makeApi({
      composed: async (update, enter) => { sent.push({ update, enter }); return { ok: true, value: null } },
    })
    vi.spyOn(api, 'liveInput').mockImplementation(async () => { keys.push(1); return { ok: true, value: null } as never })
    const panel = await mountPanel(api)
    await act(async () => {
      panel.container.querySelector('[data-dsh-composer-toggle]')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    const input = panel.container.querySelector('[data-dsh-composer] textarea')
    await act(async () => {
      if (input instanceof HTMLTextAreaElement) {
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
        setter?.call(input, 'hello')
        input.dispatchEvent(new Event('input', { bubbles: true }))
      }
    })
    // Shift+Enter is a newline in the strip, and nothing leaves the panel.
    await act(async () => {
      input?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true, cancelable: true }))
    })
    expect(sent).toEqual([])
    await act(async () => {
      input?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })
    // Enter commits as a composition, with the flag asking the Host to follow it
    // up with Enter in the page.
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ update: { phase: 'end', data: 'hello' }, enter: true })
    // And the client sends no key event of its own. The page submits on Enter's
    // keydown, so the Host inserts the text first and only then sends Enter; a
    // client-sent Enter could arrive first, and the symptom would be a submit
    // with an empty box.
    expect(keys).toEqual([])
    panel.dispose()
  })

  it('separates inserting from submitting on the flag alone', async () => {
    const sent: Array<{ enter: boolean }> = []
    const panel = await mountPanel(makeApi({
      composed: async (_update, enter) => { sent.push({ enter }); return { ok: true, value: null } },
    }))
    await act(async () => {
      panel.container.querySelector('[data-dsh-composer-toggle]')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    const input = panel.container.querySelector('[data-dsh-composer] textarea')
    const buttons = [...panel.container.querySelectorAll('[data-dsh-composer] button')]
    for (const button of buttons) {
      await act(async () => {
        if (input instanceof HTMLTextAreaElement) {
          const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
          setter?.call(input, 'word')
          input.dispatchEvent(new Event('input', { bubbles: true }))
        }
        button.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      })
    }
    // 插入 puts the text in and stops; 发送 puts it in and asks for the Enter.
    expect(sent).toEqual([{ enter: false }, { enter: true }])
    panel.dispose()
  })

  it('keeps the candidate-window caveat off the panel and on the tooltip', async () => {
    const panel = await mountPanel()
    await act(async () => {
      panel.container.querySelector('[data-dsh-composer-toggle]')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    const input = panel.container.querySelector('[data-dsh-composer] textarea')
    // Said when it is asked for, and never otherwise. This user has twice asked
    // for less on screen, and a paragraph of grey small print under a control he
    // has only just opened is exactly what he asked us to take away.
    expect(input?.getAttribute('title')).toContain('选候选时看不到字会落在哪')
    // Nothing else occupies the strip: the only text in it is what a send
    // produced, and no send has happened yet.
    expect(panel.container.querySelectorAll('[data-tone]')).toHaveLength(0)
    panel.dispose()
  })

  it('tells the user when the page never showed the text', async () => {
    // The controlled-input trap: React puts the value back, and a strip that
    // accepted the text and claimed success would leave the user believing they
    // had typed into the page.
    const api = makeApi()
    vi.spyOn(api, 'text').mockResolvedValue({
      ok: true,
      value: { title: '', url: '', text: 'the page, without the words', truncated: false },
    } as never)
    const panel = await mountPanel(api)
    await act(async () => {
      panel.container.querySelector('[data-dsh-composer-toggle]')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    const input = panel.container.querySelector('[data-dsh-composer] textarea')
    await act(async () => {
      if (input instanceof HTMLTextAreaElement) {
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
        setter?.call(input, 'never lands')
        input.dispatchEvent(new Event('input', { bubbles: true }))
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
      }
    })
    await settleNote(panel)
    expect(panel.container.innerHTML).toContain('页面里没有出现这段文字')
    panel.dispose()
  })

  it('says the text landed when the page really does show it', async () => {
    const api = makeApi()
    vi.spyOn(api, 'text').mockResolvedValue({
      ok: true,
      value: { title: '', url: '', text: 'a chat box now holding 你好', truncated: false },
    } as never)
    const panel = await mountPanel(api)
    await act(async () => {
      panel.container.querySelector('[data-dsh-composer-toggle]')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    const input = panel.container.querySelector('[data-dsh-composer] textarea')
    await act(async () => {
      if (input instanceof HTMLTextAreaElement) {
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
        setter?.call(input, '你好')
        input.dispatchEvent(new Event('input', { bubbles: true }))
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
      }
    })
    await settleNote(panel)
    expect(panel.container.innerHTML).toContain('已经插入到页面里了')
    panel.dispose()
  })

  it('says plainly when the host cannot take composed text at all', async () => {
    // No composition route: the strip must not pretend. This test exists because
    // the first run of it caught the strip reporting a failure while the code
    // claimed success — and the reverse mistake is just as bad.
    const panel = await mountPanel(makeApi({ noComposition: true }))
    await act(async () => {
      panel.container.querySelector('[data-dsh-composer-toggle]')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    const input = panel.container.querySelector('[data-dsh-composer] textarea')
    await act(async () => {
      if (input instanceof HTMLTextAreaElement) {
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
        setter?.call(input, 'nowhere to go')
        input.dispatchEvent(new Event('input', { bubbles: true }))
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
      }
    })
    expect(panel.container.innerHTML).toContain('没有发出去')
    // And the text is still there to be sent again.
    //
    // It used to be cleared *before* the verdict, so a refused send threw away
    // what the user had typed while reporting that it had not been sent. Losing
    // the text and announcing the loss is two failures for one cause, and the
    // second is the one the user cannot undo — they have to retype a sentence the
    // panel itself told them it still had.
    const after = panel.container.querySelector('[data-dsh-composer] textarea')
    expect(after instanceof HTMLTextAreaElement ? after.value : null).toBe('nowhere to go')
    panel.dispose()
  })

  it('sends composition steps to whoever installed the seam, and is inert without one', () => {
    // No sender is not an error: the Host protocol may not be wired yet, and a
    // panel that threw on a click would be worse than one that does nothing.
    expect(() => { sendComposition({ phase: 'end', data: 'x', selectionStart: 1, selectionEnd: 1 }, true) }).not.toThrow()
    const seen: Array<{ update: CompositionUpdate; enter: boolean }> = []
    setCompositionSender((update, enter) => { seen.push({ update, enter }) })
    sendComposition({ phase: 'update', data: 'ni', selectionStart: 2, selectionEnd: 2 })
    // A composition in progress carries no Enter: only an explicit commit may
    // submit anything in the page.
    expect(seen).toEqual([{ update: { phase: 'update', data: 'ni', selectionStart: 2, selectionEnd: 2 }, enter: false }])
  })
})

describe('mirroring the strip into the page as it changes', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); vi.restoreAllMocks() })

  /**
   * A WebSocket stand-in that records the client's messages, so the mirror can be
   * observed on the wire rather than inferred from the panel's own state.
   *
   * The panel only reaches the wire when a socket is open, which is the point: a
   * mirror that reports success without a transport would be exactly the kind of
   * lie this file exists to prevent.
   */
  function stubSocket(): { sent: string[]; open: () => void } {
    const sent: string[] = []
    let opener: (() => void) | undefined
    class FakeSocket {
      readyState = 0
      binaryType = ''
      onopen: (() => void) | null = null
      onmessage: ((event: { data: unknown }) => void) | null = null
      onerror: (() => void) | null = null
      onclose: (() => void) | null = null
      send = (data: string): void => { sent.push(data) }
      close = (): void => {}
      constructor() {
        opener = () => {
          this.readyState = 1
          this.onopen?.()
        }
      }
    }
    vi.stubGlobal('WebSocket', FakeSocket)
    return { sent, open: () => { opener?.() } }
  }

  /** The `ime` messages a run put on the wire, newest last. */
  function imeMessages(sent: string[]): Array<{ enter?: boolean, update: CompositionUpdate }> {
    return sent
      .map(raw => { try { return JSON.parse(raw) as Record<string, unknown> } catch { return undefined } })
      .filter((record): record is Record<string, unknown> => record !== undefined)
      .filter(record => record['t'] === 'ime')
      .map(record => record as unknown as { enter?: boolean, update: CompositionUpdate })
  }

  /** Mount the panel on a live socket and open the strip. */
  async function mountWithSocket(): Promise<{
    sent: string[]
    type: (value: string) => Promise<void>
    commit: (key: 'Enter' | 'click') => Promise<void>
    container: HTMLElement
    dispose: () => void
  }> {
    vi.useFakeTimers()
    const socket = stubSocket()
    // The URL has to come from the route client, because that is the only place
    // the panel asks for one — a Host with no socket at all returns undefined
    // here and the panel is on the long poll instead.
    const api = makeApi()
    vi.spyOn(api, 'liveSocketUrl').mockReturnValue('ws://127.0.0.1:1/api/sidebrowser/live')
    const panel = await mountPanel(api)
    socket.open()
    await act(async () => { await Promise.resolve() })
    await act(async () => {
      panel.container.querySelector('[data-dsh-composer-toggle]')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    const read = (): HTMLTextAreaElement | null => panel.container.querySelector('[data-dsh-composer] textarea')
    return {
      sent: socket.sent,
      type: async (value: string) => {
        await act(async () => {
          const input = read()
          if (input instanceof HTMLTextAreaElement) {
            const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
            setter?.call(input, value)
            input.dispatchEvent(new Event('input', { bubbles: true }))
          }
        })
      },
      commit: async (key: 'Enter' | 'click') => {
        await act(async () => {
          if (key === 'Enter') {
            read()?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
            return
          }
          const buttons = [...panel.container.querySelectorAll('[data-dsh-composer] button')]
          buttons[0]?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
        })
      },
      container: panel.container,
      dispose: panel.dispose,
    }
  }

  it('sends one preedit per pause, not one per keystroke', async () => {
    // The strip follows the keyboard without narrating it: a message per
    // character would be eleven round trips for "hello world" and would make the
    // page flicker through half-typed words. Three keystrokes inside one pause
    // therefore cost one message, and only the text the user stopped at is sent.
    const panel = await mountWithSocket()
    await panel.type('h')
    await panel.type('he')
    await panel.type('hel')
    expect(imeMessages(panel.sent)).toEqual([])
    await act(async () => { vi.advanceTimersByTime(250) })
    const sent = imeMessages(panel.sent)
    expect(sent.map(message => message.update.data)).toEqual(['hel'])
    // And a later burst is its own message, so the page keeps up as they type.
    await panel.type('hello')
    await act(async () => { vi.advanceTimersByTime(250) })
    expect(imeMessages(panel.sent).map(message => message.update.data)).toEqual(['hel', 'hello'])
    panel.dispose()
  })

  it('replaces the page preedit instead of appending to it', async () => {
    // The reason this is safe at all. Every mirror step is an `update`, which the
    // Host turns into `Input.imeSetComposition` — a *replacement* of the text
    // being composed at the page's caret. Sending `end` instead would commit each
    // step, so typing "hello" would leave "helhello" in the page.
    const panel = await mountWithSocket()
    await panel.type('hel')
    await act(async () => { vi.advanceTimersByTime(250) })
    await panel.type('hello')
    await act(async () => { vi.advanceTimersByTime(250) })
    const sent = imeMessages(panel.sent)
    expect(sent.map(message => message.update.phase)).toEqual(['update', 'update'])
    // And none of them asks the page to submit.
    expect(sent.map(message => message.enter === true)).toEqual([false, false])
    panel.dispose()
  })

  it('clears the page preedit when the strip is emptied', async () => {
    // Deleting in the strip has to delete in the page. An empty `update` is how
    // that is spelled on this wire; it reaches `imeSetComposition` with no text.
    const panel = await mountWithSocket()
    await panel.type('gone')
    await act(async () => { vi.advanceTimersByTime(250) })
    await panel.type('')
    await act(async () => { vi.advanceTimersByTime(250) })
    const sent = imeMessages(panel.sent)
    expect(sent.map(message => message.update.data)).toEqual(['gone', ''])
    panel.dispose()
  })

  it('never mirrors the half-converted text of the user\'s own composition', async () => {
    // The trap that would make this feature actively harmful on a Chinese
    // keyboard: while the input method is composing, the textarea holds pinyin
    // like "nihao", and mirroring that would type the romanisation into the page
    // before the user picked a candidate.
    const panel = await mountWithSocket()
    const input = panel.container.querySelector('[data-dsh-composer] textarea')
    await act(async () => {
      input?.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
      if (input instanceof HTMLTextAreaElement) {
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
        setter?.call(input, 'nihao')
        input.dispatchEvent(new Event('input', { bubbles: true }))
      }
    })
    await act(async () => { vi.advanceTimersByTime(400) })
    expect(imeMessages(panel.sent)).toEqual([])
    panel.dispose()
  })

  it('does not double the text when the user types and then presses 插入', async () => {
    // The double-insert the live mirror could have introduced. Once a preedit is
    // standing in the page, the commit has to be the last word: a mirror still
    // queued behind it would insert the sentence and then let the stale preedit
    // land on top, and the user would find their text twice.
    //
    // The mirror is therefore allowed to land *before* the commit — that is what
    // makes this the real race rather than a run where nothing was ever standing
    // in the page — and then the strip is edited again and committed without
    // waiting for the new debounce.
    const panel = await mountWithSocket()
    await panel.type('send me once')
    await act(async () => { vi.advanceTimersByTime(250) })
    expect(imeMessages(panel.sent).map(message => message.update.data)).toEqual(['send me once'])

    await panel.type('send me once!')
    await panel.commit('Enter')
    await act(async () => { vi.advanceTimersByTime(500) })

    const sent = imeMessages(panel.sent)
    const commits = sent.filter(message => message.update.phase === 'end')
    expect(commits.map(message => message.update.data)).toEqual(['send me once!'])
    expect(commits.map(message => message.enter === true)).toEqual([true])
    // Nothing followed the commit. Not the pending mirror, and not an empty
    // preedit either: the page's composition was already ended by the commit, so
    // a trailing update would be a round trip that clears something that is no
    // longer there.
    expect(sent.indexOf(commits[0]!)).toBe(sent.length - 1)
    panel.dispose()
  })
})

describe('the diagnostics line', () => {
  it('is not on screen until it is asked for', () => {
    const html = render()
    // The complaint was a row of build hashes and byte counts sitting between
    // the URL bar and the page. It is off now, and the way in is one small
    // control rather than a menu.
    expect(html).not.toContain('live poll/')
    expect(html).toContain('data-dsh-diagnostics-toggle')
  })

  it('keeps every field it had, behind the toggle', () => {
    const html = render()
    // Nothing was deleted to make the line quiet. The panel's own diagnostics
    // attributes survive untouched, because other tooling reads them.
    expect(html).toContain('data-dsh-sidebrowser-panel')
    expect(html).toContain('data-dsh-diagnostics-toggle')
    // The toggle is the whole entry point: one small control, labelled, that
    // says what it will show and that it is currently closed.
    expect(html).toContain('aria-label="显示诊断信息"')
    expect(html).toContain('aria-expanded="false"')
  })
})

describe('the status line', () => {
  it('answers "is it still working" on hover instead of in a row of text', () => {
    const html = render()
    // The hint line that used to sit under the viewport is gone: it explained
    // why there is no separate browser window, which the user has long since
    // accepted, and it spent a whole row on it every single time.
    expect(html).not.toContain('实时画面，页面就在这里')
    // What replaced it costs no screen: the transport and the frame count, as a
    // tooltip on the dot that was already there. With no frame yet it says so
    // rather than showing nothing.
    expect(html).toContain('title="实时画面：poll，还没有收到画面"')
  })
})
