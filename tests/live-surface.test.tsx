// @vitest-environment jsdom
/**
 * Tests for the interactive live surface's pure half, and for the long-polling
 * transport that has to carry it where no WebSocket can.
 *
 * The surface itself is mostly plumbing — a `ResizeObserver`, a socket, six DOM
 * listeners — and jsdom cannot render any of that meaningfully. What *can* be
 * tested without a browser is the part where a mistake is invisible on screen
 * and expensive in the page: decoding a frame header, turning a click into the
 * coordinate the page expects, turning a wheel delta into pixels, and announcing
 * a viewport that is worth announcing.
 *
 * The long poll is the other half of this rework, and it is a state machine
 * rather than DOM plumbing, so it is tested directly: exactly one request in
 * flight, a `204` answered by asking again at once, a held request that cannot
 * outlive the view that asked for it, and an input throttle that must never
 * delay the events a user is actually waiting on.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import {
  deriveLiveSocketUrl,
  liveFramePath,
  readLiveMeta,
  SideBrowserApi,
  type LiveFrameResponse,
  type LiveResponseMeta,
  type SideBrowserResult,
} from '../src/client/api.ts'
import {
  clampLiveDpr,
  decodeLiveFrame,
  liveHello,
  LivePollLoop,
  LIVE_HEADER_BYTES,
  LIVE_FRAME_MAGIC,
  LIVE_INPUT_THROTTLE_MS,
  LIVE_GEOMETRY_TIMEOUT_MS,
  LIVE_POLL_MIN_INTERVAL_MS,
  LIVE_POLL_WAIT_MS,
  useLiveSocket,
  type LiveInputEvent,
  type LivePollParams,
  type LivePollState,
  type LiveSocketView,
} from '../src/client/panel/use-live-frame.ts'
import {
  keyPayload,
  modifiersOf,
  mousePayload,
  normalizeWheel,
  pagePoint,
  virtualKeyCode,
  wheelPayload,
  WHEEL_LINE_PX,
} from '../src/client/panel/live-surface.tsx'

/**
 * React only lets `act` drive a tree when it is told this is an act
 * environment; without the flag every call warns and the flush is best-effort.
 */
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/** Build one binary frame the way the Host does. */
function frameBytes(width: number, height: number, jpeg: number[] = [1, 2, 3, 4]): Uint8Array {
  const bytes = new Uint8Array(LIVE_HEADER_BYTES + jpeg.length)
  bytes[0] = LIVE_FRAME_MAGIC
  new DataView(bytes.buffer).setUint32(1, width)
  new DataView(bytes.buffer).setUint32(5, height)
  bytes.set(jpeg, LIVE_HEADER_BYTES)
  return bytes
}

describe('decodeLiveFrame', () => {
  it('reads the big-endian header and hands back the JPEG', () => {
    const decoded = decodeLiveFrame(frameBytes(360, 720, [9, 8, 7]))
    expect(decoded).toBeDefined()
    expect(decoded?.width).toBe(360)
    expect(decoded?.height).toBe(720)
    // The payload is the rest of the message and nothing else; a frame that
    // included its own header in the JPEG would decode to nothing at all.
    expect([...(decoded?.jpeg ?? [])]).toEqual([9, 8, 7])
  })

  it('reads dimensions past 255, which is what any sidebar bigger than a thumbnail needs', () => {
    const decoded = decodeLiveFrame(frameBytes(1280, 800))
    expect(decoded?.width).toBe(1280)
    expect(decoded?.height).toBe(800)
  })

  it('refuses anything that is not a frame rather than painting garbage', () => {
    // Short of a header.
    expect(decodeLiveFrame(new Uint8Array([1, 0, 0]))).toBeUndefined()
    // Right length, wrong magic byte.
    const wrong = frameBytes(320, 240)
    wrong[0] = 0x02
    expect(decodeLiveFrame(wrong)).toBeUndefined()
    // A zero dimension is a Host that has not sized its viewport yet.
    expect(decodeLiveFrame(frameBytes(0, 240))).toBeUndefined()
    expect(decodeLiveFrame(frameBytes(320, 0))).toBeUndefined()
    expect(decodeLiveFrame(new Uint8Array(0))).toBeUndefined()
  })

  it('decodes a frame out of a view with a non-zero offset', () => {
    // A message delivered as a view into a larger buffer would otherwise have
    // its header read from the wrong place.
    const message = frameBytes(200, 100, [7, 7])
    const backing = new Uint8Array(8 + message.length)
    backing.set(message, 8)
    const decoded = decodeLiveFrame(backing.subarray(8))
    expect(decoded?.width).toBe(200)
    expect(decoded?.height).toBe(100)
    expect([...(decoded?.jpeg ?? [])]).toEqual([7, 7])
  })
})

describe('pagePoint', () => {
  const box = { left: 100, top: 50, width: 300, height: 400 }

  it('is a plain offset when the frame is the box, which is the locked case', () => {
    expect(pagePoint(150, 100, box, { width: 300, height: 400 })).toEqual({ x: 50, y: 50 })
    expect(pagePoint(100, 50, box, { width: 300, height: 400 })).toEqual({ x: 0, y: 0 })
  })

  it('assumes the page is laid out like the box when there is no frame yet', () => {
    // Before the first frame the surface is transparent and clicking through it
    // is impossible anyway, but the numbers must still be page coordinates.
    expect(pagePoint(150, 100, box, undefined)).toEqual({ x: 50, y: 50 })
  })

  it('re-expresses a click as a fraction of the page when a stale frame disagrees', () => {
    // The Host is still streaming the old, larger page: that picture is being
    // stretched across the narrower box, so half-way across the box is the
    // middle of the 600px page and not 150px into it.
    expect(pagePoint(250, 250, box, { width: 600, height: 800 })).toEqual({ x: 300, y: 400 })
    // And the other way: a frame smaller than the box is a page narrower than
    // it looks, so a quarter across a 300px box is 50px into a 150px page.
    expect(pagePoint(200, 150, box, { width: 150, height: 200 })).toEqual({ x: 50, y: 50 })
  })

  it('does not treat a device-pixel capture as a different page', () => {
    // On a HiDPI machine the Host renders at 2x and the screencast comes back
    // twice as many pixels wide. It is the same 300px page shown twice as
    // densely, so a click at the middle is still the middle — shifting it would
    // aim every click at twice its real distance.
    expect(pagePoint(250, 250, box, { width: 600, height: 800 }, 2)).toEqual({ x: 150, y: 200 })
    expect(pagePoint(250, 250, box, { width: 750, height: 1000 }, 2.5)).toEqual({ x: 150, y: 200 })
    // A frame *smaller* than box × dpr is a page laid out narrower than the box —
    // 300 device px at 2× is a 150px page in a 300px box — so the click is
    // re-expressed in that page's coordinates. This case used to assert a
    // CSS-sized frame was read as-is; frames are in device pixels, and believing
    // that number unscaled is the bug this fix removed.
    expect(pagePoint(250, 250, box, { width: 300, height: 400 }, 2)).toEqual({ x: 75, y: 100 })
    // A ratio the environment never reports falls back to 1:1 rather than
    // scaling every click by nothing.
    expect(pagePoint(250, 250, box, { width: 600, height: 800 }, Number.NaN)).toEqual({ x: 300, y: 400 })
  })

  it('holds at the 1.5x scaling a 150% Windows display actually reports', () => {
    // 1.5 is not a test convenience: a 150% Windows scale is the second most
    // common desktop setting after 100%, and it is the one that breaks a naive
    // `frame === box * dpr` check, because the product is rarely a whole number
    // and Chrome rounds the frame to one of the two neighbours.
    const half = { left: 0, top: 0, width: 359, height: 812 }
    for (const width of [538, 539]) {
      expect(pagePoint(180, 406, half, { width, height: 1218 }, 1.5)).toEqual({ x: 180, y: 406 })
    }
    // A 750px panel at 1.5 lands on 1125 exactly, which is the shape the Host
    // publishes on a real display; it must behave like the locked case, not like
    // a stale frame.
    const wide = { left: 0, top: 0, width: 750, height: 658 }
    expect(pagePoint(375, 329, wide, { width: 1125, height: 987 }, 1.5)).toEqual({ x: 375, y: 329 })
    // And a frame that is NOT box × 1.5 is a different page: 750 device px at
    // 1.5 is a 500px page in a 750px box, so the centre of the box is the
    // middle of the *page's* right half — 250, not 375. This assertion was
    // written before frames were known to be device pixels, and read that frame
    // as CSS; it is the other half of the same fix.
    expect(pagePoint(375, 329, wide, { width: 750, height: 658 }, 1.5)).toEqual({ x: 250, y: 219 })
  })

  it('clamps into the page so a pointer that left the box cannot aim outside it', () => {
    // Above the top-left corner is the page's own origin.
    expect(pagePoint(0, 0, box, { width: 300, height: 400 })).toEqual({ x: 0, y: 0 })
    expect(pagePoint(-80, -80, box, { width: 300, height: 400 })).toEqual({ x: 0, y: 0 })
    // A drag past the far edge lands on the edge, not past the viewport.
    expect(pagePoint(10_000, 10_000, box, { width: 300, height: 400 })).toEqual({ x: 300, y: 400 })
    // With a stale frame the clamp follows the page's real size, not the box's.
    expect(pagePoint(10_000, 10_000, box, { width: 600, height: 800 })).toEqual({ x: 600, y: 800 })
    // And at 2x the edge is still the edge, because the page did not change.
    expect(pagePoint(10_000, 10_000, box, { width: 600, height: 800 }, 2)).toEqual({ x: 300, y: 400 })
  })

  it('survives an unlaid-out box and a nonsense coordinate', () => {
    expect(pagePoint(10, 10, { left: 0, top: 0, width: 0, height: 0 }, { width: 300, height: 400 }))
      .toEqual({ x: 0, y: 0 })
    expect(pagePoint(Number.NaN, 10, box, { width: 300, height: 400 }).x).toBe(0)
  })
})

