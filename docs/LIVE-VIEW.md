# The sidebar live view: what it was, why it could not be used, what it is now

This records the rework of the panel's live view from **periodic screenshot
polling** to a **CDP screencast pushed over a WebSocket**, with input
forwarding and a viewport locked to the panel.

It is the companion to [`DSH-PLUGIN-SPEC.md`](./DSH-PLUGIN-SPEC.md), which
specifies the plugin as a whole. Where that document describes the sidebar as a
*mirror* of a host Chrome window, this one describes how the mirror is produced
and why the production method changed.

---

## 1. Why the mirror existed at all

There is no webview here. DeepSeek web, Bing, Baidu and Youdao all refuse to be
framed cross-origin (`X-Frame-Options` / `frame-ancestors`), so an `<iframe>`
cannot show them — and those are precisely the pages this sidebar exists for. The
plugin therefore drives a **real Chrome on the host** over CDP and mirrors it into
the panel, which buys the one property that matters: the user signs into DeepSeek
once, in a real browser with a persistent profile, and the agent then operates
that authenticated session.

The cost of that choice was paid in three currencies, and all three have now been
paid down.

## 2. What was wrong

### 2.1 The panel was not interactive at all

`panel.tsx` rendered the live view as a bare `<img>`:

```tsx
<img className={css.frame} data-dsh-frame="" src={frameSrc(live.frame)} ... />
```

No pointer, wheel, or key handler was ever attached to it. The panel could not
scroll, could not click a link, could not focus the search box. The only way to
make the page do something was for the **agent** to call `browser_act`, over
HTTP, against a Chrome the user could not see. "Almost cannot interact with the
page" was not a latency complaint; it was a missing feature.

### 2.2 Latency was structural, not a tuning problem

Every frame cost a full round of `GET /api/sidebrowser/frame`, and the Host
answered that request by doing four CDP calls *synchronously* before it could
reply (`screenshot-stream.ts`, `capture()`):

1. `Page.getLayoutMetrics`
2. `Page.captureScreenshot` — a full **PNG** encode of the whole viewport
3. `Page.getNavigationHistory`/title+url (`snapshot()`)
4. `Runtime.evaluate` for the first 2 000 characters of page text (`extractText()`)

…then base64-encoded the PNG into a JSON body, compared it against the retained
frame, and only then answered. The client then waited out the rest of its poll
interval before asking again — default **2 seconds** (`settings.pollInterval`).

So the shortest possible "click → see it" path was
`HTTP round trip + PNG encode + text extraction + up to 2 s of poll interval`.
Pulling the interval down to its 1 s floor made the loop more expensive without
making it interactive, which is the signature of an architecture at its limit
rather than a badly chosen constant.

### 2.3 The aspect ratio was wrong by construction, and the resolution with it

Chrome is launched with `--headless=new` and **no `--window-size`**
(`driver.ts`, `launch()`). The page therefore lays out at the headless default
**800 × 600** — a desktop-shaped viewport. The panel then rendered that 4:3 image
into a narrow, tall sidebar with `object-fit: contain`.

Two consequences, and the user reported both:

- **The ratio does not fit the sidebar.** `contain` letterboxes, so most of the
  panel is empty bands above and below a desktop-shaped page.
- **The resolution is unusable.** The page was laid out for an 800 px-wide
  screen and then displayed in roughly 400 px. Every glyph is rendered for 800 px
  and shown at half size: dense pages (search results, documentation) turn to
  grey mush. No amount of capture-scale tuning fixes this, because the page is
  being laid out at the wrong size in the first place.

`captureScale` was, meanwhile, inert: `captureScaled()` hard-codes scale `1` with
a comment explaining why, and the configured value never reached the wire.

### 2.4 PNG over JSON polling is the wrong transport

A full-viewport PNG is hundreds of kilobytes; base64 adds a third again. It was
re-sent whole, on a timer, whether or not anything had changed, and the client
had to decode it to discover that.

## 3. What it is now

