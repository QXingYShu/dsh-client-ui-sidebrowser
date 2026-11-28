# Probe record — wheel scroll, 2026-10-16: the reflow storm, and what it does and does not reach

Author: teammate `scroll-probe` (task-5). Read-only w.r.t. `src/**`; this round added probes to
`scripts/` and this file. A separate record written by the peer working the same board,
`docs/INVESTIGATION-2026-10-16-wheel-scroll-defects.md`, covers the four candidate mechanisms;
this file is the evidence behind **my own** probe and the independent cross-checks I ran against
the other probes, and it states plainly which numbers are mine.

Revision stamp for every measurement here (the tree was being edited concurrently):

```
HEAD                                     14383fa
src/browser/driver.ts                    f9e21b1f76e0785391146ab0b38eff75
src/browser/screencast-bridge.ts         8a4439e7a17dc114f1d1a78c26ab7c16
src/client/api.ts                        136da2b14516d3091f84e999cc627dac
src/host/live-gateway.ts                 4fa4d534bf9f3a5b4bcb63e27eae8de5
git status --porcelain (tracked)         M src/browser/driver.ts, M src/client/api.ts,
                                         M src/client/locales.ts, M src/host/live-gateway.ts
```

`src/browser/driver.ts` was rewritten under the probes several times during the session; every run
below re-read its md5 immediately before and after and the two matched.

---

## 1. The instrument

`scripts/.probe-scroll-frames-vs-page.mjs` (532 lines). It imports **nothing from `src/`** — the peer
was editing `src/browser/driver.ts` while I measured — so it drives its own Chrome
(`--remote-debugging-port=0` + the `DevToolsActivePort` file, `--headless=new`,
`--force-device-scale-factor`, a private `mkdtempSync(tmpdir(),'dsh-probe-frames-')` profile) over
raw CDP, and kills that browser plus deletes its profile in `finally`
(`[cleaned] chrome pid N killed, profile removed=true`).

It answers one question the earlier handoff never asked: **a wheel gesture changes the page's layout
— does that change reach the pixels the panel is handed?**

Reproduction of production conditions:

* `Emulation.setScrollbarsHidden { hidden: true }` then `Emulation.setDeviceMetricsOverride`
  (`src/browser/driver.ts`, the `setDeviceMetrics` override block) — 564x900 @ dsf 1.5.
