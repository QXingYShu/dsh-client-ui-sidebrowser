# Handoff: the scroll band — a gesture changes where frames come from

> Written for whoever picks this up next (possibly me). Read this first, then
> `HANDOFF-2026-10-06-flicker.md` for what came before it, then
> `BLACK-CURTAIN-PROBE-2026-10-05.md` for the raw measurements that started it.
>
> This file separates **measured** from **inferred**, and records one conclusion
> that was reached, published, and then overturned by measurement. The reversal is
> in §3.2 and it is the most useful thing in here.

---

## Thirty-second summary

| Claim | Status |
|---|---|
| While scrolling, the live view shows a band of the page's own background, sometimes two scroll positions at once | **Reported by the user; reproduced by measurement** |
| The panel's own chrome never moves during it, so the fault is in the bytes the panel is handed | **Measured** |
| The frames during a gesture now come from `Page.captureScreenshot` | **Implemented; pinned by tests and a gate** |
| A capture reusing the compositor's surface is what produces the band | **Measured, then fixed: 7 of 8 frames banded with it off, 0 of 8 with it on** |
| ...which means no frame rate has to be given up | **Measured: same cost, and a lower median than the banded path** |
| Degenerate whole-frame pictures are held rather than shown | **Implemented with three guards; catches the flat class only** |
| `Page.startScreencast` was re-issued over a running stream, twice a second, forever | **Measured and fixed: 40 starts per 20 s down to 3.** Whether it is the cause of the reported flicker is **not** proven |
| The poll transport never receives the page's geometry | **Found, not fixed.** `api.ts`'s `readGeometry` reads fields off an object built without them, so `contentWidth` never arrives and the "widen a page that overflows" feature is dead on the desktop shell's transport |
| "The wheel scrolled the shell's conversation column" | **Contradicted.** Was in the code as a comment; the user's screenshots have been measured and the panel's own chrome never moved |

**Still open:** no human has watched the fix on a real site, and the tail of the
capture cost (p95 109 ms against a 66 ms budget) means the odd frame is late.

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

The user later confirmed the band **flickers**: the same place is sometimes
complete and sometimes not. That is the shape of a race, and it is what pointed at
§3.2.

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
- **The viewport being re-applied during a scroll.** Disproved twice: the only
  path to `Emulation.setDeviceMetricsOverride` has four callers and none of them
  is reachable from a wheel, `applyViewport` de-duplicates, and re-arming depends
  only on the panel's box. Confirmed by measurement — see §4.
- **Rasterisation simply being too slow to keep up**, i.e. "wait longer". This was
  the last wrong answer and it was wrong in an instructive way — see §3.2.

## 3. What is now true in the code

### 3.1 A gesture switches the frame source

`ScreencastBridge` listens for the driver's scroll signal and, while a gesture is
running, **stops forwarding screencast frames** and produces frames from
`BrowserDriver.captureFrame` instead. The screencast is **not** stopped: stopping
and restarting it re-applies the device metrics and, on a ratio change, restarts
Chrome — losing scroll position and SPA state — in the middle of a gesture the
user is watching.

- The capture loop runs at 66 ms (~15 fps) and is **strictly serial**: a capture
  that outlives its tick makes that tick a no-op, because two captures in flight
  are two moments and the one that resolves second is not necessarily the newer.
- A gesture ends 250 ms after the last wheel. The loop keeps producing frames until
  then, so the last one is at least ~184 ms after the gesture stopped.
- Three consecutive capture failures stand the fallback down, and the screencast
  takes over again.
- Frames carry `source` (`'capture'`; absent means `'screencast'`), surfaced on the
  poll transport as `x-dsh-frame-source` (on the 204 as well as the 200, so the
  value describes the picture the client holds) and on the socket as a
  `{t:'frame-source'}` message sent on a change and on attach. The panel's
  diagnostics line prints it.
- `SIDEBROWSER_SCROLL_MODE=0` keeps the screencast throughout. It exists for the
  gate's control phase and for a user whose browser dislikes the fallback.

