/**
 * Every action `browser_act` offers, checked against the driver call it makes.
 *
 * The tool's job is translation, not automation: a selector becomes a CDP command
 * with the right modifiers, an option label becomes a value the page can match,
 * and a missing argument becomes a refusal the model can act on. So each case
 * asserts on the *driver spy* as much as on the answer — an action that returns
 * `{ok: true}` having issued a subtly different command is the failure this file
 * is for, and it is invisible to a test that only reads the envelope.
 *
 * The vocabulary is deliberately large (19 actions) because the alternative is a
 * model composing four calls to do what one call should do: every extra round trip
 * is a chance to act on the wrong tab.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { buildSidebrowserTools } from '../src/host/agent-tools.ts'
import { BrowserError } from '../src/browser/driver.ts'
import { makeDriverStub, makeSnapshot, makeTab, type DriverStubOptions } from './helpers.ts'

/** The conversation every case acts as. */
const EXEC = { agent: { sessionId: 'CHAT-MINE' } } as unknown as ToolRunContext

/** Build the act tool over a stub driver. */
function actTool(
  options: Parameters<typeof buildSidebrowserTools>[1] = {},
  overrides: NonNullable<DriverStubOptions['overrides']> = {},
) {
  const stub = makeDriverStub({ overrides: {
    findTab: async (id = 'tab-1') => makeTab({ id, owner: 'CHAT-MINE' }),
    ...overrides,
  } })
  const tools = buildSidebrowserTools(stub.driver, options)
  const tool = tools.find(candidate => candidate.name === 'browser_act')
  if (tool === undefined) throw new Error('browser_act is missing from the roster')
  return { tool, spies: stub.spies }
}

/** Run an action and return the envelope. */
function act(tool: ToolDefinition, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  return tool.execute(args, EXEC) as Promise<Record<string, unknown>>
}

describe('the action vocabulary', () => {
  it('lists every action the handler implements, and no others', () => {
    // The enum is the model's whole idea of what the tool can do; an action in
    // the list with no branch is a call that can only fail.
    const { tool } = actTool()
    const action = (tool.parameters.properties as Record<string, { enum?: string[] }>).action
    expect(action?.enum).toEqual([
      'navigate', 'click', 'doubleClick', 'rightClick', 'hover',
      'type', 'key', 'scroll', 'scrollIntoView', 'focus', 'clear',
      'select', 'setChecked', 'upload', 'drag', 'wait',
      'back', 'forward', 'reload',
    ])
  })

  it('describes every parameter, including the ones only two actions use', () => {
    // A parameter with no description is one the model has to guess at, and a
    // guessed `options` array is a failed select.
    const { tool } = actTool()
    const properties = tool.parameters.properties as Record<string, { description?: string }>
    for (const [name, spec] of Object.entries(properties)) {
      expect(spec.description, name).toBeTruthy()
    }
  })
})

