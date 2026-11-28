import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { BrowserDriver, type BrowserTabInfo, type OpenTabOptions } from '../src/browser/driver.ts'
import { makeTab } from './helpers.ts'

interface Internals {
  process: unknown
  client: unknown
  tabs: Map<string, BrowserTabInfo>
  selectedTabId: string | undefined
  launch: () => Promise<void>
}

const drivers: BrowserDriver[] = []
const dirs: string[] = []
afterEach(async () => {
  for (const driver of drivers.splice(0)) await driver.dispose()
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

describe('relaunch tab restoration', () => {
  it('restores every tab with stable ids, ownership, age and selection', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-sidebrowser-restore-'))
    dirs.push(dir)
    const driver = new BrowserDriver({ executablePath: process.execPath, userDataDir: dir, headless: true })
    drivers.push(driver)
    const internals = driver as unknown as Internals
    const client = {
      isOpen: true,
      send: async () => ({}),
      sendObject: async () => ({}),
      on: () => () => undefined,
      dispose: () => { client.isOpen = false },
    }
    internals.client = client
    for (let index = 1; index <= 5; index += 1) {
      const tab = makeTab({
        id: 'tab-' + index,
        name: 'page-' + index,
        url: 'https://example.com/' + index,
        owner: index % 2 === 0 ? 'session-a' : undefined,
        shared: index === 4,
        createdAt: 1000 + index,
        selected: index === 4,
      })
      internals.tabs.set(tab.id, tab)
    }
    internals.selectedTabId = 'tab-4'
    const child = new EventEmitter() as EventEmitter & { exitCode: number | null, kill: () => boolean }
    child.exitCode = null
    child.kill = () => {
      child.exitCode = 0
      process.nextTick(() => { child.emit('exit', 0, null) })
      return true
    }
    internals.process = child
    internals.launch = async () => {
      client.isOpen = true
      internals.client = client
    }
    const opened: { url: string, options: OpenTabOptions }[] = []
    driver.open = async (url: string, options: OpenTabOptions = {}) => {
      opened.push({ url, options })
      const tab = makeTab({
        id: options.id,
        name: options.name,
        url,
        owner: options.owner,
        shared: options.shared,
        createdAt: options.createdAt,
        selected: false,
      })
      internals.tabs.set(tab.id, tab)
      if (internals.selectedTabId === undefined) internals.selectedTabId = tab.id
      return tab
    }

    await driver.setWindowVisible(true)

    expect(opened).toHaveLength(5)
    expect(opened.map(call => call.options.id)).toEqual(['tab-1', 'tab-2', 'tab-3', 'tab-4', 'tab-5'])
    expect(opened.map(call => call.options.createdAt)).toEqual([1001, 1002, 1003, 1004, 1005])
    expect(opened.every(call => call.options.background === true)).toBe(true)
    expect(opened[1]?.options.owner).toBe('session-a')
    expect(opened[3]?.options.shared).toBe(true)
    expect(internals.selectedTabId).toBe('tab-4')
    expect(internals.tabs.get('tab-4')?.selected).toBe(true)
  })
})
