# What we have verified, and what we have not

This exists because the live-view rework shipped real defects on a green test
suite that had never touched a real browser, more than once.

## v0.2.0 window handoff

Run `pnpm run verify:window-handoff` on a desktop with Chrome/Edge available. It briefly opens a native window using a disposable profile and a loopback-only fixture. It checks a persistent cookie and five tab IDs, names, owners, sharing flags and selection through both mode changes. It does not test acceptance by any third-party site or completion of any security challenge.

## The rule

**The `tests/` suite has no real-browser harness.** `tests/helpers.ts` states it
as the suite's first rule: *"No Chrome, no network."* Every test there is a jsdom
test against fakes and stubs.

So a green suite means **the plumbing is right**. It does not mean a person
typing into the panel will see what the test asserted. Those are different
claims, and this file keeps them apart.

The other half is `scripts/`: gates that launch a real Chrome in a throwaway
profile and drive it over CDP. They are the only place a claim in this file is
**measured** rather than asserted, and each one prints its own count of checks,
so a claim can name the gate behind it. A claim with no gate behind it is in the
sections below, marked as what it is.

Read this before trusting any statement about the live view, input handling, IME
or the agent tools — including the ones in this file.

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

### The agent-tab gate

`pnpm run verify:agent-tabs` — `scripts/verify-agent-tabs.mjs`, **64/64 checks
passed** on a headless Chrome it launches itself, in a temporary profile it
deletes on the way out.

It exists because `tests/agent-tab-ownership.test.ts` drives the same five tools
against a **fake** driver, and a fake driver answers *closed* whether or not a
target was destroyed. Only the real one can be asked afterwards whether the tab
is gone, which is the difference between "the tool asked the right question" and
"the tab is not there any more". Everything in the gate is production code
except the pages and the adjudication: the shipped tools, the shipped driver,
the shipped screenshot stream, and the shipped routes mounted on the gate's own
loopback port, called exactly as the Host calls them.

| Area | What was measured |
|---|---|
| Naming | A name is stored and reported while the id stays the machine handle; a derived name is the host plus the tail of the path (`127-0-0-1-two`); spaces and punctuation collapse to one hyphen (`My-Tab`); a name over the cap is **cut, not refused** (24 characters); a taken name gets `-2`; a tab answers to its name case-insensitively; no two live tabs share a name |
| Ownership | Another conversation's private tab is **absent from the listing**, which reports how many it hid — not merely refused. Read, act, close, rename, select and navigate each answer `tab-not-yours`, and the tab's name and url are unchanged afterwards, so a refusal costs nothing |
| Sharing | A shared tab is readable and clickable by another conversation and still not closeable or renameable by it; unsharing shuts the door in the same call |
| The user's tab | Opened through the panel route it carries no owner, is readable by any conversation, is refused to close with a message naming the user — and **renaming claims it**, after which the driver records the new owner and the next close succeeds |
| The cap (run with `tabCap: 2`) | The third tab of the caller trips it and the answer names the tab it closed, oldest first; that tab is then **really gone from the browser**, not just from a list; older tabs of another conversation and older tabs the user opened both survive; the cap counts only the caller's own tabs |
| `close-mine` | An unattributable call answers `no-actor` and closes nothing — the failure mode being guarded is "close everything"; a bulk close reaches exactly the caller's tabs and reports each one by name; the keep-one form leaves exactly the tab it was told to keep |
| Bad handle | `GET /tabs` answers the same tab model the tools just changed; a name no tab carries answers `tab-not-found` quoting the name and pointing at `browser_tabs {action:"list"}`; an empty url answers `bad-url` instead of opening a stray tab |

### The act gate

`pnpm run verify:act-actions` — `scripts/verify-act-actions.mjs`, **121/121
checks passed** on a headless Chrome it launches itself, in a temporary profile
and a temporary upload root it deletes on the way out, behind its own loopback
server on an ephemeral port so it can never talk to the Host you have running.

It exists because `tests/agent-act-actions.test.ts` asserts on the **driver
spy**, and a spy proves that `browser_act` passed the word `doubleClick` to
something. It cannot prove the page saw one click whose `detail` is 2 rather
than two clicks, that a context menu opened carrying button 2, or that a reload
discarded the page's state instead of leaving the document in place. Each of
those is how a shipped regression would look from the user's side, and each of
them passes silently through a mock.

The page is `scripts/fixtures/act-actions.html`: a pinned, non-scrolling layout
that writes every event it receives into a fixed evidence layer, which the gate
reads back through `browser_read` — so the read path is under test too.

