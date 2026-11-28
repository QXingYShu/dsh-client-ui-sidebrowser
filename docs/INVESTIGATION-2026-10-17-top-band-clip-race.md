# Investigation — "however much I scroll, that much goes blank at the top"

Reported by the user (2026-10-17, after three earlier rounds of fixes), with three
screenshots of the same cn.bing.com panel:

> 你咋啥也搞不定啊，一点变化都没有！滚轮滚动多少，上面就会空多少，快改好这个bug啊！

Three screenshots, measured:

| shot | panel region | flat dark run | share of panel height |
| --- | --- | --- | --- |
| A (normal) | 1147x1437 | 111 px | 7.7% |
| B (banded) | 1153x1452 | 400 px at y=196, colour [56,56,56] | 27.5% |
| C (banded) | 1129x1450 | 700 px at y=200, colour [56,56,56] | 48.3% |

The band is at the TOP, it is a flat grey, its height grows with how far the wheel
turned, and everything below it is a correctly rendered page — shifted down, not
missing. That shape is diagnostic.

## Root cause: a clip rect measured before the page moved

`captureOnTab` (`src/browser/driver.ts:4084`) takes **two CDP round trips**:

1. `measureViewportClip` reads `cssVisualViewport.pageX/pageY/clientWidth/clientHeight`.
2. `Page.captureScreenshot` is called with that rect as `clip`.

If the page scrolls N px between the two, the clip rect begins N px above the
visible page. The strip above the composited surface has nothing in it, so it
comes back blank — **N px tall, at the top**. That is the user's sentence
reproduced arithmetically.

Whether the strip is *blank* or *filled in* is decided by exactly one flag:

```
stale rect + captureBeyondViewport:false -> 743x467 run=112 24.0% rows 0-111   <- top band, height ~ delta
stale rect + captureBeyondViewport:true  -> run=31   6.6% (some other band)
fresh rect  + captureBeyondViewport:false -> run=25   5.4%  (the page's own whitespace)
no clip at all                            -> run=25   5.2%  (the page's own whitespace)
```

Script: `scripts/.lead-stale-small.mjs`, measured with `scripts/band-measure.py`
after its self-tests pass.

## Why it appeared only now

`HEAD` hard-coded `captureBeyondViewport: true` in `captureOnTab`
(`git show HEAD:src/browser/driver.ts` line 3119). That flag was rasterising the
page beyond the viewport on every capture, which:

- hid this race, by filling in the strip the stale rect asked for, and
- caused the *other* defect — a 1x1 relayout once per capture — which produced the
  half-drawn surfaces behind the flicker.

The flicker fix (task-13) scoped the flag to `fullPage`. That was correct for the
flicker (measured: 16 of 32 frames half-rendered with the flag on, 0 of 16 with it
off) and it **removed the accidental cover the race had been sitting under**.

So the user's "一点变化都没有" is exactly right, and worse than that: the previous
round traded one visible defect for another, because the two shared a flag.

## Reproduced on the running Host, through the route the panel polls

`scripts/.lead-host-frame-race.mjs` — scrolls the page continuously and takes 12
`GET /api/sidebrowser/frame` captures, which is the 1 Hz `captureOnTab` path the
panel's `useLiveFrame` poll uses (`api.frame(...)` -> `/frame`):

```
BAND f00-id184 763x487 run=70 14.4% rows 0-69
BAND f04-id188 763x487 run=70 14.4% rows 0-69
BAND f05-id189 763x487 run=75 15.4% rows 0-74
BAND f08-id192 763x487 run=75 15.4% rows 0-74
```

Four of twelve bands start at **row 0** with heights 69–75 px. The wheel step in
that run was **70 px**. The band's height is the scroll step, at the top of the
frame, delivered over the real route.

Also reproduced on the shipped method directly (`scripts/.lead-race.mjs`, 10
captures while a background loop scrolled 90 px every 70 ms):

```
BAND race-00.png run=90 19.3% rows 0-89
BAND race-03.png run=90 19.3% rows 0-89
BAND race-08.png run=95 20.3% rows 0-94
```

Nine of ten captures were banded; three of them at row 0 with a height equal to
the scroll step.

## What is NOT the cause (checked, so nobody re-checks it)

- **Not the viewport being rewritten.** 25 seconds of observation, one layout
  state, 51 transitions into the same size, no oscillation.
  (`scripts/.lead-viewport-watch.mjs`.)
- **Not the screencast surface size.** Arming at 512x302 and then changing the
  viewport to 753x800, 400x300, 496x286 produced frames at exactly those sizes
  every time (`scripts/.lead-rearm.mjs`). The 768x453 / 744x429 alternation seen
  on the live Host is Chrome's own surface at 1.5x DPR plus the scrollbar, not a
  stale arm.
- **Not the page being scrolled past its own end.** The page reports
  `scrollY=1028, doc=1846, innerHeight=818`; it is inside its range.
- **Not a missing frame after the gesture.** Six flick rounds, every one published
  a final frame, and every final frame measured 0.4% flat (the page's own edge).
  The band is not a stuck last frame — it is delivered and then replaced by
  something equally banded while the wheel is moving.

## Why the earlier fixes did not help

Each earlier fix was real and verified, and none of them touched this:

| round | defect | fix | why this one survived |
| --- | --- | --- | --- |
| 1 | port adoption | ownership proofs, DevToolsActivePort, process listing | unrelated subsystem |
| 2 | 1x1 relayout per capture | no clip for the gesture fallback | the gesture path never used a clip |
| 3 | once-a-second flicker | `captureBeyondViewport: fullPage` | **this is what exposed it** |
| 4 (this) | top band equals scroll distance | clip must not be used for a viewport shot | — |

The honest lesson: rounds 3 and 4 were the same flag seen from two sides, and
fixing the flicker without asking what the flag had been masking is what produced
"一点变化都没有".

## Fix

Dispatched as team task `task-15` to `port-fixer`:

1. A viewport capture must not use a clip rect at all. The compositor viewport
   **is** the visible region; there is no rect to go stale, and its size is
   exactly the layout size.
2. Where a clip genuinely is needed (full-page), verify `scrollY` did not change
   across the capture and retake at most twice.
3. `captureBeyondViewport: fullPage` must not be reverted — that would restore
   the 1x1 relayout and the once-a-second flicker.
4. The gesture fallback must keep passing no clip.

Acceptance requires a same-run control: the new shape must produce **zero**
top-anchored bands across at least 10 captures during continuous scroll, while the
old shape in the same script must still produce one — otherwise the measurement
has no power.