describe('normalizeWheel', () => {
  it('passes pixel deltas through untouched', () => {
    expect(normalizeWheel(0, 120, 0)).toEqual({ deltaX: 0, deltaY: 120 })
  })

  it('converts line and page deltas, which arrive in units CDP does not take', () => {
    // A mouse notch is 3 lines; forwarded raw it scrolls 3px and looks broken.
    expect(normalizeWheel(0, 3, 1)).toEqual({ deltaX: 0, deltaY: 3 * WHEEL_LINE_PX })
    // A page-mode delta is a fraction of the viewport.
    expect(normalizeWheel(0, 1, 2, 800)).toEqual({ deltaX: 0, deltaY: 800 })
    expect(normalizeWheel(0, -0.5, 2, 800)).toEqual({ deltaX: 0, deltaY: -400 })
  })

  it('keeps fractions, because a trackpad reports sub-pixel deltas on purpose', () => {
    expect(normalizeWheel(0, 12.5, 0)).toEqual({ deltaX: 0, deltaY: 12.5 })
  })

  it('treats an unknown mode as pixels and drops what is not a number', () => {
    expect(normalizeWheel(1, 2, 99)).toEqual({ deltaX: 1, deltaY: 2 })
    expect(normalizeWheel(Number.NaN, Number.POSITIVE_INFINITY, 0))
      .toEqual({ deltaX: 0, deltaY: 0 })
  })
})

describe('liveHello', () => {
  it('rounds a measured box to whole pixels', () => {
    expect(liveHello(359.6, 812.2, 1)).toEqual({ t: 'hello', w: 360, h: 812, dpr: 1 })
  })

  it('clamps the ratio into the band the live view is rendered in', () => {
    expect(liveHello(300, 400, 3).dpr).toBe(2)
    expect(liveHello(300, 400, 0.5).dpr).toBe(1)
    expect(liveHello(300, 400, 1.25).dpr).toBe(1.25)
    expect(liveHello(300, 400, Number.NaN).dpr).toBe(1)
    expect(clampLiveDpr(Number.POSITIVE_INFINITY)).toBe(2)
  })

  it('never announces a viewport Chrome cannot lay a page out in', () => {
    // A 0×0 hello makes Chrome render nothing at all, which is what a surface
    // measured before its first layout would otherwise send.
    expect(liveHello(0, 0, 1)).toEqual({ t: 'hello', w: 1, h: 1, dpr: 1 })
    expect(liveHello(-40, Number.NaN, 1)).toEqual({ t: 'hello', w: 1, h: 1, dpr: 1 })
  })
})

describe('input payloads', () => {
  const point = { x: 12, y: 34 }
  const plain = { altKey: false, ctrlKey: false, metaKey: false, shiftKey: false }

  it('folds modifiers into the bitmask CDP documents', () => {
    expect(modifiersOf(plain)).toBe(0)
    expect(modifiersOf({ ...plain, shiftKey: true })).toBe(8)
    expect(modifiersOf({ ...plain, altKey: true, ctrlKey: true, metaKey: true, shiftKey: true }))
      .toBe(1 | 2 | 4 | 8)
  })

  it('names the pressed button and counts the click', () => {
    expect(mousePayload('mousePressed', point, { ...plain, button: 0, buttons: 1, detail: 0 }))
      .toMatchObject({ k: 'm', type: 'mousePressed', x: 12, y: 34, button: 'left', buttons: 1, clickCount: 1 })
    // A pointer event reports detail 0 even on a double click, and CDP is told
    // 0 the same way it is told a click never happened.
    expect(mousePayload('mousePressed', point, { ...plain, button: 0, buttons: 1, detail: 0 }).clickCount).toBe(1)
    expect(mousePayload('mousePressed', point, { ...plain, button: 0, buttons: 1, detail: 2 }).clickCount).toBe(2)
    expect(mousePayload('mouseReleased', point, { ...plain, button: 2, buttons: 2, detail: 1 }).button).toBe('right')
    // A move carries no button; sending the last one pressed makes pages
    // highlight things the pointer is not over.
    expect(mousePayload('mouseMoved', point, { ...plain, button: 0, buttons: 0, detail: 0 }))
      .toMatchObject({ button: 'none', buttons: 0, clickCount: 0 })
  })

  it('sends a wheel with its delta and no button', () => {
    expect(wheelPayload(point, { deltaX: 0, deltaY: -120 }, plain)).toEqual({
      k: 'm',
      type: 'mouseWheel',
      x: 12,
      y: 34,
      button: 'none',
      buttons: 0,
      clickCount: 0,
      deltaX: 0,
      deltaY: -120,
      modifiers: 0,
    })
  })

  it('sends text on the keyDown only, so a character is not typed twice', () => {
    const printable = keyPayload('keyDown', { ...plain, key: 'a', code: 'KeyA' })
    expect(printable).toMatchObject({ k: 'k', type: 'keyDown', key: 'a', code: 'KeyA', text: 'a', windowsVirtualKeyCode: 65 })
    expect(keyPayload('keyUp', { ...plain, key: 'a', code: 'KeyA' }).text).toBe('')
    // A named key never carries text, or the page would type "Escape".
    expect(keyPayload('keyDown', { ...plain, key: 'Escape', code: 'Escape' }))
      .toMatchObject({ text: '', windowsVirtualKeyCode: 27 })
    expect(keyPayload('keyDown', { ...plain, key: 'Tab', code: 'Tab' }).windowsVirtualKeyCode).toBe(9)
    expect(virtualKeyCode('F5')).toBe(116)
    expect(keyPayload('keyDown', { ...plain, key: 'A', code: 'KeyA', shiftKey: true }))
      .toMatchObject({ text: 'A', modifiers: 8 })
  })
})

describe('deriveLiveSocketUrl', () => {
  it('derives ws and wss from the page it is running in', () => {
    expect(deriveLiveSocketUrl('/api/sidebrowser', { protocol: 'http:', host: '127.0.0.1:19387' }, undefined))
      .toBe('ws://127.0.0.1:19387/api/sidebrowser/live')
    // An https GUI must not try to open a cleartext socket; the browser would
    // refuse it anyway, with an error nobody sees.
    expect(deriveLiveSocketUrl('/api/sidebrowser', { protocol: 'https:', host: 'dsh.example.com' }, undefined))
      .toBe('wss://dsh.example.com/api/sidebrowser/live')
  })

  it('falls back to the document base for a shell that serves no http origin', () => {
    expect(deriveLiveSocketUrl('/api/sidebrowser', undefined, 'ws://127.0.0.1:19387/'))
      .toBe('ws://127.0.0.1:19387/api/sidebrowser/live')
  })

  it('returns undefined rather than a URL no socket could ever open', () => {
    // The Desktop shell's custom scheme: substituting http for ws yields
    // garbage, and guessing would leave the panel on a socket that never opens.
    expect(deriveLiveSocketUrl('/api/sidebrowser', { protocol: 'dsh-app:', host: 'app' }, 'dsh-app://app/'))
      .toBeUndefined()
    expect(deriveLiveSocketUrl('/api/sidebrowser', undefined, undefined)).toBeUndefined()
    expect(deriveLiveSocketUrl('/api/sidebrowser', undefined, '')).toBeUndefined()
    expect(deriveLiveSocketUrl('/api/sidebrowser', undefined, 'not a url')).toBeUndefined()
    // An http base URI is what this client already fetches through, but it is
    // still not a socket URL, and the caller has a working fallback for that.
    expect(deriveLiveSocketUrl('/api/sidebrowser', { protocol: 'dsh-app:', host: 'app' }, 'http://127.0.0.1:19387/'))
      .toBeUndefined()
    expect(deriveLiveSocketUrl('/api/sidebrowser', undefined, 'https://dsh.example.com/app/')).toBeUndefined()
  })

  it('tolerates a trailing slash on the route prefix', () => {
    expect(deriveLiveSocketUrl('/api/sidebrowser/', { protocol: 'http:', host: 'localhost' }, undefined))
      .toBe('ws://localhost/api/sidebrowser/live')
  })
  it('answers from the client without throwing when there is no window', () => {
    // jsdom always has a window, so this is the path a non-browser embed takes
    // and it must be a value, never an exception.
    expect(() => new SideBrowserApi().liveSocketUrl()).not.toThrow()
  })
})

describe('readLiveMeta', () => {
  it('decodes the page identity the Host puts in the headers', () => {
    const headers: Record<string, string> = {
      'x-dsh-frame-id': '42',
      'x-dsh-url': encodeURIComponent('https://example.com/a b?q=中文'),
      'x-dsh-title': encodeURIComponent('A title: 100% done'),
      'x-dsh-viewport': encodeURIComponent('360x720@2'),
    }
    expect(readLiveMeta(name => headers[name] ?? null)).toEqual({
      frameId: 42,
      url: 'https://example.com/a b?q=中文',
      title: 'A title: 100% done',
      viewport: '360x720@2', source: 'screencast',
    })
  })

  it('reads meta off a 204 as well as off a 200', () => {
    // The Host answers 204 with the headers and no body, so a client that only
    // looked at them on a frame would lose the page identity the moment the
    // page stopped changing — which is exactly when it is being read.
    const headers: Record<string, string> = { 'x-dsh-url': encodeURIComponent('https://example.com/') }
    expect(readLiveMeta(name => headers[name] ?? null).url).toBe('https://example.com/')
  })

  it('answers with empty fields rather than throwing on absent or broken values', () => {
    expect(readLiveMeta(() => null)).toEqual({ frameId: 0, url: '', title: '', viewport: '', source: 'screencast' })
    // A page title can hold a lone `%`, which decodeURIComponent throws on; a
    // diagnostic header must not be able to take down the view it describes.
    const broken: Record<string, string> = { 'x-dsh-title': '100% done', 'x-dsh-frame-id': 'not a number' }
    expect(readLiveMeta(name => broken[name] ?? null)).toMatchObject({ title: '100% done', frameId: 0 })
  })
})