| Area | What was measured |
|---|---|
| Pointer verbs | `hover` leaves a `mouseover`, no click and no focus change; `click` presses with button 0 and buttons mask 1 then 0, at detail 1; `doubleClick` is **one** click at detail 2 plus one `dblclick`, not two clicks; `rightClick` opens a context menu carrying button 2; the middle button presses with mask 4 and produces neither a click nor a menu |
| `drag` | Selector to selector and point to point both press on the source with the left button held and release on the destination; the count of button-held moves equals the requested step count (8 and 4); `steps: 0` still emits at least one move, so zero steps is not a teleport |
| `focus`, `clear`, `type` | `focus` moves `document.activeElement` **without clicking the field**; `clear` empties a prefilled input through an `input` event the page's own script observes; `type` enters the text, reports the character count, and presses Enter only when asked, with no modifiers |
| History | `navigate` loads the other layout; `back` and `forward` return to the previous and next document; `reload` discards the page's own state — the delayed markers and the event log are gone, so the document really reloaded rather than being left in place |
| `scroll`, `scrollIntoView` | `scrollY` moves by the requested delta on a document that can move and stays at 0 on one that cannot; a missing delta means 600; a negative delta scrolls back up; `scrollIntoView` leaves the element fully inside the viewport |
| `wait` | Both endings: text appearing 400 ms later and an element created 700 ms later are both observed, and a 600 ms timeout answers `ok: true, waited: false` instead of failing. A wait with neither argument answers immediately, because `readyState` is already complete — that is the documented behaviour, not a no-op |
| The ownership matrix | Another conversation's private tab refuses **all nineteen** verbs with `tab-not-yours` and its page is byte-identical afterwards; a bare `click` and a bare `drag` answer `bad-click`/`bad-drag` on that same tab, so argument validation runs before the ownership check |
| A shared tab | Interaction verbs reach the owner's page from another conversation; `navigate`, `back`, `forward` and `reload` are each still refused and the page does not move |
| Addressing | No `tabId` acts on the selected tab; an unknown `tabId` answers `tab-not-found`; a tab answers to the name `browser_open` gave it |

It does not re-prove `select`, `setChecked`, `upload`, `key` with modifiers,
`hover` by point or an element-scoped screenshot — its header says so, and the
budget went to the paths nothing had exercised. Be precise about what that
leaves: `select`, `setChecked` and `upload` appear in the matrix only as
refusals on a tab the gate does not own, so the guard is proven and the page is
not; `key` appears only in that same matrix, so a modifier bitmask arriving at
the page as `ctrlKey` and `shiftKey` is unmeasured; `hover` is driven by
selector and never by point; and every screenshot any gate has taken is
whole-page, never element-scoped. A refusal proves the refusal, not the verb.

That the gate can fail was checked before it was trusted: one assertion was
flipped to the wrong value, the run failed at it, stopped there instead of
carrying on, and exited 1 — 62 of 63 at the time, because the gate has grown
since. A gate that cannot fail proves nothing.

### The page-issues gate

`pnpm run verify:page-issues` — `scripts/verify-page-issues.mjs`, **29/29
checks passed** on a headless Chrome it launches itself, in a temporary profile
it deletes on the way out, behind its own loopback server that answers a 412
with a real body.

It exists because `tests/page-issues.test.ts` fires **synthetic** CDP events
into the log, which proves the log sorts events and proves nothing about whether
Chrome sends them. Every claim in it needs a real request to a real server:
that `Network.enable` on a flat session makes that session report its own
page's traffic; that the response body — where a business code like 244001
actually lives — is still readable when the tool builds its answer; that a
refused connection is reported as a failure carrying no status code, which is
the one shape a status-code rule cannot see; and that an `alert` is answered
from inside the event handler early enough that the renderer is not wedged.

| Area | What was measured |
|---|---|
| The quiet case | `browser_open` and a click that caused nothing return **no `pageIssues` key at all** — not an empty object, not null. The common case pays nothing for the feature |
| A failure with a status | A 412 from `POST /api/fail` arrives on an answer with `method`, `url`, `status` and the response body containing `244001`; a short body is not marked truncated |
| Draining | The very next answer carries nothing, so a retry is never told about the attempt before it |
| A failure with no status | A connection to a closed port is reported with `errorText` (`net::ERR_UNSAFE_PORT` measured) and **no `status` field** |
| Console | A `console.error` raised inside the click handler lands on that same answer, at level `error`, with the page's own text and the document url |
| Dialogs | An `alert` opened by a click is recorded with its message and `autoAccepted: true`, **and the page runs the statement after `alert()`** — the read of `dialog dismissed` is the proof the renderer was never wedged |
| Reads | `browser_read` carries the issues too, because the read is usually the call that follows the failure |
| Late failures | A failure scheduled 300 ms after the click is absent from that answer and present on a later one — the annotation is not retroactive |