* `Page.captureScreenshot { format:'jpeg', quality:80, fromSurface:true,
  captureBeyondViewport:<arm>, clip:{x:0, y:scrollY, width:innerWidth, height:innerHeight, scale:1} }`
  — page coordinates, mirroring `measureViewportClip` (`src/browser/driver.ts:3142`) — every
  `SIDEBROWSER_PROBE_INTERVAL` (default 66 ms, the bridge's own cadence).
* Four arms on one clock: `rest` (top, no wheel, flag ON), `parked` (scrolled, capture only, ON),
  `gesture` ON (24 × wheel `deltaY 300` interleaved with captures), `gesture` OFF (same wheel, the
  flag off), plus a `null` arm (wheel, no capture) as a drift control.

Two markers, deliberately answering different questions, because the first version of this probe
put the marker colour on `html/body` background where opaque content hid it and the self-test passed
vacuously:

* `#__probe_css` — magenta **only** from `@media (max-width:300px){...}`. A media query re-evaluates
  at layout time, so magenta inside a delivered frame means the narrow layout was really **painted**
  into those bytes.
* `#__probe_js` — cyan set by the page's own `resize` handler when `innerWidth <= 300`. A style the
  script writes **outlives** the transient layout, so cyan means the reflow reached page script and
  its result persisted — which is the shape of a real responsive page left mis-laid-out.

Every captured frame is decoded **inside the page** (`OffscreenCanvas`) and scored for magenta,
cyan, and the longest run of uniform rows (the band criterion, ported from
`scripts/band-detector.mjs`). A self-test forces the narrow marker first and refuses to report if it
cannot see it.

## 2. What the probe measured — local page (`.probe/fvp-final-lab.txt`, exit 0)

```
PASS  self-test: the marker is readable and colour-reacts to layout width
PASS  1. a captureBeyondViewport capture makes the page fire a resize, and to a degenerate width
PASS  2. the transient layout is OBSERVABLE by page JS (a resize handler fires at width <= 300)
FAIL  2b. it is PAINTED into the delivered bytes (CSS media query marker)
PASS  2c. a script-written reaction to it PERSISTS past the gesture
FAIL  3. at a fixed scroll position an ON frame differs from an OFF frame
PASS  4. captureBeyondViewport OFF leaves the page alone (control)
PASS  5. a capture does not itself move the scroll position
PASS  6. frames during the shipped gesture path advance with the page
PASS  7. while the page is MOVING, the OFF arm bands and the ON arm does not (the flag works)
PASS  8. the geometry-hash drift control does not move on its own
FAIL  9. an ON arm moves the page geometry hash and the OFF arm does not
[cleaned] chrome pid 23704 killed, profile removed=true
```

Per arm:

| arm | captures | distinct pictures | page resizes | widths at resize | CSS-painted | script-persisted | band while MOVING | geometry hash |
|---|---|---|---|---|---|---|---|---|
| `rest` (no wheel, ON) | 8 in 1625 ms | 1/8 | 9 | `[1,542]` | 0/8 | 8/8 (cyan 1.61 %) | 0 frames | unchanged |
| `parked` (scrolled, capture only, ON) | 12 in 2379 ms | 1/12 | 13 | `[1,542]` | 0/12 | 12/12 (cyan 1.614 %) | 0 frames | unchanged |
| `gesture` **ON** (shipped fallback) | 24 in 4853 ms (p50 74, max 581) | **24/24** | **26** | `[542,1]` | **0/24** | **13/24** (cyan 0.13–0.18 %) | worst 0.7 %, **0/23 ≥15 %** | unchanged |
| `gesture` **OFF** (control) | 24 in 4843 ms (p50 64, max 556) | 24/24 | **0** | `[]` | 0/24 | 0/24 | worst 37.2 %, **23/23 ≥15 %** | unchanged |
| `null` (wheel, no capture) | 0 | — | 0 | `[]` | — | — | — | unchanged |

The transient layout, verbatim, recorded **inside** the page's `resize` handler:

```json
{"t":2463,"innerWidth":1,"innerHeight":1,"scrollY":0,"clientWidth":1,"scrollWidth":54,"scrollHeight":16257}
{"t":2472,"innerWidth":542,"innerHeight":802,"scrollY":0,"clientWidth":542,"scrollWidth":542,"scrollHeight":16040}
```

i.e. for the duration of a capture the document is laid out at **1x1** — `clientWidth 1`,
`scrollWidth 54` (the widest non-collapsible content), and it even repaginates
(`scrollHeight 16257` vs the real `16040`) — then snaps back ~8 ms later.

The decisive negative, at one **fixed** scroll position (y=5614), interleaved and repeated with the
scroll position pinned by 1 ms ticks:

```
mean per-pixel diff 0.00  worst 0  bytes 222182 vs 222182      (x4 interleaved)
mean per-pixel diff 0.00  worst 0  bytes 222182 vs 222182      (x4 pinned)
```

The flag-OFF frame and the flag-ON frame are **byte-identical** at a settled scroll position. The
flag does not change what is rendered; it changes when the layout is momentarily torn down.

## 3. Same probe on real sites

| site | run file | gesture ON: resizes / widths | CSS-painted | script-persisted | band while MOVING | gesture OFF band |
|---|---|---|---|---|---|---|
| `cn.bing.com/search?q=deepseek` | `.probe/fvp-mine-bingsearch.txt` | 24 / `[542]` (no 1x1) | 0/24 | 0/24 | worst 6.0 %, 0/4 | worst 37.2 %, 3/24 (2/4 moving) |
| `en.wikipedia.org/wiki/Chromium_(web_browser)` | `.probe/fvp-wiki.txt` | 38 / `[1,542]`, 14 narrow | 0/24 | **24/24** | worst 3.9 %, **0/23** | worst 37.2 %, **23/23** |
| `www.deepseek.com/` | `.probe/fvp-ds3.txt` | 24 / `[1,542]` | 0/24 | 1/24 | worst 10.6 %, 0/4 | worst 37.2 %, 3/4 |

Wikipedia is the strongest real-site case because it scrolls freely: gesture ON produced 24 distinct
pictures with 38 resize events at widths `[1,542]` and **24/24** delivered frames carrying the
script's durable reaction, while the same gesture with the flag off produced **0** resize events and
banded **23 of 23** moving frames at exactly 37.2 %.

Two caveats this table makes visible:

* The `1x1` transient is unconditional in the capture-only arms on **every** page (`rest`/`parked`:
  9–15 resizes at `[1,542]`, every run), but during a live gesture it appeared on the local page,
  wikipedia and one deepseek run, and **not** on bing/search. What decides it is not investigated —
  it correlates with how long a capture takes (bing/search p50 62 ms; wikipedia p50 1044 ms).
* On bing/search the page's **own** element geometry moved anyway under the ON arm
  (`scrollW 1164 -> 1002`, a real 162 px layout change; the OFF arm and the null arm did not), which
  is a probe-independent change to the page the user is looking at, with the flag to blame.

## 4. The mechanism, and the line it lives on

```
src/browser/driver.ts:3703    captureBeyondViewport: true,                                  // captureOnTab
src/browser/driver.ts:3809    captureBeyondViewport: request.captureBeyondViewport ?? true,  // captureFrame

src/browser/screencast-bridge.ts:1348   if (this.scroll !== undefined) return   // screencast frames DROPPED mid-gesture
src/browser/screencast-bridge.ts:841    }, SCROLL_CAPTURE_INTERVAL_MS)          // 66 ms capture loop
src/browser/screencast-bridge.ts:876    const data = await this.driver.captureFrame({ quality: this.quality }, tabId)
```

A wheel raises the driver's scroll signal (`src/browser/driver.ts:2682` `dispatchMouse` →
`noteUserScroll()`), the bridge arms its fallback, and for the whole gesture **every** delivered
picture is a `Page.captureScreenshot`. Each such capture momentarily lays the document out at 1x1,
so the page's `resize`/`ResizeObserver` callbacks fire ~13–15 times per second for the duration of
the gesture, and any reaction the page writes durably (inline style, class, canvas repaint) stays
written. That is `check 7` and `check 2c` in one line of code: the flag that removed the band is the
thing that reflows the document.

