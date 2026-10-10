// @vitest-environment jsdom
/**
 * The panel's self-report: the one window onto what the client actually holds.
 *
 * It was lost once already, silently, and the way it was lost is the reason
 * these tests exist: the report only fired when a field changed, the Host keeps
 * the last report in memory, and a panel that *recovered* across a Host restart
 * changed almost nothing — so the window went to `null` while the live view was
 * visibly working. A healthy panel with no evidence of being healthy.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { SideBrowserPanel } from '../src/client/panel.tsx'
import type { SideBrowserApi } from '../src/client/api.ts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const CONTROLLER_REPORT_MS = 12_000

/** A report the fake client records, and a knob to make it refuse. */
interface ReportProbe {
  reports: Array<Record<string, unknown>>
  refuse: boolean
}

/** A route client that records every report the panel makes. */
function makeApi(probe: ReportProbe): SideBrowserApi {
  return {
    state: async () => ({ ok: true, value: { attached: true, url: 'https://example.com/', title: 'Example', loading: false } }),
    frame: async () => ({ ok: true, value: { changed: false, frameId: 1, capturedAt: '' } }),
    text: async () => ({ ok: true, value: { title: '', url: '', text: '', truncated: false } }),
    tabs: async () => ({ ok: true, value: { tabs: [] } }),
    navigate: async () => ({ ok: true, value: null }),
    reload: async () => ({ ok: true, value: null }),
    back: async () => ({ ok: true, value: null }),
    forward: async () => ({ ok: true, value: null }),
    openTab: async () => ({ ok: true, value: {} }),
    closeTab: async () => ({ ok: true, value: null }),
    selectTab: async () => ({ ok: true, value: null }),
    screenshot: async () => ({ ok: true, value: { id: 1, data: '', title: '', url: '', capturedAt: '' } }),
    liveSocketUrl: () => undefined,
    liveFrame: async () => ({ ok: false, error: 'no frames in this fake' }),
    liveInput: async () => ({ ok: true, value: null }),
    liveComposition: async () => ({ ok: true, value: null }),
    reportClient: async (report: Record<string, unknown>) => {
      if (probe.refuse) return false
      probe.reports.push(report)
      return true
    },
  } as unknown as SideBrowserApi
}

/** Mount the panel for real, so its effects run. */
async function mountPanel(api: SideBrowserApi): Promise<{ container: HTMLElement; dispose: () => void }> {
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

describe('the panel self-report', () => {
  beforeEach(() => { vi.useFakeTimers({ shouldAdvanceTime: true }) })
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

  it('reports on mount, without waiting for anything to change', async () => {
    const probe: ReportProbe = { reports: [], refuse: false }
    const panel = await mountPanel(makeApi(probe))
    // The old effect needed a field to change before it fired at all, which is
    // how a report went missing while everything looked fine.
    expect(probe.reports).toHaveLength(1)
    panel.dispose()
  })

  it('keeps reporting on a timer even when nothing about the panel changes', async () => {
    const probe: ReportProbe = { reports: [], refuse: false }
    const panel = await mountPanel(makeApi(probe))
    // A Host restart wipes the Host's copy of the last report. If the client only
    // reports on change and nothing changes — which is exactly what a panel that
    // recovered looks like — the window stays null forever.
    await act(async () => { await vi.advanceTimersByTimeAsync(CONTROLLER_REPORT_MS * 3) })
    expect(probe.reports).toHaveLength(4)
    panel.dispose()
  })

  it('carries every field the Host needs to explain what it is looking at', async () => {
    const probe: ReportProbe = { reports: [], refuse: false }
    const panel = await mountPanel(makeApi(probe))
    const report = probe.reports[0] ?? {}
    for (const field of [
      'build', 'phase', 'error',
      'liveTransport', 'liveState', 'liveFrameCount',
      'liveFrameWidth', 'liveFrameHeight',
      'viewportBoxWidth', 'viewportBoxHeight',
      'dpr',
      'frameIntervalMeanMs', 'frameIntervalP95Ms',
    ]) {
      expect(report).toHaveProperty(field)
    }
    // The pixel ratio is a real number, not a placeholder.
    expect(typeof report.dpr).toBe('number')
    panel.dispose()
  })

  it('shows the report on the diagnostics line, so its own failure is visible', async () => {
    const probe: ReportProbe = { reports: [], refuse: true }
    const panel = await mountPanel(makeApi(probe))
    await act(async () => { await vi.advanceTimersByTimeAsync(50) })
    // `reportClient` used to swallow its outcome, which is why "the panel never
    // reported" and "the panel reported and was refused" were the same silence.
    await act(async () => {
      panel.container.querySelector('[data-dsh-diagnostics-toggle]')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    expect(panel.container.innerHTML).toContain('REPORT')
    panel.dispose()
  })

  it('stops showing the warning once a report lands again', async () => {
    const probe: ReportProbe = { reports: [], refuse: true }
    const panel = await mountPanel(makeApi(probe))
    await act(async () => { await vi.advanceTimersByTimeAsync(50) })
    await act(async () => {
      panel.container.querySelector('[data-dsh-diagnostics-toggle]')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    expect(panel.container.innerHTML).toContain('REPORT')
    probe.refuse = false
    await act(async () => { await vi.advanceTimersByTimeAsync(CONTROLLER_REPORT_MS + 50) })
    // And it clears on its own once one lands, so the warning cannot outlive the
    // fault and train the reader to ignore it.
    expect(panel.container.innerHTML).not.toContain('REPORT')
    panel.dispose()
  })

  it('stops reporting when the panel goes away', async () => {
    const probe: ReportProbe = { reports: [], refuse: false }
    const panel = await mountPanel(makeApi(probe))
    const before = probe.reports.length
    panel.dispose()
    await act(async () => { await vi.advanceTimersByTimeAsync(CONTROLLER_REPORT_MS * 3) })
    // A closed sidebar must cost nothing, and a report every twelve seconds for
    // a panel nobody is looking at is exactly the cost that was designed out.
    expect(probe.reports).toHaveLength(before)
  })
})
