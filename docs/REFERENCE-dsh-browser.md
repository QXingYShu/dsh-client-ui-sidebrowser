# Reference study: `wqty123/dsh-browser` (`dsh-builtin-browser`) — what is reusable for `dsh-sidebrowser`

> **Subject**: <https://github.com/wqty123/dsh-browser> (owner `wqty123`)
> **Studied revision**: tag **`0.4.3`** (npm name `dsh-builtin-browser`, MIT, `engines.node >= 22.19`)
> **Method**: actual source read, not the README. All line numbers below refer to the `0.4.3` sources.
> **Date of study**: 2026 session, DSH Web GUI.

---

## 0. How this was fetched (and which fetches FAILED)

**Direct GitHub access is impossible from this machine.** `github.com`, `api.github.com`, `raw.githubusercontent.com`, `gist.github.com` and the whole `*.githubusercontent.com` family are pinned to `127.0.0.1` in the Windows hosts file (a hosts-file accelerator). Every direct attempt failed:

| Attempt | Result |
|---|---|
| `web_fetch https://api.github.com/repos/wqty123/dsh-browser` | **FAILED** — `URL hostname "api.github.com" resolves to a non-public IP address` |
| `web_fetch https://api.github.com/repos/wqty123/dsh-browser/git/trees/HEAD?recursive=1` | **FAILED** — same |
| `web_fetch https://github.com/wqty123/dsh-browser` | **FAILED** — `URL hostname "github.com" resolves to a non-public IP address` |
| `read_page https://github.com/wqty123/dsh-browser` (modsearch bridge) | **FAILED** — `Every engine for the web source failed` / `Blocked private network target: github.com -> 127.0.0.1` |

**What worked: the jsDelivr GitHub mirror, which serves the repository without touching `github.com`.**

- File listing: `https://data.jsdelivr.com/v1/packages/gh/wqty123/dsh-browser@0.4.3?structure=flat` → **118 files**.
- Raw files: `https://cdn.jsdelivr.net/gh/wqty123/dsh-browser@0.4.3/<path>`, fetched with PowerShell `Invoke-WebRequest`.

Two traps worth recording for anyone repeating this:

1. **`web_fetch` truncates at 100 000 characters.** `src/browser-electron/provider.ts` is 167 448 bytes, so the `web_fetch` copy was silently cut at line 2063 of 4 000+. Every large file was therefore downloaded with PowerShell instead, which has no such cap. Byte lengths were cross-checked against the jsDelivr listing.
2. **The default branch listing was STALE.** `…@master?structure=flat` returned 41 files; `…@0.4.3?structure=flat` returned 118. Files that matter here (`system-browser.ts`, `virtual-cursor.ts`, `history-store.ts`, `element-fields.ts`, `settings-store.ts`, `client.js`, `bridge-connection.ts`) exist only in the tag listing. Always pin the tag.

**The repository is real and substantial.** It is not empty, not a 404, not a fork/mirror, and not README-only: ~475 KB of hand-written TypeScript across `src/`, 33 test files, a GitHub Actions workflow, and a vendored Electron carrier. Nothing in this report is inferred from documentation alone; every claim is anchored to source.

---

## 1. What is it? Architecture, entry point, CDP domains

**Finding.** It is a **DSH (DeepSeek Harness) plugin** — package name `dsh-builtin-browser`, a Cordis plugin that mounts a browser capability into a DSH profile through `cordis.patch.yml` — and *not* a standalone automation tool; its "live view" is a **real native browser window or the desktop shell's sidebar**, driven over CDP, rather than a picture of a page.

**Evidence — DSH plugin identity** (`package.json`):

```json
{
  "name": "dsh-builtin-browser",
  "version": "0.4.3",
  "main": "lib/index.js",
  "dsh": {
    "bundle": { "patch": "./cordis.patch.yml" },
    "client": {
      "platform": "web",
      "inject": [
        "@deepseek-ai/dsh-client-locale",
        "@deepseek-ai/dsh-client-ui-slots",
        "@deepseek-ai/dsh-client-ui-settings"
      ]
    },
    "compatibility": { "dsh": ">=0.1.1-rc.1 <0.3.0", "profiles": ["web", "desktop"] }
  }
}
```

**Evidence — entry point is four loader rows, not one file** (`cordis.patch.yml`):

```yaml
- insert:
    - id: dsh-builtin-browser
      name: dsh-builtin-browser
    - id: browser
      name: dsh-builtin-browser/browser
    - id: browser-electron
      name: dsh-builtin-browser/browser-electron
      config:
        viewHost: !!js ctx.get('electronViewHost')
    - id: tool-browser
      name: dsh-builtin-browser/tool-browser
      config: {}
```

The root row is **deliberately inert**; the comment explains why it must exist anyway:

> ```ts
> * Inert application for the root row: the browser seam, the Electron provider and
> * the tools are mounted by the subpath rows, so this one only exists to give the
> * package a loader row named after the package itself. Without it the host's
> * client scan finds no row to resolve `dsh.client` from, and the settings panel
> * never reaches the browser (the plugin works, its client half is invisible).
> ```
> — `src/index.ts:20-27`

**Architecture: a three-layer seam/provider/tools split** (`docs/architecture.md`):

```
agent (browser_* tools)  →  ctx.browser (seam)  →  browser-electron (provider)
  →  ElectronBrowserViewHost (supplied by the shell)  →  WebContentsView + webContents.debugger (CDP)
```

The provider never imports Electron — it operates through an `ElectronBrowserViewHost` interface, which has **three interchangeable implementations**:

1. **`DesktopBridgeViewHost`** — drives the page the desktop shell already shows in its own sidebar, over a loopback bridge. The stated reason is directly relevant to us: *"the agent and the human end up on ONE page instead of two"* (`src/browser-electron/desktop-bridge-host.ts:14-18`).
2. **`RemoteElectronViewHost`** — spawns the plugin's own Electron child process and drives it over line-delimited JSON-RPC on loopback TCP.
3. **`SystemBrowserProvider`** — launches the user's **installed Chrome or Edge** with `--remote-debugging-port=0` and its own profile.

**CDP domains actually used** (exhaustive; extracted by grepping every quoted `'Domain.method'` string in `src/`):

| Domain | Methods |
|---|---|
| `Page` | `navigate`, `reload`, `stopLoading`, `getNavigationHistory`, `navigateToHistoryEntry`, `captureScreenshot`, `getLayoutMetrics`, `bringToFront` |
| `Input` | `dispatchMouseEvent`, `dispatchKeyEvent`, `insertText` |
| `Runtime` | `evaluate`, `terminateExecution` |
| `Target` | `createTarget`, `attachToTarget`, `closeTarget` |
| `Network` | `getCookies` |
| `Storage` | `setCookies` |
| `Browser` | `getVersion` |

Notably **absent: `Emulation`, `Page.startScreencast`, `DOM`, `Accessibility`, `Network.enable`** (see §2, §3).

**Does my plugin already do this?** Partly, and the comparison runs the other way on the headline axis. My plugin *is* already a DSH plugin registering `browser_*` tools, but it has a **single carrier** (a spawned Chrome over CDP) where this one has three, and its tool layer is 5 tools against their 34. The seam/provider/tools split is the piece worth copying structurally — my `driver.ts` is 159 KB and conflates "how to talk to Chrome" with "what the agent may do".

**Concrete change.** Introduce a narrow `BrowserViewHost`-style port between `driver.ts` and the rest of my host code — an interface with `createView / destroyView / sendCommand / presentView / appendEvent` — so the CDP client, the screencast bridge and the agent tools depend on that port rather than on the concrete driver. Do **not** copy the three carriers; the screencast mirror requires a dedicated spawned Chrome, and adopting the shell's sidebar would hand my plugin a page it cannot screencast.

---

## 2. Screencast / live view — **this repository has none, and never had**

**Finding.** The repository **does not stream frames at all**: it contains **zero** references to `Page.startScreencast`, `Page.screencastFrame`, `screencastFrameAck` or any screencast re-arm, because its "live view" is the real browser surface the human already sees — and its only frame-producing path is a **one-shot screenshot**.

**Evidence — repository-wide grep over every downloaded source, doc and test file:**

```
--- Emulation : 0 hits
--- screencast : 0 hits
--- Screencast : 0 hits
--- startScreencast : 0 hits
--- setDeviceMetricsOverride : 0 hits
--- setScrollbarsHidden : 0 hits
--- dispatchMouseWheelEvent : 0 hits
--- imeSetComposition : 0 hits
```

**Evidence — the only frame path is a single screenshot**, bounded by a CDP clip or by the native image, never by a screencast cap (`src/browser-electron/provider.ts:2764-2779`):

```ts
  /** Capture the current page, optionally full-page, PNG or JPEG, scalable. */
  async screenshot(
    session: BrowserSessionId,
    request?: BrowserScreenshotRequest,
    signal?: AbortSignal,
  ): Promise<{ readonly dataUrl: string; readonly path?: string; readonly width?: number; readonly height?: number }> {
    const s = this.session(session)
    const { handle } = this.activeTab(s)
    signal?.throwIfAborted()
    const format = request?.format ?? 'png'
    // Native capturePage path (self-hosted): CDP Page.captureScreenshot can
    // hang indefinitely on a view once another (hidden) WebContentsView exists
    // in the window; capturePage is fast for visible views and resolves
    // immediately (empty) for hidden ones.
```

**Finding — how it bounds the frame size.** Two mechanisms, neither of them a screencast cap:

**(a) Native path — `capturePage` in the child, then an in-process resize** (`src/browser-electron/host-main.ts:835`):

```ts
if (w > 0 && h > 0 && (w !== size.width || h !== size.height)) image = image.resize({ width: w, height: h })
```

**(b) CDP path — `Page.getLayoutMetrics` + a full-document `clip.scale`**, with the reported size computed *before* the branch so an unscaled capture still reports `width`/`height` (`src/browser-electron/provider.ts:2834-2856`):

```ts
    let rendered: { width: number; height: number } | undefined
    if (request?.maxWidth !== undefined || request?.maxHeight !== undefined) {
      const metrics = await withTimeout(
        handle.sendCommand('Page.getLayoutMetrics', {}),
        timeoutMs, signal, `browser: screenshot timed out after \${timeoutMs}ms`,
      )
      const size = layoutSize(metrics)
      if (size !== undefined) {
        const height = request.fullPage === true ? size.height : size.viewportHeight
        const byWidth = request.maxWidth !== undefined && size.width > 0 ? request.maxWidth / size.width : 1
        const byHeight = request.maxHeight !== undefined && height > 0 ? request.maxHeight / height : 1
        const scale = Math.min(1, byWidth, byHeight)
        rendered = { width: Math.round(size.width * scale), height: Math.round(height * scale) }
        if (scale < 1) {
          params.clip = { x: 0, y: 0, width: size.width, height, scale }
          // The clip defines the captured area; captureBeyondViewport must not also apply.
          delete params.captureBeyondViewport
        }
      }
    }
```

**Finding — the re-arm question is therefore inapplicable here.** Because there is no running screencast, there is no `"Screencast is already active"` constraint to work around and nothing to re-arm: the repository neither stops-then-starts nor restarts a stream, and its `maxWidth`/`maxHeight` are **per-call screenshot parameters**, not frozen stream properties. The string `already active` does not appear anywhere in the tree.