describe('pointer actions', () => {
  it('clicks a selector with the default button and a single click', async () => {
    // The commonest call of all: the defaults have to be right without the model
    // saying anything, or every click carries three useless fields.
    const { tool, spies } = actTool()
    const value = await act(tool, { action: 'click', selector: '#go' })
    expect(value).toMatchObject({ ok: true, action: 'click' })
    expect(spies.click).toHaveBeenCalledWith({ selector: '#go', button: 'left', clickCount: 1, tabId: 'tab-1' })
  })

  it('turns doubleClick into two clicks rather than a second action', async () => {
    // CDP has no "double click" verb; two clicks with clickCount 2 is what the
    // page reacts to, and a model forced to spell that out would get it wrong.
    const { tool, spies } = actTool()
    await act(tool, { action: 'doubleClick', selector: '#row' })
    expect(spies.click).toHaveBeenCalledWith({ selector: '#row', button: 'left', clickCount: 2, tabId: 'tab-1' })
  })

  it('turns rightClick into the right button, and lets an explicit button win over click', async () => {
    const { tool, spies } = actTool()
    await act(tool, { action: 'rightClick', selector: '#menu' })
    expect(spies.click).toHaveBeenLastCalledWith({ selector: '#menu', button: 'right', clickCount: 1, tabId: 'tab-1' })
    await act(tool, { action: 'click', selector: '#menu', button: 'middle' })
    expect(spies.click).toHaveBeenLastCalledWith({ selector: '#menu', button: 'middle', clickCount: 1, tabId: 'tab-1' })
  })

  it('clicks a coordinate pair when no selector is given', async () => {
    // Canvas and map targets have no selector worth writing; the point form is
    // the only way to reach them.
    const { tool, spies } = actTool()
    await act(tool, { action: 'click', x: 120, y: 240 })
    expect(spies.click).toHaveBeenCalledWith({ x: 120, y: 240, button: 'left', clickCount: 1, tabId: 'tab-1' })
  })

  it('refuses a click with a selector AND a point, instead of picking one', async () => {
    // Silently preferring the selector would hide a model's mistake, and the two
    // mean different things on a page that moved between the two readings.
    const { tool, spies } = actTool()
    const value = await act(tool, { action: 'click', selector: '#go', x: 1, y: 2 })
    expect(value).toMatchObject({ ok: false, code: 'bad-click' })
    expect(spies.click).not.toHaveBeenCalled()
  })

  it('hovers without clicking, so a menu can be inspected before it is opened', async () => {
    const { tool, spies } = actTool()
    await act(tool, { action: 'hover', selector: '.menu' })
    expect(spies.hover).toHaveBeenCalledWith({ selector: '.menu', tabId: 'tab-1' })
    expect(spies.click).not.toHaveBeenCalled()
  })

  it('drags from a selector onto another selector, passing the step count through', async () => {
    const { tool, spies } = actTool()
    await act(tool, {
      action: 'drag',
      selector: '#card',
      toSelector: '#done',
      steps: 12,
    })
    expect(spies.drag).toHaveBeenCalledWith({ fromSelector: '#card', toSelector: '#done', steps: 12, tabId: 'tab-1' })
  })

  it('drags from a point onto a point when neither end has a selector', async () => {
    const { tool, spies } = actTool()
    await act(tool, { action: 'drag', x: 10, y: 20, toX: 300, toY: 400 })
    expect(spies.drag).toHaveBeenCalledWith({ fromX: 10, fromY: 20, toX: 300, toY: 400, tabId: 'tab-1' })
  })

  it('refuses a drag that names only a source, and names the missing half', async () => {
    // A drag needs two ends; the refusal has to say which one is absent, or the
    // model retries the same half-specified call.
    const { tool, spies } = actTool()
    const value = await act(tool, { action: 'drag', selector: '#card' })
    expect(value).toMatchObject({ ok: false, code: 'bad-drag' })
    expect(String(value.message)).toContain('destination')
    expect(spies.drag).not.toHaveBeenCalled()
  })
})

describe('keyboard actions', () => {
  it('types into a selector and reports the character count', async () => {
    const { tool, spies } = actTool()
    const value = await act(tool, { action: 'type', text: 'vitest', selector: '#q' })
    expect(value).toMatchObject({ ok: true, typed: 6, submitted: false })
    expect(spies.typeText).toHaveBeenCalledWith('vitest', '#q', 'tab-1')
  })

  it('presses Enter after typing when submit is set, so a search is one call', async () => {
    // The step a model forgets. Two calls where one would do is an extra chance
    // to type into the wrong field.
    const { tool, spies } = actTool()
    const value = await act(tool, { action: 'type', text: 'query', selector: '#q', submit: true })
    expect(value).toMatchObject({ ok: true, submitted: true })
    expect(spies.typeText).toHaveBeenCalledWith('query', '#q', 'tab-1')
    expect(spies.pressKey).toHaveBeenCalledWith('Enter', 'tab-1')
  })

  it('translates a modifier chord into the CDP bitmask', async () => {
    // Alt 1, Ctrl 2, Meta 4, Shift 8. Spelling the chord out is the only shape a
    // model reliably produces, so the numbers must not reach the schema.
    const { tool, spies } = actTool()
    await act(tool, { action: 'key', key: 'a', modifiers: 'ctrl+shift' })
    expect(spies.pressKey).toHaveBeenCalledWith('a', 'tab-1', 10)
    await act(tool, { action: 'key', key: 'ArrowDown', modifiers: 'alt' })
    expect(spies.pressKey).toHaveBeenLastCalledWith('ArrowDown', 'tab-1', 1)
  })

  it('accepts spaces and commas between modifiers, because models write all three', async () => {
    const { tool, spies } = actTool()
    await act(tool, { action: 'key', key: 'Tab', modifiers: 'ctrl, shift' })
    expect(spies.pressKey).toHaveBeenCalledWith('Tab', 'tab-1', 10)
    await act(tool, { action: 'key', key: 'Tab', modifiers: 'ctrl shift' })
    expect(spies.pressKey).toHaveBeenLastCalledWith('Tab', 'tab-1', 10)
  })

  it('refuses an unknown modifier rather than sending a plain key', async () => {
    // A typo'd chord that silently becomes a bare keystroke is data loss: the
    // model believes it pressed Ctrl+A and the page receives "a".
    const { tool, spies } = actTool()
    const value = await act(tool, { action: 'key', key: 'a', modifiers: 'hyper' })
    expect(value).toMatchObject({ ok: false, code: 'bad-modifiers' })
    expect(spies.pressKey).not.toHaveBeenCalled()
  })

  it('clears a field without clicking it, so an on-screen keyboard does not appear', async () => {
    const { tool, spies } = actTool()
    await act(tool, { action: 'clear', selector: '#search' })
    expect(spies.clearField).toHaveBeenCalledWith('#search', 'tab-1')
    expect(spies.click).not.toHaveBeenCalled()
  })

  it('focuses an element without clicking, for shortcuts that act on the focused field', async () => {
    const { tool, spies } = actTool()
    await act(tool, { action: 'focus', selector: '#editor' })
    expect(spies.focusElement).toHaveBeenCalledWith('#editor', 'tab-1')
    expect(spies.click).not.toHaveBeenCalled()
  })
})

