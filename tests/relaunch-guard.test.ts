/**
 * A failed relaunch on an ADOPTED browser must not break the driver.
 *
 * ## The defect these pin
 *
 * Chrome cannot add or remove its window (or change its device scale) while running,
 * so both are launch properties and both are applied by restarting the browser. The
 * restart path tore the running browser down first and launched a replacement second -
 * correct for a Chrome this driver spawned and destructive for one it adopted:
 *
 * - there is no child process to kill, so the teardown disposed the adopted CDP client;
 * - `skipAdoption` then blocked the adoption that would have reconnected to it;
 * - the replacement Chrome died on the profile lock (`exit code 21`) in ~266ms;
 * - the driver was left detached, `options.headless` had already been flipped, and the
 *   error blamed a profile lock - a cause the user could not act on and that was not
 *   even the reason the plugin could not do the job.
 *
 * The guard is checked BEFORE anything is touched, so a refusal costs nothing: this file
 * asserts the client is not disposed, no browser is started, the launch options are
 * byte-identical, the restart level settles, and the driver still works afterwards.
 *
 * ## Why the condition is ownership and not merely liveness
 *
 * `process === undefined` alone would be wrong twice over. With a live client it means
 * "someone else's browser" - the case above. With no client at all it only means nothing
 * has launched YET: the sidebar can state a window preference before the first page
 * exists, and refusing there would silently drop a setting the user asked for and would
 * describe an adopted browser that does not exist. So the guard fires on exactly
 * "no child of ours, but a browser we are connected to", and the third case here pins
 * that the pre-launch toggle still applies its option.
 *
 * @module
 */

import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/** Every launch command line the driver produced, in order. */
const launches: string[][] = []

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return {
    ...actual,
    spawn: vi.fn((_executable: string, args: string[]) => {
      const child = new EventEmitter() as EventEmitter & { exitCode: number | null, kill: () => boolean }
      child.exitCode = null
      child.kill = () => true
      launches.push(args)
      // Reported asynchronously, as Node reports a spawn failure, so a launch that is
      // reached fails fast instead of sitting out the port budget.
      process.nextTick(() => { child.emit('error', new Error('spawn ENOENT (simulated)')) })
      return child
    }),
  }
})

const { BrowserDriver } = await import('../src/browser/driver.ts')
import type { BrowserDriver as BrowserDriverType, BrowserTabInfo } from '../src/browser/driver.ts'
import { makeTab } from './helpers.ts'

type Driver = BrowserDriverType

/** The private surface these cases reach into, as `session-healing.test.ts` does. */
interface DriverInternals {
  client: unknown
  tabs: Map<string, BrowserTabInfo>
  selectedTabId: string | undefined
  process: unknown
  deviceScaleFactor: number | undefined
  options: Record<string, unknown>
}

/** A fake CDP client that remembers whether it was torn down. */
interface FakeClient {
  isOpen: boolean
  disposed: boolean
  send: () => Promise<Record<string, unknown>>
  sendObject: () => Promise<Record<string, unknown>>
  on: () => () => void
  dispose: () => void
}

/** Build a client that answers nothing but reports a live socket. */
function makeFakeClient(): FakeClient {
  const client: FakeClient = {
    isOpen: true,
    disposed: false,
    send: async () => ({}),
    sendObject: async () => ({ result: { objectId: 'GLOBAL-1' } }),
    on: () => () => undefined,
    dispose: () => { client.disposed = true },
  }
  return client
}

/** Temp profile directories this file created, removed after each case. */
const tempDirs: string[] = []

function makeProfile(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-relaunch-guard-test-'))
  tempDirs.push(dir)
  return dir
}

/** Every driver built here, disposed exactly once after each case. */
const liveDrivers: Driver[] = []

/**
 * A driver connected to a browser it did NOT start: a live client, no child process.
 * This is exactly the state adoption leaves behind.
 */
function makeAdoptedDriver(): { driver: Driver, client: FakeClient, internals: DriverInternals } {
  const driver = new BrowserDriver({ executablePath: '/definitely/not/a/browser', userDataDir: makeProfile() })
  liveDrivers.push(driver)
  const internals = driver as unknown as DriverInternals
  const client = makeFakeClient()
  internals.client = client
  const tab = makeTab()
  internals.tabs.set(tab.id, tab)
  internals.selectedTabId = tab.id
  return { driver, client, internals }
}

/** A driver with a browser of its own: a child process it may replace. */
function makeOwningDriver(): { driver: Driver, internals: DriverInternals } {
  const driver = new BrowserDriver({
    executablePath: process.execPath,
    port: 65_000 + Math.floor(Math.random() * 2_000),
    userDataDir: makeProfile(),
  })
  liveDrivers.push(driver)
  const internals = driver as unknown as DriverInternals
  const child = new EventEmitter() as EventEmitter & { exitCode: number | null, kill: () => boolean }
  child.exitCode = null
  child.kill = () => {
    child.exitCode = 0
    process.nextTick(() => { child.emit('exit', 0, Buffer.alloc(0)) })
    return true
  }
  internals.process = child
  return { driver, internals }
}