describe('liveFramePath', () => {
  it('carries the viewport on the poll, so a resize needs no round trip of its own', () => {
    expect(liveFramePath('/api/sidebrowser', { waitMs: LIVE_POLL_WAIT_MS, width: 360, height: 720, dpr: 2 }))
      .toBe(`/api/sidebrowser/live/frame?wait=${LIVE_POLL_WAIT_MS}&w=360&h=720&dpr=2`)
    // Asked for at the ceiling the Host clamps `wait` to, so the request and
    // the hold it describes are the same number on both sides.
    expect(LIVE_POLL_WAIT_MS).toBe(3_000)
  })

  it('asks only for what changed, and rounds what it sends', () => {
    expect(liveFramePath('/api/sidebrowser', { since: 7 })).toBe('/api/sidebrowser/live/frame?since=7')
    // A first client has nothing, and `since=0` would be a question the Host
    // has to special-case; saying nothing is the same request and no special case.
    expect(liveFramePath('/api/sidebrowser', { since: 0 })).toBe('/api/sidebrowser/live/frame')
    expect(liveFramePath('/api/sidebrowser/', { since: 3.6 })).toBe('/api/sidebrowser/live/frame?since=4')
  })
})

describe('SideBrowserApi.liveFrame', () => {
  afterEach(() => { vi.unstubAllGlobals() })

  /** Answer one fetch with the status, body and headers a live response carries. */
  function stubFetch(status: number, body: BodyInit | null, headers: Record<string, string>): { calls: string[] } {
    const calls: string[] = []
    vi.stubGlobal('fetch', (input: string) => {
      calls.push(input)
      return Promise.resolve(new Response(body, { status, headers }))
    })
    return { calls }
  }

  it('reads a 204 as "nothing changed" rather than as a failure', () => {
    const stub = stubFetch(204, null, { 'x-dsh-frame-id': '9', 'x-dsh-url': encodeURIComponent('https://example.com/') })
    return new SideBrowserApi().liveFrame({ since: 9, waitMs: 1000 }).then(result => {
      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(result.value.kind).toBe('idle')
      // The identity still arrives with it: a held request that reported
      // nothing would lose the URL bar on an idle page.
      expect(result.value.meta).toEqual({ frameId: 9, url: 'https://example.com/', title: '', viewport: '', source: 'screencast' })
      expect(stub.calls[0]).toBe('/api/sidebrowser/live/frame?since=9&wait=1000')
    })
  })

  it('hands a 200 back as the binary frame the socket would have pushed', async () => {
    const packet = frameBytes(360, 720)
    stubFetch(200, packet, { 'x-dsh-frame-id': '10' })
    const result = await new SideBrowserApi().liveFrame({ waitMs: 1000, width: 360, height: 720, dpr: 2 })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.kind).toBe('frame')
    if (result.value.kind !== 'frame') return
    expect(decodeLiveFrame(result.value.data)?.width).toBe(360)
    expect(result.value.meta.frameId).toBe(10)
  })

  it('takes the page geometry off the response headers, where the Host puts it', async () => {
    // The Host reports the real layout viewport in headers because the response
    // body is the JPEG and nothing else. Reading these off the object being
    // assembled here returned nothing on every frame, which left the widen
    // decision and layout-width click mapping dead on this transport.
    const packet = frameBytes(360, 720)
    stubFetch(200, packet, {
      'x-dsh-frame-id': '11',
      'x-dsh-layout-width': '526',
      'x-dsh-layout-height': '816',
      'x-dsh-content-width': '964',
    })
    const result = await new SideBrowserApi().liveFrame({ waitMs: 1000, width: 542, height: 816, dpr: 2 })
    expect(result.ok).toBe(true)
    if (!result.ok || result.value.kind !== 'frame') return
    // The frame is innerWidth including the scrollbar; the layout width is the
    // one a click can be mapped against.
    expect(result.value.layoutWidth).toBe(526)
    expect(result.value.layoutHeight).toBe(816)
    expect(result.value.contentWidth).toBe(964)
    expect(result.value.meta.frameId).toBe(11)
  })

  it('leaves the geometry absent rather than zero when the page fits', async () => {
    // An unreported content width means the page fits, which is a different
    // statement from "the content is zero wide" — a consumer that widened on a
    // zero would narrow the panel to nothing.
    stubFetch(200, frameBytes(360, 720), { 'x-dsh-layout-width': '526', 'x-dsh-layout-height': '816' })
    const result = await new SideBrowserApi().liveFrame()
    expect(result.ok).toBe(true)
    if (!result.ok || result.value.kind !== 'frame') return
    expect(result.value.layoutWidth).toBe(526)
    expect(result.value.contentWidth).toBeUndefined()
  })

  it('ignores geometry headers that are absent or nonsense', async () => {
    stubFetch(200, frameBytes(360, 720), {
      'x-dsh-layout-width': '0',
      'x-dsh-layout-height': 'not a number',
      'x-dsh-content-width': '-40',
    })
    const result = await new SideBrowserApi().liveFrame()
    expect(result.ok).toBe(true)
    if (!result.ok || result.value.kind !== 'frame') return
    expect(result.value.layoutWidth).toBeUndefined()
    expect(result.value.layoutHeight).toBeUndefined()
    expect(result.value.contentWidth).toBeUndefined()
  })

  it('treats an empty 200 as idle, and a missing route as a failure', async () => {
    // A 200 with no body is the Host racing a disconnect, not a broken client.
    stubFetch(200, null, {})
    expect((await new SideBrowserApi().liveFrame()).ok).toBe(true)
    // A Host too old to serve `/live` answers 404, which is how the panel finds
    // out it should fall back rather than retry forever.
    stubFetch(404, 'not found', {})
    const missing = await new SideBrowserApi().liveFrame()
    expect(missing.ok).toBe(false)
    if (missing.ok) return
    expect(missing.error).toContain('did not mount')
  })
})

