# Investigation — “wheel scrolling produces layout/display problems” (2026-10-16)

User report (verbatim, m00072): 「当前的情况就是有明显的前端显示的bug，只要滚动滚轮就会特别容易出现，排版、显示等问题。」

Scope: read-only on `src/**`. New files only: `scripts/.probe-scroll-*.mjs` + this record.
Every number below comes from a real Chrome started by a probe with its own
`mkdtemp` profile; no probe touched `%TEMP%\dsh-sidebrowser-18002` or the Chrome
on port 8850. Probes are re-runnable; commands are given per section.

Box used throughout unless stated: `564x900 @ dpr 1.5` (device pixels `846x1350`).

---

## 1. Candidate 1 — poll transport geometry is always `{}` — **CONFIRMED**

`node --experimental-transform-types scripts/.probe-scroll-geometry.mjs` → 12/12 PASS.

Host really does put the geometry on the wire (raw response headers of one frame):

```
x-dsh-content-width: 1100   x-dsh-layout-height: 900   x-dsh-layout-width: 564
x-dsh-frame-id: 1           x-dsh-frame-source: screencast   x-dsh-viewport: 564x900@1.5
```

The real `SideBrowserApi.liveFrame(...)` result for that same frame:

```
layoutWidth/layoutHeight/contentWidth = undefined  (geometry {}), meta.viewport = "564x900@1.5"
```

Mechanism, with lines:

- `src/client/api.ts:438` `function readGeometry(response: LiveFrameResponse)` reads
  `layoutWidth/layoutHeight/contentWidth` off the object it is handed.
- `src/client/api.ts:580` is its only caller and hands it a freshly built object:
  `{ ok: true, value: { kind: 'frame', meta, data, ...readGeometry({ kind: 'frame', meta, data }) } }`
  — that object has exactly `kind`, `meta`, `data`, so the spread yields `{}`.
- `src/client/api.ts:326` `readLiveMeta(header)` reads `x-dsh-frame-id`, `x-dsh-url`,
  `x-dsh-title`, `x-dsh-viewport`, `x-dsh-frame-source` (`:336`) and **no** layout/content header.
- Host side, the headers it writes: `src/host/live-gateway.ts:2130` `'x-dsh-layout-width': String(facts.layoutWidth)`,
  `:2132` `'x-dsh-content-width'` only when `facts.contentWidth - facts.clientWidth > CONTENT_OVERFLOW_REPORT_PX` (`:2087` = 24).
- Socket path is unaffected: `src/host/live-gateway.ts:1514 viewportMessage()` sends `{ t:'viewport', layoutWidth, layoutHeight, contentWidth? }`.
- Which transport the user is on: `src/client/api.ts:249 deriveLiveSocketUrl()` returns a URL only for
  `http:`/`https:`; for the desktop shell (`dsh-app://app/`) it returns `undefined` →
  `src/client/panel/use-live-frame.ts:1398` `socketUrl = socketGivenUp ? undefined : url` → `:1795 if (socketUrl !== undefined) return`
  → the long-poll loop runs. **Inferred from code, not measured on the user's shell.**

Consequence measured, `scripts/.probe-scroll-widening.mjs`:
`{"pollGeometry":["undefined/undefined/undefined"],"layoutWidthValues":["564"],"measuredTransitions":1}` —
on the poll transport the widening state machine can never fire (it has no input), so the page
stays at the box width. A side effect worth stating: because the layout width equals the box
width, click mapping (`pagePoint`, `src/client/panel/live-surface.tsx:543`) is *correct by accident*
on poll; on ws it is the widening that makes mapping width-sensitive.

## 2. Candidate 2 — `GET /live/frame?w=&h=` rewrites the shared viewport, no restore path — **CONFIRMED**

Same probe. One caller polls at `564x900`, a second caller polls six times at `900x1200`, then the
first caller polls once more; the page reports its own size at each step:

```
start {w:564,h:900,resizes:1} → after 6 polls at 900x1200 {w:900,h:1200,resizes:2} → after 1 poll at 564x900 {w:564,h:900,resizes:3}
```

Mechanism: `src/host/live-gateway.ts:2145 handleFramePoll` → `:2166 const base = appliedMetrics`,
`:2167-2173 requested = clampMetrics({ w: queryNumber(req,'w') ?? base.w, ... })`,
`:2181 await Promise.race([applyViewport(requested)...])` → `:1805 applyViewport()` → `driver.setDeviceMetrics`.
Restore happens only when the **last** viewer leaves (`:2449 if (wasRunning) releaseViewport()`,
`:1752 releaseViewport()`). There is no per-viewer isolation: whichever request arrives last wins.
In normal single-panel operation this is a one-writer system, so the practical exposure is
"any other caller (including a probe) retargets the page the user is looking at".

