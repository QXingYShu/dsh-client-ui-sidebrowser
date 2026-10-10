/**
 * A poll abandoned DURING a restart must not be mistaken for the user leaving.
 *
 * This is the ten-second blank panel. The panel's own abandon deadline (wait plus
 * slack, 8s) is shorter than the restart it is waiting for, so a resolution
 * change makes it give up on the very request that announced the change. The Host
 * used to treat that as a departure — release the viewer, stop the screencast —
 * after which the panel had to wait out its whole backoff ladder (1/2/4/8/10s)
 * before anything re-armed the source, turning a two-second restart into ten
 * seconds of nothing.
 *
 * @module
 */

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createLiveGateway, LIVE_FRAME_PATH, type LiveInputDriver, type LiveSnapshot } from '../src/host/live-gateway.ts'
import type { ScreencastSource } from '../src/host/live-gateway.ts'

/** The drivers and sources built here, so nothing is left listening. */
const live: Array<{ dispose: () => void }> = []

afterEach(() => {
  for (const entry of live.splice(0)) entry.dispose()
})

/** A driver that answers nothing and drives the restart state the test sets. */
function makeDriver(): { driver: LiveInputDriver, finishRestart: () => void } {
  const snapshot: LiveSnapshot = { attached: true, url: 'https://example.com/', title: 'Example', loading: false }
  let restarting = true
  const listeners = new Set<(next: boolean) => void>()
  const driver: LiveInputDriver = {
    dispatchMouse: async () => undefined,
    dispatchKey: async () => undefined,
    setDeviceMetrics: async () => undefined,
    snapshot: async () => snapshot,
    isRestarting: () => restarting,
    onRestartChange: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
  return {
    driver,
    finishRestart: () => {
      restarting = false
      for (const listener of [...listeners]) listener(false)
    },
  }
}

/** A source that records the lifecycle calls the gateway makes. */
function makeSource(): ScreencastSource & { start: ReturnType<typeof vi.fn>, stop: ReturnType<typeof vi.fn> } {
  const start = vi.fn(async () => {})
  const stop = vi.fn(() => {})
  return {
    start,
    stop,
    onFrame: () => () => {},
    setViewport: async () => undefined,
  }
}

/**
 * Serve the gateway's own routes on loopback, the way the shipped Host does.
 * @param gateway - the gateway whose routes are served.
 * @returns the origin, and a function that stops the server.
 */
async function serve(gateway: ReturnType<typeof createLiveGateway>): Promise<{ origin: string, close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    for (const route of gateway.httpRoutes) {
      if (route.kind !== 'exact' || route.path !== LIVE_FRAME_PATH) continue
      route.handler(req, res)
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  return {
    origin: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>(resolve => { server.close(() => { resolve() }) }),
  }
}

describe('a poll lost while Chrome is restarting', () => {
  it('keeps the source alive, so the next poll finds it warm', async () => {
    // The panel gave up on a request; it did not close the sidebar. Stopping the
    // source here is what turned a two-second restart into a ten-second blank.
    const source = makeSource()
    const { driver, finishRestart } = makeDriver()
    // A short idle window so the fall-through is observable without a five-second
    // test; the shipped default is far longer and changes nothing here.
    const gateway = createLiveGateway({ driver, idleStopMs: 100 })
    gateway.attach(source)
    const host = await serve(gateway)
    live.push({ dispose: () => { void host.close(); gateway.dispose() } })

    const controller = new AbortController()
    const pending = fetch(`${host.origin}${LIVE_FRAME_PATH}?w=750&h=658&dpr=1&wait=3000`, {
      headers: { Origin: host.origin },
      signal: controller.signal,
    }).catch(() => undefined)
    // Give the request time to be parked before pulling it out from under the Host.
    await new Promise(resolve => setTimeout(resolve, 150))
    controller.abort()
    await pending
    await new Promise(resolve => setTimeout(resolve, 100))

    // Held through the restart: still one viewer, source untouched.
    expect(source.stop).not.toHaveBeenCalled()
    expect(gateway.viewerCount).toBe(1)

    // And when the restart ends, the hold falls to the ordinary idle rule
    // instead of being kept for ever.
    finishRestart()
    await new Promise(resolve => setTimeout(resolve, 300))
    expect(source.stop).toHaveBeenCalledTimes(1)
    expect(gateway.viewerCount).toBe(0)
  })

  it('still treats it as a departure when nothing is restarting', async () => {
    // The distinction has to be real in both directions: a panel that genuinely
    // closed must still release the source, or a browser would be kept alive and
    // a screencast kept running for a sidebar nobody is looking at.
    const source = makeSource()
    const { driver } = makeDriver()
    const notRestarting: LiveInputDriver = { ...driver, isRestarting: () => false }
    const gateway = createLiveGateway({ driver: notRestarting, idleStopMs: 100 })
    gateway.attach(source)
    const host = await serve(gateway)
    live.push({ dispose: () => { void host.close(); gateway.dispose() } })

    const controller = new AbortController()
    const pending = fetch(`${host.origin}${LIVE_FRAME_PATH}?w=750&h=658&dpr=1&wait=3000`, {
      headers: { Origin: host.origin },
      signal: controller.signal,
    }).catch(() => undefined)
    await new Promise(resolve => setTimeout(resolve, 150))
    controller.abort()
    await pending
    // The idle window is short in this gateway, so wait past it before asking.
    await new Promise(resolve => setTimeout(resolve, 300))

    expect(source.stop).toHaveBeenCalledTimes(1)
    expect(gateway.viewerCount).toBe(0)
  })
})