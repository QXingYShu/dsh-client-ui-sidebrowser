# REVIEW 2026-10-17 — adversarial review of the final (uncommitted) diff

Reviewer: teammate `browser-reader` (read-only; this file is the only thing written).
Scope: the whole uncommitted change set. `git log --oneline -1` = `14383fa docs: record the -32000 restart storm, its retraction, and the geometry bug`.

```
$ git diff HEAD --numstat
799  123  src/browser/driver.ts
7    0    src/browser/screencast-bridge.ts
23   19   src/client/api.ts
2    2    src/client/locales.ts
199  13   src/host/live-gateway.ts
35   14   tests/driver.test.ts
131  0    tests/live-gateway.test.ts
49   0    tests/live-surface.test.tsx
20   0    tests/screencast-bridge.test.ts
```

Artifacts re-read at these hashes/mtimes (all conclusions below are against these):

| file | md5 / mtime |
| --- | --- |
| `src/browser/driver.ts` (4477 lines) | `ea3cd4dfb8580c97935de79e765f5100` / 2026-10-17 02:51:25 |
| `src/host/live-gateway.ts` | `46a85aff37639db4f26908d1dab67ddb` / 2026-10-17 00:21:00 |
| `src/client/api.ts` | 2026-10-17 00:15:46 |
| `tests/live-gateway.test.ts` | 2026-10-17 00:21:36 |

---

## 1. Verdict

**Deliverable with two minimal fixes.** The change set is a net improvement and I could not break any of the four things it claims to fix — but the ownership-proof hardening it adds introduces a **new refusal path that rejects the browser this driver itself just spawned**, and *"adoption is impossible"* is therefore not yet reported honestly on hosts where the socket listing is unreadable.

Two defects are **new in this diff** (F-A, F-D), two are pre-existing leftovers the diff does not close (F-B, F-C), and two host-side viewport behaviours are unreachable from the panel (F-E).

---

## 2. Evidence I reproduced myself

| claim | command | actual output |
| --- | --- | --- |
| typecheck | `npx tsc --noEmit` | no output, `TSC_EXIT=0` |
| full suite | `npx vitest run` | `Test Files  37 passed (37)` / `Tests  829 passed (829)` / `Duration 15.76s` |
| seam / black band | `node --experimental-transform-types scripts/.probe-scroll-seam.mjs` | `13/13 checks passed` |
| seam detector is not blind | (self-test lines in the same run) | `{"detector":{"oneSeam":false,"twoSeam":true,"cut":840,"seamY":840,"deviation":7260}}` |
| no black band delivered | (main result) | `PASS  no delivered frame contains two scroll positions  \| 0 of 16 frames during the gesture`; `PASS  every frame matches the reference at one dominant offset  \| worst fit 0.58` |

The seam probe's own self-test (`self-test splice at 840 -> seam=true seamY=840 second=9680 deviation=7260 (want 7260)`) is what makes its negative result admissible: `band-detector.mjs` is structurally blind to *one frame holding two scroll positions*, so the spliced control had to fire before the `0 of 16` number means anything. It did.

The one line in that run that looked wrong — `page viewport values seen during the run: ["564x900","1x1","493x282"]` — is attributable to the probe's **own reference capture**, not to the delivered frames: see §3.1. `493x282` remains unexplained (see §6).

---

## 3. Counterexamples, all of them run

Every probe below used its own throwaway profile under `%TEMP%` and ended with `cleaned = true`. The user's live browser (`%TEMP%\dsh-sidebrowser-18002`, pid 15096, port 8850) was never touched, never connected to, never killed — re-verified after each run (`ProcessId 15096, CreationDate 2026/10/16 17:01:52`) and its `.dsh-cdp-endpoint.json` mtime is still `2026-10-05 23:04:54`.

### 3.1 F-A-free control: the delivered capture shape really does stop the reflow (confirms task-7)

`probe-shape-reflow.mjs` — local http fixture 6000px tall, a `resize` listener writing `innerWidth x innerHeight` into `document.title`, 6 captures per shape 120 ms apart:

```
[baseline after attach, no capture] title = 0|
[A] captureFrame({quality}) x6            -> title = 0|
[B] captureFrame({quality, clip}) x6       -> title = 10|1x1 758x482 1x1 758x482
[C] captureFrame({captureBeyondViewport}) x6 -> title = 19|758x482 1x1 758x482 758x482
[D] captureFrame({clip + beyond}) x6      -> title = 30|1x1 758x482 1x1 758x482
```

`src/browser/screencast-bridge.ts:883` (the scroll fallback) asks for `captureFrame({ quality: this.quality }, tabId)` — the A shape, **zero** resizes. So the `1x1` in the seam probe is its own `fullPage` reference capture (clip + beyond), not the delivered path.