Three changes, all on the CDP side of an architecture that was already correct in
its one real decision (drive a genuine browser, keep the login).

### 3.1 Screencast instead of polling

`Page.startScreencast({ format: 'jpeg', quality, maxWidth, maxHeight, everyNthFrame: 1 })`
makes Chrome **push** a frame when the page actually changes, and only then. The
Host acks each frame immediately (`Page.screencastFrameAck`), which is what keeps
Chrome producing the next one, and fans it out to every attached viewer.

This deletes §2.2 wholesale: there is no interval, no change-detection
heuristic, no PNG encode, and no text extraction standing between an action and
its pixels. An idle page costs **zero** frames — strictly better than the polling
path, which spent a full capture cycle proving that nothing had changed.

### 3.2 A viewport locked to the panel

The panel measures its own box and reports it; the Host applies
`Emulation.setDeviceMetricsOverride` so the page lays out at **exactly** the
sidebar's CSS size. The frame the panel receives is then the frame it displays,
1:1 — `object-fit: fill`, no letterboxing, text rendered at the size it is read.

This is the fix for §2.3, and it is a fix at the right layer: the page is no
longer being rendered for a screen it is not shown on.

When the last viewer disconnects the Host clears the override, so the browser
returns to its natural viewport for anyone using the real window.

### 3.3 Input, over the same socket

`pointerdown` / `pointermove` / `pointerup` / `wheel` / `keydown` / `keyup` on the
panel become `Input.dispatchMouseEvent` / `Input.dispatchKeyEvent`, carried as
small JSON text frames on the same WebSocket. Coordinates are converted from
client space to page-viewport CSS pixels by subtracting the box origin — exact by
construction under the viewport lock, with a scale fallback for a stale frame.

The panel also draws a local cursor dot on pointerdown, so input registers as
instant even before the next frame lands. That is not a trick to hide latency;
it is the honest part of the latency budget, made visible.

## 4. Wire protocol

Endpoint: a WebSocket at an exact-path HTTP upgrade on
`/api/sidebrowser/live`, registered with `ctx.webServer.registerUpgrade(...)`.
The upgrade sits behind the **same** `isTrustedSidebrowserRequest` fence as
every HTTP route: loopback socket, Host/origin equality, and a browser-signal
tripwire. Without it, any page the user visited could open
`ws://127.0.0.1:<port>/api/sidebrowser/live` and read their screen and type into
their signed-in session — the fence is not ceremony here.

**Client → Host** (JSON text):

| Message | Meaning |
| --- | --- |
| `{"t":"hello","w":cssPx,"h":cssPx,"dpr":1..2}` | panel box, on connect and on resize (debounced 150 ms) |
| `{"t":"in","e":{…}}` | one input event, `e.k === "m"` (mouse) or `"k"` (key) |
| `{"t":"ping"}` | liveness |

Mouse events carry `type` (`mouseMoved` / `mousePressed` / `mouseReleased` /
`mouseWheel`), `x`, `y`, `button`, `buttons`, `clickCount`, `deltaX`, `deltaY`,
`modifiers`. Key events carry `type` (`keyDown` / `keyUp` / `char`), `key`,
`code`, `text`, `windowsVirtualKeyCode`, `nativeVirtualKeyCode`, `modifiers`.

**Host → Client**:

- **binary** `[0x01][uint32 BE width][uint32 BE height][JPEG bytes]` — one frame
  and its true pixel size.
- `{"t":"meta","id":…,"url":…,"title":…,"phase":…}` — page identity, on connect
  and on tab switch.
- `{"t":"hello-ok","w":…,"h":…,"dpr":…}` — the metrics actually applied, after
  clamping.

## 5. What was kept

`GET /api/sidebrowser/frame` and `useLiveFrame` still exist and still work, as
the **last** resort: they are what the panel shows only when neither transport
can produce a frame at all. `browser_screenshot`, `browser_read`, `browser_act`
and the rest of the agent tools are untouched. They were never the problem; they
drive Chrome over CDP directly and are as fast as CDP allows.