describe('LivePollLoop', () => {
  /** Mirrors the module's frame-hold backstop; the private constant is not exported. */
  const FRAME_HOLD_MS_FOR_TEST = 2_000

  /**
   * jsdom has no object URLs, so the frame path is given a pair it can be watched through.
   *
   * Both halves are injectable because the flicker is a question about ORDER - whether a URL
   * was revoked while it was still the one on screen - and that cannot be seen from a stub
   * that only returns a string.
   * @param make - produces the next URL.
   * @param revoke - records every revocation.
   */
  function stubFrameUrls(make: () => string, revoke: (url: string) => void): void {
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: make, revokeObjectURL: revoke }))
  }

  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })

  /** One long-poll harness whose request parks until the test releases it. */
  function makeLoop(options: { answerInput?: () => SideBrowserResult<null>, onState?: (state: LivePollState) => void } = {}): {
    loop: LivePollLoop
    requests: LivePollParams[]
    posts: LiveInputEvent[]
    states: LivePollState[]
    release: (value: SideBrowserResult<LiveFrameResponse>) => void
  } {
    const requests: LivePollParams[] = []
    const posts: LiveInputEvent[] = []
    const states: LivePollState[] = []
    let pending: ((value: SideBrowserResult<LiveFrameResponse>) => void) | undefined
    const loop = new LivePollLoop({
      frame: params => {
        requests.push(params)
        return new Promise<SideBrowserResult<LiveFrameResponse>>(resolve => { pending = resolve })
      },
      input: event => {
        posts.push(event)
        return Promise.resolve(options.answerInput?.() ?? { ok: true, value: null })
      },
      onState: state => { states.push(state); options.onState?.(state) },
    })
    return {
      loop,
      requests,
      posts,
      states,
      release: value => {
        const resolve = pending
        pending = undefined
        resolve?.(value)
      },
    }
  }

  /** A `204`-shaped answer. */
  const idle = (frameId = 5): SideBrowserResult<LiveFrameResponse> => ({
    ok: true,
    value: { kind: 'idle', meta: { frameId, url: 'https://example.com/', title: 'Example', viewport: '', source: 'screencast' } },
  })

  /** A `200`-shaped answer carrying one frame. */
  const withFrame = (frameId = 5): SideBrowserResult<LiveFrameResponse> => ({
    ok: true,
    value: { kind: 'frame', meta: { frameId, url: 'https://example.com/', title: 'Example', viewport: '', source: 'screencast' }, data: frameBytes(360, 720) },
  })

  /**
   * Let the loop's promise chain run, then give it whatever timers it is
   * waiting on.
   *
   * The default advance is the inter-request floor, because that is the soonest
   * the loop is ever allowed to ask again — anything earlier proves nothing.
   */
  async function settle(ms = LIVE_POLL_MIN_INTERVAL_MS): Promise<void> {
    for (let index = 0; index < 8; index += 1) await Promise.resolve()
    await vi.advanceTimersByTimeAsync(ms)
  }

  /** jsdom has no object URLs; the frame path needs one to produce a src. */
  let counter = 0
  function stubObjectUrls(
    make: () => string = () => `blob:frame-${(counter += 1)}`,
    revoke: (url: string) => void = () => {},
  ): void {
    vi.stubGlobal('URL', Object.assign(URL, {
      createObjectURL: make,
      revokeObjectURL: revoke,
    }))
  }

  const point = { x: 12, y: 34 }
  const flags = { altKey: false, ctrlKey: false, metaKey: false, shiftKey: false }
  const move = (x: number) => mousePayload('mouseMoved', { x, y: 0 }, { ...flags, button: 0, buttons: 0, detail: 0 })
  const press = () => mousePayload('mousePressed', point, { ...flags, button: 0, buttons: 1, detail: 1 })
  const release = () => mousePayload('mouseReleased', point, { ...flags, button: 0, buttons: 0, detail: 1 })
  const wheel = (deltaY: number) => wheelPayload(point, { deltaX: 0, deltaY }, flags)
  const key = () => keyPayload('keyDown', { ...flags, key: 'a', code: 'KeyA' })

  it('asks again as soon as the floor allows after a 204, which is what makes it a push', async () => {
    const harness = makeLoop()
    harness.loop.start()
    await settle()
    expect(harness.requests).toHaveLength(1)
    harness.release(idle())
    await settle()
    expect(harness.requests).toHaveLength(2)
    harness.loop.stop()
  })

  it('re-asks from zero after a failure, so a restarted Host can never wedge it', async () => {
    // The permanent-failure case. The Host restarts Chrome, its frame numbering
    // restarts with it, and the client is still holding the id from before —
    // now larger than anything the Host will ever produce. A watermark sent as
    // "only frames after this" is then never satisfied, and the panel is blank
    // for ever with nothing to report.
    //
    // The client cannot know whether a Host numbers monotonically, so it does
    // not assume it: a failed request means we may have missed frames, and the
    // next one asks for whatever the Host currently has rather than for
    // something newer than we already hold. Steady state keeps the watermark;
    // only a failure drops it, and it costs exactly one extra frame.
    const requested: number[] = []
    const answers: Array<SideBrowserResult<LiveFrameResponse>> = [
      { ok: true, value: { kind: 'idle', meta: { frameId: 84, url: '', title: '', viewport: '', source: 'screencast' } } },
      { ok: false, error: 'the browser was disposed' },
      // After the restart the Host is counting again from low numbers.
      { ok: true, value: { kind: 'idle', meta: { frameId: 1, url: '', title: '', viewport: '', source: 'screencast' } } },
      { ok: true, value: { kind: 'idle', meta: { frameId: 2, url: '', title: '', viewport: '', source: 'screencast' } } },
    ]
    let index = 0
    const loop = new LivePollLoop({
      frame: params => {
        requested.push(params.since)
        const answer = answers[Math.min(index, answers.length - 1)]
        index += 1
        return Promise.resolve(answer ?? { ok: true, value: { kind: 'idle', meta: { frameId: 0, url: '', title: '', viewport: '', source: 'screencast' } } })
      },
      input: () => Promise.resolve({ ok: true, value: null }),
      onState: () => {},
    })
    loop.start()
    for (let tick = 0; tick < 8; tick += 1) {
      await vi.advanceTimersByTimeAsync(12_000)
    }
    // First request has nothing; the second asks for what the Host had reported.
    expect(requested[0]).toBe(0)
    expect(requested[1]).toBe(84)
    // The failure drops the watermark: if the Host had restarted, `84` would ask
    // for a frame that will never exist.
    expect(requested[2]).toBe(0)
    // And once the Host answers again the watermark resumes, from the lower id.
    expect(requested[3]).toBe(1)
    expect(requested[4]).toBe(2)
    loop.stop()
  })

  it('keeps the watermark while nothing has failed', async () => {
    // The complement of the test above: dropping it unconditionally would throw
    // away the whole point of `since`, which is to ask only for new frames.
    const requested: number[] = []
    const loop = new LivePollLoop({
      frame: params => {
        requested.push(params.since)
        return Promise.resolve({
          ok: true,
          value: { kind: 'idle', meta: { frameId: 10 + requested.length, url: '', title: '', viewport: '', source: 'screencast' } },
        })
      },
      input: () => Promise.resolve({ ok: true, value: null }),
      onState: () => {},
    })
    loop.start()
    for (let tick = 0; tick < 6; tick += 1) {
      await vi.advanceTimersByTimeAsync(LIVE_POLL_MIN_INTERVAL_MS)
    }
    expect(requested.slice(0, 4)).toEqual([0, 11, 12, 13])
    loop.stop()
  })

  it('never asks again sooner than the floor, however fast the Host answers', async () => {
    const harness = makeLoop()
    harness.loop.start()
    // Settled without advancing the clock, so the floor has not yet elapsed
    // since the request went out.
    await vi.advanceTimersByTimeAsync(0)
    expect(harness.requests).toHaveLength(1)
    harness.release(idle())
    // Only microtasks have run: the answer has been handled, and the loop is
    // waiting out the floor rather than asking again inside the same tick. This
    // is the guard against an instant answer becoming a spin, and it must not
    // depend on the Host honouring `wait` — a proxy replaying a cached
    // response would answer just as fast and just as pointlessly.
    await vi.advanceTimersByTimeAsync(0)
    expect(harness.requests).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(LIVE_POLL_MIN_INTERVAL_MS - 1)
    expect(harness.requests).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(harness.requests).toHaveLength(2)
    // And the floor holds across a long run of instant answers, so the rate is
    // bounded rather than merely delayed once.
    for (let tick = 0; tick < 5; tick += 1) {
      harness.release(idle())
      await vi.advanceTimersByTimeAsync(LIVE_POLL_MIN_INTERVAL_MS - 1)
      expect(harness.requests).toHaveLength(tick + 2)
      await vi.advanceTimersByTimeAsync(1)
    }
    expect(harness.requests).toHaveLength(7)
    harness.loop.stop()
  })

  it('does not make the floor wait for a hold that already outlived it', async () => {
    const harness = makeLoop()
    harness.loop.start()
    await vi.advanceTimersByTimeAsync(0)
    // A Host that held the request for longer than the floor has already paid
    // the cost; waiting again would add latency nobody asked for.
    await vi.advanceTimersByTimeAsync(LIVE_POLL_WAIT_MS)
    harness.release(idle())
    await vi.advanceTimersByTimeAsync(0)
    expect(harness.requests).toHaveLength(2)
    harness.loop.stop()
  })

  it('asks again at once after a frame, not one cadence later', async () => {
    stubObjectUrls()
    const harness = makeLoop()
    harness.loop.start()
    await settle()
    harness.release(withFrame())
    await settle()
    expect(harness.requests).toHaveLength(2)
    // And it now asks for frames after the one it holds.
    expect(harness.requests[1]?.since).toBe(5)
    harness.loop.stop()
  })

  it('keeps exactly one request in flight', async () => {
    const harness = makeLoop()
    harness.loop.start()
    await settle()
    expect(harness.requests).toHaveLength(1)
    // Still unanswered: a second request here would mean two Host-side watchers
    // for one panel, and the older one's frame could overwrite the newer one.
    await settle()
    expect(harness.requests).toHaveLength(1)
    harness.release(idle())
    await settle()
    expect(harness.requests).toHaveLength(2)
    await settle()
    expect(harness.requests).toHaveLength(2)
    harness.loop.stop()
  })

  it('aborts a held request when it stops, so it cannot outlive the view', async () => {
    const harness = makeLoop()
    harness.loop.start()
    await settle()
    const held = harness.requests[0]
    expect(held?.signal.aborted).toBe(false)
    harness.loop.stop()
    expect(held?.signal.aborted).toBe(true)
    // And it does not ask again.
    await settle()
    expect(harness.requests).toHaveLength(1)
  })

  it('carries the announced viewport on the next request, not on a request of its own', async () => {
    const harness = makeLoop()
    harness.loop.start()
    await settle()
    // Nothing has been announced yet, so the first request has no viewport.
    expect(harness.requests[0]?.viewport).toBeUndefined()
    harness.loop.setViewport(liveHello(360, 720, 2))
    harness.release(idle())
    await settle()
    expect(harness.requests[1]?.viewport).toEqual({ t: 'hello', w: 360, h: 720, dpr: 2 })
    expect(harness.requests[1]?.waitMs).toBe(LIVE_POLL_WAIT_MS)
    harness.loop.stop()
  })

  it('reports a frame and the page identity, so the panel can use either transport', async () => {
    stubObjectUrls()
    const harness = makeLoop()
    harness.loop.start()
    await settle()
    harness.release(withFrame(11))
    await settle()
    const last = harness.states.at(-1)
    expect(last?.live).toBe(true)
    expect(last?.failed).toBe(false)
    expect(last?.frame?.width).toBe(360)
    expect(last?.frame?.height).toBe(720)
    expect(last?.frame?.seq).toBe(1)
    expect(last?.meta?.url).toBe('https://example.com/')
    harness.loop.stop()
  })

  it('reports live on a 204 too, because an unchanged page is still a working view', async () => {
    const harness = makeLoop()
    harness.loop.start()
    await settle()
    harness.release(idle())
    await settle()
    expect(harness.states.at(-1)?.live).toBe(true)
    harness.loop.stop()
  })

  it('backs off and eventually gives up, rather than hammering a Host that has no route', async () => {
    const harness = makeLoop()
    harness.loop.start()
    await settle()
    expect(harness.requests).toHaveLength(1)
    for (let attempt = 0; attempt < 5; attempt += 1) {
      harness.release({ ok: false, error: 'The host did not mount the side-browser routes' })
      // The next request is a long way off, not immediate.
      await vi.advanceTimersByTimeAsync(1)
      expect(harness.requests).toHaveLength(attempt + 1)
      await vi.advanceTimersByTimeAsync(10_000)
      expect(harness.requests).toHaveLength(attempt + 2)
    }
    // The budget is spent, so this one is the last.
    harness.release({ ok: false, error: 'nope' })
    await vi.advanceTimersByTimeAsync(30_000)
    expect(harness.requests).toHaveLength(6)
    expect(harness.states.at(-1)?.failed).toBe(true)
    harness.loop.stop()
  })

  it('sends what a user is waiting for immediately and coalesces only the rest', async () => {
    const harness = makeLoop()
    // Deliberately not started: this is the throttle in isolation, and a hover
    // must be postable whether or not a request is in flight.
    const newest = move(2)
    harness.loop.input(move(1))
    harness.loop.input(newest)
    harness.loop.input(wheel(10))
    harness.loop.input(wheel(5))
    // Nothing yet: hover and scroll are exactly what gets held back.
    expect(harness.posts).toHaveLength(0)
    harness.loop.input(press())
    harness.loop.input(release())
    harness.loop.input(key())
    expect(harness.posts.map(event => event.type))
      .toEqual(['mousePressed', 'mouseReleased', 'keyDown'])
    await vi.advanceTimersByTimeAsync(LIVE_INPUT_THROTTLE_MS)
    expect(harness.posts.map(event => event.type))
      .toEqual(['mousePressed', 'mouseReleased', 'keyDown', 'mouseMoved', 'mouseWheel'])
    // The latest hover wins: an intermediate one describes a position the user
    // has already left, and the last one is what the gesture ends at.
    expect(harness.posts[3]).toBe(newest)
    // The scroll is summed, because dropping a delta loses scroll distance
    // rather than merely losing a hover.
    expect(harness.posts[4]).toMatchObject({ type: 'mouseWheel', deltaY: 15 })
  })

  it('flushes coalesced input as soon as a frame answers', async () => {
    const harness = makeLoop()
    harness.loop.start()
    await settle()
    harness.loop.input(move(9))
    // Not on the throttle: on the answer, which is the cheapest moment there is
    // to spend a request, since the Host is already talking to this panel.
    harness.release(idle())
    await vi.advanceTimersByTimeAsync(0)
    expect(harness.posts.map(event => event.type)).toEqual(['mouseMoved'])
    harness.loop.stop()
  })

  it('drops everything once stopped, including the coalesced tail', async () => {
    const harness = makeLoop()
    harness.loop.start()
    await settle()
    harness.loop.input(move(1))
    harness.loop.stop()
    await vi.advanceTimersByTimeAsync(LIVE_INPUT_THROTTLE_MS * 4)
    // A click delivered to a view the user has already left is worse than one
    // that never arrived.
    expect(harness.posts).toHaveLength(0)
  })

  it('does not let a refused input take the transport down', async () => {
    const harness = makeLoop({ answerInput: () => ({ ok: false, error: 'The host refused that key' }) })
    harness.loop.start()
    await settle()
    harness.release(idle())
    await settle()
    harness.loop.input(press())
    await settle()
    // The refused event is reported, because hiding it would be worse than
    // showing it, but it costs the view nothing: one awkward keystroke must
    // not turn into a blank panel and a reconnect.
    const last = harness.states.at(-1)
    expect(last?.error).toBe('The host refused that key')
    expect(last?.failed).toBe(false)
    expect(last?.live).toBe(true)
    harness.loop.stop()
  })
  it('never revokes the frame that is still on screen', async () => {
    // THE FLICKER.
    //
    // Measured on the user's own browser while they watched it flicker: every frame the
    // Host served carried real content (40 of 40, zero flat) yet the panel still flashed.
    // That points at the panel, and this ordering is why - the previous frame's object URL
    // was revoked BEFORE the new `src` was reported, so between the revoke and React's
    // commit the visible `<img>` pointed at a dead URL. A repaint in that window drew
    // nothing, and the panel's own background showed through.
    //
    // The assertion is on the observable order of the two events, not on any internal
    // field: a URL may not be revoked while it is the one on screen.
    const revoked: string[] = []
    let made = 0
    stubFrameUrls(
      () => `blob:order-${(made += 1)}`,
      url => { revoked.push(url) },
    )
    // Distinct sources only: the loop re-reports the frame it already holds when other
    // state changes, so the raw list can repeat one picture. What matters here is the
    // sequence of DIFFERENT pictures, which is what the user sees replaced.
    const shown: string[] = []
    // Distinct payloads: the loop deliberately drops a frame whose bytes it has already
    // shown, so two identical packets would never produce the second paint this test is
    // about. A real second frame differs in its bytes.
    const frameWith = (frameId: number, marker: number): SideBrowserResult<LiveFrameResponse> => ({
      ok: true,
      value: {
        kind: 'frame',
        meta: { frameId, url: 'https://example.com/', title: 'Example', viewport: '', source: 'screencast' },
        data: frameBytes(360, 720, [marker, marker + 1, marker + 2]),
      },
    })
    const harness = makeLoop({ onState: state => { const src = state.frame?.src; if (src !== undefined && shown[shown.length - 1] !== src) shown.push(src) } })
    harness.loop.start()
    await settle()

    /**
     * Give the loop whatever it is waiting on until a request is parked again.
     *
     * `release` drops its value when nothing is parked, so a release that is not preceded by
     * a parked request disappears silently. Waiting here keeps a harness mistake from
     * looking like the assertion this test is actually making.
     * @param count - the number of parked requests to wait for.
     */
    const parked = async (count: number): Promise<void> => {
      for (let index = 0; index < 12 && harness.requests.length < count; index += 1) await settle()
      expect(harness.requests.length).toBeGreaterThanOrEqual(count)
    }
    /** Deliver one frame, waiting for a request to park first. */
    const deliver = async (result: SideBrowserResult<LiveFrameResponse>, backlog: number): Promise<void> => {
      await parked(backlog)
      harness.release(result)
      await settle()
    }

    // The first frame: nothing to revoke yet.
    await deliver(frameWith(1, 10), 1)
    expect(shown).toHaveLength(1)
    expect(shown[0]).toBe('blob:order-1')
    expect(revoked).toHaveLength(0)

    // The second frame. Its predecessor must NOT be revoked at this instant: the `<img>`
    // is still showing it and React has not committed the swap.
    await deliver(frameWith(2, 20), 2)
    expect(shown.length).toBeGreaterThanOrEqual(2)
    expect(shown[1]).toBe('blob:order-2')
    // With the fix the outgoing URL is held, so it is absent here. Reverting `accept` to
    // revoke first puts 'blob:order-1' straight into this list while `shown[1]` is already
    // the new one - which is the dead-URL window, and what this check turns red on.
    expect(revoked).not.toContain('blob:order-1')

    // And it is still freed afterwards, so holding it is not a leak.
    await vi.advanceTimersByTimeAsync(FRAME_HOLD_MS_FOR_TEST)
    expect(revoked).toContain('blob:order-1')
    harness.loop.stop()
  })
})

