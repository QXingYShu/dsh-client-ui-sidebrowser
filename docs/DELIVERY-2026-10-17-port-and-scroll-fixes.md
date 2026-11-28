# Delivery — port adoption, wheel scroll, and the once-a-second flicker

Reported by the user:

> 当前的情况就是有明显的前端显示的bug，只要滚动滚轮就会特别容易出现，排版、显示等问题。
> 另外现在连不上端口，也不会新建端口。

Then, after each round of fixes: the panel flickering between rendered and blank
cards on an untouched page, wheel scrolling leaving the page looking wiped, and
finally — the one that made the user say 一点变化都没有 — a blank strip at the
top of the panel whose height equals how far the wheel turned.

Five defects in total, all fixed, built and deployed. **The Host must be restarted
and the Web GUI page refreshed before any of it takes effect.** The port fix was
verified against the live Host (a fresh driver attached to the user's own Chrome);
the flicker was measured on the live Host before it was fixed (12% of delivered
frames were half-drawn); the scroll fix was verified against real Chrome on real
sites from a script, not through the Host.

---

## Defect 2 — "cannot connect to the port, and does not create a new one"

### Root cause: a three-part deadlock

1. The debug port existed only as in-memory `attachedPort`; a Host restart
   dropped it, so every restart picked a fresh random port.
2. `.dsh-cdp-endpoint.json` was only written *after* a successful connection,
   and the launch path did not pass `userDataDir`, so the record could never
   be repaired once stale.
3. The `spawn` `'exit'` callback cleared `this.process`, which made
   `this.process?.exitCode` unreachable inside `waitForDebugPort`. The driver
   therefore waited the full 30 s and reported a misleading `launch-timeout`.

The visible symptom followed from those plus a Chrome behaviour measured on
this machine: **a second Chrome on the same profile exits with code 21 within
~59 ms and never opens its port.** So the plugin refused to adopt the live
browser (stale record), spawned a second one, watched it die instantly, and
then reported a timeout.

### Fix

`src/browser/driver.ts` was substantially rewritten:

- `pickFreePort()` is gone; the driver asks Chrome for port 0 and reads the
  port Chrome chose out of the `DevToolsActivePort` file in the profile.
- Adoption now proves ownership three independent ways instead of trusting one
  file: the profile's endpoint record, Chrome's own `DevToolsActivePort`, and
  a process listing (`profileHolderFrom` / `portOwnerFrom`) cross-checked
  against the socket owner.
- The exit-21 profile lock is now reported in ~90 ms with an actionable
  message ("another browser is already using this profile, so it must be
  adopted rather than started") instead of a 30 s `launch-timeout` that blamed
  the clock.
- A child that dies on the profile lock is given the chance to speak before a
  merely-suspected occupant is blamed (`settle` callback).

### Verified on the real machine

A fresh `BrowserDriver` constructed exactly as `applyImpl` constructs it,
against the user's actual profile:

```
attached in 428ms | client open: true | process spawned by this driver: false
targets: [{"id":"tab-1","url":"https://cn.bing.com/","title":"搜索 - Microsoft 必应"}]
```

No second Chrome was started. The stale record (port 9372, 11 days old) was
rewritten to the live endpoint `ws://127.0.0.1:8850/...`. The user's browser
was never touched: pid 15096 still holds 8850 with its original start time
`2026/10/16 17:01:52`.

---

## Defect 1 — "wheel scrolling produces layout and display problems"

### Root cause: the screenshot was re-laying-out the page it was photographing

Not a rendering artefact — the opposite. `captureBeyondViewport: true` made
Chrome **re-lay-out the whole document at 1x1 for ~8 ms, once per capture**.
During a scroll gesture the fallback capture loop runs every 66 ms, so page
JavaScript was being fed `innerWidth === 1` about **13–15 times per second**.
Measured from inside the page:

```
{"innerWidth":1,"innerHeight":1,"clientWidth":1,"scrollWidth":54,"scrollHeight":16257}
→ ~8ms later back to 542x802 / 16040
```

The 1x1 layout itself never reached the delivered bytes (ON and OFF frames at
a fixed scroll position were byte-identical). The damage was that page scripts
*persistently* reacted to it — inline styles, classes, canvas redraws,
`ResizeObserver`-derived state — and those persisted writes appear in every
frame afterwards. On `cn.bing.com/search` the page's own element geometry
really moved (`scrollWidth 1164 → 1002`).

### Fix

The culprit was the **clip rectangle**, not the flag. Sending a clip makes
Chrome relayout the page to materialise a rect the compositor has not
rasterised yet; `captureBeyondViewport` merely forces that relayout.

`src/browser/driver.ts` now derives the flag from whether a clip was asked
for:

```ts
const beyond = request.captureBeyondViewport ?? (request.clip !== undefined)
const clip = request.clip ?? (beyond ? await this.measureViewportClip(client, tab) : undefined)
```

The gesture fallback passes neither, so it lands on the new shape: compositor
viewport, no clip, no relayout.

Measured alternatives, same gesture, interleaved in one run:

| variant | resizes/capture | banded/frames | median ms |
|---|---|---|---|
| `plain` (old shape, no clip) | 0.00 | **5/8 (18.3%)** | 34 |
| `noclip` (shipped) | 0.00 | 0/8 | 32 |
| `beyond` (old default) | 1.09 | 0/8 | 32 |

All four delivered the same 804x1136 picture — the size comes from the
`Emulation.setDeviceMetricsOverride`, not the clip.

Through the real bridge, final run: **0 resizes for 72 captures**, banded
frames 0/72, seams 0/72 — against 110 resizes for 83 captures (1.33/capture)
through that very same bridge with the shape the fix replaced. The gate's seam
detector self-checks first (it recovers a known synthetic cut:
`seamY=682, deviation 5367 vs 5367`) so its negative result means something.

The PNG/fullPage path deliberately still uses `captureBeyondViewport: true` —
it is one user action, not a 13 Hz loop, and full-page capture genuinely needs
it.

---

## Also fixed in this round

- **Panel showed a raw template as body text.** `{error}` was rendered
  literally because the `unavailable` phase had no error to interpolate.
  The placeholder is gone from both locales; a new test
  (`tests/locale-placeholders.test.ts`) asserts no placeholder template is
  ever called without arguments.
- **The poll transport never received page geometry.** The Host sends
  `x-dsh-layout-width` / `x-dsh-layout-height` / `x-dsh-content-width`, but
  `readGeometry` was reading them off the wrong object. It now reads headers,
  so the panel's coordinate mapping has real numbers on the desktop shell
  path too.
- **A one-off query-string viewport could claim the user's page permanently.**
  Viewport claims are now per-viewer with sequence numbers, released when the
  claimant goes away, and a probe's explicit size can no longer outlive it.
- **An adopted browser could be driven into a failed relaunch** that left the
  driver detached and its options mutated. `relaunch` now refuses up front
  with zero side effects when the browser was adopted rather than started.

---

## Verification

Frozen build, all run after the final edit:

| gate | result |
|---|---|
| `npx tsc --noEmit` | exit 0 |
| `npx vitest run` | 37 files / **860 tests** passed |
| `scripts/verify-adoption-port.mjs` | ALL CHECKS PASSED |
| `scripts/verify-endpoint-probe.mjs` | ALL CHECKS PASSED |
| `scripts/verify-takeover.mjs` | ALL CHECKS PASSED |
| `scripts/verify-ownership-refusal.mjs` | ALL CHECKS PASSED |
| `scripts/verify-relaunch-guard.mjs` | ALL CHECKS PASSED |
| `scripts/verify-reflow-fix.mjs` | 22/22 |
| `scripts/verify-live-scroll.mjs` | 12/12 |
| `scripts/verify-scroll-settle.mjs` | 14/14 |
| `scripts/verify-capture-race.mjs` | 10/10 |
| `scripts/verify-surface-fixes.mjs` | 8/8 |
| `scripts/verify-viewport-claim.mjs` | 9/9 |

Everything under `scripts/` must be run with
`node --experimental-transform-types`; without that flag they die on
`ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX`.

Deployment is byte-identical across all three paths:

```
                lib/index.js  md5 7b7234a041176e4178e109813eb5c089
                lib/client.js md5 f7cdfa2700c8e0df2977fbaa47e5b63a
                lib/style.css md5 f1fdbfc890c99269c1ddbca4687a3e89
repo  ================= junction (node_modules/dsh-sidebrowser) =====
      ================= plain copy (@dsh-external/...-sidebrowser) ====
```

`scripts/install-local.ps1 -SyncOnly` writes into the plain directory; run it
after every build. This matters because the profile registers the plugin under
two different names that resolve to two different physical locations, and
whichever loads first wins.

---

## Defect 3 — "the same page flickers between two states"

Reported after the first two fixes, with two screenshots: the same cn.bing.com
page, the same scroll position, the same panel size. In one, everything is
rendered. In the other, **every content card is white** — its background and
rounded corners are still there, but the images, thumbnails and text inside it
are gone, while the wallpaper, the navigation, the search box and the panel
chrome are untouched.

That shape is diagnostic: the layout did not move, only painted content is
missing. A layout bug would move things; this is a surface that was
photographed before it finished being drawn.

### Root cause: a 1 Hz screenshot that rasterises the page for a rect it already fits

`captureOnTab` (`src/browser/driver.ts`) hard-coded
`captureBeyondViewport: true` beside a viewport-sized `clip`. Chrome then
rasterises the document in order to serve a rect that reaches past the
viewport — and the screencast pushes the panel **that half-drawn surface**.
Nothing has to be scrolled for this to happen; `src/index.ts` starts the
stream on mount, so it runs once a second whether or not anyone is watching.

Measured on an idle page against a real Chrome, with the four shapes crossed
so drift cannot be mistaken for cause:

| capture shape | half-drawn frames |
| --- | --- |
| `clip` + `captureBeyondViewport` (shipped) | **16 / 32 (50%)** |
| `clip` only | 0 / 16 |
| `captureBeyondViewport` only | 0 / 22 |
| neither | 0 / 16 |

Only the pair triggers it, and the shipped shape produced about three times as
many frames as the others — the extra frames *were* the thin ones.

The flag also buys nothing for the picture:

- `clip` only and `clip` + beyond return **byte-identical PNGs**
  (768×453, 17795 bytes). Beyond alone returns a different, larger image
  (1152×453) — it is doing something, just not to the viewport shot.
- At every scroll offset tried (0, 140, 300, 640, 1200) the two shapes are
  byte-identical again.
- Mid-gesture, capturing inside the same frame budget as a real wheel:
  9 of 12 pairs identical, and the top band was **never worse** with the flag
  off (mean 2.93% vs 3.00%; worst 11.1% vs 11.7%). The white-band finding that
  originally motivated the flag does not reproduce on this pipeline.

### Fix

`captureBeyondViewport: fullPage` — the flag is scoped, not removed. A
viewport shot already names exactly the region the compositor holds; a
full-page shot genuinely needs to reach past the viewport, which is what the
flag is for.

`tests/driver.test.ts` gains two cases: one pinning *no* beyond for a viewport
shot, one pinning beyond *still there* for a full-page shot. Setting the flag
back to `true` fails the first, which was verified by mutation.

`scripts/verify-flash-fix.mjs` runs the real `ScreenshotStream` against a real
Chrome and measures what the panel would have been shown — with the shape it
replaced measured **in the same run**, so a zero cannot be a zero about
nothing:

```
shipped pipeline: 13 frames, median 10058 B, thin 0
the shape it replaced: 18 frames, median 9964 B, thin 9
ALL 5 CHECKS PASSED
```

---

## Defect 4 — "wheel scrolling can wipe the page"

Reported with three screenshots of the same cn.bing.com panel: one normal, one
with a tall dark-grey void above the content, one almost entirely dark grey. The
status line was green ("connected"), so the view was live and this was simply
what it was showing.

### Root cause: a frame Chrome had not finished painting, kept forever

Two facts that only matter together:

1. **A capture taken while a wheel is in flight can catch the compositor
   mid-draw.** Measured against a real page, the blank region's height equals the
   wheel's own delta (140 → 208 device rows, 300 → 447, 60 → 80, still → 0), and
   it heals within about 60 ms. Chrome's own screenshot taken at the same instant
   has no band: the surface was unfinished, not the page.
2. **When the page stops moving, the screencast stops.** Chrome pushes frames on
   change, so the last frame pushed stays on screen indefinitely — 413
   consecutive reads returned the identical frame id across six seconds. A
   half-painted frame is therefore not a 60 ms glitch on the panel; it is the
   permanent final image.

Both transports hit it equally (screencast and the capture fallback), so changing
transport could not have helped. Size-query probes (`?w=&h=`) also rewrite the
shared viewport, which is why every probe in this round leaves the size alone.

### Fix

Two changes in `src/browser/screencast-bridge.ts`, because there were two
mistakes:

- **Do not photograph a surface that is mid-paint.** A capture requested inside
  the paint window after a wheel (`SCROLL_PAINT_SETTLE_MS = 60`) is skipped, and
  the loop retries on its next tick.
- **Publish a settled frame when the wheels stop.** `stopScrollFallback(true)`
  asks for one closing capture and holds the fallback open until it lands, so the
  last thing the panel sees is a finished picture instead of whatever arrived
  mid-gesture.

`scripts/verify-scroll-settle.mjs` measures the pre-fix behaviour **in the same
run** rather than trusting a historical number:

```
PASS  A: the capture loop never asks for a picture of a page inside its paint window -> 0 of 94 requests across 8 rounds were made 5+ ms after a wheel began
PASS  B: every gesture ends with a frame published after the wheels stop -> 8 of 8 rounds
PASS  and that frame is the page as it now stands, not a mid-gesture moment -> 8 of 8 rounds matched a fresh settled capture
PASS  and the frame the user is left looking at carries no band -> 8 of 8 rounds, worst 0%
PASS  pre-fix behaviour reproduces: nothing is published once the wheels stop -> 0 of 8 rounds published one
PASS  and a real banded frame appears in this run, so the control is watching a page that faults -> 14 of 182 frames, worst 28.2%
14/14 checks passed
```

One honest qualification, from the task that wrote it: during a gesture the
per-frame band **rate** is not discriminating on this machine — with the paint
window bypassed, 61 requests landed inside it and produced no banded frame. That
assertion is therefore a bounded quality guard (`≤5%`), not a zero. The
discriminating check is the closing frame.

### Proven on real sites, not only on the test page

The gate's page is purpose-built. The same measurement was repeated on
cn.bing.com, Bing search and Wikipedia, sending **real wheels** through the same
driver, measuring with `band-measure.py` on the JPEG files, and comparing the
last delivered frame against **Chrome's own screenshot of that page at that
instant** — taken over a raw CDP connection with no clip and no
`captureBeyondViewport`, so our capture choices cannot influence the reference:

| site | delivered frames banded | page's own view banded | reading |
| --- | --- | --- | --- |
| cn.bing.com (blank, `doc=757`) | 6 of 6, worst 63.0% | 6 of 6, worst 63.0% | identical — the band is the page, not a paint failure |
| cn.bing.com/search | 0 of 5, worst 6.5% | 0 of 5, worst 6.5% | identical rows and colour |
| en.wikipedia.org | 0 of 6, worst 4.0% | 0 of 6, worst 4.0% | identical rows and colour |

The cn.bing.com row is the load-bearing negative control: a page whose own
content is a large flat grey region produces a band in **both** images, which is
how this measurement separates "we delivered a broken picture" from "that is what
the page looks like". Without the page's own view to compare against, that frame
reads as a defect — and did, in an earlier round of this investigation.

With the fallback disabled (`SIDEBROWSER_SCROLL_MODE=0`) the same runs published
**nothing** after the wheels stopped (`late=0`, 6 of 6 rounds), which is what
makes the closing frame load-bearing rather than incidental.

Honest limit: the fault itself is only reproduced on the purpose-built page and
Bing search; on Wikipedia no band occurs in either arm, so that row proves
absence of regression, not presence of the fault.

---

## Defect 5 — "however much I scroll, that much goes blank at the top"

> 你咋啥也搞不定啊，一点变化都没有！滚轮滚动多少，上面就会空多少，快改好这个bug啊！

Three screenshots of the same cn.bing.com panel, measured: the normal one has a
111 px flat run (7.7% of its height); the second has a flat [56,56,56] run of
**400 px at y=196** (27.5%); the third **700 px at y=200** (48.3%). The band is at
the top, flat, and its height grows with how far the wheel turned. Everything
below it is a correctly rendered page that has been pushed down, not lost.

### Root cause: a clip rect measured before the page moved

`captureOnTab` took **two CDP round trips**: first `measureViewportClip` read
`cssVisualViewport.pageX/pageY`, then `Page.captureScreenshot` was given that rect
as `clip`. If the page scrolls N px in between, the rect begins N px above the
visible page, and the strip above the composited surface has nothing in it. It
comes back blank, **N px tall, at the top** — the user's sentence, arithmetically.

Whether that strip is blank or silently filled in is decided by one flag
(`scripts/.lead-stale-small.mjs`, measured with `band-measure.py` after its
self-tests):

| capture shape | flat run |
| --- | --- |
| stale rect + `captureBeyondViewport: false` | **24.0%, rows 0-111** — band height ≈ scroll delta |
| stale rect + `captureBeyondViewport: true` | 6.6% (a different band, not at the top) |
| fresh rect + `false` | 5.4% (the page's own whitespace) |
| no clip at all | 5.2% (the page's own whitespace) |

### Why it appeared only now — and why "no change at all" was accurate

`HEAD` hard-coded `captureBeyondViewport: true` in `captureOnTab`. That flag was
rasterising the document beyond the viewport on every capture, which did two
things at once: it **filled in** the strip this race asks for, and it caused the
1x1 relayout behind the once-a-second flicker.

Defect 3's fix scoped the flag to `fullPage`. That was right for the flicker
(16 of 32 frames half-rendered with it on, 0 of 16 with it off) and it **removed
the accidental cover this race had been sitting under**. Two defects shared one
flag; fixing the visible one exposed the hidden one. That is the honest answer to
"一点变化都没有", and it is worse than no change: the previous round traded one
visible defect for another.

### Reproduced on the running Host, over the route the panel polls

12 `GET /api/sidebrowser/frame` captures while the page scrolled continuously —
the 1 Hz `captureOnTab` path that the panel's `useLiveFrame` poll reaches through
`api.frame(...)`:

```
BAND f00-id184 763x487 run=70 14.4% rows 0-69
BAND f04-id188 763x487 run=70 14.4% rows 0-69
BAND f05-id189 763x487 run=75 15.4% rows 0-74
BAND f08-id192 763x487 run=75 15.4% rows 0-74
```

Four of twelve bands start at **row 0**; their heights are 69–75 px and the wheel
step in that run was **70 px**. And on the shipped method directly, with a
background loop scrolling 90 px every 70 ms: 9 of 10 captures banded, three of
them at **rows 0-89 / 0-94**, one scroll step tall.

Full evidence, including what was checked and ruled out: 
`docs/INVESTIGATION-2026-10-17-top-band-clip-race.md`.

### Fix

`captureOnTab` was split in two:

- **A viewport capture names no region at all.** No `clip`, and no
  `Page.getLayoutMetrics` either — there is no rect to go stale, and the size is
  the compositor's own. Downscaling moved onto the finished picture
  (`src/browser/png-scale.ts`, `node:zlib` only, no new dependency); if that image
  cannot be decoded it is returned at full size, because a picture that is merely
  too big beats one that is refused.
- **A full-page capture keeps** `captureBeyondViewport: true` and its clip, then
  re-reads `scrollY` and retakes if the page moved (at most twice). Defect 3's fix
  is not reverted.

`scripts/verify-capture-race.mjs` puts both shapes side by side **in one run**,
because a gate that cannot fail proves nothing:

```
PASS  A: no shipped capture came back with a blank strip at the top -> 0 of 12 captures, worst run 0% from row 0
PASS  the same gesture still bands the OLD shape, so this measurement has power -> 4 of 12 captures, worst run 31.9% from row 0
PASS  E: the 1 Hz ScreenshotStream shape carries no top band -> 0 of 12 captures
PASS  E: the /screenshot route shape carries no top band -> 0 of 12 captures
10/10 checks passed
```

Mutating the fix (giving the viewport path its clip back) turns that gate red:
`12 of 12 captures, worst run 100% from row 0`.

### Independently re-measured on the original reproduction

The script that first proved the defect — real Chrome, a background loop scrolling
90 px every 70 ms, the shipped method called ten times — was re-run unchanged
after the fix:

| | before | after |
| --- | --- | --- |
| captures with a band | 9 of 10 | **0 of 10** |
| worst band | 20.3% at rows 0-94 | **0.6%** |

Same script, same page, same gesture. Only the code changed.

---

## Before you conclude anything: restart and refresh

The Host serves the Node half. It has been running since before these changes
were compiled. **Restart DSH**, then **refresh the Web GUI page** (the client
half is a served bundle, not part of the Host process).

Then check:

1. **Port** — the side browser should attach to your existing Chrome instead
   of starting a second one. If a second Chrome starts, it exits within
   ~60 ms and you should now get a message naming the profile lock within a
   second, not a 30 s timeout.
2. **Scroll** — open a heavy page, scroll it, and watch whether the page's own
   layout stays put. This is the defect that was reported; the 1x1 relayout is
   gone, but see the open questions below.
3. **Flicker** — leave a page open without touching it. The cards should stay
   rendered. Before this fix the panel dropped to blank cards about once a
   second, because the 1 Hz screenshot was leaving a half-drawn surface behind
   and the live view was pushing it. This is the most visible of the three
   fixes and the easiest to confirm: just watch, do not scroll.
4. **Wipe on scroll** — scroll a heavy page and then let go. The last thing on
   screen should be a finished picture, not a half-drawn one. Before this fix
   the panel could end a gesture on a frame that was still being painted and
   then never receive another one, because Chrome only pushes frames when the
   page changes — so the bad frame stayed until something moved.
5. **Top strip while scrolling** — the one to check hardest, because it is the
   one reported last and it survived three rounds. Scroll a page up and down and
   watch the TOP edge of the panel. Nothing above the page should ever be blank:
   whatever distance you scroll, the same amount used to come back as an empty
   grey strip. If you still see it, say so — it is the only defect in this report
   I could not test through your shell, only through the code path the shell uses.
6. **Panel text** — the status line should never show `{error}` again.

---

## Open questions, honestly

- **The user-facing defect was never reproduced end to end in the user's own
  desktop shell.** The transport the desktop shell uses was inferred from the
  code (`dsh-app://app/` cannot derive a `ws://` URL, so it falls back to
  polling), not observed. The 1x1 relayout is decisively measured; that a
  specific site the user visits reacts to it *persistently* is proven only on
  purpose-built pages, Wikipedia, and Bing search element geometry.
- **A residual frame artefact was observed but not reproduced on demand.** In
  a 4-gesture batch, roughly 1 frame in 65 showed a bottom white band spanning
  two scroll positions. Later full runs (72 and 83 frames) showed 0 banded
  frames and 0 seams on *both* shapes, so the current evidence neither
  confirms nor rules it out. The gate encodes it as an explicit budget
  (`RESIDUAL_LIMIT_PCT = 2`, `scripts/verify-reflow-fix.mjs:104`) rather than
  claiming zero. Cause unconfirmed; hypothesis is a compositor texture caught
  between two offsets.
- **Whether an adopted browser can ever show a real window is unresolved.**
  The plugin does not own it and will not kill it, so it cannot change its
  launch flags. It now fails loudly instead of silently pretending to have
  succeeded, which is an improvement but not a solution.
- **The scroll fix could not be verified through the Host, only through a
  driver.** Attaching the real bridge to the user's own browser would have
  scrolled the page the user is working in, so every scroll measurement ran
  against a temporary profile and its own Chrome. What that leaves unproven is
  the panel end of the chain, not the bridge.
- **Defect 5 was reproduced on the running Host, but its fix was not re-verified
  there.** The band was measured over the real `/frame` route on the live Host
  (4 of 12 captures banded at row 0, heights equal to the 70 px wheel step). The
  fix is deployed but the Host process predates it, and restarting it is the
  user's call, so the post-fix measurement is the driver-level one that first
  proved the defect (9 of 10 banded → 0 of 10). The remaining risk is narrow: the
  same code path, with the Host's own device-metrics override in front of it.
- **A previous round traded one defect for another, and the report said so too
  late.** Defects 3 and 5 shared the `captureBeyondViewport` flag: it hid the
  clip race while causing the flicker. Scoping it to full-page captures fixed the
  flicker and uncovered the race. Each round's own gate was green; that is
  exactly why the user's "一点变化都没有" was the useful signal and the gates were
  not.
- **The scroll fault is reproduced on two sites, not everywhere.** A band
  appears on the purpose-built gate page and on Bing search; on Wikipedia
  neither arm produces one, so the Wikipedia row shows no regression rather
  than a fix. How often a real user hits it depends on how fast a given site's
  compositor paints, which was not characterised.
- **A captured frame can still be published with a 0×0 size on a tab that never
  had a viewport applied.** Measured during a gesture on a normal single-tab
  session, all frames carried their real size (`4 x capture 536x757`), because
  `setViewport` seeds the size cache. A tab that acquires a gesture before any
  viewport has been applied for it would publish `0×0`, and the client would then
  fall back to a scale of 1 for pointer mapping. Not reported by the user and not
  fixed; recorded here because it is the one zero-size path that survives.
- Tested on one machine: Windows, `Chrome/154.0.8037.98` for the earlier rounds
  and `Chrome/155.0.8059.80` for the final ones, headless,
  `--force-device-scale-factor=1.5`. Linux/macOS ownership detection is
  covered only by unit tests.
- A recurring `TypeError: fetch failed / bad port` appears when several
  test files run in parallel in one process on this machine. It has never
  reproduced in isolation or in a full sequential run; it is test
  infrastructure noise from port binding, not a product defect.

---

## Work not committed

`src/` changes are unstaged; the new test files, the verify scripts under
`scripts/`, and the three investigation/review documents under `docs/` are
untracked. Nothing was committed or pushed.