**Does my plugin already do this?** **Yes — and my implementation is strictly ahead of this repository on this axis.** My `src/browser/screencast-bridge.ts` runs a real `Page.startScreencast` stream, knows the re-arm constraint and handles it explicitly:

> ```ts
> * A running screencast cannot be re-armed: `Page.startScreencast` answers
> * `Screencast is already active`, and the frame size stays capped by whatever
> * the stream was created with. Measured on this Chrome, emulating a 900x1447
> * CSS viewport under a stream armed with a 1120x1800 cap produced 1119x1800
> * frames where the correct size is 1350x2171 …
> ```
> — `src/browser/screencast-bridge.ts:241-251`

…and it re-arms by **stop-then-start**, coalesced by a debounce, serialized against itself, and **grow-only** (`screencast-bridge.ts:776-834`):

```ts
  private async rearmIfUndersized(tabId: string): Promise<void> {
    …
    if (armed === undefined || wanted === undefined) return
    const slack = Math.max(2, Math.round(this.frameScale))
    if (wanted.width <= armed.width + slack && wanted.height <= armed.height + slack) return
    if (this.rearmTimer !== undefined) return
    this.rearmTimer = setTimeout(() => {
      this.rearmTimer = undefined
      void this.rearm(tabId)
    }, REARM_DEBOUNCE_MS)
    this.rearmTimer.unref?.()
  }
```

```ts
  private rearm(tabId: string): Promise<void> {
    if (this.rearming !== undefined) return this.rearming
    const run = (async (): Promise<void> => {
      …
      await this.driver.stopScreencast(tabId)
```

**Concrete change: none for re-arming — this repository has nothing to teach my plugin here.** The only transferable idea in this area is their **screenshot downscale arithmetic**, which is cleaner than a naive one: they compute `rendered` **before** deciding whether to scale, so a caller who asked for `maxWidth` receives the true delivered size even when `scale === 1`, and they `delete params.captureBeyondViewport` when a clip is applied because the two are mutually exclusive in CDP. My plugin should adopt exactly that: always return the delivered pixel size (never the requested one), and never send `clip` and `captureBeyondViewport` together.

---

## 3. Scrollbars — `Emulation.setScrollbarsHidden` is **never called**

**Finding.** The repository never calls `Emulation.setScrollbarsHidden`, and in fact **never touches the `Emulation` domain at all**, so the ordering question (before vs. after `setDeviceMetricsOverride`) has no answer here.

**Evidence.** Repository-wide grep: `--- setScrollbarsHidden : 0 hits` and `--- Emulation : 0 hits`. There is no `Emulation.` string of any kind in `src/`, `lib/`, `docs/`, `client.js` or `tests/`.

The reason is structural rather than an oversight: their page is a **native `WebContentsView` sized by the window**, so scrollbars are genuine window widgets the human can actually drag — hiding them would be wrong for a real browser. The CDP fallback for full-page capture even *requires* the real layout: it reads `Page.getLayoutMetrics` and clips (`provider.ts:2836-2853`).

**Does my plugin already do this?** **Yes, and correctly ordered** — this is one of the few places where my code has a hard-won rule that this repository simply does not need. From `src/browser/driver.ts:2565-2601`:

```ts
      // Two user-visible defects go away with the gutter, and both are the same
      // 15 pixels.
      …
      await this.sendEmulation(client, tab.sessionId, 'Emulation.setScrollbarsHidden', { hidden: true })
      await this.sendEmulation(client, tab.sessionId, 'Emulation.setDeviceMetricsOverride', {
        width: clamped.width,
        height: clamped.height,
        deviceScaleFactor: clamped.deviceScaleFactor,
        // Mobile is deliberately false: the sidebar mirrors a desktop window, and
        // a mobile override would rewrite the page's viewport meta and reflow
        // every modern site into its phone layout.
        mobile: false,
      })
```

with the ordering rationale recorded above it (`driver.ts:2566-2568`): *"this must be sent BEFORE the metrics override — measured: applying it after an override already in force has no effect at all (the gutter stayed at 15px)"*, and the mirror-image teardown at `driver.ts:2559-2560` (`setScrollbarsHidden {hidden:false}` then `clearDeviceMetricsOverride`).

**Concrete change: none.** My plugin is correct here and this repository offers no alternative ordering to compare against. (Confirmed: nothing to steal, so this should not displace anything in the ranked list.)

---

## 4. Input forwarding — mouse drags, wheel, keyboard, IME

**Finding.** The repository is **not an input forwarder**. It synthesises discrete agent actions one at a time; there is no pointer state to preserve across a drag, and the whole "forward the user's mouse back into the page" problem does not exist because the human's input reaches the real Chromium widget directly.

**Evidence — the mouse parameter type has no `buttons` and no `mouseWheel`** (`src/browser-electron/provider.ts:380-391`):

```ts
/**
 * CDP method/params for `Input.dispatchMouseEvent`: a pointer move, or one half
 * of a click's press+release pair. `button`/`clickCount` belong to the press and
 * release halves; a move carries only the position.
 */
export interface CdpMouseParams {
  readonly type: 'mouseMoved' | 'mousePressed' | 'mouseReleased'
  readonly x: number
  readonly y: number
  readonly button?: 'left'
  readonly clickCount?: number
}
```

`button` is hard-coded to `'left'` at every call site, `clickCount` is hard-coded to `1`, and **there is no drag**: the only three `Input.dispatchMouseEvent` calls in the repository are the move, the press and the release of one click (`provider.ts:1663`, `1688`, `1696`). A `buttons` bitmask never appears in any `Input.*` payload.