describe('form actions', () => {
  it('selects options by value or label, and reports what was actually chosen', async () => {
    // The page may match a label rather than a value, and the model needs to know
    // which one landed before it submits the form.
    const { tool, spies } = actTool()
    const value = await act(tool, { action: 'select', selector: '#size', options: ['medium', 'large'] })
    expect(value).toMatchObject({ ok: true, selected: ['medium', 'large'] })
    expect(spies.selectOptions).toHaveBeenCalledWith('#size', ['medium', 'large'], 'tab-1')
  })

  it('refuses a select with no options instead of clearing the current choice', async () => {
    // An empty list is far more likely to be a model's mistake than a request to
    // deselect, and it would silently submit a different form.
    const { tool, spies } = actTool()
    const value = await act(tool, { action: 'select', selector: '#size' })
    expect(value).toMatchObject({ ok: false, code: 'options-required' })
    expect(spies.selectOptions).not.toHaveBeenCalled()
  })

  it('ticks a checkbox and returns the state it ended in', async () => {
    // The state, not the intent: a disabled or readonly control keeps its value,
    // and the model must be told that rather than told "done".
    const { tool, spies } = actTool()
    const value = await act(tool, { action: 'setChecked', selector: '#terms', checked: true })
    expect(value).toMatchObject({ ok: true, checked: true })
    expect(spies.setChecked).toHaveBeenCalledWith('#terms', true, 'tab-1')
  })

  it('refuses setChecked without the boolean, rather than toggling', async () => {
    // "Toggle" is not what the model said, and a toggle on an already-ticked box
    // un-ticks it — the opposite of the intent.
    const { tool, spies } = actTool()
    const value = await act(tool, { action: 'setChecked', selector: '#terms' })
    expect(value).toMatchObject({ ok: false, code: 'checked-required' })
    expect(spies.setChecked).not.toHaveBeenCalled()
  })

  it('scrolls an element into view before the model clicks it by coordinate', async () => {
    const { tool, spies } = actTool()
    await act(tool, { action: 'scrollIntoView', selector: '#footer' })
    expect(spies.scrollIntoView).toHaveBeenCalledWith('#footer', 'tab-1')
  })
})

