# Handoff: the scroll band — a gesture changes where frames come from

> Written for whoever picks this up next (possibly me). Read this first, then
> `HANDOFF-2026-10-06-flicker.md` for what came before it, then
> `BLACK-CURTAIN-PROBE-2026-10-05.md` for the raw measurements that started it.
>
> This file separates **measured** from **inferred**, and says which earlier
> conclusions it contradicts.

---

## Thirty-second summary

| Claim | Status |
|---|---|
| A scroll gesture makes the live view show a band of background, or two scroll positions at once | **Reported by the user, reproduced by measurement** |
| The cause is the screencast handing back a surface Chrome has not finished drawing | **Working explanation; the capture path being clean at the same instant is measured (6/6)** |
| Frames during a gesture now come from `Page.captureScreenshot` instead | **Implemented; pinned by tests and a gate** |
| That switch removes the unpainted band | **NO. Measured: the band appears on BOTH paths while the page moves.** It removes the *stale composite* — the frame drawn from two scroll positions — which no capture can produce |
| Degenerate whole-frame pictures are held rather than shown | **Implemented with three guards; catches the flat class only** |
| "The wheel scrolled the shell's conversation column" | **Contradicted.** Was in the code as a comment; the user's screenshots have been measured and the panel's own chrome never moved |

**Still open** (see the last section): the fallback has never been watched by a
human on a real site.

---

## 1. What was reported, and what the pixels say

Three screenshots, 2026-10-05 23:23, build `dsh-9784ebd2`, page
`https://www.deepseek.com/`, transport `live poll/live`, frames `804×1136`.

| Observation | Value |
|---|---|
| Panel's own chrome (tab strip, URL bar, diagnostics) | **did not move at all** |
| Frame sizes | `#767 122404b` → `#773 74152b` → `#775 197252b` |
| Frame rate | 3.3 → 3.4 → **21.7 fps** (the third shot is mid-gesture) |
| First shot | the top of the picture is blank and the page is cut off below it |
| Second shot | the blank region is about two thirds of the picture |
| Third shot | **two scroll positions in one frame** — the page's footer navigation and its back-to-top link drawn over the hero |

The two facts that matter: the blank region is **inside the picture's rounded
box**, and the third shot cannot be a stale frame — it is two pictures at once.
So the fault is in the **bytes the panel is handed**, not in the panel.

## 2. What is NOT the cause (each of these was believed at some point)

- **The panel failing to paint.** That was a real fault with a different
  signature — a revoked blob URL leaving `<img>` with nothing to draw — and it is
  fixed (see `HANDOFF-2026-10-06-flicker.md`).
- **The wheel reaching the shell's conversation column.** Measured false against
  the screenshots: the column would have carried the panel's chrome with it.
  The unconditional `preventDefault` stays, but the comment in
  `live-surface.tsx` that gave this as the reason has been corrected.
- **A background tab's compositor stopping.** Direct read on the user's machine:
  the streamed tab was `visible`, `hidden: false`, `focused: true`.
- **The gateway repeating an old frame.** Frame ids advance monotonically
  through the blank frames.
- **The capture pipeline being broken in general.** A locally built long page
  scrolled ten times produced zero flat frames.
- **The viewport being re-applied during a scroll.** Disproved twice: the only
  path to `Emulation.setDeviceMetricsOverride` has four callers and none of them
  is reachable from a wheel, `applyViewport` de-duplicates, and re-arming depends
  only on the panel's box. Confirmed by measurement — see §4.

## 3. What is now true in the code

Two changes, in two places, for two different failure shapes.

### 3.1 A gesture switches the frame source (the main fix)

`ScreencastBridge` now listens for the driver's scroll signal and, while a
gesture is running, **stops forwarding screencast frames** and produces frames
from `BrowserDriver.captureFrame` instead — a `Page.captureScreenshot` call,
which makes Chrome produce a frame rather than handing over the last one it
presented.

- The screencast is **not** stopped. Stopping and restarting it re-applies the
  device metrics and, on a ratio change, restarts Chrome — losing scroll
  position and SPA state — in the middle of a gesture the user is watching.