`check 2b` failing is the important qualification, and three instruments agree on it:

* my `#__probe_css` media-query marker: **0/8, 0/12, 0/24, 0/24, 0/24** across all arms and sites;
* the peer's `.probe-scroll-resize-visible.mjs` re-run (`scripts/.probe/resize-visible.txt`):
  `page saw 28 resize events, of which 7 reported a 1px-wide viewport` → `frames showing the
  reflowed band: still 0/0, gesture 0/17`, every one of the 17 delivered frames carrying the
  resting band (`band=59`, `green=12720`), with its own positive (629 px) and negative (59 px)
  controls passing;
* the interleaved ON/OFF comparison above: byte-identical frames.

So the transient layout is real, page-script-observable, and **never committed to the captured
surface**. The user-visible damage is not "a 1x1 picture"; it is whatever a given page does
*durably* when its width is reported as 1 px — a `ResizeObserver`, a responsive breakpoint, a
column count, a chart redraw. On the pages measured here the reaction is confined to a marker
element; nothing in this evidence shows a real site visibly breaking, and nothing shows one not
breaking. That distinction is why the honest verdict is a mechanism, not a confirmed defect.

## 5. The other three candidates, as I measured them

Re-runs of the peer's probes, with the tree stable, agree with the peer's record; I list only what I
reproduced myself.

**Candidate 1 — the poll transport never receives the page's geometry — CONFIRMED, and it is the
desktop shell's transport.** `.probe-scroll-geometry.mjs` through the real `SideBrowserApi`, before
the fix landed: the Host's headers were
`{"x-dsh-content-width":"1100","x-dsh-layout-width":"564","x-dsh-layout-height":"900", …}` while
`api.liveFrame(...)` returned `geometry: {}` — `readGeometry` read `layoutWidth`/`layoutHeight`/
`contentWidth` off an object built one line earlier that carries only `kind/meta/data`
(`src/client/api.ts:580` at HEAD). Rerun an hour later, after the peer's fix, the same command
reports `geometry: {"layoutWidth":564,"layoutHeight":900,"contentWidth":1100}` and the three
"carries NO ..." checks now FAIL *because the defect is fixed*. The shipped bundle the user actually
loads still has the old behaviour: `grep -c "x-dsh-layout-width" lib/client.js` → **0**. That the
desktop shell takes the poll transport at all is code (`deriveLiveSocketUrl` returns a ws URL only
for `http:`/`https:` protocols, `src/client/api.ts:249`) plus the shell's own bundle, which contains
`dsh-app://app` 19 times.

**Candidate 2 — `/live/frame?w=&h=` rewrites the shared page with no restore — CONFIRMED.** After
six polls carrying `900x1200`, the *other* caller's page read `{w:900,h:1200,resizes:2}`; one poll
from the first caller put it back to `564x900` (`resizes:3`). The gateway grew a claim ledger and
`restoreClaimedViewport()` (`src/host/live-gateway.ts:1833`) while I measured.