describe('LivePollLoop timing under a restarting Host', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  /**
   * A loop that records how long the user waited before each request.
   *
   * Everything below is a measurement of this loop rather than a reading of it:
   * the question is not what the backoff table says but what the panel actually
   * does when the Host is busy, and that is worth observing rather than
   * assuming. Times are relative to the first request, because "the user waited
   * 1000ms" is the question and a fake clock's epoch is not.
   */
  function timedLoop(): {
    loop: LivePollLoop
    /** Milliseconds from the first request to each later one. */
    waited: number[]
    states: LivePollState[]
    answer: SideBrowserResult<LiveFrameResponse>
  } {
    const waited: number[] = []
    const states: LivePollState[] = []
    const answers: { value: SideBrowserResult<LiveFrameResponse> } = {
      value: { ok: true, value: { kind: 'idle', meta: META } },
    }
    let startedAt: number | undefined
    const loop = new LivePollLoop({
      frame: () => {
        const at = Date.now()
        if (startedAt === undefined) startedAt = at
        waited.push(at - startedAt)
        return Promise.resolve(answers.value)
      },
      input: () => Promise.resolve({ ok: true, value: null }),
      onState: state => { states.push(state) },
    })
    return {
      loop,
      waited,
      states,
      get answer() { return answers.value },
      set answer(value: SideBrowserResult<LiveFrameResponse>) { answers.value = value },
    }
  }

  /** The page identity an idle answer carries. */
  const META = {
    frameId: 1,
    url: 'https://example.com/',
    title: 'Example',
    viewport: '360x720@1', source: 'screencast',
  } as const

  /** No modifier held, for the input measurements below. */
  const FLAGS = { altKey: false, ctrlKey: false, metaKey: false, shiftKey: false }

  it('asks again at the floor after an idle answer, and never backs off for one', async () => {
    // This is the property that makes the Host-side fix sufficient. "The Host is
    // busy and nothing changed" is a 204, and a 204 must cost the user the floor
    // and nothing else. If a backoff were ever introduced on this path, the
    // blank-panel-during-a-restart bug would come straight back — and this is
    // the test that would have caught it.
    const harness = timedLoop()
    harness.loop.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(harness.waited).toEqual([0])
    await vi.advanceTimersByTimeAsync(LIVE_POLL_MIN_INTERVAL_MS)
    expect(harness.waited).toEqual([0, LIVE_POLL_MIN_INTERVAL_MS])
    // Ten idle answers in a row, each one 40ms apart and never further.
    for (let tick = 0; tick < 10; tick += 1) {
      await vi.advanceTimersByTimeAsync(LIVE_POLL_MIN_INTERVAL_MS)
    }
    expect(harness.waited).toHaveLength(12)
    const gaps = harness.waited.slice(1).map((at, index) => at - (harness.waited[index] ?? 0))
    expect(new Set(gaps)).toEqual(new Set([LIVE_POLL_MIN_INTERVAL_MS]))
    harness.loop.stop()
  })

  it('backs off hard when a request fails, and the schedule is measurable', async () => {
    // The measurement behind the "blank panel for ten-odd seconds" report. A
    // failing request is not the floor's business: it goes on the retry ladder.
    const harness = timedLoop()
    harness.answer = { ok: false, error: 'the browser was disposed' }
    harness.loop.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(harness.waited).toEqual([0])

    // One request per attempt, and the ladder is 1s, 2s, 4s, 8s, 10s.
    const ladder = [1_000, 2_000, 4_000, 8_000, 10_000]
    let expected = 0
    for (const delay of ladder) {
      expected += delay
      await vi.advanceTimersByTimeAsync(delay - 1)
      expect(harness.waited).toHaveLength(ladder.indexOf(delay) + 1)
      await vi.advanceTimersByTimeAsync(1)
      expect(harness.waited[ladder.indexOf(delay) + 1]).toBe(expected)
    }
    // The budget is spent: six failures, six requests, and then it stops.
    await vi.advanceTimersByTimeAsync(60_000)
    expect(harness.waited).toHaveLength(6)
    expect(harness.states.at(-1)?.failed).toBe(true)
    harness.loop.stop()
  })

  it('recovers on the first good answer instead of walking the whole ladder', async () => {
    // The case that matters: the Host is back before the next attempt goes out.
    // The user waits 1s and sees the page, not the remaining 24 seconds of the
    // ladder.
    const harness = timedLoop()
    harness.answer = { ok: false, error: 'the browser was disposed' }
    harness.loop.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(harness.waited).toHaveLength(1)
    // The Host is back, answered by the retry that is already scheduled.
    harness.answer = { ok: true, value: { kind: 'idle', meta: META } }
    await vi.advanceTimersByTimeAsync(1_000)
    expect(harness.waited).toHaveLength(2)
    // And a good answer drops straight back to the floor.
    await vi.advanceTimersByTimeAsync(LIVE_POLL_MIN_INTERVAL_MS)
    expect(harness.waited).toHaveLength(3)
    // The ladder resets: the next failure waits 1s again, not the 2s it would
    // otherwise have reached.
    harness.answer = { ok: false, error: 'gone again' }
    await vi.advanceTimersByTimeAsync(LIVE_POLL_MIN_INTERVAL_MS)
    expect(harness.waited).toHaveLength(4)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(harness.waited).toHaveLength(5)
    harness.loop.stop()
  })

  it('re-asks from zero after a failure, so a restarted Host is not wedged', async () => {
    // The other half, and what makes the guard above safe: a Host restart resets
    // its numbering, and it gets here by failing - which drops the watermark
    // rather than trusting a stale one.
    const requests: number[] = []
    const answers: Array<SideBrowserResult<LiveFrameResponse>> = [
      { ok: false, error: 'the browser was disposed' },
      { ok: true, value: { kind: 'idle', meta: { frameId: 1, url: '', title: '', viewport: '', source: 'screencast' } } },
      { ok: true, value: { kind: 'idle', meta: { frameId: 2, url: '', title: '', viewport: '', source: 'screencast' } } },
    ]
    const loop = new LivePollLoop({
      frame: params => {
        requests.push(params.since)
        return Promise.resolve(answers.shift() ?? { ok: true, value: { kind: 'idle', meta: { frameId: 0, url: '', title: '', viewport: '', source: 'screencast' } } })
      },
      input: async () => ({ ok: true, value: null }),
      onState: () => {},
    })
    loop.start()
    for (let tick = 0; tick < 6; tick += 1) {
      await vi.advanceTimersByTimeAsync(11_000)
    }
    expect(requests[0]).toBe(0)
    expect(requests[1]).toBe(0)
    expect(requests[2]).toBe(1)
    loop.stop()
  })

  it('does not let a parked request undo a frame the announcement already delivered', async () => {
    // The concurrency is new and only here. An announcement answers in
    // milliseconds while the parked request is still counting, so the parked one
    // can arrive *second* carrying an older frame. Two things would then go
    // wrong, and both present as a stuck panel: the watermark stepping back, so
    // the next poll re-asks for a frame already on screen, and the older frame
    // being painted again.
    const asked: number[] = []
    const deferreds: Array<(value: SideBrowserResult<LiveFrameResponse>) => void> = []
    const states: LivePollState[] = []
    const loop = new LivePollLoop({
      frame: params => {
        asked.push(params.since)
        return new Promise<SideBrowserResult<LiveFrameResponse>>(resolve => { deferreds.push(resolve) })
      },
      input: async () => ({ ok: true, value: null }),
      onState: state => { states.push(state) },
    })
    const idle = (frameId: number): SideBrowserResult<LiveFrameResponse> => ({
      ok: true, value: { kind: 'idle', meta: { frameId, url: '', title: '', viewport: '', source: 'screencast' } },
    })
    const picture = (frameId: number, width: number): SideBrowserResult<LiveFrameResponse> => ({
      ok: true,
      value: { kind: 'frame', meta: { frameId, url: '', title: '', viewport: '', source: 'screencast' }, data: frameBytes(width, 200) },
    })
    let made = 0
    vi.stubGlobal('URL', Object.assign(URL, {
      createObjectURL: () => `blob:wm-${(made += 1)}`,
      revokeObjectURL: () => {},
    }))

    loop.start()
    await vi.advanceTimersByTimeAsync(0)
    // Request 1, parked. Answer it so the loop moves on to request 2 — past the
    // floor, since that is what separates one request from the next.
    deferreds[0]?.(idle(1))
    await vi.advanceTimersByTimeAsync(LIVE_POLL_MIN_INTERVAL_MS)
    const parked = deferreds.length - 1

    // A scale change: the announcement goes out on its own short request while
    // the last one is still in flight.
    const hello = { t: 'hello', w: 960, h: 800, dpr: 1.5 } as const
    loop.setViewport(hello)
    loop.announceNow(hello)
    await vi.advanceTimersByTimeAsync(0)
    const announced = deferreds.length - 1
    expect(announced).toBeGreaterThan(parked)

    // The announcement answers first, with the newer frame...
    deferreds[announced]?.(picture(500, 1800))
    await vi.advanceTimersByTimeAsync(0)
    // ...and the parked request afterwards, with an older one.
    deferreds[parked]?.(picture(400, 1800))
    await vi.advanceTimersByTimeAsync(LIVE_POLL_MIN_INTERVAL_MS)

    const shown = states.at(-1)?.frame
    expect(shown?.width).toBe(1800)
    // Painted once. A second paint of the same picture is the flash this path
    // would otherwise introduce — and the older frame did not displace the newer.
    expect(shown?.seq).toBe(1)
    loop.stop()
  })
  it('keeps the request floor a floor, and never a target', async () => {
    // The floor exists so that a Host answering instantly cannot spin the panel.
    // That only holds if it is a bound the loop *obeys*, so this asserts the
    // number itself as well as the behaviour: a change that read it as "how
    // often should we poll" would show up here immediately, because the value
    // would stop being roughly one frame.
    expect(LIVE_POLL_MIN_INTERVAL_MS).toBe(16)
    // And the park budget is a different thing entirely — it is what the Host is
    // asked to hold, not how often the client asks.
    expect(LIVE_POLL_WAIT_MS).toBe(3_000)

    const harness = timedLoop()
    harness.loop.start()
    // Twenty idle answers back to back, each one answered on the spot.
    for (let tick = 0; tick < 20; tick += 1) {
      await vi.advanceTimersByTimeAsync(0)
    }
    // Exactly one request, because the answer is already handled and the floor
    // is still counting down.
    expect(harness.waited).toEqual([0])
    await vi.advanceTimersByTimeAsync(LIVE_POLL_MIN_INTERVAL_MS - 1)
    expect(harness.waited).toEqual([0])
    await vi.advanceTimersByTimeAsync(1)
    expect(harness.waited).toEqual([0, LIVE_POLL_MIN_INTERVAL_MS])
    // Roughly sixty requests a second is the worst case this permits, which is
    // the point: bounded, not spinning.
    expect(Math.round(1_000 / LIVE_POLL_MIN_INTERVAL_MS)).toBeLessThanOrEqual(63)
    harness.loop.stop()
  })

  it('coalesces a fast wheel into short buckets without losing any distance', async () => {
    // The measurement behind "scrolling feels like it steps". Two things matter
    // and only one of them is the bucket: how many posts a fast gesture costs,
    // and whether coalescing loses any of the scroll. A trackpad fires far
    // faster than 30ms; if the deltas were dropped rather than summed the page
    // would scroll short, and the gesture would feel like it was fighting the
    // panel — which would not be fixed by raising or lowering the interval.
    const posts: LiveInputEvent[] = []
    const harness = new LivePollLoop({
      frame: () => Promise.resolve({ ok: true, value: { kind: 'idle', meta: META } }),
      input: event => {
        posts.push(event)
        return Promise.resolve({ ok: true, value: null })
      },
      onState: () => {},
    })
    harness.start()
    await vi.advanceTimersByTimeAsync(0)

    const deltas = 120
    const perEvent = 3
    const stepMs = 4
    const spanMs = deltas * stepMs
    for (let tick = 0; tick < deltas; tick += 1) {
      harness.input(wheelPayload({ x: 0, y: 0 }, { deltaX: 0, deltaY: perEvent }, FLAGS))
      await vi.advanceTimersByTimeAsync(stepMs)
    }
    // Long enough for every bucket opened during the gesture to have closed.
    await vi.advanceTimersByTimeAsync(60)

    // Bucketed, not one post per event: half a second of a fast trackpad must
    // not become 120 requests.
    expect(posts.length).toBeGreaterThan(0)
    expect(posts.length).toBeLessThan(deltas / 2)
    // The measured rate is bounded by *either* path alone, and the reason matters:
    // the bucket is drained by the timer **and by every arriving frame**, so
    // coalesced input goes out at whichever comes first. That is why scrolling
    // does not step with the bucket edges — the edges are not the only thing
    // that flushes them, and a streaming Host drains them far faster than the
    // timer alone ever would.
    expect(posts.length).toBeLessThanOrEqual(
      Math.ceil(spanMs / LIVE_INPUT_THROTTLE_MS) + Math.ceil(spanMs / LIVE_POLL_MIN_INTERVAL_MS) + 1,
    )
    // And nothing is lost: the page scrolls exactly as far as the gesture asked.
    const total = posts.reduce((sum, post) => sum + (post.k === 'm' && post.type === 'mouseWheel' ? post.deltaY : 0), 0)
    expect(total).toBe(deltas * perEvent)
    harness.stop()
  })

  it('never delays a press, a release or a keystroke behind an open wheel bucket', async () => {
    // The bucket exists for the two high-rate events and nothing else: a press, a
    // release and a key are what a user waits on, and a wheel burst in flight
    // must not push them a frame later.
    const posts: LiveInputEvent[] = []
    const harness = new LivePollLoop({
      frame: () => Promise.resolve({ ok: true, value: { kind: 'idle', meta: META } }),
      input: event => {
        posts.push(event)
        return Promise.resolve({ ok: true, value: null })
      },
      onState: () => {},
    })
    // Deliberately not started: the throttle in isolation, with a bucket open.
    harness.input(wheelPayload({ x: 0, y: 0 }, { deltaX: 0, deltaY: 100 }, FLAGS))
    await vi.advanceTimersByTimeAsync(5)
    expect(posts).toHaveLength(0)
    harness.input(mousePayload('mousePressed', { x: 1, y: 1 }, { ...FLAGS, button: 0, buttons: 1, detail: 1 }))
    expect(posts.map(event => event.type)).toEqual(['mousePressed'])
    harness.input(mousePayload('mouseReleased', { x: 1, y: 1 }, { ...FLAGS, button: 0, buttons: 0, detail: 1 }))
    expect(posts.map(event => event.type)).toEqual(['mousePressed', 'mouseReleased'])
    harness.input(keyPayload('keyDown', { ...FLAGS, key: 'a', code: 'KeyA' }))
    expect(posts.map(event => event.type)).toEqual(['mousePressed', 'mouseReleased', 'keyDown'])
    // The wheel still went out afterwards, unchanged.
    await vi.advanceTimersByTimeAsync(LIVE_INPUT_THROTTLE_MS)
    expect(posts.at(-1)).toMatchObject({ type: 'mouseWheel', deltaY: 100 })
    harness.stop()
  })
})