**Finding — wheel does not exist as an input event.** `Input.dispatchMouseWheelEvent` has **0 hits**; and `Input.dispatchMouseEvent` with `type:'mouseWheel'` is never used. Scrolling is a page-level script call, so `deltaMode` and line→pixel conversion never arise (`provider.ts:1772-1775`):

```ts
      if (${request.toTop === true}) { window.scrollTo(0, 0); return { ok: true } }
      if (${request.toBottom === true}) { window.scrollTo(0, document.body.scrollHeight); return { ok: true } }
      window.scrollBy({ top: ${request.deltaY ?? 0}, left: ${request.deltaX ?? 0} })
      return { ok: true }
```

**Finding — keyboard: `Input.insertText` for text, `Input.dispatchKeyEvent` for named keys, `text` only for Space.** Text (`provider.ts:1733-1749`):

```ts
    const text = 'text' in request ? request.text : ''
    const timeoutMs = 30_000
    // Input.insertText goes through the Input domain: same display-surface
    // requirement as click/key. …
    const handle = await this.present(s, signal)
    …
        handle.sendCommand('Input.insertText', { text } satisfies CdpInsertTextParams),
```

Keys, from a 13-entry table carrying Windows virtual key codes (`provider.ts:532-552`):

```ts
/** Named-key table for `key()`: CDP key/code names + Windows virtual key codes. */
const KEY_SPECS: Readonly<Record<string, { readonly key: string; readonly code: string; readonly vk: number; readonly text?: string }>> = {
  Enter: { key: 'Enter', code: 'Enter', vk: 13 },
  Tab: { key: 'Tab', code: 'Tab', vk: 9 },
  …
  // Space is the one printable key: CDP needs `text` on the keyDown for the
  // character to land in a focused input; without it the key only scrolls.
  Space: { key: ' ', code: 'Space', vk: 32, text: ' ' },
}
```

dispatched with both virtual-key-code fields populated (`provider.ts:1871`):

```ts
    const params = { key: spec.key, code: spec.code, windowsVirtualKeyCode: spec.vk, nativeVirtualKeyCode: spec.vk, ...spec.text !== undefined ? { text: spec.text } : {} }
```

**Finding — IME: nothing.** `Input.imeSetComposition` has **0 hits**; there is no composition path, no `isComposing` handling, and no Chinese-input strategy anywhere in the repository. Their answer to CJK text is simply `Input.insertText`, which delivers the committed string and bypasses composition entirely.

**Three genuinely transferable details, though:**

**(a) A `mouseMoved` must precede a `mousePressed`** — a real Chromium behaviour they hit and documented (`provider.ts:1655-1663`):

```ts
    // Chromium routes a synthesized `mousePressed` to the widget's *current*
    // hover target rather than hit-testing the coordinates, and a real pointer
    // click is always preceded by movement. A view that has never received a
    // mouse event has no hover target yet, so the press of the FIRST click on a
    // fresh tab went nowhere while CDP still answered success; the second click
    // landed because the first had quietly established the target. Move the
    // pointer first so a click is self-contained.
    try {
      await send({ type: 'mouseMoved', x, y } satisfies CdpMouseParams, 'move')
```

**(b) Every half of a click has a compensating release, so a failure never strands a held button** (`provider.ts:1672-1702`):

```ts
    const release = (): void => {
      // Back to the handle the PRESS may have landed on, deliberately not to the currently
      // active tab: this only runs after a failed press/release, and re-targeting a
      // compensating half of a click to a view the human just switched to would press a
      // button there. Best-effort either way.
      void handle
        .sendCommand('Input.dispatchMouseEvent', {
          type: 'mouseReleased', x, y, button: 'left', clickCount: 1,
        } satisfies CdpMouseParams)
        .catch(() => {})
    }
    try {
      await send({ type: 'mousePressed', x, y, button: 'left', clickCount: 1 }, 'press')
    } catch (error) {
      // The press may still land late; release best-effort so the button is
      // never left in a stuck pressed state.
      release()
      throw new BrowserError(`browser: click failed: ${String(error)}`, 'BROWSER_CLICK_FAILED', { cause: error })
    }
```

The same discipline is applied to keys — a failed `keyDown` still fires a best-effort `keyUp` (`provider.ts:1881-1896`): *"The press may still land late; release best-effort so the key is never left in a stuck pressed state."*

**(c) Keyboard input requires web focus, and CDP does not grant it** (`provider.ts:1028-1050`):

```ts
   * A renderer only delivers key events to the view that holds web focus. A
   * view that was created but never clicked holds none — and `Input` events
   * injected over CDP do not grant it — so the FIRST `browser_key` of a fresh
   * session vanished inside the renderer while the command still answered
   * success.
```
```ts
  private async focusView(handle: ElectronViewHandle): Promise<void> {
    if (handle.focus === undefined) return
    try {
      await withTimeout(handle.focus(), 5_000, undefined, 'browser: focusing the view timed out')
    } catch {
      // Best-effort: a view that refuses focus must not fail the caller's key
      // press; the dispatch below reports a real channel failure itself.
    }
  }
```

**Does my plugin already do this?** On drags and wheel, **yes, comprehensively — mine is far ahead**: `driver.ts:350` declares `/** Bitmask of buttons currently held (1 left, 2 right, 4 middle). */ buttons?: number`, `driver.ts:342` includes `'mouseWheel'` as a dispatch type with `deltaX`/`deltaY` (`driver.ts:353-356`), and `live-surface.tsx:642` keeps the bitmask alive across moves:

```ts
        buttons: isClick ? mouse.buttons : (mouse.buttons & 0b111),
```