**Candidate 3 — tearing / two scroll positions in one frame — NOT REPRODUCED.** The peer's seam
detector (`scripts/.probe-scroll-seam.mjs`) self-tests by splicing a frame and recovering both
offsets (`seamY=840 vs cut 840`, `deviation 7260 vs 7260`), then reports `seam=no` for **every**
delivered frame — `0/4` gesture frames on the local page, `0/19` on bing/search (`.probe/seam-mine.txt`,
`.probe/seam-bingsearch.txt`), each matching the reference at one dominant offset (worst fit 0.58).
The band criterion agrees: `worst uniform run 1.1 %, banded 0/45` (`.probe/band-recheck.txt`),
`0/69` across the peer's runs. The HANDOFF §1 tear does not reproduce with the flag in force.

**Candidate 4 — widen/retract chatter — REFUTED.** `nextLayoutWidth` latches `required` monotonically
and needs 3 identical consecutive samples behind a 1 s quiet window; with the geometry arriving as
`undefined` it never widens at all (8 polled frames → layout width 564 only), and fed an adversarial
trace alternating `contentWidth 1100/560` every 200 ms it produced **0 transitions over 40 samples**,
and a widening is never retracted by later narrow measurements.

## 6. Uncertainties (what this evidence does NOT settle)

1. **No measurement was taken inside the user's DSH desktop shell.** All numbers come from a probe
   Chrome at 564x900@1.5 through the production bridge + gateway + client code. The transport
   determination is code + docs, not an observation on his machine.
2. **Whether the user's pages react durably to `innerWidth` is unverified.** The durable reaction is
   demonstrated on a page built to have one, on wikipedia, and as a real element-geometry change on
   bing/search (`scrollW 1164 -> 1002`); the peer measured `mutations=0, layoutShifts=0` on
   cn.bing.com's landing page. Nothing here identifies a specific site the user was on when he saw
   the defect.
3. **The 1x1 transient is intermittent during a live gesture on some real pages** (present on the
   local page and wikipedia, absent on bing/search). What decides it is not investigated; capture
   duration is the only correlate observed.
4. **`captureBeyondViewport:true` is load-bearing for candidate 3.** Turning it off re-introduces a
   37.2 % uniform band in 23/23 moving frames on the local page and 23/23 on wikipedia. Any fix for
   the reflow storm has to keep that.
5. **`scripts/.probe-scroll-layout-shift.mjs` must not be cited.** Its own noise floor (two
   screencast frames of a still page differing by mean 29.1) is larger than any effect it reports,
   and its `beyondMean 0` with `beyondAll [0,0,0,0]` is `rowDifference()` returning `undefined` on a
   size mismatch, not a real zero.
6. **`check 3` and `check 9` in my own probe are uninformative on pages that stop moving.** They
   compare an ON frame with an OFF frame and move the geometry hash; on a saturated short page both
   arms produce the same frame. Read the verdict block together with `while MOVING` counts — on the
   local page and wikipedia, where the gesture kept moving, check 7 is decisive.
7. Not investigated: the second 1 Hz capture pipeline with no viewer, and the panel's own
   `pageExtent()` fallback when the dpr changes.

## 7. Re-run

```
node --experimental-transform-types scripts/.probe-scroll-frames-vs-page.mjs
SIDEBROWSER_PROBE_SITE="https://en.wikipedia.org/wiki/Chromium_(web_browser)" \
  node --experimental-transform-types scripts/.probe-scroll-frames-vs-page.mjs
node --experimental-transform-types scripts/.probe-scroll-geometry.mjs
node --experimental-transform-types scripts/.probe-scroll-seam.mjs
SIDEBROWSER_PROBE_SITE="https://cn.bing.com/search?q=deepseek" \
  node --experimental-transform-types scripts/.probe-scroll-seam.mjs
node --experimental-transform-types scripts/.probe-scroll-resize-visible.mjs
node --experimental-transform-types scripts/.probe-scroll-band.mjs
```

Plain `node` fails: these import `src/*.ts` and Node's strip-only mode rejects the parameter
properties in `src/browser/driver.ts` — the `--experimental-transform-types` flag is why every
`package.json` verify script carries it. My own probe needs no flag (it imports nothing from `src/`)
but is listed with it for consistency. Each probe starts and kills its own Chrome; none touches the
user's browser.

Raw logs: `.probe/fvp-final-lab.txt`, `.probe/fvp-mine-bingsearch.txt`, `.probe/fvp-wiki.txt`,
`.probe/fvp-ds3.txt`, `.probe/geom-recheck.txt`, `.probe/seam-mine.txt`,
`.probe/seam-bingsearch.txt`, `.probe/resize-visible.txt`, `.probe/band-recheck.txt`.
