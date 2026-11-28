import { describe, expect, it } from 'vitest'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { buildSidebrowserTools } from '../src/host/agent-tools.ts'
import { BrowserError } from '../src/browser/driver.ts'
import { makeDriverStub } from './helpers.ts'

const EXEC = {} as ToolRunContext
function tool(driver: ReturnType<typeof makeDriverStub>['driver'], name: string): ToolDefinition {
  const found = buildSidebrowserTools(driver).find(entry => entry.name === name)
  if (found === undefined) throw new Error('missing ' + name)
  return found
}
function run(definition: ToolDefinition, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  return definition.execute(args, EXEC) as Promise<Record<string, unknown>>
}

describe('browser_window human takeover', () => {
  it('reads state without launching or restarting anything', async () => {
    const { driver, spies } = makeDriverStub({ overrides: {
      windowStatus: () => ({ visible: 'unknown', running: true, owned: false, restarting: false }),
    } })
    await expect(run(tool(driver, 'browser_window'), { action: 'status' })).resolves.toEqual({
      ok: true, action: 'status', visible: 'unknown', running: true, owned: false, restarting: false,
    })
    expect(spies.setWindowVisible).not.toHaveBeenCalled()
  })

  it('shows and hides the same persistent browser on explicit request', async () => {
    const { driver, spies } = makeDriverStub()
    await expect(run(tool(driver, 'browser_window'), { action: 'show' })).resolves.toMatchObject({
      ok: true, action: 'show', visible: false, message: expect.stringContaining('security check'),
    })
    await run(tool(driver, 'browser_window'), { action: 'hide' })
    expect(spies.setWindowVisible.mock.calls).toEqual([[true], [false]])
  })

  it('returns an adopted-browser refusal without pretending the mode changed', async () => {
    const { driver } = makeDriverStub({ overrides: {
      setWindowVisible: async () => { throw new BrowserError('relaunch-refused', 'adopted browser') },
    } })
    await expect(run(tool(driver, 'browser_window'), { action: 'show' })).resolves.toEqual({
      ok: false, code: 'relaunch-refused', message: 'adopted browser',
    })
  })

  it('marks window and tab mutations as unsafe to run concurrently', () => {
    const { driver } = makeDriverStub()
    const tools = buildSidebrowserTools(driver)
    for (const name of ['browser_open', 'browser_tabs', 'browser_window']) {
      const definition = tools.find(entry => entry.name === name)
      expect(definition?.isConcurrencySafe?.(EXEC)).toBe(false)
    }
  })
})

describe('latest-first text reads', () => {
  it('forwards fromEnd only when requested', async () => {
    const { driver, spies } = makeDriverStub()
    await run(tool(driver, 'browser_read'), { fromEnd: true, tabId: 'chat' })
    expect(spies.extractText).toHaveBeenCalledWith({ includeInventory: false, fromEnd: true }, 'chat')
  })
})
