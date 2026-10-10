# What we have verified, and what we have not

This exists because two rounds of the live-view rework shipped on a green test
suite that had never touched a real browser.

## The rule

**This project has no real-browser test harness.** `tests/helpers.ts` states it
as the suite's first rule: *"No Chrome, no network."* Every test is a jsdom test
against fakes and stubs.

So a green suite means **the plumbing is right**. It does not mean a person
typing into the panel will see what the test asserted. Those are different
claims, and this file keeps them apart.

Read this before trusting any statement about the live view, input handling or
IME — including the ones in this file.

## Verified against a real Chrome

Measured by driving this project's own Chrome over CDP.

| Claim | How it was measured |
|---|---|
| Chrome restarts once to match a 1.5× display, and the restart costs ~2.95 s end to end | Timed across kill → exit → launch → reconnect → reopen → first painted frame |
| An IME commit produces `compositionend`, then one non-composing `input`, and the field keeps the text | A page recording every composition and input event |
| An IME cancel discards the composed text | Same recorder, empty composition and nothing after |
| **A React 18 controlled input takes it** — `onChange` fires, state follows, the DOM keeps the value | React 18 UMD build, real controlled `<input>` |
| Insert-then-Enter ordering | The page submits on Enter's **keydown**, so the Host inserts first and sends Enter second; a client-sent Enter can arrive first and submit an empty box |
| `paste` carries the real clipboard content | Measured event payload |
| The page's own cursor can be sampled without injecting anything | `Runtime.callFunctionOn`; no script is added to the page, so frame rate is unaffected |
| **The frame is `innerWidth`, not the layout viewport** | Real Chrome at 1.5×: `window.innerWidth` 542, `documentElement.clientWidth` 527, `cssLayoutViewport.clientWidth` 526, `documentElement.scrollWidth` 960, screencast frame 813×1224 (= 542 CSS px), `metadata.deviceWidth` 542. The 16px gap is exactly the vertical scrollbar. Measured by host-stream |
| **Frames are in device pixels** | 813 ÷ 1.5 = 542, above. The client's `pageExtent` divides the frame by the ratio rather than reading it as CSS pixels |
| **Click mapping uses the layout viewport when the Host reports one** | With `x-dsh-layout-width`, a click at the right edge of a 527 box lands at 527. Without it the same click lands at 542 — inside the scrollbar, and those are the clicks nearest the right edge. Both are pinned; the second is kept deliberately as the fallback for a Host that sends no header |
| **Scaled mapping after widening** | Box 564 CSS px, dpr 1.5, layout width 1200, frame 1800 device px. The centre of the box maps to **600** in page CSS pixels; the right edge to 1200 |

## Excluded, and on what grounds

| Suspect | Why it is ruled out |
|---|---|
| **Click landing is offset** — which a user describes as lag, because a miss looks exactly like "nothing happened" | **Structural, not sampled.** `pagePoint` is the only thing in `src/client` that turns a pointer position into page coordinates, and all five call sites — pointerdown, pointermove, drag flush, pointerup, wheel — pass the whole `LiveSocketFrame`. There is therefore no second path that could bypass `layoutWidth`, and it is preferred over any inference from the frame's pixel size. Verified across the three states where frame size and layout width disagree: a dpr switch, the widening transition, and the 250 ms geometry-timeout fallback. Only the last is imprecise, by the scrollbar's width, on the right edge alone |
| Input latency | Measured end to end on the Host: 22.6 ms median, 27.7 ms p95 — below the threshold where motion reads as lag |

Swept, not sampled: with a layout viewport present the landing point is independent of both frame size and device ratio, across 5 ratios × 5 frame widths. The sweep exists because a sample only proves the values someone thought to pick.

## Measured on the Host side, not here

`runtime-verify`'s numbers on a real Chrome. **This repository cannot reproduce them** — `tests/helpers.ts` states the suite is "No Chrome, no network" — so they are recorded as measured elsewhere and *not* independently confirmed.