with a line→pixel constant and an owed-pixel cap for wheel accumulation (`live-surface.tsx:74-85`: `export const WHEEL_LINE_PX = 16`, `export const WHEEL_MAX_OWED_PX = 2_400`). On IME, **mine is the only one of the two that implements composition** (`driver.ts:2430-2516`, using `Input.imeSetComposition` for the `update` phase, then an empty `imeSetComposition` followed by `Input.insertText` for the `commit` phase, and nothing after an empty composition for `cancel`) — so **there is nothing smarter than what I have for Chinese input in this repository**; it has no IME at all.

**Concrete changes.** Three small ones, all cheap and all fixing real defects:
1. **Guarantee a `mouseMoved` immediately before every `mousePressed`** in my synthetic-click path, even when the pointer is already at `(x, y)`. My drag path already moves the pointer, so this only affects a click issued with a cold/stale hover target (a fresh tab, or a click arriving as the first event after a navigation). The fix is to emit the move unconditionally rather than skipping it as redundant.
2. **Add a compensating `mouseReleased`/`keyUp` on the failure path** of press/keyDown, aimed at the *original* target (not at "whatever is active now"), so a partially-delivered input never leaves a button or a modifier stuck down in the page.
3. **Re-check that my synthetic key dispatch is preceded by a web-focus grant.** My plugin drives a real Chrome over CDP rather than an embedded view, so `Input.dispatchKeyEvent` reaches the page without an Electron `webContents.focus()`; but the underlying renderer rule is the same, and if my `browser_act` `key` action can target a tab that has never been engaged, it should assert `document.hasFocus()` first (or `Page.bringToFront`) and report a loud error rather than a silent success. My driver already has `Page.bringToFront` adjacent code paths to extend.

---

## 5. Focus and multi-session — how it avoids stealing the GUI's keyboard focus

**Finding.** It does not have my problem, and this is the most important structural difference in the whole study: because the page is a **native view, not a mirror**, the human's keystrokes go to the real Chromium widget and there is **no keyboard sink in the GUI to steal focus from**. The plugin never mirrors or replays user input at all.

**Evidence (`src/browser-electron/desktop-bridge-host.ts:74-79`):**

```ts
  /**
   * Registered by the provider, and deliberately never invoked on this carrier.
   *
   * The sidebar is the shell's own interface: a human clicking inside that page is an
   * event the shell owns, and the bridge exposes no operation that reports it. The
   * handler is stored anyway so the interface contract holds (a caller may register
   * one and must not be surprised) and so a future bridge operation can deliver it
   * without changing the provider. Consequently no user-action event is emitted while
   * the desktop sidebar is the carrier — by design, not by omission.
   */
```

**Finding — the focus machinery it *does* have is host-side view focus-steering**, needed because a window can hold several views and Windows gives the keyboard only to the focused one (`src/browser-electron/host-main.ts:471-490`):

```ts
/**
 * Route keyboard focus on Windows. Mouse clicks reach any view regardless of
 * focus, but keyboard events go only to the FOCUSED webContents (and a window
 * regaining focus does not refocus any view, electron#28163). …
 *
 * Windows-only by design (issue #7): macOS/Linux already route keyboard input
 * to the clicked view natively; calling webContents.focus() from inside the
 * mousedown input-event there interferes with native click-to-focus and can
 * leave login/page inputs unable to receive typed characters.
 */
function wireFocusRouting(win: HostWindow, view: WebContentsView, focusKey: string): void {
  if (process.platform !== 'win32') return
  view.webContents.on('input-event', (_event, input) => {
    if (input.type !== 'mouseDown') return
    win.lastFocusedViewId = focusKey
    try { view.webContents.focus() } catch { /* destroyed */ }
  })
}
```

and on a window regaining focus, they restore the view the human last used rather than forcing focus (`host-main.ts:436-450`).

**Finding — multi-session is scoped per *conversation*, keyed by the DSH agent id**, in the tool layer, not the provider layer (`src/tool-browser/index.ts`):

```ts
/**
 * The task key for a tool call: the calling DSH session id, or the shared
 * default key when the call carries no agent context (CLI probes, tests).
 * @param exec - the tool-execution context; only its optional agent id is read.
 */
function taskKey(exec: { agent?: { id?: string } } | undefined): string {
  return exec?.agent?.id ?? 'default'
}
```
— `src/tool-browser/index.ts:169-176`

with a per-task session cache, de-duplicated concurrent first opens, and **lifetime bound to the agent's scoped context** (`index.ts:65-69`, `190-235`):

```ts
interface ToolBrowserState {
  /** Per-task browser sessions, keyed by the calling DSH session id. */
  readonly sessionsByTask: Map<string, BrowserSessionId>
  /** In-flight first-open per task key, so concurrent first calls share one session. */
  readonly pendingOpens: Map<string, Promise<BrowserSessionId>>
```
```ts
        if (agent?.ctx !== undefined) {
          agent.ctx.effect(() => () => {
            const current = state.sessionsByTask.get(key)
            if (current === undefined) return
            state.sessionsByTask.delete(key)
            void browser.close(current).catch(() => {})
          })
        }
```

Action restrictions are **also per-task**, and deliberately so (`index.ts:70-82`): *"a single shared value let one task lock the browser tools of every other task, which is not what any caller asks for."*

**Does my plugin already do this?** On the GUI-focus question, **yes, and mine solves a harder version of it.** My panel keeps a real focus sink and only takes focus deliberately (`src/client/panel/live-surface.tsx:936` — `if (document.activeElement === sink) return`), the surface uses non-passive listeners with explicit `preventDefault` (`live-surface.tsx:1318`, `1370`, `1433`), and the panel records `docHasFocus: document.hasFocus()` into diagnostics (`panel.tsx:837`) — plus `panel.tsx:1154` notes that *"preventDefault on an Enter keydown is the whole difference"*, i.e. my plugin already reasons about this exact hazard. On **per-conversation scoping, mine is weaker**: I read the agent session id only to *label* activity (`src/host/agent-tools.ts:129-133`, `sessionOf(exec)` → `noteBrowserActivity`), and I have **no per-session browser session, no per-session tab set, and no per-session action allow-list** — my tools are `browser_open/browser_read/browser_act/browser_tabs/browser_screenshot`, all operating on one shared tab set, and I have no `browser_restrict` equivalent.