/** A fake socket a test can push binary frames and text messages through. */
class HarnessWebSocket {
  /** Every instance the hook built, so a test can reach the live one. */
  static instances: HarnessWebSocket[] = []
  readyState = 0
  binaryType = ''
  onopen: (() => void) | null = null
  onmessage: ((event: { data: unknown }) => void) | null = null
  onerror: (() => void) | null = null
  onclose: (() => void) | null = null
  constructor() { HarnessWebSocket.instances.push(this) }
  send = (): void => {}
  close = (): void => {}
  open(): void {
    this.readyState = 1
    this.onopen?.()
  }
  binary(packet: Uint8Array): void {
    this.onmessage?.({ data: packet.buffer.slice(0) })
  }
  text(raw: string): void {
    this.onmessage?.({ data: raw })
  }
}

/** The socket the hook most recently built. */
function liveSocket(): HarnessWebSocket {
  const socket = HarnessWebSocket.instances.at(-1)
  if (socket === undefined) throw new Error('the hook built no socket')
  return socket
}

/** Stub the WebSocket global and hand back a reset instance list. */
function stubHarnessSocket(): HarnessWebSocket[] {
  HarnessWebSocket.instances = []
  vi.stubGlobal('WebSocket', HarnessWebSocket)
  return HarnessWebSocket.instances
}