- The capture loop runs at 66 ms (~15 fps) and is **strictly serial**: a capture
  that outlives its tick makes that tick a no-op, because two captures in flight
  are two moments and the one that resolves second is not necessarily the newer.
- A gesture ends 250 ms after the last wheel. The loop keeps producing frames
  until then, so the last one is at least ~184 ms after the gesture stopped.
- Three consecutive capture failures stand the fallback down, and the screencast
  takes over again.
- Frames carry `source` (`'capture'`; absent means `'screencast'`), surfaced on
  the poll transport as `x-dsh-frame-source` (on the 204 as well as the 200, so
  the value describes the picture the client holds) and on the socket as a
  `{t:'frame-source'}` message sent on a change and on attach. The panel's
  diagnostics line prints it.
- `SIDEBROWSER_SCROLL_MODE=0` keeps the screencast throughout. It exists for the
  gate's control phase and for a user whose browser dislikes the fallback.

**What it does not fix, and how that was found.** The gate's first version asserted
"no frame during a gesture carries a band" and it failed with 3 of 17 frames
carrying a 52% white band. The frames were saved and looked at, and they were real.
The gate's own settled control then gave the explanation: a capture of a page at
rest is a finished picture (worst uniform run 0%), and a capture taken while the
page is moving can be an unfinished one — rasterisation lags the scroll, and that
is true of the screencast too, which the child phase measures. Over four runs the two
paths came out both ways — fallback 3 of 17 against screencast 2 of 22, and fallback
4 of 17 against screencast 1 of 22 — which is what a handful of events looks like,
so the gate reports the comparison and asserts nothing from it. Either way the
fallback is not a cure for the band. What it is a cure for is the shape the screencast alone
can produce: a surface assembled from two scroll positions, which is the third
screenshot. That shape is not what the gate measures.

**What was measured to justify the switch**, on this machine: one capture of a
536×757 CSS viewport at ratio 1.5 is 21.9 ms at the median and 30.4 ms at the
95th percentile, round trip included — so 66 ms has better than 2× headroom.
The captured picture is **exactly** the size of the screencast's (0×0 difference
at 804×900), which is what stops a gesture from resizing the picture as it
starts. `clip` must name page coordinates: with the page scrolled to 1200, a clip
at `0,0` is a blank picture, because the region it names lies outside the
document. `clip.scale` multiplies the device ratio rather than replacing it, so
the live view wants `1`.

### 3.2 A degenerate frame is held, not shown

`live-gateway.ts` holds frames whose encoded size per pixel is below
`DEGENERATE_BPP_THRESHOLD` (0.02) when the previous frame was of the same tab
and the same size. Measured populations: a degenerate frame is 2000-6484 bytes
at 804×1136 (0.002-0.007 B/px), a real one is 120000-197000 (0.13-0.22 B/px).

Holding a frame costs nothing, because both transports are "the newest frame
wins": a socket viewer is sent nothing and its `<img>` keeps what it has, and a
parked poll is answered 204 and the panel keeps its picture. Three guards keep it
from being a way to freeze the view: a previous frame must exist (so a session's
first frame is always shown), at most three frames may be held in a row, and at
most one second may pass — after either, the frame is shown anyway.

**Be honest about its reach:** this catches whole-frame degeneracy only. It
cannot see the band and the double exposure, which need pixels; those are what
§3.1 is for. If the gate ever shows a band surviving the fallback, the next step
is a client-side pixel check — deliberately not built, because it would mean
decoding every frame to answer a question that the source switch should have
removed.

### 3.3 A shipped defect this fixed on the way

`captureScreenshot` (the `browser_screenshot` tool, and the polled fallback)
built a viewport-sized clip at `0,0`, which on a scrolled page names a region
outside the document — a blank picture. It now starts the clip at the visual
viewport's `pageLeft/pageTop`. Regression test:
`captures the viewport the page is scrolled to, not the top of the document`.
The property name matters: there is no `visualViewport.pageX`, only `pageLeft`.

## 4. Measured, not argued