Also measured to justify the switch: one capture of a 536×757 CSS viewport at
ratio 1.5 is 21.9 ms at the median and 30.4 ms at the p95 on a light page, so
66 ms has room. `clip` must name page coordinates: with the page scrolled to 1200,
a clip at `0,0` is a blank picture, because the region it names lies outside the
document. `clip.scale` multiplies the device ratio rather than replacing it, so the
live view wants `1`.

### 3.2 The cure is one flag, and the reasoning that missed it

**`captureBeyondViewport`.** With it off — the CDP default, and the product's
default until this round — Chrome takes the requested region out of the surface the
compositor already has. During a scroll that surface can be partly unrasterised,
and the unrasterised part comes back as the page's own background. With it on,
Chrome produces the snapshot instead of reusing anything.

Measured, interleaved through one continuous gesture so all four candidates met the
same scroll conditions (`.probe/band-variants.mjs`):

| variant | banded/frames | worst | median ms |
|---|---|---|---|
| `plain` — reuse the surface (the old default) | **7/8** | 18.3% | 64 |
| `beyond` — `captureBeyondViewport: true` | **0/8** | **0.0%** | **63** |
| `warm` — a throwaway capture first | 7/8 | 18.3% | 100 |
| `raf` — after two animation frames | 6/8 | 18.3% | 54 |

`warm` is the important row. It is the slowest of the four and still banded, so
"the capture needed more time" is not the explanation, and waiting longer is not a
fix. The flag changes what Chrome does, not how long it takes.

And the flag does not move the camera, which is what makes it safe
(`.probe/beyond-truth.mjs`, at scrollY 2400):

| check | measured |
|---|---|
| output size | `804x1136` for both settings — the clip still decides it |
| same screen? | mean per-row difference against a settled capture: **0.9** |
| while moving | **0/14 banded**, min 46 ms, median 56 ms, p95 109 ms |

**The overturned conclusion, which is the point of this section.** An earlier
version of this handoff declared the band NOT fixed and said the only cure was to
stop updating the picture during a gesture — giving up smoothness. That was written
from a real measurement: a capture of a settled page is complete (worst uniform run
0%) while a capture taken as the page moved was not (3 of 17 frames, one of them
52% white, saved and looked at rather than assumed). The measurement was right. The
inference drawn from it — "rasterisation lags, so wait longer or give up" — was
wrong, and it was wrong because the fault had been *measured* without being
*explained*, and the gap was filled with the most plausible story.

The actual cause was a parameter telling Chrome to reuse a surface it had not
finished drawing. Two of the four candidates here exist only because that first
conclusion was treated as a hypothesis to test rather than a result to live with.
The lesson worth keeping: when a measurement rules out the easy fix, it has still
not explained the fault, and the explanation is where the fix lives.

### 3.3 A degenerate frame is held, not shown

`live-gateway.ts` holds frames whose encoded size per pixel is below
`DEGENERATE_BPP_THRESHOLD` (0.02) when the previous frame was of the same tab and
the same size. Measured populations: a degenerate frame is 2-6 kB at 804×1136
(0.002-0.007 B/px), a real one is 120-197 kB (0.13-0.22 B/px).