/** One binary frame of the given device-pixel size, carrying empty JPEG bytes. */
function framePackets(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(LIVE_HEADER_BYTES)
  bytes[0] = LIVE_FRAME_MAGIC
  new DataView(bytes.buffer).setUint32(1, width)
  new DataView(bytes.buffer).setUint32(5, height)
  return bytes
}

describe('useLiveSocket', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })

  /** A WebSocket stand-in that records what the client put on the wire. */
  function stubSocket(): { sent: string[]; open: () => void; drop: () => void; count: () => number } {
    const sent: string[] = []
    let opener: (() => void) | undefined
    let closer: (() => void) | undefined
    let made = 0
    class FakeSocket {
      // Connecting until opened, exactly as a real one is: a client that
      // believes it can write before the handshake would never learn that it
      // could not.
      readyState = 0
      binaryType = ''
      onopen: (() => void) | null = null
      onmessage: ((event: { data: unknown }) => void) | null = null
      onerror: (() => void) | null = null
      onclose: (() => void) | null = null
      send = (data: string): void => { sent.push(data) }
      close = (): void => {}
      constructor() {
        made += 1
        opener = () => {
          this.readyState = 1
          this.onopen?.()
        }
        closer = () => {
          this.readyState = 3
          this.onclose?.()
        }
      }
    }
    vi.stubGlobal('WebSocket', FakeSocket)
    return { sent, open: () => { opener?.() }, drop: () => { closer?.() }, count: () => made }
  }

  /**
   * Mount a component that only calls the hook, and hand back the view it saw
   * together with the disposer.
   *
   * The hook's contract is that both transports answer with the same object, so
   * the only way to show that is to ask the hook twice — once with a socket
   * endpoint and once without — and use both the same way. The view stays
   * mounted on purpose: unmounting tears the transport down, and `send` is
   * supposed to refuse afterwards.
   */
  async function mountHook(url: string | undefined): Promise<{ view: LiveSocketView; unmount: () => void; read: () => LiveSocketView }> {
    let seen: LiveSocketView | undefined
    const api = new SideBrowserApi()
    function Probe(props: { endpoint: string | undefined }): null {
      seen = useLiveSocket(api, props.endpoint, true)
      return null
    }
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    // `act` rather than a chain of `setTimeout(0)` waits: it is the only way to
    // flush effects deterministically under fake timers, and the handover tests
    // need to advance 25 seconds of retry backoff without spending them.
    await act(async () => { root.render(createElement(Probe, { endpoint: url })) })
    const read = (): LiveSocketView => {
      if (seen === undefined) throw new Error('the hook never ran')
      return seen
    }
    return {
      get view() { return read() },
      read,
      unmount: () => {
        // The drain matters: a handover can leave a loop's first request queued
        // as a microtask, and letting it fire after the tree is gone is exactly
        // the update React warns about.
        act(() => { root.unmount() })
        act(() => {})
        container.remove()
      },
    }
  }

  it('reports which transport it is actually on', async () => {
    stubSocket()
    const mounted = await mountHook('ws://127.0.0.1:19387/api/sidebrowser/live')
    expect(mounted.view.transport).toBe('ws')
    mounted.unmount()
    // The Desktop shell's origin: no URL can be derived, so the panel must
    // have landed on the poll rather than on nothing.
    vi.stubGlobal('fetch', () => new Promise(() => {}))
    const polled = await mountHook(undefined)
    expect(polled.view.transport).toBe('poll')
    polled.unmount()
  })

  it('offers the same send on both, and takes a hello on both', async () => {
    const socket = stubSocket()
    const hello = liveHello(360, 720, 2)
    const viaSocket = await mountHook('ws://127.0.0.1:19387/api/sidebrowser/live')
    // A socket has nowhere to put anything before it is open, so it refuses —
    // the surface re-sends when `connected` flips, which is what that means.
    expect(viaSocket.view.send(hello)).toBe(false)
    expect(viaSocket.view.send({ t: 'ping' })).toBe(false)
    await act(async () => { socket.open() })
    expect(viaSocket.view.send(hello)).toBe(true)
    expect(viaSocket.view.send({ t: 'ping' })).toBe(true)
    expect(JSON.parse(socket.sent[0] ?? '{}')).toEqual({ t: 'hello', w: 360, h: 720, dpr: 2 })
    viaSocket.unmount()

    vi.stubGlobal('fetch', () => new Promise(() => {}))
    const viaPoll = await mountHook(undefined)
    // The poll always has somewhere to put a hello: it rides the next request,
    // which is why a resize costs no round trip of its own.
    expect(viaPoll.view.send(hello)).toBe(true)
    expect(viaPoll.view.send({ t: 'ping' })).toBe(true)
    expect(viaPoll.view.send({ t: 'in', e: pressEvent() })).toBe(true)
    viaPoll.unmount()
  })

  it('refuses every message once no transport is running', async () => {    vi.stubGlobal('fetch', () => new Promise(() => {}))
    const api = new SideBrowserApi()
    let seen: LiveSocketView | undefined
    function Probe(): null {
      seen = useLiveSocket(api, undefined, false)
      return null
    }
    const container = document.createElement('div')
    const root = createRoot(container)
    await act(async () => { root.render(createElement(Probe)) })
    // A closed sidebar must hold nothing and queue nothing: a click delivered
    // later would land somewhere the user is no longer looking.
    expect(seen?.send({ t: 'ping' })).toBe(false)
    act(() => { root.unmount() })
  })

  it('hands over to the long poll once the socket has spent its retries', async () => {
    vi.useFakeTimers()
    // A URL that looks right and never connects: a proxy dropping upgrades, or
    // one answering the handshake itself. Falling back to a screenshot here
    // would be giving up on an interactive view that is one request away.
    const socket = stubSocket()
    const polls: string[] = []
    vi.stubGlobal('fetch', (input: string) => {
      polls.push(input)
      return new Promise(() => {})
    })
    const mounted = await mountHook('ws://127.0.0.1:19387/api/sidebrowser/live')
    expect(mounted.view.transport).toBe('ws')

    // Each failure but the last buys one more socket; the last one gives up,
    // so six drops leave six sockets and no seventh.
    for (let attempt = 0; attempt < 6; attempt += 1) {
      // The drop and the backoff that follows belong in one act: onclose
      // reaches the hook's state synchronously, and an unwrapped setState is
      // exactly the thing this warning is about.
      await act(async () => {
        socket.drop()
        await vi.advanceTimersByTimeAsync(11_000)
      })
      expect(socket.count()).toBe(Math.min(attempt + 2, 6))
    }
    expect(socket.count()).toBe(6)

    // Handover: the panel moves to the transport that needs no upgrade at all,
    // and says so, so the change is visible rather than something to infer.
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(mounted.read().transport).toBe('poll')
    expect(polls.length).toBeGreaterThan(0)
    expect(polls[0]).toContain('/live/frame')
    // The socket's socket is gone with it: a transport that gave up must not
    // leave a half-open connection behind for the Host to keep a viewer for.
    expect(socket.sent).toHaveLength(0)
    mounted.unmount()
  })

  it('never hands a working view back to a transport it already left', async () => {
    vi.useFakeTimers()
    const socket = stubSocket()
    const polls: string[] = []
    vi.stubGlobal('fetch', (input: string) => {
      polls.push(input)
      return new Promise(() => {})
    })
    const mounted = await mountHook('ws://127.0.0.1:19387/api/sidebrowser/live')
    for (let attempt = 0; attempt < 6; attempt += 1) {
      // The drop and the backoff that follows belong in one act: onclose
      // reaches the hook's state synchronously, and an unwrapped setState is
      // exactly the thing this warning is about.
      await act(async () => {
        socket.drop()
        await vi.advanceTimersByTimeAsync(11_000)
      })
    }
    expect(mounted.read().transport).toBe('poll')
    const socketsBefore = socket.count()
    // The poll is the more compatible transport, so there is no case for going
    // back — and a socket that could not be opened once will not open now.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000)
    })
    expect(mounted.read().transport).toBe('poll')
    expect(socket.count()).toBe(socketsBefore)
    mounted.unmount()
  })

  it('goes back to the socket once the Host answers again, instead of staying on the slow poll', async () => {
    // The reported "host 连不上". The handover to the poll is right; what was
    // wrong is that it was permanent. The panel outlives a Host restart by hours,
    // and the reason the socket failed is usually that restart — so latching the
    // first failure meant one restart left the panel on the slow transport, with
    // no way back, for the rest of the session.
    //
    // The poll answering with a live view is the evidence that lets it try the
    // socket again. That gate is what keeps a Host with no upgrade route at all
    // from being hammered: it is cleared by a live view, never by a clock.
    vi.useFakeTimers()
    const socket = stubSocket()
    const polls: string[] = []
    vi.stubGlobal('fetch', (input: string) => {
      polls.push(input)
      return Promise.resolve(new Response(
        JSON.stringify({ ok: true, value: { kind: 'idle', meta: { frameId: 3, url: '', title: '', viewport: '', source: 'screencast' } } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ))
    })
    const mounted = await mountHook('ws://127.0.0.1:19387/api/sidebrowser/live')
    expect(mounted.read().transport).toBe('ws')
    const socketsBefore = socket.count()

    // Spend the retries. The handover happens inside this, and the poll that
    // follows answers — so the panel is already on its way back by the time the
    // loop ends, which is the whole point: recovery costs no user action and no
    // waiting for a clock.
    for (let attempt = 0; attempt < 6; attempt += 1) {
      await act(async () => {
        socket.drop()
        await vi.advanceTimersByTimeAsync(11_000)
      })
    }
    expect(polls.length).toBeGreaterThan(0)
    expect(polls[0]).toContain('/live/frame')
    // Back on the fast transport, and with a fresh socket to show for it.
    expect(mounted.read().transport).toBe('ws')
    expect(socket.count()).toBeGreaterThan(socketsBefore)

    // The retry is bounded, because a Host whose upgrade route is genuinely
    // blocked looks exactly the same from here. Sooner or later the panel has to
    // stop tearing down a working poll to fail at the socket again, and settle.
    let settled = false
    for (let round = 0; round < 6 && !settled; round += 1) {
      for (let attempt = 0; attempt < 6; attempt += 1) {
        await act(async () => {
          socket.drop()
          await vi.advanceTimersByTimeAsync(11_000)
        })
      }
      settled = mounted.read().transport === 'poll'
    }
    expect(settled).toBe(true)
    // And once settled it stays settled: no further sockets, however long the
    // panel is left open.
    const finalCount = socket.count()
    await act(async () => { await vi.advanceTimersByTimeAsync(300_000) })
    expect(socket.count()).toBe(finalCount)
    expect(mounted.read().transport).toBe('poll')
    mounted.unmount()
  })

  it('shows a frame within the timeout when the Host never sends geometry', async () => {
    vi.useFakeTimers()
    let counter = 0
    vi.stubGlobal('URL', Object.assign(URL, {
      createObjectURL: () => `blob:timeout-${(counter += 1)}`,
      revokeObjectURL: () => {},
    }))
    stubHarnessSocket()
    const seen: LiveSocketView[] = []
    function Probe(): null {
      seen.push(useLiveSocket(undefined, 'ws://127.0.0.1:1/live', true))
      return null
    }
    const container = document.createElement('div')
    const root = createRoot(container)
    await act(async () => { root.render(createElement(Probe)) })
    const frames = liveSocket()
    frames.open()
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })

    // A frame, and nothing else — what an older Host, or one that never measured
    // the page, produces.
    frames.binary(framePackets(300, 200))
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    // Nothing yet: the wait is a wait, not a guess.
    expect(seen.at(-1)?.frame).toBeUndefined()
    await act(async () => { await vi.advanceTimersByTimeAsync(LIVE_GEOMETRY_TIMEOUT_MS + 20) })
    // And now it is on screen, on whatever geometry could be inferred. Holding it
    // for ever would be a blank panel, which a user reads as a broken plugin.
    expect(seen.at(-1)?.frame?.width).toBe(300)
    expect(seen.at(-1)?.state).toBe('live')

    // Later frames must not each pay the wait: a repeated wait is not caution,
    // it is latency, and it would be a permanent one.
    frames.binary(framePackets(300, 200))
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(seen.at(-1)?.frame?.width).toBe(300)
    act(() => { root.unmount() })
    container.remove()
  })

  it('stops waiting the moment the Host answers, even when it answered with nothing', async () => {
    vi.useFakeTimers()
    let counter = 0
    vi.stubGlobal('URL', Object.assign(URL, {
      createObjectURL: () => `blob:zero-${(counter += 1)}`,
      revokeObjectURL: () => {},
    }))
    stubHarnessSocket()
    const seen: LiveSocketView[] = []
    function Probe(): null {
      seen.push(useLiveSocket(undefined, 'ws://127.0.0.1:1/live', true))
      return null
    }
    const container = document.createElement('div')
    const root = createRoot(container)
    await act(async () => { root.render(createElement(Probe)) })
    const frames = liveSocket()
    frames.open()
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })

    // A `viewport` message carrying zero is an answer: the Host looked and found
    // nothing to report. That is a different state from silence, and waiting on it
    // would mean waiting out the timeout for a message that already arrived.
    frames.text(JSON.stringify({ t: 'viewport', layoutWidth: 0, layoutHeight: 0 }))
    frames.binary(framePackets(813, 1224))
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    // Shown at once, with nothing inferred beyond the frame itself.
    expect(seen.at(-1)?.frame?.width).toBe(813)
    expect(seen.at(-1)?.frame?.layoutWidth).toBeUndefined()
    act(() => { root.unmount() })
    container.remove()
  })
  it('lets a viewport that arrives late correct the mapping without a refresh', async () => {
    vi.useFakeTimers()
    let counter = 0
    vi.stubGlobal('URL', Object.assign(URL, {
      createObjectURL: () => `blob:late-${(counter += 1)}`,
      revokeObjectURL: () => {},
    }))
    stubHarnessSocket()
    const seen: LiveSocketView[] = []
    function Probe(): null {
      seen.push(useLiveSocket(undefined, 'ws://127.0.0.1:1/live', true))
      return null
    }
    const container = document.createElement('div')
    const root = createRoot(container)
    await act(async () => { root.render(createElement(Probe)) })
    const frames = liveSocket()
    frames.open()
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    frames.binary(framePackets(813, 1224))
    await act(async () => { await vi.advanceTimersByTimeAsync(LIVE_GEOMETRY_TIMEOUT_MS + 20) })
    // Shown with nothing but the frame, so the layout viewport is still unknown.
    expect(seen.at(-1)?.frame?.layoutWidth).toBeUndefined()
    const seqBefore = seen.at(-1)?.frame?.seq

    // The Host measures late. It must take effect at once rather than waiting for
    // the next redraw, which may be never — that is what left every click 15px
    // out in the first place.
    frames.text(JSON.stringify({ t: 'viewport', layoutWidth: 527, layoutHeight: 800 }))
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(seen.at(-1)?.frame?.layoutWidth).toBe(527)
    // A correction, not a new frame: the picture is not remounted and nothing is
    // counted twice.
    expect(seen.at(-1)?.frame?.seq).toBe(seqBefore)
    act(() => { root.unmount() })
    container.remove()
  })
})

/** One pointer event, for the transport-agreement test. */
function pressEvent(): LiveInputEvent {
  return {
    k: 'm',
    type: 'mousePressed',
    x: 1,
    y: 2,
    button: 'left',
    buttons: 1,
    clickCount: 1,
    deltaX: 0,
    deltaY: 0,
    modifiers: 0,
  }
}