**Concrete change.** Two, in priority order:
1. **Bind my tab lifecycle to the calling conversation** the way `ensureSession` does: key a `tabsBySession: Map<string, string[]>` by `sessionOf(exec)`, register the disposition through the agent-scoped `ctx.effect(...)` so a conversation that ends releases *its own* tabs, and make `browser_tabs close`/select resolve only within the caller's set. Without this, two simultaneous conversations fight over one tab strip — the exact failure their comment says they fixed.
2. **Add a per-session, never-blocked-for-read-only action allow-list.** Copy the shape precisely: a `READ_ONLY_TOOLS` set that an allow-list can *never* block (`index.ts:104-118`) plus `browser_restrict` membership in that exempt set, because *"a task that restricted everything could neither recover nor be released."* Their keyed-by-task restriction (rather than one global value) is the part my plugin should mirror.

---

## 6. Viewport and aspect ratio

**Finding.** The repository **does no aspect-ratio maintenance and no viewport widening**, because there is no sidebar box to match: the page's layout viewport *is* the native view's size, and the view follows the window.

**Evidence — the view is sized to the window and re-laid-out on resize** (`src/browser-electron/host-main.ts:433-435`, `464-466`):

```ts
    // Keep every view (and the toolbar) filling the window as the human
    // resizes it; otherwise pages stay at their original size and break.
    w.on('resize', () => layoutWindow(win))
```
```ts
    try { win.toolbarView?.setBounds({ x: 0, y: 0, width, height: TOOLBAR_HEIGHT }) } catch { /* destroyed */ }
    try { v.webContentsView.setBounds({ x: 0, y: TOOLBAR_HEIGHT, width, height: Math.max(0, height - TOOLBAR_HEIGHT) }) } catch { /* destroyed */ }
```

Their changelog records this as a fixed defect rather than a design: *"问题:视图只在创建时设置一次 bounds,窗口调整大小后页面尺寸错位。修复:监听窗口 `resize` 事件,同步更新全部视图 bounds。"* (`CHANGELOG.md:545-546`).

**Finding — aspect ratio appears only as screenshot *scaling*, not as layout.** The only proportion arithmetic in the repository is the screenshot path in §2 (`scale = Math.min(1, maxWidth/width, maxHeight/height)`), which preserves the page's own ratio while capping a captured image — a different problem from keeping a mirrored page's ratio equal to a sidebar box.

**Finding — collapse/reopen is handled by *presentation*, not by geometry.** `showView` is a no-op on the sidebar carrier because the shell owns visibility (`desktop-bridge-host.ts:225-229`):

```ts
  /**
   * Nothing to show: the sidebar is already on screen, and showing it again is
   * the shell's business (it owns the tab strip and the visibility toggle).
   */
  showView(): void {}
```

and the "stop bothering the user" policy is a settings flag, `ui.autoExpandOnce` (`settings-store.ts:34-35`, default `true` at `settings-store.ts:75`), consumed at `provider.ts:3226-3233`:

```ts
   * for no auto-expand. Making them exclusive meant that with auto-expand off this
   …
    const autoExpand = this.settingsSource === undefined || this.settingsSource().ui.autoExpandOnce
    if (autoExpand) return
```

with `collapse()` and `releasePage()` as separate operations — *"Fold the sidebar away without ending the page"* vs. closing only the tabs this plugin opened, filtered by guest id so a second session's page is untouched (`desktop-bridge-host.ts:241-300`).

**Does my plugin already do this?** **Yes, and mine goes further on every axis they do not cover.** I actively own the measured content width and widen the emulated viewport when the page overflows: `driver.ts:2589-2591` records that with scrollbars hidden *"a 1400px document in a 564px viewport reported 836px of overflow, against a 24px report threshold"*, and my `screencast-bridge.ts` carries per-frame page geometry (`viewportFacts`, refreshed at most once a second and immediately on a viewport change, `screencast-bridge.ts:275-286`). Collapse/reopen is handled by my re-arm path, where *"a collapsed column, an idle release, a tab switch"* arms fresh caps (`screencast-bridge.ts:249-250`) — so a reopen gets correctly-sized frames, which is precisely the case this repository sidesteps by not streaming.

**Concrete change — one small one.** Their **`ui.autoExpandOnce` semantics** are worth adopting verbatim as a *policy*, not as code: auto-expand the sidebar on the agent's first operation of a conversation, and after the **user manually collapses it**, stay collapsed for the remainder of that conversation. My plugin already has reveal-scoping tests (`tests/reveal-scoping.test.ts`, `tests/auto-reveal.test.tsx`), so this is likely a refinement of existing behaviour rather than new machinery — but it is the sharpest statement of the policy I found in either codebase, and it is exactly the behaviour their `client.js:46-47` describes: *"Agent 首次操作时自动展开;你手动收起后,本轮不再打扰。"*

---

## 7. Anything else worth stealing

**Finding — the synthetic in-page cursor overlay is the single most valuable artifact in this repository for my plugin** (`src/browser-electron/virtual-cursor.ts`). It is drawn *inside the page*, so it costs nothing on the wire and survives independently of any frame pipeline:

```ts
/**
 * Synthetic pointer feedback for a human watching the tab: an overlay drawn
 * INSIDE the page, never the real system pointer. Its presence is the "the agent
 * has taken over this tab" signal, so it also covers DOM-level operations that
 * move no pointer at all.
 *
 * Implementation notes that matter:
 * - The overlay is `position: fixed` and positioned from viewport coordinates,
 *   which is exactly what the element locator already computes and what
 *   `Input.dispatchMouseEvent` consumes.
 * - All styling is inline and the ripple uses the Web Animations API: a
 *   `<style>` element would be subject to the page's `style-src` CSP, an
 *   injected script is not. Injected page feedback must never be silently
 *   dropped by a strict CSP.
 * - Every call is best-effort: feedback is never allowed to fail an operation.
 */
```
— `virtual-cursor.ts:1-15`

The payload is idempotent, `pointer-events:none`, `aria-hidden`, z-index-max, and animates with WAAPI (`virtual-cursor.ts:79-104`):

```ts
    root.style.cssText = 'position:fixed;left:0;top:0;width:0;height:0;z-index:2147483647;pointer-events:none;transition:transform 190ms cubic-bezier(.22,.85,.24,1);will-change:transform'
    …
    const ripple = '<span data-dsh-role="ripple" style="position:absolute;left:0;top:0;width:34px;height:34px;margin:-17px 0 0 -17px;border-radius:50%;border:2px solid rgba(64,160,255,.9);opacity:0"></span>'
    const bubble = '<span data-dsh-role="bubble" style="position:absolute;left:18px;top:16px;max-width:280px;padding:3px 8px;border-radius:5px;background:rgba(17,17,17,.92);color:#fff;font:12px/1.45 …;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;opacity:0;box-shadow:0 1px 3px rgba(0,0,0,.4)"></span>'
```

Two refinements that show real iteration: **repeat paints to the same pixel are suppressed** via a `WeakMap` keyed by the view, *"because the transition restarts from the same place, which reads as a stutter rather than as movement"* (`virtual-cursor.ts:29-35`), with an explicit `force` override so *"a click ripple must always fire"*; and the cache is **dropped when the document is replaced**, or *"the pointer would simply never return after a navigation"* (`forgetCursor`, `virtual-cursor.ts:135-146`). The bubble is a *narration* — it names the operation and fades out after 2.2 s so a stale label never lingers.

**Finding — explicit capability negotiation instead of a silent downgrade** (`provider.ts:258-265`):

```ts
  /**
   * Whether this view's CDP can encode JPEG and honour a quality setting.
   *
   * Electron 43's CDP hangs on `Page.captureScreenshot` with `format: 'jpeg'`, so a view
   * backed by Electron must leave this unset and the provider keeps to PNG. A view backed
   * by an installed Chrome or Edge is the real browser, where JPEG works, and sets it so
   * the requested format is not silently downgraded.
   */
  readonly supportsCdpJpeg?: boolean
```
```ts
    const supportsJpeg = (handle as { supportsCdpJpeg?: boolean }).supportsCdpJpeg === true
```

and the mime is derived from what was *actually* requested, never hard-coded (`provider.ts:2868-2872`): *"hardcoding the PNG mime announced a JPEG body as a PNG — the data URL then carried a mislabelled image, and a caller that decodes by mime wrote the wrong file."*

**Finding — a `present` barrier that refuses instead of dispatching input into the void** (`provider.ts:951-1004`):

```ts
   * Make sure the active tab's view can actually receive synthesized input.
   * Chromium drops `Input.*` events for a view with no display surface, so this
   * runs before click/type/key and fails loudly (BROWSER_VIEW_NOT_PRESENTED)
   * rather than reporting a success the page never saw.
```
```ts
    const live = this.activeTab(s).handle
    if (live !== handle) {
      throw new BrowserError(
        'browser: the active tab changed while the page view was being presented, so synthesized input would go to an unshown view — retry, and the new page will be presented instead',
        'BROWSER_VIEW_CHANGED',
      )
    }
```

paired with `assertSameView` for the locate-then-dispatch race (`provider.ts:1006-1026`).

**Finding — a stale-port guard that only trusts the port file its own launch wrote** (`system-browser.ts:632-650`):

```ts
    /**
     * The port this launch wrote, or undefined while it has not written one yet.
     *
     * A file left by the PREVIOUS browser is not evidence about this one. Its contents
     * name a port that may now belong to something else entirely — another Chromium, a
     * node --inspect — and connecting there publishes a client this host does not own and
     * dispose() can never kill. Only a file written after the spawn counts.
     */
    const freshPort = (): number | undefined => {
      try {
        if (!existsSync(portFile)) return undefined
        if (statSync(portFile).mtimeMs < spawnedAt) return undefined
```

**Finding — RPC hardening for a spawned browser host** (`remote-host.ts:18-26`) — single accepted connection plus a random per-spawn token delivered *"via its stdin (first line, never in argv)"*, because *"argv is visible in the process list"*. This pattern is reusable the moment my plugin spawns anything other than Chrome itself.

**Finding — an explicit non-goal stated as a design rule**: the settings panel says the sidebar carrier shares the page's partition, and calls that *"a deliberate sandbox-boundary change; this switch is how you refuse it"* (`client.js`, `credentials.hint`). Their gate design is also worth copying: a capability switch is **refused rather than defaulted** when its stored value is malformed, *"or one stray character silently reopened the capabilities that had been switched off"* (`settings-store.ts:101-121`, `164`, `299`).

**Finding — the tool layer is a genuinely richer agent interface than mine and is reusable as a design**: 34 tools with semantic targeting (`target {by: css|text|xpath, value, index?}` → locate in-page, `scrollIntoView({block:'center'})`, then click the centre — `provider.ts:1610-1622`), an accessibility-tree tool, a non-visual vision strategy that **refuses coordinate clicks** (`provider.ts:1624-1635`), plus per-format output caps and a shared field-schema source of truth (`element-fields.ts`) because *"手写白名单漏一个字段会静默丢数据、多一个会让整个结果被拒"*.