- **The capture path is clean when the screencast is not.** Same tab, same
  instant: `Page.captureScreenshot` had content while the plugin's own
  `/live/frame` was flat, 6 times out of 6.
- **The empty rate rises with scroll depth**: 0% → 4.5% → 33% → 100% from the top
  of the document to the bottom.
- **A gesture touches neither the viewport nor the screencast.** Over a scroll
  window, instrumented: `setDeviceMetrics` 0 calls, `startScreencast` 0,
  `stopScreencast` 0.
- **The two paths agree on the picture's size**, 804×900 against 804×900, 0×0
  difference.
- **One capture costs 21.9 ms at the median** (p95 30.4 ms) at 804×1136.

## 5. How it is pinned

- Unit tests: `tests/screencast-bridge.test.ts` (the fallback: suppression,
  hand-back, re-arm on every wheel, serial captures, stand-down, teardown,
  holding the picture's size), `tests/live-gateway.test.ts` (the guard's rule and
  its three guards, a held frame never reaching a client, the source on the wire),
  `tests/driver.test.ts` (the scroll signal and the capture's parameters).
- **Mutation verification**: every one of those behaviours was checked by
  removing it and watching a named test go red. The entries are in
  `scripts/mutation-check.mjs`; note that `driver.ts` is CRLF while
  `screencast-bridge.ts` and `live-gateway.ts` are LF, and a `find` whose line
  endings do not match the file silently SKIPs instead of failing.
- Real-browser gate: `pnpm run verify:live:scroll`, described in its own header,
  with three mandatory controls: the band detector is shown to fire on a synthetic
  band before any of its "clean" answers counts; a capture of a SETTLED page must
  come back finished, which is the property the fallback's trailing frames rely on;
  and the pre-fix behaviour must be reproduced by a child process with
  `SIDEBROWSER_SCROLL_MODE=0`. Its band assertion is **comparative** — the fallback
  must not be worse than the screencast — because the absolute form was tried,
  failed, and the failure was real.

## 6. What is NOT verified

- **The band is NOT fixed.** Frames taken mid-gesture can still be pictures with a
  region Chrome has not drawn, on either path. What is fixed is the stale
  composite. If the user still sees a band while scrolling, the next thing to try
  is not another capture path — it is not updating the picture during the gesture
  at all, and refreshing once it settles, which trades motion for completeness.
  That is a user-visible trade and has not been made.
- **No human has watched this on a real site.** The gate's page is local and
  headless. The bug was reported on real sites in a real window.
- **The gate cannot prove the fallback is free.** It prints the cadence during a
  gesture; the per-capture cost above was measured separately.
- The gateway, both transports and the client are exercised by unit tests and by
  their own gates, but **not** by this gate: it takes frames from the bridge's
  listener.
- The diagnostics line's `src` field is new and has never been seen on screen.

## 7. Known defects, deliberately not fixed here

1. **`GET /live/frame?w=&h=` changes the shared page's emulated viewport with no
   restore path.** Any caller — including a probe — can resize the page the user
   is looking at. Measured: `900x1200` sets the page's `innerHeight` to 1200.
2. **The poll transport may never receive the layout geometry headers.**
   `readGeometry()` reads `layoutWidth`/`layoutHeight`/`contentWidth` off an
   object that only ever holds `{kind, meta, data}`, while those values travel in
   response headers that `readLiveMeta()` does not read. If that is right, the
   "widen the page when it overflows" logic does not engage on the poll
   transport — which is the transport the desktop shell uses. Not confirmed on
   the wire yet; the way to confirm is a response with those headers and a unit
   test that feeds it.
3. **The panel's own report is refused.** The diagnostics line reads
   `REPORT report refused`, which is `panel.tsx` writing `ok === false` from
   `reportClient`; the 403 wording in `api.ts` says the host refused a cross-site
   request. Input POSTs on the same transport clearly work, so the difference
   between the two is worth one look.
4. **`scripts/verify-ime-uplink2.mjs` and `scripts/probe-bing-curtain.mjs` read
   fixtures out of `.probe/`**, which is gitignored, so neither can run on a
   fresh clone. `verify-live-harness.mjs` also writes its artifacts there.