## 3. Candidate 3 — tearing / banding during scroll — **REFUTED for the delivered bytes**

The handoff's shape is “one frame contains two scroll positions”, which the existing
`scripts/band-detector.mjs` **structurally cannot see** (it measures the longest run of
identically coloured rows). A ground-truth detector was therefore written:
`scripts/.probe-scroll-seam.mjs` — a vertical barcode page (each 24 px row has a unique
hue/stripe/marker signature), full-document reference capture, global offset search with
per-row residual scan, and **self-tests**: one synthetic single-offset frame must judge
`seam=false`, one synthetic splice must judge `seam=true` with the right position and offset.

```
local page            : self-test offset=900 seam=false ; splice@840 → seam=true seamY=840 second=2100 deviation=1200 (expected 1200)
gesture frames        : 19, all src=capture, 846x1350, worst fit 0.58, rejected rows 0/97 → seams 0/19
https://cn.bing.com/search?q=deepseek (barcode injected into the real origin)
                      : 19 gesture frames → seams 0/19 ; self-test deviation 7260 exact
scripts/.probe-scroll-band.mjs : 69 gesture frames, worst longest-uniform-run 1.2%, banded 0/69
```

So neither a splice nor a uniform colour band is present in what the panel is handed. The
earlier probe `scripts/.probe-scroll-layout-shift.mjs` produced **contradictory** mean
row-differences across runs (viewport-only arm measured 0.0 in one run and 29.1 in the next)
and is **not** evidence of anything; it is kept only as a negative example (a pixel comparison
without a positive control has no information content).

## 4. Candidate 4 — widening/retraction chatter during scroll — **REFUTED**

`scripts/.probe-scroll-widening.mjs` imports the real `nextLayoutWidth` / `settle` out of
`src/client/panel/live-surface.tsx` (transpiled source slices, not a reimplementation).
Constants read from the source: `MAX_LAYOUT_WIDTH_PX=1280` (`:124`),
`CONTENT_WIDTH_SLACK_PX=24` (`:161`), `CONTENT_WIDTH_CONFIRMATIONS=3` (`:172`),
`CONTENT_WIDTH_QUIET_MS=1000` (`:181`).

- real timeline replayed: **one** transition `564 -> 1280` at +849 ms, then stable;
- adversarial input (contentWidth alternating 1100/560 every 200 ms): **0 transitions** —
  three consecutive confirmations never accumulate; and after widening, ten narrow readings
  never retract (`required` is monotonic, `:224`).
- on the poll transport it receives no input at all (§1).

## 5. What `captureBeyondViewport: true` really does — the reflow storm, and how far it reaches

Line numbers here are `git show HEAD:src/browser/driver.ts` anchors — that file was being edited
by another workflow while this ran, and in the working tree the same two statements had already
drifted to `:3703` and `:3809`.

Both capture pipelines hard-code or default the flag on:
`src/browser/driver.ts:3119` (`captureBeyondViewport: true` in `captureOnTab`) and
`:3225` (`captureBeyondViewport: request.captureBeyondViewport ?? true` in `captureFrame`).
The gesture fallback takes the default because it does not pass the field:
`src/browser/screencast-bridge.ts:876 const data = await this.driver.captureFrame({ quality: this.quality }, tabId)`
(gesture cadence `SCROLL_CAPTURE_INTERVAL_MS = 66` `:147`, settle `SCROLL_SETTLE_MS = 250` `:132`,
screencast suppressed while `this.scroll !== undefined` `:1348`).

`scripts/.probe-scroll-capture-reflow.mjs` (inside the page's own `resize` handler, so no
transient can be missed), 39 captures per arm, local page and `https://cn.bing.com/` identical:

```
idle                :  0 resizes
captureBeyondViewport=true  : 40 resizes / 39 captures (1.03 per capture)
captureBeyondViewport=false :  0 resizes / 39 captures
sizesAtResize       : ["1x1","564x900"]      ← the document is laid out at width 1 during the capture
```

`scripts/.probe-scroll-frames-vs-page.mjs` follows it through to the pixels. Three consecutive
runs agree:

```
page resize events during gesture : 9 / 13 / 28 ; innerWidth at resize = [1, 542]
delivered frames showing the narrow layout (CSS media-query marker) : 0/8, 0/12, 0/24
delivered frames with the script-painted marker : 8/8, 12/12, 24/24 (cyan ≈1.6% of frame)
same control arm with the flag off : 0/24, cyan ≈0.107%
ON vs OFF at one fixed scroll position, interleaved AND scroll-pinned : mean per-pixel diff 0.00, bytes 222182 vs 222182
```