| Observation | What it implies, and what is still open |
|---|---|
| A local light page runs rAF at ~240/s; the mirrored picture arrives at 29.8–30.5 fps | The picture is capped far below what the page can paint. Raising quality did not move it (bytes grew 2.5×, fps did not), nor did the flags tried |
| **None of that is ours.** `ScreencastBridge` is constructed with `{ quality: 85 }` and nothing else; `everyNthFrame` is plumbed through to `Page.startScreencast` but **never set anywhere** | So the cadence is Chrome's, not a reduction we asked for. Note `everyNthFrame` can only *lower* it — nothing in CDP raises Chrome's screencast cadence |
| 29.8–30.5 sits almost exactly on 30 Hz | **The experiment still worth doing:** the browser runs `--headless=new`, and a headless compositor has no real vsync. A figure that close to a 30 Hz divisor looks more like a locked cadence than like "as fast as the page paints". Running the same page **headed** and comparing separates "Chrome's screencast ceiling" from "a headless artifact" — and it is cheap |

## Asserted here only

Real DOM, fake everything underneath. Correct as far as the wiring goes;
unproven against a real browser.

| Claim | Why it is only asserted |
|---|---|
| The client never sends an Enter of its own for the typing strip | Pinned by a spy on the input route; the ordering claim itself is the real-Chrome row above |
| Input forwarding: every button, modifier mask, click coordinates, wheel normalisation, shortcut keys carry no `text` | Dispatched at a mounted surface; the resulting page behaviour is Chrome's, not ours |
| Wheel coalescing loses no distance | Measured in the loop; whether Chrome *scrolls* smoothly from coalesced deltas is a browser question |
| The viewport handshake: no degenerate `1×1` hello, no mid-animation hello | `getBoundingClientRect` is mocked, so the animation itself is not exercised |
| Request floor and failure backoff | Fake timers against a fake Host |
| Auto-reveal, the settings write path, the diagnostics toggle | jsdom throughout |

## Known not to be true, and why

Stated plainly so nobody re-litigates it:

- **You cannot see where composed text will land while choosing candidates.** The
  candidate window is drawn by the operating system in the DSH window; the caret
  is in the mirrored page. Different coordinate spaces. Not fixable here, and not
  a bug — it is what mirroring a page means.
- **The cursor shape arrives on the input round-trip**, so it is only as fresh as
  the last pointer movement the Host sampled. Deliberately not sampled more often:
  a round trip per move would hand back the latency the screencast removed.
- **`/text` verification is best-effort.** The typing strip checks whether the
  text it sent appears in the page's first 20 000 characters. A "not found" means
  not found in that window, not that the insert failed.
- **The first frame can be up to 250 ms late, and only on the socket.** The Host  sends the frame and the geometry that explains it as two messages, and the
  client holds a frame only until `LIVE_GEOMETRY_TIMEOUT_MS` (250 ms) for the
  second one. A Host that sends both never waits — the geometry is usually there
  first — so this is a fallback, not a cost. It exists because a Host that sends
  only frames (an older one, or one that never measured the page) would
  otherwise hold that frame for ever, which is a blank panel rather than a
  slightly-off click. Once the timeout expires the client stops waiting for the
  rest of the connection: a wait repeated on every frame is not caution, it is
  permanent latency. **If you ever see the first frame land noticeably late,
  this is why.** A geometry that arrives *after* the frame was shown is applied
  straight away rather than waiting for the next redraw.

## Not yet attempted

- Whether the remote caret can be measured well enough to anchor the typing
  strip at the right screen position. No answer yet; `getBoundingClientRect` on
  an input gives the whole field, not the caret, and `querySelector` does not
  pierce shadow roots.
- Whether a page popup (`window.open`, `target=_blank`) surfaces usefully. The
  click is forwarded faithfully; what the sidebar then shows is the Host's call.