Holding a frame costs nothing, because both transports are "the newest frame wins":
a socket viewer is sent nothing and its `<img>` keeps what it has, and a parked poll
is answered 204 and the panel keeps its picture. Three guards stop it freezing the
view: a previous frame must exist (so a session's first frame is always shown), at
most three frames may be held in a row, and at most one second may pass — after
either, the frame is shown anyway.

**Its reach is worth stating plainly:** it catches whole-frame degeneracy only, and
the band was never that shape. It is a net for the flat class, not part of this fix.

### 3.4 A screencast is stopped before another is started (the flicker with no input)

Reported after the band was fixed: the page "flickers between two states with no
operation at all". Chasing it found a defect that had been running the whole time.

Chrome answers `-32000 Screencast is already active` to a second stream on one
session, and nothing stopped the plugin from asking for one. Measured on
cn.bing.com with the panel at the user's size (536x757 CSS at ratio 1.5):

| | |
|---|---|
| `startScreencast` calls | **17 in 9 s (1.89/s)**, 16 of them rejected with -32000 |
| the one that succeeded | caps 536x757 - the CSS size, from before the ratio is known |
| every one after it | caps 804x1136 - the device size, and rejected |

The failing call is the one that would have recorded the stream as running, so the
bridge's bookkeeping stayed empty, it concluded it had no stream, and it tried
again on the next 500 ms tick. Forever. Each attempt disturbs the encoder that is
already running and makes Chrome emit a fresh frame of whatever the compositor
holds at that instant — which on a page that is still painting is a half-drawn
picture. That is the same failure mode the capture path was fixed for in §3.2,
arriving from the other side.

`startScreencast` now stops a stream it already has on that tab before starting the
next, so the method means "make this the stream that is running" rather than "open
one". After the fix: **3 starts in 20 s** where there had been 40. Two tests pin it,
one of them that the stop is scoped to the tab being started.

**The gap that let this ship, which is the part worth copying:** the bridge already
had a test named *"does not restart while the selection is unchanged"*, and it
passes — because the fake driver's `startScreencast` never fails. A driver-level
rejection was invisible to every test in the suite. A fake that cannot say no
cannot catch a caller that cannot handle no.

**A retraction, kept rather than deleted.** The first attempt to prove this was the
user's flicker measured the panel alternating between two frame contents 36 times
in 20 s, which looked exactly like the reported symptom. It was not: the two frames
were the search box **with and without its blinking caret** — a page animation,
about 1.9 Hz, against a 2 Hz restart rate, which is why the numbers looked like a
match. The measurement was real and the interpretation was wrong, and the two are
easy to confuse when a symptom is "the picture changes". The distinction that
matters is **"the picture changed" versus "the picture is wrong"**, and only the
second is a defect.

### 3.5 A shipped defect this fixed on the way

`captureScreenshot` (the `browser_screenshot` tool, and the polled fallback) built
a viewport-sized clip at `0,0`, which on a scrolled page names a region outside the
document — a blank picture. It now starts the clip at the visual viewport's
`pageLeft/pageTop`, and it now asks for `captureBeyondViewport` as well, for the
reason in §3.2: an agent's screenshot of a page the user has just scrolled is
exactly where an unfinished surface shows up. Regression tests:
`captures the viewport the page is scrolled to, not the top of the document` and
`keeps the document origin for a full-page capture`. The property name matters:
there is no `visualViewport.pageX`, only `pageLeft`.

## 4. Measured, not argued

- **The empty rate rises with scroll depth**: 0% → 4.5% → 33% → 100% from the top
  of the document to the bottom.
- **A gesture touches neither the viewport nor the screencast.** Over a scroll
  window, instrumented: `setDeviceMetrics` 0 calls, `startScreencast` 0,
  `stopScreencast` 0.
- **The two paths agree on the picture's size**: 804×900 against 804×900 in the
  first probe, 804×1136 in the gate, 0 difference.
- **The flag is the cause.** 7/8 banded without it and 0/8 with it in one
  interleaved sample; the gate then measured 0 of 17 and 0 of 16 on two runs, while
  the screencast phase still found 1 of 22 at 36.5% and 1 of 17 at 36.5%.

## 5. How it is pinned

- Unit tests: `tests/screencast-bridge.test.ts` (the fallback: suppression,
  hand-back, re-arm on every wheel, serial captures, stand-down, teardown, holding
  the picture's size), `tests/live-gateway.test.ts` (the guard's rule and its three
  guards, a held frame never reaching a client, the source on the wire),
  `tests/driver.test.ts` (the scroll signal, the capture's parameters, and the
  beyond-viewport default).
- **Mutation verification**: every behaviour was checked by removing it and watching
  a named test go red — 23 entries in `scripts/mutation-check.mjs`. Note that
  `driver.ts` is CRLF while `screencast-bridge.ts` and `live-gateway.ts` are LF, and
  a `find` whose line endings do not match the file silently SKIPs instead of
  failing.
- Real-browser gate: `pnpm run verify:live:scroll`, with three controls that must
  hold before its verdict counts: the band detector is shown to fire on a synthetic
  band; a capture of a settled page must come back finished AND the size of the
  panel AND the same screen (a pixel comparison against a capture with the flag off,
  which is the check that catches the flag moving the camera); and the pre-fix
  behaviour must be reproduced by a child process with `SIDEBROWSER_SCROLL_MODE=0`.
  Its band assertion is absolute again — it was tried, failed, explained, and now
  holds.

## 6. What is NOT verified

- **The user's flicker is not identified.** The `-32000` storm in §3.4 is fixed and
  is a plausible cause — every failed attempt forced a frame — but the reproduction
  attempt failed (§3.4's retraction) and no one has watched a real site since. The
  next measurement that would settle it is the one the panel cannot currently
  report: whether the two states differ in the frame's own pixel size, in the
  picture's content at one size, or in the panel's own box. The diagnostics line
  prints the frame size; a screenshot of it in each state would separate those three.
- **No human has watched this on a real site.** The gate's page is local and its
  browser is headless, so the scrollbar behaviour and the compositor differ from a
  windowed one. The bug was reported on real sites in a real window.
- **The tail is not free.** p95 109 ms against a 66 ms budget means one frame in
  twenty arrives late, and because the loop is serial that tick produces nothing.
  Measured cadence during a gesture: 11.9-12.5 fps against the screencast's ~30.
  That is the trade the fallback actually makes — much smaller than the one it was
  nearly made to make.
- **The gateway, both transports and the client are not exercised by this gate**: it
  takes frames from the bridge's listener. They are covered by unit tests and by
  their own gates.
- The diagnostics line's `src` field was new and has never been seen on screen.

## 7. Known defects, deliberately not fixed here

1. **`GET /live/frame?w=&h=` changes the shared page's emulated viewport with no
   restore path.** Any caller — including a probe — can resize the page the user is
   looking at. Measured: `900x1200` sets the page's `innerHeight` to 1200.
2. **The poll transport never receives the page's geometry — CONFIRMED, still open.**
   `api.ts` line 580 builds the frame response as
   `{ kind:'frame', meta, data, ...readGeometry({ kind:'frame', meta, data }) }`, and
   `readGeometry` reads `layoutWidth`/`layoutHeight`/`contentWidth` **off the object
   it was just handed**, which never carries them: the Host puts them in HTTP
   response headers, and `readLiveMeta` reads only `x-dsh-frame-id`, `x-dsh-url`,
   `x-dsh-title`, `x-dsh-viewport` and `x-dsh-frame-source`. So `readGeometry`
   returns `{}` on every frame, and two features are dead on the transport the
   desktop shell uses: the widening of a page whose content overflows, and click
   mapping by layout width. The socket transport is fine — it carries them in a
   `{t:'viewport'}` message that `pickGeometry` does read.

   **Deliberately not fixed here.** Making the geometry arrive would switch on a
   layout-changing feature for the first time on that transport, and the widen/relax
   decision has never been exercised end to end — no gate loads the real client.
   That needs its own measurement rather than a blind fix.
3. **The panel's own report is refused.** The diagnostics line reads
   `REPORT report refused`, which is `panel.tsx` writing `ok === false` from
   `reportClient`; the 403 wording in `api.ts` says the host refused a cross-site
   request. Input POSTs on the same transport clearly work, so the difference
   between the two is worth one look.
4. **`scripts/verify-ime-uplink2.mjs` and `scripts/probe-bing-curtain.mjs` read
   fixtures out of `.probe/`**, which is gitignored, so neither can run on a fresh
   clone. `verify-live-harness.mjs` also writes its artifacts there.