`SIDEBROWSER_PROBE_SITE=https://cn.bing.com/search?q=deepseek node --experimental-transform-types scripts/.probe-scroll-frames-vs-page.mjs`
— the same probe against a real origin, marker injected into the real page — reproduces the
`rest` and `parked` arms exactly (`innerWidth at resize [1,542]`, marker flips to cyan, `cyan 1.495%`),
but its `gesture, beyond=ON` arm shows **24 resizes all at width 542 and no marker change**
(`0 narrow resizes`, `cyan 0.023%`), and its `beyond=OFF` control arm bands (check 7 flips to FAIL,
which is the flag doing its job on a page whose screencast frames are already clean). So on a real
site the 1×1 layout during a live gesture is **intermittent**, not once-per-capture: it is
unconditional in the capture-only arms and in the local page, and it was *not* present in this one
real-site gesture arm. The 13-resizes/8-captures figure in `scripts/.probe-scroll-capture-reflow.mjs`
(cn.bing.com, `widthsAtResize=[1,564]`) is the strongest real-site evidence for it.

Read together with `scripts/.probe-scroll-real-reflow.mjs` (cn.bing.com:
`resizes=13, mutations=0, layoutShifts=0`), the mechanism is:

- the 1×1 layout is **real and visible to page JavaScript** — `resize` handlers and
  `ResizeObserver` callbacks fire at `innerWidth === 1`, ~13×/s for the whole gesture
  (66 ms cadence) and also once per capture on the parked/rest arms;
- it is **never painted**: the captured surface is taken after the layout is restored, so the
  delivered JPEG carries no trace of the narrow layout (CSS-only reactions therefore leave
  no pixel trace — check 2b fails);
- but a reaction that the page's script writes **durably** (an inline style, a class, a canvas
  repaint) survives the transient and is then visible in every following frame — that is the
  `cyan 1.6% vs 0.107%` difference above, and it is why the two arms are genuinely different
  pictures even though they are byte-identical at a single pinned moment.

## 6. Verdict

| candidate | verdict | evidence |
|---|---|---|
| 1 poll geometry `{}` | **confirmed** | headers vs `{}` (§1) |
| 2 shared viewport rewrite, no restore | **confirmed** | 564x900→900x1200→564x900 (§2) |
| 3 tearing / banding in the delivered bytes | **refuted** | self-proved seam detector 0/19, band 0/69 (§3) |
| 4 widening chatter | **refuted** | one transition, 0 flips under adversarial input (§4) |

**No candidate is confirmed as the user's visible defect.** The strongest verified anomaly is
§5: a wheel gesture makes the page's JavaScript observe a `1x1` layout ~13 times per second, and
any page that reacts to width durably will visibly change during and after the gesture. That is a
mechanism capable of producing “排版/显示问题 while scrolling”, and it is *not* what the previous
handoff investigated (that one pursued visible bands, which are absent).

## 7. Uncertainties

- The user's actual transport was not measured (§1 is code inference); all numbers come from a
  probe-driven Chrome at `564x900@1.5`, not from the user's desktop shell.
- Whether *the user's* pages react durably to `innerWidth` is unverified. On cn.bing.com the
  reflow produced `mutations=0, layoutShifts=0`; the durable reaction was only demonstrated on a
  page built to have one.
- The `1x1` layout is **intermittent on a real site during a live gesture** (§5). It was present
  in every capture-only arm and in the local gesture arm, and absent in one real-site gesture arm.
  Not investigated: what determines whether it fires.
- `scripts/.probe-scroll-layout-shift.mjs` is unreliable (contradictory across runs) and must not
  be cited.
- Probes depend on `src/browser/driver.ts`, which was being edited concurrently; the CDP-native
  probes (`capture-visible`, `frames-vs-page`, `seam`) deliberately bypass `BrowserDriver` so
  concurrent edits cannot break them.
- Not investigated: the second 1 Hz capture pipeline with no viewer, and the panel's own
  `pageExtent()` fallback when the dpr changes.

## 8. Re-run

```
node --experimental-transform-types scripts/.probe-scroll-geometry.mjs
node --experimental-transform-types scripts/.probe-scroll-capture-reflow.mjs
node --experimental-transform-types scripts/.probe-scroll-frames-vs-page.mjs
node --experimental-transform-types scripts/.probe-scroll-seam.mjs
SIDEBROWSER_PROBE_SITE=https://cn.bing.com/search?q=deepseek node --experimental-transform-types scripts/.probe-scroll-seam.mjs
node --experimental-transform-types scripts/.probe-scroll-widening.mjs
node --experimental-transform-types scripts/.probe-scroll-band.mjs
```
