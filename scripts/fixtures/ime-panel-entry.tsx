/**
 * The shipped panel, mounted for real, as the end-to-end IME script's subject.
 *
 * A fixture rather than a string built at run time on purpose: it has to import
 * the real `panel.tsx` through the real module graph, so a verifier that bundles
 * it is measuring the code that ships rather than a copy of it.
 *
 * @module scripts/fixtures/ime-panel-entry
 */
import { createElement } from 'react'
import * as ReactDOMClient from 'react-dom/client'
import { SideBrowserPanel } from '../../src/client/panel.tsx'
import { SideBrowserApi } from '../../src/client/api.ts'

/** The react-dom/client interop, which the ESM shim needs to be read both ways. */
const client = ReactDOMClient as unknown as {
  createRoot?: unknown
  default?: { createRoot?: unknown }
}
const createRoot = (
  typeof client.createRoot === 'function' ? client.createRoot : client.default?.createRoot
) as (node: HTMLElement) => { render: (node: unknown) => void }

// The Desktop shell's defining property: it serves the GUI from `dsh-app://` and
// can derive no socket URL, so `liveSocketUrl` returns undefined and the panel
// falls back to the polling transport. Forcing it here is what puts this script
// in the user's deployment rather than in a socket-capable one.
const api = new SideBrowserApi()
;(api as unknown as { liveSocketUrl: () => undefined }).liveSocketUrl = () => undefined

const seat = document.getElementById('seat') as HTMLElement
const root = createRoot(seat)
root.render(createElement(SideBrowserPanel, {
  api,
  pollIntervalSeconds: 1,
  extraShortcuts: [],
  visible: true,
  signal: new AbortController().signal,
  bindCommands: () => () => {},
} as never))

// The script on the outside needs to know the mount happened; a silent failure
// here would read as "the panel refused the click" instead of "nothing mounted".
;(window as unknown as { __mounted: boolean }).__mounted = true