**Finding — things I checked for and confirmed ABSENT**, so nobody re-checks them: **hover state mirroring** (none — they draw a synthetic pointer instead), **cursor-shape mirroring** (none; `cursor` appears only as their own overlay), **`devicePixelRatio`/`deviceScaleFactor` handling** (none — 0 hits for `deviceScaleFactor`, `devicePixelRatio`, `zoomFactor`), **frame quality/compression tuning** (none beyond a per-screenshot `quality`), **back-pressure** (0 hits for `bufferedAmount`/`backpressure` — there is no stream to apply it to), and **latency tricks** (none).

**Does my plugin already do this?** The virtual cursor overlay: **no, I do not have one at all** — `__dsh_agent_cursor__`, `cursorScript`, `paintCursor` and the ripple all return zero hits in my `src/`. Everything else in this section I partially have: I do have `withTimeout` on my CDP client (`cdp-client.ts:88`, `377`), I do have a cursor-shape feature they lack (`driver.ts:2340-2364`, `cursorAt`/`cursorForMove` with `CURSOR_MIN_INTERVAL_MS`/`CURSOR_SAME_SPOT_MS` throttling), and I do have a `DevToolsActivePort` flow (`driver.ts:1231-1330`) — but **mine has the exact bug their comment warns about**: I remember the port across relaunches (*"A chosen port is remembered across relaunches so toggling the window does not hand the old Chrome's port to an unrelated process in between"*, `driver.ts:1231-1232`), then probe it with `tryConnect(port)` (`driver.ts:1249`) and **adopt whatever answers** — which is precisely *"connecting there publishes a client this host does not own"*. I also have **no per-session tool allow-list** and **no capability-negotiation flag**.

**Concrete changes.** (i) Port the overlay into my page-injection path, including the `WeakMap` same-pixel suppression, the `force` flag for click ripples, and `forgetCursor` on document replacement; (ii) gate my adopted-port reconnect on the port file being *written by this launch* (compare `statSync(portFile).mtimeMs` against the spawn timestamp) instead of trusting any listener on a remembered port; (iii) add a `supportsCdpJpeg`-style capability flag to my driver so a carrier that cannot do something advertises it, rather than having the caller discover it by failing.

---

## Highest-value steals

1. **Copy `virtual-cursor.ts` wholesale into my page-injection path** — a `position:fixed` inline-styled pointer + WAAPI click ripple + fading label bubble, injected with `Runtime.evaluate`, `pointer-events:none`, `aria-hidden`, a `WeakMap` to suppress repainting the same pixel, a `force` flag so a click always pulses, and a cache reset on document replacement — because it is CSP-safe, costs no wire bandwidth, and gives the user the one signal my mirror currently lacks: *where the agent is acting and on what*.
2. **Adopt their fluent refusal of stale targets** — the `present` barrier plus `assertSameView` plus distinct `BROWSER_VIEW_NOT_PRESENTED`/`BROWSER_VIEW_CHANGED` errors — because CDP answers success for input it silently drops and for input aimed at a page the user has already left, so a loud retryable error is strictly better than a mis-click my mirror reports as done.
3. **Emit an unconditional `mouseMoved` immediately before every `mousePressed`**, aimed at the same coordinates — because Chromium routes a synthesized press to the widget's *current hover target* rather than hit-testing, so the first click on a cold target lands nowhere while CDP reports success.
4. **Add compensating `mouseReleased`/`keyUp` on every partial-failure path**, sent to the view the press was aimed at rather than to whatever is active now — because a press that lands late otherwise strands a held button or modifier in a page the user then types into.
5. **Gate my adopted-debug-port reconnect on `statSync(DevToolsActivePort).mtimeMs >= spawnedAt`** — because my `driver.ts:1249` currently adopts *any* listener on a remembered port, and their comment names the concrete failure: the port may now belong to another Chromium or to `node --inspect`, publishing a client my plugin does not own and cannot kill.

---

## Appendix — file inventory consulted

Downloaded in full from `cdn.jsdelivr.net/gh/wqty123/dsh-browser@0.4.3/` and read:

`package.json` · `cordis.patch.yml` · `client.js` (22 658 B) · `CHANGELOG.md` · `README.md` · `README.en.md` · `docs/architecture.md` · `docs/tool-reference.md` · `docs/user-guide.md` · `docs/README.md` · `docs/why-browser.md` · `src/index.ts` · `src/browser/runtime.ts` · `src/browser/types.ts` · `src/browser-electron/provider.ts` (167 448 B) · `src/browser-electron/remote-host.ts` · `src/browser-electron/host-main.ts` · `src/browser-electron/entry.ts` · `src/browser-electron/system-browser.ts` · `src/browser-electron/virtual-cursor.ts` · `src/browser-electron/desktop-bridge-host.ts` · `src/browser-electron/bridge-connection.ts` · `src/browser-electron/settings-store.ts` · `src/browser-electron/settings-route.ts` · `src/browser-electron/rpc-ops.ts` · `src/browser-electron/history-store.ts` · `src/tool-browser/index.ts` · `src/tool-browser/element-fields.ts` · `tests/provider.test.mjs` · `tests/virtual-cursor.test.mjs`

Local comparison files read from this repository: `src/browser/driver.ts`, `src/browser/screencast-bridge.ts`, `src/browser/cdp-client.ts`, `src/client/panel/live-surface.tsx`, `src/client/panel/use-live-frame.ts`, `src/client/panel.tsx`, `src/host/agent-tools.ts`, `src/host/live-gateway.ts`, `docs/BUILTIN-BROWSER-STUDY.md`.