describe('page actions', () => {
  it('navigates the given tab and reports where the page ended up', async () => {
    const { tool, spies } = actTool()
    const value = await act(tool, { action: 'navigate', url: 'bing', tabId: 'search' })
    expect(value).toMatchObject({ ok: true, action: 'navigate' })
    expect(spies.navigate).toHaveBeenCalledWith('bing', 'search', { owner: 'CHAT-MINE' })
  })

  it('passes the owner on a cold-start navigate, so the tab it creates is still mine', async () => {
    // Without the owner the tab the driver creates to satisfy this call looks
    // like a user tab: uncloseable and visible to everyone.
    const { tool, spies } = actTool({}, { findTab: async () => undefined })
    await act(tool, { action: 'navigate', url: 'https://example.com/' })
    expect(spies.navigate).toHaveBeenCalledWith('https://example.com/', undefined, { owner: 'CHAT-MINE' })
  })

  it('projects the tab a navigate landed on, so the answer carries no protocol handles', async () => {
    // navigate answers with a snapshot like every other verb, and a snapshot
    // carries the raw tab record. Returning it verbatim would hand the model a
    // targetId and a sessionId it can only misuse, plus the owning
    // conversation's session id on any tab that is shared.
    const { tool } = actTool({}, {
      navigate: async () => makeSnapshot({ tab: makeTab({ targetId: 'T1', sessionId: 'S1' }) }),
    })
    const value = await act(tool, { action: 'navigate', url: 'bing' })
    expect(value.tab).toMatchObject({ id: 'tab-1', name: 'example', owner: 'user', mine: false })
    expect(JSON.stringify(value)).not.toContain('S1')
    expect(JSON.stringify(value)).not.toContain('T1')
  })

  it('scrolls by the given delta, defaulting to one screenful', async () => {
    const { tool, spies } = actTool()
    await act(tool, { action: 'scroll' })
    expect(spies.scroll).toHaveBeenCalledWith(600, 'tab-1')
    await act(tool, { action: 'scroll', deltaY: -400 })
    expect(spies.scroll).toHaveBeenLastCalledWith(-400, 'tab-1')
  })

  it('waits and reports whether the condition arrived, including when it did not', async () => {
    // A timeout is an answer: the model learns the page never got there and can
    // read it instead of retrying the same wait forever.
    const { tool, spies } = actTool()
    const arrived = await act(tool, { action: 'wait', selector: '#results', timeoutMs: 1500 })
    expect(arrived).toMatchObject({ ok: true, waited: true })
    expect(spies.waitFor).toHaveBeenCalledWith({ selector: '#results', timeoutMs: 1500 }, 'tab-1')
    spies.waitFor.mockImplementationOnce(async () => ({ waited: false, elapsedMs: 1500, title: '', url: '' }))
    await expect(act(tool, { action: 'wait', text: 'nothing' })).resolves.toMatchObject({ ok: true, waited: false })
  })

  it('moves through history and reloads, each with the ownership check in front', async () => {
    const { tool, spies } = actTool()
    await act(tool, { action: 'back', tabId: 'docs' })
    expect(spies.back).toHaveBeenCalledWith('docs')
    await act(tool, { action: 'forward', tabId: 'docs' })
    expect(spies.forward).toHaveBeenCalledWith('docs')
    await act(tool, { action: 'reload', tabId: 'docs' })
    expect(spies.reload).toHaveBeenCalledWith('docs')
  })

  it('reports the resulting url on every page action, so a no-op is visible', async () => {
    // A click that silently did nothing reads as success; the post-action url is
    // the cheapest evidence that the page actually moved.
    const { driver } = makeDriverStub({
      overrides: { snapshot: async () => makeSnapshot({ url: 'https://example.com/results', title: 'Results' }) },
    })
    const tool = buildSidebrowserTools(driver).find(candidate => candidate.name === 'browser_act')
    if (tool === undefined) throw new Error('browser_act is missing from the roster')
    await expect(act(tool, { action: 'click', selector: '#go' })).resolves.toMatchObject({
      ok: true,
      url: 'https://example.com/results',
      title: 'Results',
    })
  })
})

describe('the tab each action lands on', () => {
  it('passes the tabId through to every action that takes one', async () => {
    // The model opens two tabs and acts on the second; without forwarding, every
    // call would land on whichever tab the user last touched.
    const { tool, spies } = actTool()
    await act(tool, { action: 'hover', selector: '.x', tabId: 'second' })
    expect(spies.hover).toHaveBeenCalledWith({ selector: '.x', tabId: 'second' })
    await act(tool, { action: 'scroll', tabId: 'second' })
    expect(spies.scroll).toHaveBeenLastCalledWith(600, 'second')
    await act(tool, { action: 'type', text: 'q', tabId: 'second' })
    expect(spies.typeText).toHaveBeenLastCalledWith('q', undefined, 'second')
  })

  it('reports an unresolvable tab as a refusal, not a crash', async () => {
    // The driver is the one place that knows a tab is gone, and its message tells
    // the model to list tabs. Falling back to the selected tab here would silently
    // act somewhere else — the most expensive kind of wrong for an agent.
    const { driver } = makeDriverStub({
      overrides: { findTab: async () => { throw new BrowserError('tab-not-found', 'no tab with id or name "gone"') } },
    })
    const tool = buildSidebrowserTools(driver).find(candidate => candidate.name === 'browser_act')
    if (tool === undefined) throw new Error('browser_act is missing from the roster')
    await expect(act(tool, { action: 'click', selector: '#go', tabId: 'gone' }))
      .resolves.toMatchObject({ ok: false, code: 'tab-not-found' })
  })

  it('returns the same refusal shape from a tab action, so one branch handles both', async () => {
    const { driver } = makeDriverStub({
      overrides: { findTab: async () => { throw new BrowserError('tab-not-found', 'no tab with id or name "gone"') } },
    })
    const tool = buildSidebrowserTools(driver).find(candidate => candidate.name === 'browser_tabs')
    if (tool === undefined) throw new Error('browser_tabs is missing from the roster')
    await expect(act(tool, { action: 'close', tabId: 'gone' }))
      .resolves.toMatchObject({ ok: false, code: 'tab-not-found' })
  })
})