beforeEach(() => {
  launches.length = 0
})

afterEach(async () => {
  for (const driver of liveDrivers.splice(0)) await driver.dispose().catch(() => undefined)
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  vi.useRealTimers()
})

describe('relaunching a browser the driver adopted', () => {
  it('refuses the window toggle and disposes nothing', async () => {
    // The whole point: the refusal must be free. A "fix" that checked ownership only
    // after tearing the client down would still leave the user without a browser.
    const { driver, client } = makeAdoptedDriver()
    await expect(driver.setWindowVisible(true)).rejects.toMatchObject({ code: 'relaunch-refused' })
    expect(client.disposed).toBe(false)
    expect(client.isOpen).toBe(true)
  })

  it('starts no browser at all when it refuses', async () => {
    // The measured damage was a second Chrome on the same profile, which the profile
    // lock killed in 21ms. Not spawning one is what removes that whole failure.
    const { driver } = makeAdoptedDriver()
    await expect(driver.setWindowVisible(true)).rejects.toThrow()
    expect(launches).toEqual([])
  })

  it('leaves the launch options and the render ratio byte-identical', async () => {
    // `headless` used to be flipped by `mutate()` before the launch failed, so the
    // driver's recorded configuration no longer described any browser that existed.
    const { driver, internals } = makeAdoptedDriver()
    const before = JSON.stringify(internals.options)
    const scaleBefore = internals.deviceScaleFactor
    await expect(driver.setWindowVisible(false)).rejects.toThrow()
    expect(JSON.stringify(internals.options)).toBe(before)
    expect(internals.deviceScaleFactor).toBe(scaleBefore)
  })

  it('keeps the adopted browser attached across the refusal', async () => {
    const { driver } = makeAdoptedDriver()
    expect((await driver.snapshot()).attached).toBe(true)
    await expect(driver.setWindowVisible(true)).rejects.toThrow()
    expect((await driver.snapshot()).attached).toBe(true)
  })

  it('settles the restart level, so the panel is not told forever that it is blank', async () => {
    // The level drives a user-visible warning; a guard that threw before `withRestart`
    // could have left it on, or never announced the attempt at all.
    const { driver } = makeAdoptedDriver()
    const seen: boolean[] = []
    driver.onRestartChange(restarting => seen.push(restarting))
    await expect(driver.setWindowVisible(true)).rejects.toThrow()
    expect(driver.isRestarting()).toBe(false)
    expect(seen).toEqual([true, false])
  })

  it('blames adoption, never the profile lock', async () => {
    // The old message described a cause the user could not act on. `setWindowVisible`
    // does not reach the profile lock at all here, so naming it was simply false.
    const { driver } = makeAdoptedDriver()
    const error = await driver.setWindowVisible(true).then(() => undefined, (thrown: Error) => thrown)
    expect(error?.message).toMatch(/adopted/i)
    expect(error?.message).not.toMatch(/must be adopted rather than started/)
  })

  it('answers the ratio request without a restart, as it always did', async () => {
    // Pinned because the restart guard sits on the path `setDeviceScaleFactor` shares
    // with the window toggle. A ratio asked of an adopted browser is answered as 1
    // (the browser is at whatever its owner chose) and must never reach the relaunch.
    const { driver, client } = makeAdoptedDriver()
    expect(await driver.setDeviceScaleFactor(2)).toBe(1)
    expect(launches).toEqual([])
    expect(client.disposed).toBe(false)
    expect(driver.isRestarting()).toBe(false)
  })
})

describe('relaunching a browser the driver started', () => {
  it('still restarts it', async () => {
    // The control. A guard that refused every relaunch would pass the cases above
    // while removing the feature they protect.
    vi.useRealTimers()
    const { driver } = makeOwningDriver()
    await expect(driver.setDeviceScaleFactor(2)).rejects.toThrow()
    expect(launches).toHaveLength(1)
    expect(launches[0]).toContain('--force-device-scale-factor=2')
  })

  it('still publishes the restart for the window toggle', async () => {
    vi.useRealTimers()
    const { driver } = makeOwningDriver()
    const seen: boolean[] = []
    driver.onRestartChange(restarting => seen.push(restarting))
    await driver.setWindowVisible(true).catch(() => undefined)
    expect(seen).toEqual([true, false])
    expect(launches).toHaveLength(1)
  })
})

describe('relaunching with nothing running yet', () => {
  it('applies the option instead of refusing, because there is no adopted browser', async () => {
    // A window preference stated before the first page exists is a real sequence: the
    // sidebar can be opened and configured before any tool call launches a browser.
    // Refusing here would drop the setting and would claim a browser was adopted when
    // none exists at all.
    vi.useRealTimers()
    const driver = new BrowserDriver({ executablePath: process.execPath, userDataDir: makeProfile() })
    liveDrivers.push(driver)
    const internals = driver as unknown as DriverInternals
    expect(internals.options.headless).not.toBe(false)
    await driver.setWindowVisible(true).catch(() => undefined)
    expect(internals.options.headless).toBe(false)
    expect(launches).toHaveLength(1)
  })
})