Side finding worth keeping: `resolveNavigationTarget` accepts **only** http/https — `data:` URLs are rejected with `BrowserError('bad-url', 'only http and https URLs are allowed, got data:')`. Probes need a local http fixture.

### 3.2 F-A (new, real): an unreadable ownership listing refuses **this driver's own child**

`probe-own-browser-refusal.mjs` / `probe-own-browser-refusal-p0.mjs`, driving a real Chrome the driver spawned itself, with `setPortOwnerResolver(async () => undefined)` standing in for `netstat`/`ss` being unreadable (missing tool, no permission, minimal container):

```
[resolver=undefined (listing unreadable)] open FAILED in 646ms -> launch-failed: a browser is answering on port 18983, but 'netstat -ano' reports no owning process for it, so this driver cannot tell it apart from somebody else's br
[resolver=real netstat] open OK in 5751ms
[port=0, listing unreadable] open FAILED in 671ms -> code=launch-failed
[port=0, listing unreadable] message: a browser is answering on port 8178, but 'netstat -ano' reports no owning process for it, so this driver cannot tell it apart from somebody else's browser and will not drive it
[port=0, real netstat (control)] open OK in 5725ms
```

**The production shape (`config.port = 0`) reproduces.** The refused browser is the process the driver just spawned and holds in `watch.pid` — not a stranger.

Mechanism: `waitForDebugPort` (`src/browser/driver.ts:2228`) → `listeningPort` (`:2317`) returns undefined because `portOwnedBy` (`:2350`) is `owner !== undefined && owner === ownerPid` → `const blind = await this.ownershipUnreadable(requested, userDataDir, watch.pid)` (`:2245`) → `throw new BrowserError('launch-failed', blind)` (`:2246`), message at `:2294`. **HEAD has no such gate.**

`portOwnedBy`'s own doc (`:2332-2345`) says the direction is deliberate — *"Deliberately 'is it owned by ours' rather than 'is it owned by somebody else', so that an unreadable listing is a REFUSAL"* — and unifying that direction is right for **adoption** (never drive a stranger). What was not done is the other half: an unreadable listing must not be allowed to contradict `watch.pid`, which the driver already knows.

Minimal fix (not applied — I do not own `src/driver.ts`): in `waitForDebugPort`, when the listing is unreadable **and** the port belongs to the child we spawned (`watch.pid` alive and the child still running), keep waiting for `DevToolsActivePort`/the endpoint instead of throwing; keep the strict refusal in `tryConnect`/`adoptRunningBrowser`.

### 3.3 F-B / F-C: two adoption shapes still fall through to a doomed spawn

`probe-misrefuse.mjs` — hand-spawned port-0 Chrome, then a fresh `BrowserDriver({ port: 0, userDataDir })`:

```
[setup] live port-0 browser: {"port":12826,"path":"/devtools/browser/b41a04fe-b00a-411a-aeb4-8040168f898c"}
[A file-missing ] REFUSED in 495ms -> launch-failed | Chrome exited before opening its debugging port (exit code 21); another browser is already using this profile, so it must be adopted rather than started
[B stale-path  ] REFUSED in 456ms -> launch-failed | ... exit code 21 ...
[C control     ] ADOPTED ok in 5420ms
[after] the browser is still alive = true | profile file intact = true
```

(second run: port 5543, `[A] REFUSED in 420ms`, `[B] REFUSED in 613ms`, `[C] ADOPTED ok in 5413ms`.)

- **Shape A:** `DevToolsActivePort` deleted → `readActivePort` (`:1029`) fails; `profileHolder` **does** find the holder, but its port is `0` and it is dropped by `if (holder !== undefined && holder.port > 0 && ...)` at **`src/browser/driver.ts:2018`** → no candidates → spawn → exit 21.
- **Shape B:** file survives but the socket path is stale (same port reused) → the `active-port` candidate fails its `expectedSocketPath` comparison (`:2022`), and the stronger same-port `holder` evidence is skipped by the `!candidates.some(candidate => candidate.port === holder.port)` dedup at **`src/browser/driver.ts:2018`** → spawn → exit 21.

Shape A puts the code in direct contradiction with its own doc: `interface ProfileHolder` (`:1066-1077`) says of `port` — *"0 is not 'no port': it is a browser holding this profile whose port is only in DevToolsActivePort. Dropping such a process would lose the browser entirely…"* — and `:2018` is exactly that drop. Minimal fix: at `:2018`, accept a `port === 0` holder by resolving its port through `readActivePort`/the endpoint rather than discarding it, and let a same-port `holder` candidate run **in addition to** (not instead of) a failed `active-port` candidate.

### 3.4 F-D (new): an explicit `POST /live/viewport` posted while a panel watches is never released

`probe-viewport-release.mjs` — real `createLiveGateway`, real loopback HTTP, real `ws` client, fake driver recording every `setDeviceMetrics`:

```
[1] probe status 204 | driver saw 900x1200@1
[1] after idle: undefined RELEASED
[2] explicit status 200 | driver saw 900x1200@1
[2] after idle: undefined RELEASED
[3] socket viewer claimed | driver saw 750x658@1
[3] probe status 204 | driver saw 1200x900@1
[3] after the probe gave up: 750x658@1 | viewerCount 1
[3] after the viewer left: undefined
[4] explicit 200 | driver saw 640x480@2 | viewer joined, viewerCount 1
[4] after the explicit claim expired: 640x480@2 | viewerCount 1
[5] viewer claimed | driver saw 750x658@1
[5] explicit posted while watching: 200 | driver saw 900x1200@1 | viewerCount 1
[5] after 4x idle with the viewer STILL watching: 900x1200@1 <-- the probe size won permanently; the panel is left at the wrong layout
[5] after the viewer finally left: undefined
[6] viewer claimed | driver saw source:750x658 | viewerCount 1
[6] after the source was detached with the viewer STILL watching: undefined | viewerCount 1 <-- the watching panel lost its layout
[6] after the viewer left: undefined
[7] poll viewer claimed | driver saw source:750x658
[7] explicit posted while polling: 200 | driver saw source:900x1200
[7] after the next poll, the driver was told: ["750x658@1","source:750x658"] <- poll re-asserts its own size
[7] after idle with nothing polling: undefined
```

`[1]`/`[2]` confirm the fixes the diff claims (the one-off probe and the un-watched explicit resize are both given back). `[3]` confirms the claim/`newestClaim` fallback chain. `[4]` confirms `armExplicitClaimExpiry`'s `holds > 0` early return (`src/host/live-gateway.ts:1906`) does protect a *present* viewer.

`[5]` is the defect: `handleViewport` (`:2540`) always runs `claimViewport(explicitClaim, metrics)` (`:2557`), and `claimViewport` (`:1816`) stamps `viewportClaimSeq += 1`, so a late explicit resize always takes the **highest** seq and `newestClaim()` (`:1822`) returns it forever. With a viewer present `armExplicitClaimExpiry` returns early *and arms nothing*, and a viewer's departure only drops **its own** key (`dropClaim(socket)`), so nothing ever drops `explicitClaim` while the panel stays. The page is left at the probe's size until the panel leaves.

Reachability: `grep -rn "live/viewport" src/client/` finds **no caller** — the panel sizes itself through the poll query (`src/client/panel/use-live-frame.ts:1815`, `w/h/dpr`). So F-D is a defect on a Host-exposed route, not on the shipping panel path. Real, but severity is bounded.

`[6]` is a second, milder one: attaching `undefined` over a running source calls `releaseViewport()` unconditionally (`src/host/live-gateway.ts:2635`), which does `viewportClaims.clear()` and pushes `setDeviceMetrics(undefined)` **while `viewerCount` is still 1** — the watching panel loses its lock until its next poll re-claims (`:2350`). `[7]` shows the poll transport is self-healing, so this is a transient wobble, not a permanent error; but `releaseViewport`'s own stated rationale (a detached source must not leave Chrome at panel width with nobody watching) is being applied where somebody *is* watching.

### 3.5 Reported but not reproduced (declared as such)

The previously reported `tests/live-gateway.test.ts` flake (`TypeError: fetch failed / Caused by: Error: bad port`) did **not** reproduce in 6 consecutive isolated runs of that file (`Tests 81 passed (81)`). It is unreproduced, not explained.

---

## 4. Assertion rulings (every changed/deleted assertion)

```
$ git diff HEAD -U0 -- tests/ | grep '^-' | grep -cE 'expect\(|toBe|toEqual|toContain|toHaveBeen'
0
$ git diff HEAD -U0 -- tests/ | grep '^+' | grep -cE 'expect\('
31
```

**No assertion was deleted anywhere.** The single "removed" line is a renamed test whose body moved.

| assertion | ruling |
| --- | --- |
| `tests/driver.test.ts` — `it('captures beyond the viewport by default, which is what makes the picture finished')` (+ `captureFrame({})` → `capture-failed`) → renamed to `…when the caller names a clip`; new `…with no clip and no reflow…` asserting `captureBeyondViewport === false`, `'clip' in params === false` | **good behaviour pinned.** The old assertion pinned task-7's defect (every capture re-laying the page out at 1×1 — measured in §3.1). The new `const beyond = request.captureBeyondViewport ?? (request.clip !== undefined)` (`src/browser/driver.ts:3882`) is the corrected semantics. |
| two `captureFrame({})` → `captureFrame({ captureBeyondViewport: true })` in the measure/viewport tests | **legitimate.** The `measureViewportClip` path is only reachable on an explicit beyond request, so the tests had to say so; not a weakening. |
| `tests/live-gateway.test.ts:1968` `it('does not expire an explicit resize out from under a watching panel')` | **pins a half-truth.** It covers "hello first, then POST" only; it asserts the size is *not expired*, never that the viewer's own claim is restored. The reverse order (POST first, viewer second — my `[5]`) is uncovered, and this test's presence is what makes F-D look tested. |
| `tests/takeover.test.ts:395` `it('refuses a launch when the owner cannot be determined at all')` and `:409` `it('names the unreadable listing when a browser already answers on the port')` | **pins a bad behaviour as correct.** Both assert that an unreadable listing aborts the launch — which is F-A when the browser being refused is the one this driver spawned. The tests were written from the same premise as the code, so they cannot catch it. |