The body assertion is the one that made the feature better: the first three runs
delivered the 412 without its body twice, which is exactly the failure the gate
exists to catch — a synchronous drain loses a race with its own answer. The fix
was to wait for in-flight body reads, bounded at 250 ms, and three consecutive
runs then passed 29/29.

Two lines in it belong to timing rather than to this plugin. A synchronous
failure (a `console.error` in the click handler) lands on the answer to the
click; an asynchronous one (a 412 arriving 40 ms later) lands on the next call.
The gate's helper accepts either and asserts only that the evidence arrives, so a
slower machine cannot make it fail.

Two of its lines belong to Chrome rather than to this plugin, and are worth
recognising before one of them fails:

- **The two exact drag step counts** — 8 held-button moves for `steps: 8`, 4 for
  `steps: 4` — are the most brittle assertions in the file. They hold because
  CDP dispatches one `mouseMoved` per step, measured exact on three consecutive
  runs. If a future Chrome coalesces synthetic moves, those two lines fail first,
  and that is a browser change rather than a regression here.
- **A `browser_read` issued straight after `navigate` or `back` can still
  return the old document with `ok: true`** — measured once as the
  588-character tall document where the 848-character pinned one was due. That is
  a race in CDP, not in the tools, which is why the gate polls for the new
  document's marker instead of reading once and judging.

## Excluded, and on what grounds

| Suspect | Why it is ruled out |
|---|---|
| **Click landing is offset** — which a user describes as lag, because a miss looks exactly like "nothing happened" | **Structural, not sampled.** `pagePoint` is the only thing in `src/client` that turns a pointer position into page coordinates, and all five call sites — pointerdown, pointermove, drag flush, pointerup, wheel — pass the whole `LiveSocketFrame`. There is therefore no second path that could bypass `layoutWidth`, and it is preferred over any inference from the frame's pixel size. Verified across the three states where frame size and layout width disagree: a dpr switch, the widening transition, and the 250 ms geometry-timeout fallback. Only the last is imprecise, by the scrollbar's width, on the right edge alone |
| Input latency | Measured end to end on the Host: 22.6 ms median, 27.7 ms p95 — below the threshold where motion reads as lag |

Swept, not sampled: with a layout viewport present the landing point is independent of both frame size and device ratio, across 5 ratios × 5 frame widths. The sweep exists because a sample only proves the values someone thought to pick.

## Measured on the Host side, not here

`runtime-verify`'s numbers on a real Chrome. **This repository does not contain that harness**, so they are recorded as measured elsewhere and *not* independently confirmed — the gates under `scripts/` measure other things, not these.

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
| **Four verbs are still spy-only where the page is concerned.** `select`, `setChecked`, `key` and `upload` appear in the act gate only as refusals on another conversation's tab; no gate has driven them on a page it owns and then asked the page what changed | `tests/agent-act-actions.test.ts` has a case per verb that asserts on the **driver spy** as much as on the answer — "an action that returns `{ok: true}` having issued a subtly different command is the failure this file is for". Whether Chrome's `select` fires `change`, whether `setChecked` moves a React checkbox, and whether a modifier bitmask arrives at the page as `ctrlKey` and `shiftKey` are still the browser's answer to give. The other fifteen verbs are measured in the act gate above, and `upload` has a row of its own below |
| An upload attaches a real file to a real input | Every assertion is on a spy: `tests/agent-tab-ownership.test.ts` checks `setFileInputFiles` was called with the resolved path, and the refusal cases check it was **not** called. The production call is `DOM.setFileInputFiles` against the element's own `objectId`, so the wiring is right; whether the page's `change` handler then reads the bytes is unmeasured. The guard *is* exercised against a real filesystem — `tests/upload-guard.test.ts` builds a temporary tree with a prefix-sibling directory and links out of the root, and skips the file-link case where Windows refuses it rather than silently passing |

## Known not to be true, and why

Stated plainly so nobody re-litigates it:

- **You cannot see where composed text will land while choosing candidates.** The
  candidate window is drawn by the operating system in the DSH window; the caret
  is in the mirrored page. Different coordinate spaces. Not fixable here, and not
  a bug — it is what mirroring a page means.
- **The tab cap bounds damage; it does not reclaim anything.** Nothing tells the
  Host that a conversation ended — there is no event for it — so the cap closes
  the *oldest tab of the caller* on the next open and calls that a limit. Tabs of
  a conversation that is long gone therefore stay open until their owner opens
  another one, or you close them. It is a cap rather than a reclaimer because the
  alternative would be guessing which of two live conversations is finished.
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