## 6. Module map

| Module | Role |
| --- | --- |
| `src/browser/screencast-bridge.ts` | owns the one Chrome screencast, follows tab switches, fans frames out |
| `src/browser/driver.ts` | adds `startScreencast` / `stopScreencast` / `onScreencastFrame` / `dispatchMouse` / `dispatchKey` / `setDeviceMetrics` / `setDeviceScaleFactor` |
| `src/host/live-gateway.ts` | the WebSocket and the long poll: frame fan-out, input dispatch, viewport lock, viewer refcount |
| `src/client/panel/live-surface.tsx` | the panel's socket, its `ResizeObserver`, and its input capture |
| `src/client/panel/use-live-frame.ts` | `useLiveSocket` (both transports) and the unchanged polling hook, kept as the last-resort fallback |

## 7. Two transports, and why the second one exists

The first version shipped a WebSocket and nothing else. It passed its own
end-to-end verification against a real Chrome — and the live view was still
broken for the user, who runs the **DSH desktop app**.

That app serves the GUI from `dsh-app://app/`, not from an http(s) origin. Two
things follow, and neither is negotiable:

1. A `ws://` URL cannot be derived from the page's location, so the client had
   nothing to connect to. It fell back to the old polled screenshot, and from
   the outside "fell back" is indistinguishable from "broken interactive view" —
   which is exactly the report that came back.
2. Even with a URL in hand, the handshake carries `Origin: dsh-app://app`, which
   the trust fence refuses — correctly. Loosening that fence to accommodate one
   shell would weaken the guarantee that stops any web page the user visits from
   reading their screen and typing into their signed-in session.

So there are now two transports over one frame source, and the panel picks:

| Transport | Used when | Mechanism |
| --- | --- | --- |
| `ws` | the page is served over http(s) | WebSocket at `/api/sidebrowser/live`, frames pushed |
| `poll` | otherwise, **or** the socket has exhausted its retries | one held `GET /api/sidebrowser/live/frame`, input by `POST /api/sidebrowser/live/input` |

The poll transport is not a consolation prize. `fetch` is the one channel the
desktop shell is *known* to forward — every `/frame`, `/click` and `/text` call
this plugin already makes goes through it — and a long poll answers within
milliseconds of a frame being produced, so it lands in the same place the socket
does. Which transport is live is printed in the panel's diagnostics line,
because "the new view is broken" and "the new view was never reached" must never
look the same again.

The client keeps a 40 ms floor between poll requests. The host honours the hold,
but a transport that turns into a tight loop because a proxy answered instantly
is not a risk worth leaving to somebody else's good behaviour.

**The lesson, written down so it is not relearned:** a transport verified only
against the origin you happen to develop on is not verified. The harness for the
*fetch* transport is the one that has to stay green, because that is the path the
desktop shell takes.

## 8. What it actually measures

Two harnesses, both against a **real Chrome**, because a green unit suite proves
only that an encoder writes four little bytes in the right order:

- `pnpm run verify:live` — the WebSocket transport (17 checks).
- `pnpm run verify:live:fetch` — the fetch transport (16 checks).

Measured on a 420 × 900 panel at 1× DPR, over fetch:

| Check | Result |
| --- | --- |
| Page's own `innerWidth × innerHeight` | `420 × 900` — it laid out at the panel's size |
| Frame's real JPEG dimensions | `420 × 900` — the same box, not a letterboxed desktop capture |
| Frame size | ~17 KiB |
| Frames while the page is still | **none** — a `204` after holding 825 ms |
| `POST`ed click → changed frame on the wire | **12 ms** (the old path's floor was one poll interval: ≥ 1000 ms) |
| The click actually reached the page | yes — the page's own counter incremented |
| Page repainting at 30 Hz | **30.3 fps** — the transport keeps up with Chrome instead of sampling it |
| Last viewer disconnecting | source stopped, viewport override released (the real window is not left at panel width) |
| Request with no browser signal | `403` (`401` on the upgrade), never served |

The frame rate follows the page's own repaint rate rather than a fixed cap:
Chrome's screencast emits one frame per change, and lifting the frame-rate
flags (`--disable-gpu-vsync`, `--disable-frame-rate-limit`,
`--run-all-compositor-stages-before-draw`) changed nothing, which is the
evidence that the transport is not what limits it.

## 9. Why it was blurry, which was three faults stacked

The panel looked soft on a HiDPI screen and the obvious suspect was the JPEG
quality. It was not. Three independent faults had to be fixed together, and each
one alone leaves the picture at exactly the same size — which is why the
symptom survived being "fixed" twice:

1. **`Emulation.setDeviceMetricsOverride`'s `deviceScaleFactor` does not scale
   screencast frames.** With `deviceScaleFactor: 2`, a 750 × 658 panel produced
   750 × 658 pixels; 3 produced 750 × 658. The page believed it was on a 2×
   screen and laid out accordingly, and the frame still came back at 1×. The
   only thing that scales the frame is the process-level
   `--force-device-scale-factor`.

2. **The frame header was lying.** The package header carries the frame's pixel
   size, and the Host was filling it from the screencast `metadata`, which is
   **device-independent** pixels. Even once the frame really was 1500 wide, the
   header said 750 and the client drew it 1:1 — correctly, against a false
   premise.

3. **Chrome fixes the frame size at `Page.startScreencast`.** The bridge
   started the screencast and *then* applied the viewport override. The
   override changed the page; it could not change a surface that already
   existed. Emulation **before** `startScreencast` is the whole fix, and nothing
   in the output shows that the order was wrong — even with
   `--force-device-scale-factor=2` already in place, the frame stayed 750 × 658.

A fourth trap sits next to them: `startScreencast`'s `maxWidth`/`maxHeight`
genuinely downsample, so a cap set below the device resolution silently
produces a smaller-than-displayed picture. The driver now refuses a cap below
the device pixels and raises it.

### The cost of fixing it

`--force-device-scale-factor` is a launch flag, so a panel that first connects
on a non-1× display while Chrome is already running restarts Chrome once.
Measured: **2594 ms of blank panel**, the URL reopens, the login survives (it
lives in the profile), and **an unsubmitted composer is lost**, as are scroll
position and SPA state. At 1× it never restarts, and neither does the common
order where the panel connects before any page is opened.

Restoring the draft was considered and rejected: guessing which fields count as
a draft is guesswork, and replaying stale values into a page that has since
refetched is worse than losing them. The restart is therefore announced in the
panel's status line rather than hidden.

### Quality, once the pixels were right

With the frame actually at device resolution, quality became worth paying for.
On a dense dark text page at 1500 × 1316: q=60 → 245 kB, q=85 → 399 kB, q=95 →
620 kB — and **identical frame rates in all three**, because the rate is set by
how fast Chrome paints, not by the encoder. The panel is the only consumer of
those bytes, so the saving bought nothing. The effective quality is clamped to
85..100 rather than left at the literal that predates these measurements.

## 10. Why it flickered

Two independent causes, both invisible in the output and both once-per-second
or worse:

- **The viewport was re-applied on every poll.** The panel reports its size on
  every request, and `setDeviceMetricsOverride` with the metrics already in
  force is **not** a no-op — it invalidates layout, so the renderer reflows.
  Once a second, that reads as a heartbeat. It now applies only on a real
  change; the reported viewport keeps naming what is *in force*, not what was
  requested.
- **The source's stop decision used the client's cadence.** A 250 ms grace
  period compared against the Host's own constant, which the client cannot know
  about. A parked poll (legal for the full 3 s wait), a GC pause, or a
  backgrounded tab all crossed it — and restarting the screencast re-applies
  the device metrics, so the page jumped. Cadence is now out of the decision:
  the source stops only after the viewer count has been zero for 5 s, which a
  working client cannot produce. A closed socket, an aborted request or an
  error still releases immediately, because that is a fact rather than a guess.