---

## 5. Things I checked and found correct

- `src/client/api.ts:439` `readGeometry(header)` reading from `response.headers.get` at `:584` (was reading fields off the object it was still building — `geometry` was empty on every poll frame). Host side emits `x-dsh-layout-width`/`x-dsh-layout-height` at `src/host/live-gateway.ts:2301-2302` and `x-dsh-content-width` only when `facts.contentWidth - facts.clientWidth > CONTENT_OVERFLOW_REPORT_PX` (`:2303`, const at `:2258`). The `Number.isFinite(value) && value > 0` filter drops absent and junk together — consistent with the panel's `pickGeometry`.
- The socket transport never goes through `readGeometry`; its geometry is a separate JSON message handled in `src/client/panel/use-live-frame.ts`. So "does geometry work on both transports" is two independent code paths, and only the poll one needed this fix.
- `src/client/locales.ts` dropping `{error}` matches `tests/locale-placeholders.test.ts:80-82`, which asserts the placeholder-free text and `expect(t('panel.connection.unavailable')).not.toMatch(PLACEHOLDER)`. The test was updated with the change; the rule it enforces is unchanged.
- `src/browser/driver.ts:1622` `relaunch-refused`: F2's guard. Checking ownership (not liveness) **first** is the right shape — `process === undefined && client?.isOpen === true` means somebody else's browser. Confirms F2 costs nothing now.
- `:1933` `child.once('exit', (code, signal) => { exit = { code, signal }; … })` — the exit is now *remembered*, which is what turns a profile-lock death into `exit code 21` in ~500 ms instead of a 30 s `launch-timeout`.
- `:1940` `waitForDebugPort(requested, {...}, userDataDir)` and `:1946` `tryConnect(port, userDataDir)` — passing `userDataDir` into the success path is what repairs the self-sustaining stale record.

---

## 6. Assumptions I could not confirm

1. The Host-restart → adoption path was **not** exercised end to end (restarting the Host was out of scope), so "a restarted Host adopts the live browser" rests on the probes' driver-level reproductions, not on the real Host.
2. `493x282` in the seam probe's viewport list is unexplained.
3. `netstat -ano` measured 37–39 ms and readable on this machine; the F-A refusal therefore needs a host where the listing is missing or unreadable. I simulated it with `setPortOwnerResolver`; I did not reproduce it on a locked-down container.
4. F-D's real-world impact depends on a Host-exposed route with no in-repo caller; whether the panel is meant to grow one is a product decision I cannot test.
5. Whether `tests/live-gateway.test.ts`'s `bad port` flake is environment or genuine remains unknown (6/6 green here).

---

## 7. Small inconsistencies (not blockers)

- `tryConnect`'s `ownerPid` check (`:2090`) requires exact equality, so "ownership unknown" refuses; `portIsForeign`-style checks elsewhere read `!==` ("foreign"). The two directions agree on the outcome but express "unknown" differently, which is how F-A stayed invisible.
- `coverage of src/client/panel/use-live-frame.ts` for the socket geometry path is asserted only indirectly at the transport level.

---

## Round 2 — the ownership delta

Scope: only the ~165 lines added to `src/browser/driver.ts` after Round 1 (`+965/-122`
total, 4644 lines, md5 `82498ccae4e221c17a0f7c7d11a63abc`). Everything below is either a
line I read out of the file or a probe I ran; nothing is inferred from the author's summary.

### 1. Verdict

**Needs rework before merge** — one confirmed regression that turns a *forged* local
process into the browser the panel drives (and it needs no forged executable under the
default configuration: a plain `node.exe` with two argv strings is adopted), plus one
pre-existing but newly-widened hole
(`config.port > 0` + a profile that never recorded an endpoint) that adopts a stranger
outright. Both are in the holder channel's notion of identity. The three fixes themselves
(F-A/F-B/F-C) do work, and two shape corrections are
improvements over HEAD — the increment moves in the right direction, it just adds a new
way to be wrong. The remaining problems are all in *who is allowed to answer*, not
in the port-discovery mechanics.

### 2. The increment, read line by line

New symbols, all verified by `grep`:

- `src/browser/driver.ts:807` `const OWNERSHIP_PROBE_TIMEOUT_MS = 2_000`
- `:915` `async function captureCommand(command, args, timeoutMs): Promise<string[]>` — every failure resolves `[]` (a host that cannot list processes must still be able to start a browser).
- `:940` `function browserProcessListCommand(executable: string | undefined): string` — `Get-CimInstance Win32_Process -Filter "Name='<basename>'" | Where-Object { $_.CommandLine -ne $null } | ForEach-Object { "$($_.ProcessId)`t$($_.CommandLine)" }`. **The name filter is load-bearing**: only processes whose *name* equals the configured executable ever appear.
- `:996` `export function profileHolderFrom(lines, userDataDir): ProfileHolder | undefined`
- `:1039` `async function readActivePort(userDataDir)` (line 1 port 1..65535, line 2 socket path)
- `:1076` `interface ProfileHolder { readonly pid: number, readonly port: number }` — its JSDoc says `0` means "Chrome chose; the port is only in `DevToolsActivePort`".
- `:1120` `async function portListingLines()`, `:1132` `let portListing = portListingLines`, `:1138` `export function setPortListingResolver(resolver | undefined)` — one listing snapshot serving both directions.
- `:1156` `portOwnerPid`, `:1170` `portsOfPid`, `:1186` `portOwnerFrom`, `:1208` `portsOwnedBy`, `:1232` `portRowOf` (parses by *line content*, not `process.platform`), `:1253` `portOwnerResolver`, `:1259` `setPortOwnerResolver`.
- `:2078-2136` `private async adoptRunningBrowser(configured, userDataDir)`
- `:2187` `private async tryConnect(port, userDataDir?, requireOwnership = false, expectedSocketPath?, ownerPid?)`
- `:2278` `private async isRecordedEndpoint(webSocketUrl, userDataDir)` — **byte-identical to HEAD**, including `catch { return true }` and the `webSocketDebuggerUrl`-missing `return true`.
- `:2331` `private async waitForDebugPort(requested, watch, userDataDir)`, `:2380` `ownershipUnreadable`, `:2420` `listeningPort`, `:2456` `portOwnershipHolds`, `:2476` `childOwnsPort`, `:2517` `portOwnedBy`, `:2527` `endpointOn`, `:2543` `portAnswers`.
- `:2035` `const client = await this.tryConnect(port, userDataDir)` — the actual connect after a launch. **No `ownerPid`, so no re-check of identity here.**

Call graph (from `grep`): `childOwnsPort` ← only `:2458`; `portOwnershipHolds` ← only `:2423`/`:2431` (both inside `listeningPort`); `listeningPort` ← only `:2342`; `portOwnedBy` ← `:2193` (tryConnect) and `:2457` (inside `portOwnershipHolds`).

### 3. Counterexamples I ran

All probes ran from `%TEMP%\dsh-r2\`, each with its own throwaway profile; nothing touched
`%TEMP%\dsh-sidebrowser-18002` or pid 15096. They were deleted after the run, so the quoted
outputs below are the record; every probe name is preceded by what it does so it can be
rebuilt, and each scenario was run twice on different ports.

**(a) A forged holder is adopted — HEAD refused the same scene.** `probe-forged-holder2.mjs`
copies `node.exe` to `<tmp>/chrome.exe` (so the name filter matches) and starts it with
`--user-data-dir=<our profile> --remote-debugging-port=0` as plain argv, answering CDP
itself. `probe-forge-head-compare.mjs` runs the identical scene against both revisions:

```
[H:E2:head]     forger pid 21340 on 10639 | driver open() FAILED -> launch-timeout | child=none | FORGER GOT 0 CDP METHOD(S)
[H:E2:head]     >>> ADOPTED THE FORGER = no
[H:E2:worktree] forger pid 21900 on 6845  | driver open() OK -> ATTACKER-1 | child=none | FORGER GOT 7 CDP METHOD(S): Target.getTargets,Target.createTarget,Target.attachToTarget,Page.enable,Runtime.enable,Runtime.evaluate,Target.activateTarget
[H:E2:worktree] >>> ADOPTED THE FORGER = YES
```

The mechanism is a two-line interaction, not a subtle one: the holder candidate is passed
`requireOwnership = candidate.proof === 'active-port'`, i.e. **`false` for a holder**
(`src/browser/driver.ts:2129`), so no record check applies, and `profileHolderFrom` is a
pure text scan of `CommandLine` for two substrings (`--user-data-dir=<profile>` and
`--remote-debugging-port=`) with no verification that the process is a browser
(`src/browser/driver.ts:996-1010`). The `--type=` skip only excludes Chrome's own children.

The name filter in `browserProcessListCommand` (`src/browser/driver.ts:941-942`) looks like a
mitigation, and my first attempt (`probe-forged-holder.mjs`, plain `node.exe`) was invalid
for exactly that reason — but only because that probe faked a `chrome.exe` listing by hand.
**In the configuration a user actually has, the filter is empty and the mitigation is gone.**

**(a2) The same forgery works with default settings.** `probe-forged-holder3.mjs` leaves
`executablePath` unset — `profileHolder` passes `this.options.executablePath` (`:2145`) to
`browserProcessListCommand`, whose `name === undefined` branch yields `filter = ''` (`:942`),
so the listing covers *every* process — and the forger is an ordinary `node.exe` whose argv
carries the two substrings. `probe-forge-head-compare.mjs` runs it against both revisions:

```
[H:E3:head]      forger pid 34316 on 8980 | open() OK -> 02A7612C322CC96BB5ED0CCB272457F4 | child=spawned | FORGER GOT 0 CDP METHOD(S)
[H:E3:head]      >>> ADOPTED THE FORGER = no
[H:E3:worktree]  forger pid 7792 on 10885 | open() OK -> ATTACKER-1 | child=none | FORGER GOT 7 CDP METHOD(S): Target.getTargets,Target.createTarget,Target.attachToTarget,Page.enable,Runtime.enable,Runtime.evaluate,Target.activateTarget
[H:E3:worktree]  >>> ADOPTED THE FORGER = YES
[E3] the driver's own child process = undefined (never spawned)
[E3] record after = {"webSocketDebuggerUrl":"ws://127.0.0.1:4185/devtools/browser/attacker",...}
```

That is the sharpest result in this round: **default settings, no browser, no copied
executable, zero knowledge of the driver** — two plain argv strings are enough for the panel
to hand its keystrokes to a process that is not a browser, and for the driver to rewrite the
profile record so `isRecordedEndpoint` vouches for that process from then on. HEAD spawned
its own Chrome in this scene and the forger got zero CDP methods, so (a2) is a regression.

**(b) `childOwnsPort` is forgeable by the party it is questioning.** `probe-impostor2.mjs`:
a fake HTTP+ws endpoint squats the configured port, the profile carries a record naming a
dead endpoint (so the record check refuses and the driver really does spawn), the impostor
answers `SystemInfo.getProcessInfo` with **every `chrome.exe` pid on the machine**:

```
[impostor] asked to name its own pid -> claiming 19 chrome.exe pid(s): 15096,7180,...,25332,...
[impostor] driver.open() SUCCEEDED in 5909ms -> {"id":"tab-2","targetId":"IMPOSTOR-2","sessionId":"IMPOSTOR-SESSION",...}
[impostor] the driver's own child pid = 25332 | alive = true
[impostor] tabs the driver believes it has = [{"id":"tab-1",...,"url":"http://impostor.invalid/","title":"IMPOSTOR PAGE",...}]
[impostor] CDP methods the impostor served: ["SystemInfo.getProcessInfo","Target.getTargets","Target.createTarget","Target.attachToTarget","Page.enable","Runtime.enable","Runtime.evaluate","Target.activateTarget"]
[impostor] the profile record afterwards = ws://127.0.0.1:9543/devtools/browser/impostor
[impostor] >>> THE DRIVER DROVE THE IMPOSTOR WHILE ITS OWN CHILD WAS ALIVE = YES
```

`src/browser/driver.ts:2485-2489` only needs `.some(entry => entry.type === 'browser' && entry.id === ownerPid)`.
No elevation, no knowledge of `ownerPid`, no write access to the profile — enumerating pids
is enough. `probe-busyport.mjs` establishes the precondition: Chrome **stays alive** when its
debug port is taken (`the child is ALIVE with its debugging port occupied -> an impostor on
that port could answer as it`), so the `childExit` branch never fires first.
The strength of this proof is therefore "the suspect says so", and it is quantitatively
worth nothing against a liar. `scripts/verify-ownership-refusal.mjs` A3 tests it only
against an *honest* stranger Chrome, which cannot lie.

**(c) `config.port > 0` + a profile that never recorded an endpoint adopts a stranger.**
`probe-stranger-adoption.mjs` (scene A) and `probe-sceneB-compare.mjs` / `probe-head-compare.mjs`:

```
[F:head]      foreign chrome (never ours) on 3987, up=true, its tabs=5, our record file=false
[F:head]      >>> the foreign browser's tabs went 5 -> 6; ADOPTED A STRANGER = YES
[F:worktree]  >>> the foreign browser's tabs went 4 -> 6; ADOPTED A STRANGER = YES
[G:head]      open() OK in 5083ms
[G:worktree]  open() FAILED in 30474ms -> launch-timeout: Chrome did not open port 4157 within 30000ms
```

`src/browser/driver.ts:2285-2287` returns `true` when the record is missing or unparseable
("cannot be proven foreign"), so the very first `tryConnect(configured, userDataDir, true)`
(`:2082`) admits anything answering on that port. **This is not a regression** — HEAD does
the same — but scene G shows the delta *improved* the neighbouring case: with a record that
names a dead endpoint, HEAD drove the stranger while the worktree refuses. The cost of that
refusal is the 30-second `launch-timeout`, i.e. the misleading-timeout
complaint task-4 was written to fix reappears on the adoption path.

**(d) Fetch cannot see a port in Node's bad-port list.** `probe-badport.mjs` / `probe-badport-range.mjs`:

```
a plain listener IS bound on 6566
raw net.connect -> connected
fetch threw -> TypeError: fetch failed | cause = bad port
driver.endpointOn(6566) -> undefined
driver.portAnswers(6566) -> false
ephemeral range 1024..15000 = 13977 ports
refused by fetch as a bad port = 19 -> [1719,1720,1723,2049,3659,4045,4190,5060,5061,6000,6566,6665,6666,6667,6668,6669,6679,6697,10080]
share of the range = 0.136%
```

`endpointOn` (`src/browser/driver.ts:2527-2536`) is implemented with `fetch`, so a browser
on one of those ports is invisible to every readiness and ownership path.
`probe-badport-own-child.mjs` puts the *driver's own* browser there:

```
[Q:head]     open() FAILED in 30053ms -> launch-timeout: Chrome debugging port 6566 did not open within 30000ms
[Q:worktree] open() FAILED in 30632ms -> launch-timeout: Chrome did not open port 6566 within 30000ms
[Q:head]     the browser the driver started answers on 6566 = true
[Q:head]     processes holding the profile = 1
[Q:head]     >>> A HEALTHY BROWSER WAS LEFT RUNNING THAT THE DRIVER CANNOT SEE = true
```

Same on both revisions, so **pre-existing**, but the delta doubled the number of `fetch`
call sites. It is also the mechanism behind the intermittent failure I found in the new
tests: 1 failure in 40 runs of `tests/takeover.test.ts`, at `tests/takeover.test.ts:513`
`expect(reached).toBe(browser.versionPort)`, `Received: undefined`, when the OS handed that
test port 6566 — a real timing/port-dependent defect, not a stuck seam.

**(e) The two things I set out to falsify and could not.** `probe-portsofpid.mjs` and
`probe-holder-recovery.mjs`: a real Chrome browser process listens on **exactly one** port —
its debug port — so `portsOfPid(holder.pid)` produces no unrelated candidates
(`portsOfPid(holder.pid=21164) -> [1422]`, `contains the debug port? true`,
control `portsOwnedBy(this node process) -> []`). And F-B's repair works as documented:
`after deleting DevToolsActivePort: portsOwnedBy(33932) -> [11102]` /
`recovered the real port 11102? true`.

One counting correction for the record: `probe-strand-count.mjs` reported `0` browsers
holding a live profile. That was my probe's bug (a PowerShell single-quoted string with
doubled backslashes never matches). `scripts/verify-takeover.mjs:86-100`'s tab-split
technique gives the true answer, and `probe-strand-count2.mjs` reproduced it:
`browsers holding the profile BEFORE = 1` / `AFTER the failure = 1` /
`the stranded browser still answers on 6566 = true` /
`>>> THE USER'S BROWSER IS ALIVE BUT UNREACHABLE = true`.

### 4. Each suspicion, confirmed or denied

1. **`childOwnsPort` confined to the launch wait path — confirmed.** `tryConnect:2193` still calls the strict `portOwnedBy`; only `listeningPort:2423`/`:2431` call `portOwnershipHolds`. But `:2035` connects afterwards with no pid at all, so "confined" means "the weaker proof decides whether we then trust the endpoint completely", not "the weaker proof is only advisory".
2. **Can a forged endpoint get past `listeningPort`? — confirmed, see (b).** `probe-impostor2.mjs`, `>>> THE DRIVER DROVE THE IMPOSTOR WHILE ITS OWN CHILD WAS ALIVE = YES`.
3. **Deliberately not deduplicating holder against active-port — no harm found.** The two candidates on one port carry different evidence and cost one `fetch` plus at most one handshake each; the weaker one winning is not exploitable because Chrome's own file is not weaker evidence than socket ownership.
4. **`portsOfPid` letting unrelated ports in — denied on this machine** (one listener). Untested on a Chrome with an extension devtools port or a WebRTC/QUIC listener.
5. **`setPortListingResolver` leaking between tests — denied.** `grep -rn setPortListingResolver` finds it only in `src/browser/driver.ts:1138` and `scripts/verify-ownership-refusal.mjs:44,300,401,495`; `tests/` never installs it. `tests/takeover.test.ts` uses a different seam and resets it explicitly at `:176-177` with a comment explaining that `vi.restoreAllMocks` cannot touch a plain exported setter. The script resets in `finally` (`:495`) and counts a thrown scene as a failure.
6. **Do the fixes refuse somewhere they should not? — the reverse risk is the real one.** Launch-path widening is narrow and beneficial; the holder channel is what admits (a), and the record-permissive branch is what admits (c).

### 5. Deleted or weakened assertions

`git diff HEAD -U0 -- tests/ | grep '^-' | grep -cE 'expect\(|toBe|toEqual|toContain|toHaveBeen'` → **0**.
Nothing was removed. New coverage: `tests/takeover.test.ts:516` "accepts the port when the
listing is unreadable but the endpoint names the child it spawned", `:533` "still refuses
the port when the endpoint names a different process", `:544` "still refuses the port when
nothing can name the owner at all", `:555` "names the unreadable listing when a browser
already answers on the port", `:572` "still lets a genuinely slow start have the whole timeout".

Verdict on each: `:533`/`:544`/`:555`/`:572` pin good behaviour and are honest about the
asymmetry. `:516` is the one I would flag: it pins the permissive branch as correct, and it
is only correct against an endpoint that does not lie — which is precisely the assumption
probe (b) breaks. Keeping it is defensible; recording that its subject can be forged is not
optional.

### 6. Commands and results (verbatim)

```
npx tsc --noEmit                              -> TSC_EXIT=0 (no output)
npx vitest run                                -> Test Files 37 passed (37) / Tests 836 passed (836) / Duration 15.71s
node --experimental-transform-types scripts/verify-ownership-refusal.mjs -> ALL CHECKS PASSED (33 PASS lines)
node --experimental-transform-types scripts/verify-adoption-port.mjs     -> ALL CHECKS PASSED
```

Detail worth quoting from the two gates, since both pass and both are the author's own:

```
A2 shipped (explicit port 9120): attached in 5722ms
A3 the stranger's own browser pid: 29176
A3 the same endpoint does not claim a pid that is not its own
A3 ours (port 13422 taken, listing unreadable): open FAILED in 415ms -> code=launch-failed
B shipped: adopted in 5513ms
B no second browser was started — before=1 after=1
[PASS] the configured port adopts the live browser through socket ownership — in 5688ms
[PASS] the stale record was rewritten by the adoption — ws://127.0.0.1:11943/devtools/browser/b70f6d00-129c-46df-b9a3-0b86a6b4413a
[PASS] disposing the driver leaves the adopted browser running — browsers=1
[PASS] and nothing was opened in the foreign browser — targets before=5 after=5
[PASS] so the stranger was never handed a CDP request — socket attempts=0
[PASS] an unreadable ownership listing is a refusal, not a pass — the two checks no longer disagree about "unknown"
```

Flake, measured not guessed: `tests/takeover.test.ts` 1 failure in 40 runs
(`Tests 1 failed | 23 passed (24)`), at `:513`, `Received: undefined` against the port the
OS had handed that run; the full-suite loop was 14/14 green. Cause traced to the bad-port
list in (d), not to shared module state.

### 7. Minimal repairs (not applied — read-only task)

1. **`childOwnsPort` cannot be the authority it is used as.** Either drop it (accepting an honest `launch-failed` naming the listing when the listing is unreadable, which is what the code already does on the adoption side), or keep it strictly as a *liveness* signal and never let it be the sole basis for connecting at `:2035` — e.g. re-run the ownership check on the client that is about to be used, and fail closed if the only proof was self-reported. Deleting it is smaller and removes a proof that measures zero against a liar.
2. **The holder channel's identity is a text scan, and under the default configuration the name filter is empty too** (`:942`/`:2129`). Minimum for (a2): the holder candidate should have to pass the same record check as an active-port candidate — `isRecordedEndpoint` — *and* the record-permissive branch (`:2283`/`:2286`) must stop returning `true` for a profile that has simply never recorded anything when a candidate is being admitted on text evidence alone. Replacing the command-line substring match with a comparison against the resolved executable path (and not letting `undefined` empty the filter) closes the remainder.
3. **`endpointOn` should not be `fetch`.** A raw `node:http` request (or `net.connect` plus a one-line parse) removes the 19-port blind spot, which is what makes a healthy browser on a drawn port look dead for 30 s, explains the 1/40 test failure, and leaves a stray browser process behind.
4. Optional, same family: when a launch is refused because a *known, read* owner holds the port (`ownershipUnreadable` returning `undefined` because the listing is readable and names somebody else), report `launch-failed` naming the owner instead of waiting out 30 s — scenes (c) and G.

### 8. Assumptions I could not confirm

1. Whether a same-user local process that can bind a port is inside the deployment's threat model. Every forgery above needs local code execution as the same user; if that is out of scope, (a) and (b) are hardening rather than blockers. That call is the lead's, not mine, and I am reporting the measurement, not the policy.
2. Linux/`ss`: every probe here is win32. `portRowOf` was written to parse by line content so the POSIX branch is reachable, but I did not run it.
3. Whether the real Host ever reaches the forged-holder path end to end — I did not restart the Host (out of scope), so all of this is driver-level.
4. `probe-portsofpid.mjs` measured one listener on one Chrome build with default flags; a browser with a devtools-extension port was not tested.
