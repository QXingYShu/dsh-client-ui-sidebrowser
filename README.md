# dsh-sidebrowser

English | [中文](README.zh.md)

A **controllable real browser** in the DeepSeek Harness (dsh) Web GUI right sidebar: open the DeepSeek web app, Bing, 百度/有道 translation, or any URL beside your conversation and make the page you are looking at **the page your model can read and operate**; and when you select a word or a sentence in a conversation, a small popup appears beside the selection offering **AI explain**, **Translate**, and **Copy**.

---

## Why

State the load-bearing technical fact first, because it dictates the shape of this plugin:

**The DeepSeek web app, Bing and Google all refuse to be embedded in a cross-origin `<iframe>`.** They send `X-Frame-Options`, or a CSP `frame-ancestors` directive, and any `<iframe>` gets a blank frame or a refused connection. "Embed the web version of DeepSeek inside the GUI" therefore does not exist under the browser security model — this is not a vendor toggle.

So this plugin **does not embed a webview in the GUI**. Instead:

- The Host process **launches a real Chrome on your own machine**, with `--remote-debugging-port`, and drives it over the Chrome DevTools Protocol (CDP).
- The right-sidebar tab is therefore a **remote control surface**: a live view of the browser's current page, a URL bar, back/forward/reload, a page-text toggle, and a tab strip.
- That live view is a **screencast of the host Chrome, not an embedded browser.** The page still runs on the host — the cross-origin framing limit has not changed — but the picture is now Chrome's own `Page.startScreencast` JPEG frames pushed straight to the panel over a WebSocket, and **you can click, type and scroll on it directly**: your input goes back to the page as `Input.*` events.
- The panel also reports how wide and tall it is, and the Host lays the page out at exactly that size with `Emulation.setDeviceMetricsOverride`. So the picture and the sidebar are the same shape at the same resolution: no letterboxing, and text rendered at the size it is read. Drag the sidebar and the picture follows. See [`docs/LIVE-VIEW.md`](docs/LIVE-VIEW.md).

Several consequences, stated plainly:

- **No window appears by default.** `headless` is on, so the page lives in the sidebar and nothing pops up in front of the conversation. This is still a real local browser — it is not a separate application you must install, you need Chrome or Edge already present — you just do not see it unless you ask.
- **You can raise the real window on demand.** Click `▣` in the panel, or let the agent call `browser_window {action:"show"}`. Chrome cannot add or remove its window at runtime, so the toggle **relaunches the browser against the same profile directory** — your login survives, and every tab keeps its logical id, ownership and selection. Unsubmitted text can still be lost. The `headless` setting does the same thing but needs a DSH restart.
- **It launches lazily.** Only the first time you actually use it (opening the tab, calling a tool, hitting a route) pulls the browser up; installing the plugin never pops a window on every Host start.
- **A dedicated profile directory.** The plugin gives Chrome its own `--user-data-dir`, so you **log into DeepSeek by hand once**, in a window you raised for the purpose, and the session persists. That login is the foundation the whole feature rests on.
- **This is why the model can read the DeepSeek web page at all.** The model needs the page's text, which a cross-origin frame could never give it. A Host-driven real Chrome can.

### How it differs from the built-in `browser` tab

| | Shipped `@deepseek-ai/dsh-client-ui-sidebar-browser` | This plugin, `dsh-sidebrowser` |
| --- | --- | --- |
| Tab kind | `browser` | `sidebrowser-cdp` |
| Rendering | An in-app **iframe** (Web) / Electron `<webview>` (Desktop) | A **real Chrome on the host**, driven over CDP; the sidebar shows its live view |
| Can load DeepSeek / Bing / Google | **No** — those sites refuse to be framed cross-origin | **Yes** — it does not use a frame at all |
| Model can read and operate the page | No | Yes: `browser_read`, `browser_act`, … |
| Selection AI-explain / Translate | None | Yes |

The two **coexist**: they are separate tab kinds under separate implementation ids, neither shadows the other, and both can be open at once. The shipped package's own documentation says the same thing — when a site refuses iframe framing, or you need a browser capability that package deliberately does not grant, use an explicit external-browser route.

If all you need is ordinary web browsing, the built-in tab may already be enough. This plugin targets the different need: "let the model read, and operate, the page I am looking at."

---

## Features

1. **A right-sidebar browser.** A tab beside your conversation (tab kind `sidebrowser-cdp`) opens the DeepSeek web app, Bing, 百度 translation, 有道 translation, or any http(s) URL. The panel provides: an interactive live view, a URL bar (accepts a URL or a search term), back / forward / reload, a typing strip, a page-text toggle, and a tab strip (new / close / switch). The live view is the host Chrome's screencast: **you can click, type and scroll on it directly**, and the page is laid out at the sidebar's real size, so there is no letterboxing and no blur; drag the sidebar and the picture follows. The panel also holds a minimum height so a narrow sidebar shows a small page rather than nothing at all. The tab chip title follows the current page title, and a long one is truncated with the full text on hover.
2. **Agent tools.** The model in a session gets six `browser_*` tools: read the page as paged text, act on it (19 verbs, from a click to dragging a file's contents into a form), manage named tabs, and take a screenshot when text is not enough. The tools and the sidebar **share one driver**: a page you opened by hand is the very page the model reads, and a page the model opened appears in your sidebar — which is exactly why tabs carry an owner and a name, so one conversation cannot read, rename, navigate away or close another's page. `agentTools` in the settings turns this surface off on its own while leaving the sidebar intact.
3. **A selected-text mini-popup.** Select any word or sentence in a conversation and a small box appears beside it: **AI explain** (through the DeepSeek web app, spending no API quota and using your web conversation history), **Translate** (a translation site, chosen by the shape of your selection — see below — and only falling back to the DeepSeek web page when the site renders nothing readable at all), and **Copy**. `selectionPopup` in the settings turns it off.

### Typing on the panel: the typing strip

The live view is a JPEG, so clicking into a field on the mirrored page puts the **real** keyboard focus on the panel's picture — which is not an editable element, and an input method editor composes only into something that is. Pressing `n`, `h`, `i` and `a-o` with an IME running therefore opened the OS candidate window and then produced nothing at all: the candidates appeared, the selection was made, and the characters never reached the page.

The **typing strip** (⌨ in the toolbar) is the fix, and it is a real `<textarea>` in the DSH window. You type there, press **Enter** to insert the text into the page's focused field *and* submit it, **Shift+Enter** for a newline, or use the two buttons — **Insert** puts the text in and stops, **Send** puts it in and follows it with Enter. The strip reports whether the text actually landed, because a page that is a controlled input, or a page with nowhere to type, will quietly swallow it otherwise.

**One thing that is inherent, not a fault.** The candidate window is drawn by the **operating system**, anchored to the caret in *this* window; the text is inserted into a page in *another* one. Those are not the same coordinate space, so while you are choosing candidates you cannot see where the text will land on the mirrored page. Composition works — commit, cancel and controlled inputs all verified against real Chrome — but the preview does not follow the remote caret, and nothing in this panel can make it. The same text is in the strip the whole time, which is what makes it tolerable.

### What we have verified, and what we have not

The `tests/` suite is **jsdom only** — `tests/helpers.ts` states the rule outright: *"No Chrome, no network."* A green unit suite therefore means the plumbing is right, not that the real world was exercised. Three rounds of this rework shipped a real defect on a green suite, which is why the live view now also has real-browser acceptance gates under `scripts/` — see [Verifying against a real browser](#verifying-against-a-real-browser).

The distinction still matters for anything the gates do not cover: a claim about the live view, input or IME that is not in the gate list is asserted, not measured. Read [`docs/VERIFICATION.md`](docs/VERIFICATION.md) before trusting any such claim: it lists, item by item, what was measured in a real Chrome and what is only asserted.

One inherent limitation, documented rather than hidden: the six live gates drive **headless Chrome with a fixed viewport** and can only check the Host's pipeline and the client's pure decision functions. They cannot see the pixels on the user's own screen, so a defect that exists only in a real sidebar's exact layout — the widened-layout legibility trade-off described under [Configuration](#configuration) — is out of their reach.

---

## Installation

### Step 1: register the package (both lists)

`dsh plugin add` forwards to pnpm and writes **only the profile's `dependencies`**.
A second registration is required: the package name must also appear in the
profile's `dsh.profile.bundles` list. Both live in
`~/.dsh/profiles/<profile>/package.json`:

```jsonc
{
  "dependencies": {
    "dsh-sidebrowser": "link:<path-to-this-repo>"   // ← how pnpm links the directory
  },
  "dsh": {
    "profile": {
      "bundles": [
        "@dsh-external/dsh-client-ui-sidebrowser"   // ← which package the Host activates
      ]
    }
  }
}
```

You can set both up with either:

```bash
# CLI: writes dependencies only — you must add the bundles entry by hand afterwards
dsh plugin --profile <profile> add link:<path-to-this-repo>

# or the repo script: writes both entries and syncs the build output
pwsh -File scripts/install-local.ps1
```

- `<profile>` is your dsh profile name, usually `desktop` or `web`;
- a git URL works too (the repository is published):
  `dsh plugin --profile desktop add git+https://github.com/QXingYShu/dsh-client-ui-sidebrowser.git`.
  The package has a `prepare` script, so the bundles are built automatically on
  install — but pnpm may block lifecycle scripts by default and prompt you to
  approve them (`pnpm approve-builds`); if `lib/` ends up empty, activation
  fails loudly.

**No manual `cordis.patch.yml` edit is needed — do not add an insert row
yourself.** The Host reads `dsh.profile.bundles`, resolves each bundle's
`dsh.bundle.patch` (this package's `cordis.patch.yml`) and applies its
`insert:` rows automatically. The plugin table is keyed by id: a hand-written row
with a *different* id than the package's own would load the package **twice**
(two sets of agent tools, two client factories, two Chrome drivers).

**A DSH restart is required afterwards.** The Host half — Chrome driver, control routes and the `browser_*` tools — runs in the Host process, and a package that has landed in the profile's `node_modules` is only claimed when that process restarts. Refreshing the Web GUI page is not enough; the page refresh only matters for the client half.

### Manual install (equivalent — the flow used in development)

1. **Build first**: `pnpm install && pnpm build`, producing `lib/index.js` (the Host half, ESM) and `lib/client.js` (the client half, a **lazy CommonJS factory** for the Web GUI's module loader: the served file only calls `window.__ModuleLoader__.load({ id, factory })`, and every module body — including the CSS injection — runs when the loader materializes the factory).
2. Copy the **whole built package directory** into the profile's `node_modules/@dsh-external/dsh-client-ui-sidebrowser/`:

   ```
   ~/.dsh/profiles/<profile>/node_modules/@dsh-external/dsh-client-ui-sidebrowser/
   ```

   That is the full package under its `@dsh-external/` scope directory — it must carry `package.json`, `lib/`, `cordis.patch.yml` and `icon.svg` — not the repository root. (`pnpm install` in the repo creates this as a `link:` junction instead, which needs no copying.)
3. **Make sure `ws` resolves.** It is the Host half's only runtime dependency. Most profiles already carry it, as does this repository's own `node_modules`. If it does not resolve, add `node_modules/ws` inside the package directory or install it into the profile.
4. **Register both lists** exactly as in step 1 above (`dependencies` + `dsh.profile.bundles`). The plugin row itself comes from the package's own `cordis.patch.yml` automatically; if you ever need to override its config (disable it, change a field), write that override into the **profile's own** `cordis.patch.yml` — keeping the same id (`ui-sidebrowser`), since ids are the table's keys.
5. **Restart DSH. This step is not optional.** The Chrome driver, the control routes and the `browser_*` tools all live in the **Host process**; copying the package into `node_modules` does not make a running Host claim it. Refreshing the browser tab is not a substitute.

The package is dual-faced: the node half (exports `.`) runs in the Host process — browser driver, control routes and the `browser_*` tools — while the `dsh.client` declaration in `package.json` makes the browser half (exports `./client`) load in the Web GUI, where it contributes the right-sidebar tab and the selection popup.

### Requirements

- The only runtime dependency is `ws`, the CDP WebSocket client. No Puppeteer, no Playwright.
- Chrome or Chromium must be installed locally; Edge is used as a fallback, and a custom executable path can be configured in settings.
  - `C:\Program Files\Google\Chrome\Application\chrome.exe`
  - `C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe`
  - macOS: `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`

---

## Usage

### Opening the sidebar browser

Pick **Side browser** from the right sidebar's guide page, or use it in a cell that already exists. The Host launches Chrome the first time you do, headless: nothing appears on your desktop, and the page shows up in the panel.

**To sign in or complete a CAPTCHA/security check by hand, raise the real window first.** Click `▣` in the panel; the agent uses `browser_window {action:"show"}`. Alternatively set `headless: false` (see [Configuration](#configuration)) and restart DSH. The plugin does not bypass CAPTCHAs or site security controls. Switching modes restarts Chrome: every tab is restored, but unsubmitted text can be lost, so save your edits first. Sign in there; the profile directory keeps the session, so you normally do not log in again. Put the window away afterwards and the page stays in the sidebar either way — the toggle relaunches the browser against the same profile rather than throwing the session away.

The URL bar accepts a full URL and also these shortcut names: `deepseek`, `bing`, `baidu`, `youdao`, `google`, `googleTranslate`.

### Agent tools

The tools register into the session's tool registry when the deployment provides one; without it the sidebar still works and only the model-facing surface is missing.

| Tool | What it does | Returns |
| --- | --- | --- |
| `browser_open` | Opens a URL in a **new** tab — always a new one, so your current page is never navigated out from under you — and names it. | `tabId`, `name`, `owner`, `title`, `url`, `selected`, plus `closedOldest` when the tab cap had to evict something |
| `browser_read` | Reads the page's **rendered text** (`document.body.innerText`), paged rather than truncated. | `text`, `title`, `url`, `truncated`, `total`, `offset`, `nextOffset`, plus `matches` / `inventory` when asked for, plus `pageIssues` when the page misbehaved |
| `browser_act` | Performs one action — 19 of them, below — against the selected tab or the one you name. | `action`, plus the resulting `url` and `title`, plus `pageIssues` when the page misbehaved |
| `browser_tabs` | Lists, opens, closes, selects, renames, publishes or bulk-closes tabs. | `tabs` (each with `id`, `name`, `owner`, `mine`, `title`, `url`, `selected`), `count`, and `hidden` when some tabs exist that this conversation cannot see |
| `browser_screenshot` | Captures the page, or one element of it, as a PNG on the Host and returns the **file path** (never inlined base64). | `path` — a Host filesystem path |
| `browser_window` | Inspects, shows or hides the real Chrome window for manual sign-in and security checks. | `visible`, `running`, `owned`, `restarting`, plus a handoff message for `show` |

Every `tabId` in every tool accepts **either** the id (`tab-3`) **or** the name (`zhihu-search`).

`browser_act`'s vocabulary, in schema order: `navigate`, `click`, `doubleClick`, `rightClick`, `hover`, `type`, `key`, `scroll`, `scrollIntoView`, `focus`, `clear`, `select`, `setChecked`, `upload`, `drag`, `wait`, `back`, `forward`, `reload`.

| Tool | Parameter | Meaning |
| --- | --- | --- |
| `browser_open` | `url` (required) | A full http(s) URL, or one of `deepseek`, `bing`, `baidu`, `youdao`, `google`, `googleTranslate`. Any other scheme, `file:` and `javascript:` included, is refused with `bad-url`. |
| `browser_open` | `name` | A handle of letters, digits, `_` and `-`: a run of anything else collapses to one hyphen, and past 24 characters the name is **cut, not refused** (so `"My   Tab!!"` becomes `My-Tab` and a 40-character name becomes 24). Omit it and the tab is named after the site (`bing`, or `github-com-repo` when the last path segment is a short word); a collision gets `-2`, `-3`… rather than an error. The only name refused is one with no letter or digit left in it. |
| `browser_open` | `shared` | Publish this tab so another conversation may read and click it. Defaults to private. |
| `browser_open` | `background` | Open without switching the sidebar to the new tab (default `false`). |
| `browser_read` | `tabId` | Which tab (id or name); omitted, the selected one. |
| `browser_read` | `maxChars` | Cap on returned characters: default 8000, ceiling 200000. |
| `browser_read` | `offset` | Character offset to start at — pass `nextOffset` from the previous read to continue. |
| `browser_read` | `selector` | Read one element instead of the whole page. |
| `browser_read` | `find` | Report how often this text occurs, with a few snippets and their offsets. Cheaper than paging to the paragraph you only want to confirm exists. |
| `browser_read` | `includeInventory` | Also return headings, links and form-field selectors (default `false`). Worth one call before clicking or typing: it is the difference between a real selector and a guess. |
| `browser_read` | `fromEnd` | Read the newest end of a chat, log or feed (default `false`); do not combine it with `offset`. |
| `browser_act` | `action` (required) | One of the 19 verbs above. |
| `browser_act` | `url` | `navigate`: a full http(s) URL or a shortcut name. |
| `browser_act` | `selector` | The target for `click`, `doubleClick`, `rightClick`, `hover`, `type`, `focus`, `clear`, `select`, `setChecked`, `upload`, `scrollIntoView`, `wait`, and the source of `drag`. |
| `browser_act` | `text` | `type`: what to enter. `wait`: the text to wait for. |
| `browser_act` | `key` | `key`: the `KeyboardEvent.key` value — `Enter`, `Tab`, `Escape`, `ArrowDown`, or a literal character. A keyDown/keyUp pair is synthesized, so page-level handlers fire. |
| `browser_act` | `modifiers` | `key`, `click`, `doubleClick`, `rightClick`: a chord such as `"ctrl"` or `"ctrl+shift"`. The accepted words are `alt`/`option`, `ctrl`/`control`, `meta`/`cmd`/`command`/`win`, `shift`; anything else is `bad-modifiers` rather than a silently plain key. |
| `browser_act` | `button` | `click` family: `left` (default), `right` or `middle`. |
| `browser_act` | `clickCount` | `click` family: default 1. Use `doubleClick` rather than 2. |
| `browser_act` | `x`, `y` | Viewport coordinates, used **instead of** a selector by `click`, `hover` and (as the source) `drag`. A click given both refuses: one target, or an ambiguous one. |
| `browser_act` | `toSelector`, `toX`, `toY` | `drag`: where to drop. |
| `browser_act` | `steps` | `drag`: intermediate mouse moves, default 8 — more is smoother and slower. |
| `browser_act` | `deltaY` | `scroll`: vertical pixels, positive scrolls down, default 600. |
| `browser_act` | `options` | `select`: the option values or labels to choose. |
| `browser_act` | `files` | `upload`: absolute Host paths. Every one is checked against `agentUploadRoots` before a single byte moves. |
| `browser_act` | `checked` | `setChecked`: `true` ticks, `false` unticks. |
| `browser_act` | `submit` | `type`: press Enter afterwards (default `false`). |
| `browser_act` | `timeoutMs` | `wait`: default 8000, ceiling 60000. A timeout is an answer, not a fault: the result is `waited: false` and the page is still there to read. |
| `browser_tabs` | `action` | `list` (default), `open`, `close`, `select`, `rename`, `share` or `close-mine`. |
| `browser_tabs` | `url` | `open`: a full URL or shortcut name. |
| `browser_tabs` | `tabId` | The tab to act on, by id or name. For `close-mine`, the one tab to keep. |
| `browser_tabs` | `name` | `open` and `rename`: the handle to give the tab. Renaming a tab **the user opened** claims it for this conversation — that is the only way an agent can adopt one, and it is what stops the rename from being cosmetic. |
| `browser_tabs` | `shared` | `open` and `share`: whether other conversations may read and click the tab. Omitted, `open` uses the plugin setting; `share` treats an omitted flag as `true`. |
| `browser_tabs` | `background` | `open`: open without switching the sidebar (default `false`). |
| `browser_screenshot` | `tabId` | Which tab; omitted, the selected one. |
| `browser_screenshot` | `selector` | Capture only the matching element instead of the whole page. |
| `browser_screenshot` | `fullPage` | Capture the whole scrollable page (default `false`). |
| `browser_screenshot` | `scale` | Downsample factor between 0.2 and 1, default 0.5; values outside the range are clamped rather than refused. |

A tab is a **named, owned** thing, not just an id: the id is the machine key, the name is the handle a model can guess from the request and repeat back in a refusal, and the owner is what keeps one conversation out of another's page. The full contract — the ownership matrix, the cap, the upload allowlist — is in [docs/AGENT-TAB-CONTRACT.md](docs/AGENT-TAB-CONTRACT.md).

A few deliberate choices:

- **There is no raw `eval` tool and no route that accepts arbitrary JavaScript.** The only evaluation endpoint is `POST /api/sidebrowser/eval-safe`, and it accepts eleven named operations: `click`, `type`, `key`, `scroll`, `hover`, `scroll-into-view`, `focus`, `clear`, `select`, `set-checked`, `read`. Each maps onto a driver method whose page function is a **literal written by this plugin**, and caller-supplied values arrive as serialized arguments through `Runtime.evaluate`'s `args`, never concatenated into code. Executing arbitrary JS inside the user's logged-in browser would turn page content into an injection vector, and this plugin does not cross that line. **`upload` is the one operation the route names and then refuses**, even though the driver implements it: this route is reachable from anything running in the panel's origin, and an upload reads a local file into a page, so a compromised client would leak the disk rather than the page. Upload exists only on the agent-tool path, behind the upload-roots whitelist.
- **A failed request is attached to the answer that caused it, as `pageIssues`.** When the page reports a request that failed (HTTP 4xx/5xx, with the method, the url, the status and the first 2048 characters of the response body), a console error, or a dialog, the next `browser_act` or `browser_read` carries one extra optional key listing them. On a page that behaved the key is **absent**, not empty, so the common case costs nothing. Dialogs are recorded **and accepted**: an unanswered `alert` stops the renderer at that statement, and a wedged page makes every later call time out instead of answering. This exists because a B站 upload answered HTTP 412 with `{"code":244001}` in the body, nobody read it, and the failure was misdiagnosed as headless-browser detection — the page had already said what was wrong. Bodies are fetched for at most three failures per answer, and a failure the page cancelled itself is not reported, because an aborted search is the page working correctly.
- **Refusals are return values, not exceptions.** "This page needs a login" comes back as a structured `ok:false` result the model should report to you rather than retry as an internal fault. The codes worth knowing: `no-browser`, `bad-url`, `selector-not-found`, `tab-not-found`, `no-tab`.
- **A refusal never repeats what it is protecting.** A refusal for another conversation's private tab carries a code and a remedy, and deliberately not that tab's title or URL — echoing the title would leak exactly what the rule exists to keep.
- **The ownership refusals name the owner and the way out.** `tab-not-yours` is returned for closing a tab the user opened, for touching another conversation's tab, and for navigating or closing a tab that was shared with you; the message always says who does own it and what to do instead ("open your own tab for that page"). `bad-tab-name` says the shape it wanted (at least one letter or digit, at most 24 characters) rather than just rejecting the string.
- **Form actions refuse on the page's terms, not the model's.** `option-not-found` means no option in that `<select>` has the value or label given; `not-checkable` means the element is not a checkbox or radio; `bad-modifiers` means one word of the chord is not a modifier name, so the alternative — sending a plain `n` when `ctrl+n` was meant — never happens silently.
- **Upload is a tool action and only a tool action.** There is no `/upload` route, so a page — or anything else that can reach the loopback routes — cannot hand a path to this plugin. `browser_act {action:"upload"}` is the single entry point, and it checks every path against `agentUploadRoots` **before** the ownership check and before any file is opened. The codes are `upload-not-configured`, `upload-not-found`, `upload-not-absolute`, `upload-outside-roots` and `upload-not-a-file`, and each refusal lists the roots it would have accepted.
- **Only http/https.** Schemes such as `file:` and `javascript:` are refused.
- **Screenshots return a path, not image data.** A base64 PNG is megabytes and would bloat every later context window carrying the session; the file is written to disk and the model reads it if it needs the pixels.

### The selected-text popup

Select text in a conversation and the popup beside it offers:

- **AI explain** — asks through the DeepSeek **web page**, not an API. The plugin confirms the host browser is attached, navigates to `chat.deepseek.com`, waits for the page to mount, types the prompt into the first composer selector that matches, presses Enter, then polls the page text until the answer stops growing and cuts out the last assistant turn. A single word and a longer passage are prompted differently, and the selection is wrapped in `<selection>` so selected text is not read as part of the instruction.
- **Translate** — a translation site, routed by the shape of the selection. With the default `translationEngine: auto`, a single **word** goes to **有道词典** (`dict.youdao.com`, which answers a word with entries, phonetics and examples) and a **sentence** goes to **Bing 翻译**; 有道's sentence translator does not carry a whole sentence usefully through its URL form. Pinning `youdao`, `bing` or `baidu` in the settings uses that one site for everything.

  If the site renders, that is the end of the path: the result is on screen in the sidebar and the popup says which site it is on. This is deliberate — the page used to be judged by a length heuristic, so a site that had rendered but did not parse to a long enough string was treated as a failure and the fallback **navigated away from the page you were reading** and replaced it with a DeepSeek login screen. Only a site that produces no readable text at all now falls back to the DeepSeek web page.
- **Copy**.

The popup is defensive by construction: no browser attached, signed out, composer missing, no answer within 90 seconds and host-route failure are each reported as one honest line you can act on, never as an empty answer box. A logged-out chat is caught in **about six seconds**, not at the deadline: such a page still renders a composer, so the prompt can be typed and Enter swallowed without complaint, and the bridge watches for the prompt ever becoming a turn — when it does not, that is reported as login-required rather than leaving you watching a dead button. **"I could not read an answer" is never presented as though it were the model's reply** — the difference matters, because the first is you fixing a login and the second is misinformation.

---

## Configuration

Settings live in **this plugin's own row in the profile** (entry id `ui-sidebrowser`) — Host-side config, not browser localStorage: settings follow the profile to another machine, and one value — the target language, the translation engine — is therefore read by both the DeepSeek-web bridge and the translation-site path.

**These values really reach the panel now.** The Host serves its resolved settings at `GET /api/sidebrowser/config` and the client reads them once at startup. The client used to take them from a `configForms` service that no shipped DSH package provides, so every setting silently fell back to the client's own compiled-in defaults — a translation site you had chosen and an interval you had set both did nothing. The route below is the channel that actually exists: the Host owns the schema and the volatile fields.

The plugin also registers a **settings card** into a `settings.section` seat. No shipped DSH package (as of `dsh-client-ui-*` 0.2.0-rc.2) declares that seat, so today the card does not render — configure the row through the profile's `cordis.patch.yml` (see below). The registration is a safe contribution: the moment a Host declares the seat, the card appears without any code change.

The card is staged: what you type stays in a draft until you press **Save**, which commits everything as one revision-fenced atomic mutation. Nothing lands in the settings document keystroke by keystroke.

The Host-side `Config` in `src/index.ts` is the single source of truth for these fields:

| Field | Type | Default | Meaning |
| --- | --- | --- | --- |
| `enabled` | boolean | `true` | Master switch. When false the routes and the tools are not mounted at all. |
| `executablePath` | string | `''` | Custom browser executable. Empty probes the standard Chrome / Chromium / Edge locations. |
| `port` | number | `0` | Fixed CDP debugging port. `0` means the OS assigns a free port (the default, avoiding collisions with a second dsh profile or an existing debug browser). |
| `userDataDir` | string | `''` | Chrome profile directory. Empty uses a stable per-user path under the temp directory. |
| `headless` | boolean | `true` | Run without a window. On by default: the page lives in the sidebar and nothing pops up in front of the conversation. Set it to `false` to get the real window back (signing in by hand, for instance); that needs a DSH restart, and `POST /api/sidebrowser/window` is the same switch without one. |
| `captureIntervalMs` | number | `1000` | Capture interval in **milliseconds**, 250–10000. |
| `captureScale` | number | `0.5` | Screenshot downsample factor, 0.2–1. |
| `selectionPopup` | boolean | `true` | Whether the selection mini-popup appears. Real: turn it off and no box appears beside your selection. |
| `autoReveal` | boolean | `true` | Whether the right sidebar expands itself. Pressing Translate or AI explain, and the model driving the page with its `browser_*` tools, both bring the side browser into view; with this off the sidebar appears only when you open it yourself. **The switch beside the bottom-left button controls it directly**, and the settings card edits the same field. |
| `agentTools` | boolean | `true` | Whether the `browser_*` tools are registered. Real: turn it off and the model loses browser control while the sidebar keeps working — exactly the "I want the browser but not model control" case. |
| `defaultUrl` | string | `https://chat.deepseek.com/` | The address a fresh tab opens. Must be http(s). |
| `shortcuts` | string | `''` | Quick-launch shortcuts, one `name url` per line. **Kept, but no longer rendered**: the shortcut buttons were removed from the panel at the user's request, and the field stays so a value you have already entered does not disappear from your settings. Type a URL into the panel's address bar instead — it takes a bare domain or a search term. |
| `targetLanguage` | string | `zh-Hans` | Target language for the translation action, as a BCP 47 tag. |
| `translationEngine` | string | `auto` | Which translation site **Translate** prefers. `auto` is not one site: a single word goes to 有道词典 and a sentence to Bing 翻译. `youdao` / `bing` / `baidu` pin one site for every selection. |
| `agentTabCap` | number | `8` | How many tabs one conversation may hold at once, 0–20; `0` turns the cap off. A Host gets no event that says a conversation has ended, so nothing can reclaim tabs at that point — this bounds the damage a model that never closes anything does to your strip, by closing that conversation's **own** oldest tab each time it opens one past the cap. Eight is enough for a research run and few enough that the strip stays readable. |
| `agentUploadRoots` | string | empty | The directories an `upload` may take files from, separated by `;`, `,` or newlines. **Empty refuses every upload.** A colon is deliberately not a separator: on Windows it is part of every absolute path, so splitting on it would turn `E:\work` into `E` and `\work`. |
| `agentTabSharing` | boolean | `false` | Whether a tab an agent opens is published to other conversations by default. Off, because the other default fails **silently**: two agents working at once would each read the other's pages, including whatever you were signed into. |

**The interval's unit trap.** The Host stores `captureIntervalMs` in **milliseconds**; the settings card displays and edits **seconds**. The card converts at its own two boundaries so no other code has to know — but if you edit `settings.yaml` by hand, you are writing milliseconds.

**The widening trade-off: why a page can be laid out wider than the sidebar.** A narrow sidebar is narrower than some sites' minimum comfortable width. When the Host reports that a page overflows the panel by more than a scrollbar's worth, the panel lays the page out **wider** than its own box — up to `MAX_LAYOUT_WIDTH_PX`, 1280 CSS pixels — and scales the picture back down into the sidebar. The height is scaled by the same factor, so the aspect ratio always matches the box and `object-fit: fill` cannot distort. This exists so a wide page is shown as the site intends rather than collapsed into a one-column phone layout with a horizontal scrollbar.

The cost is real and worth knowing: **a widened page has smaller text.** Measured, for a 14px body font in a 564px-wide sidebar: at the box width the text is 14.0px on screen; widened to 960 it is 8.2px; widened to 1280 it is 6.2px. So the widening is a genuine trade — horizontal fidelity against legibility. On a wider sidebar the same page needs less widening (at 750px, 960 gives 10.9px), and a page that fits is never widened at all.

The layout width **tracks your sidebar in both directions**: it is never narrower than the panel box (which would magnify the capture into blur), and it is capped at 1280 only when the *page's own need* is what drives the widening — a sidebar dragged wider than 1280 is laid out at its own width. Once a page has asked for room it keeps it, so dragging the sidebar in and out does not make the page reflow and oscillate. `MAX_LAYOUT_WIDTH_PX` is currently a constant in `src/client/panel/live-surface.tsx`, not a setting: turning it into one needs a Host schema field, and the comment there marks it as the single line to change when that field exists.

**When changes take effect:** every field is volatile, so an edit commits in place instead of remounting the plugin, which would kill the Chrome you are using. But the four launch-affecting fields — `executablePath`, `port`, `userDataDir`, `headless` — are read when the driver is constructed, so they need a **DSH restart** to matter. That is deliberate: changing them under a live Chrome would orphan your window. `headless` has the `POST /api/sidebrowser/window` escape hatch — it relaunches the browser in the other mode against the same profile directory, which is safe because the session lives in the profile rather than in the window.

### Host control routes

The plugin registers routes under `/api/sidebrowser` for the client's same-origin calls. Every one of them passes a trust fence: **the socket must be loopback**, the **Host header must name loopback**, `Origin` must match (or `sec-fetch-site` must not be `cross-site`), and at least one browser-origin marker must be present (`sec-fetch-site: same-origin`, an `Origin`, or the Host's browser-auth cookie). A bare `curl` is refused with 403.

| Method | Path | What it does |
| --- | --- | --- |
| GET | `/config` | The Host's resolved plugin settings, which the client half reads at startup |
| GET | `/state` | Browser snapshot (attached / loading / title / url / current tab) plus the shortcut names |
| POST | `/window` | Show (`{"show": true}`) or hide (`{"show": false}`) the real Chrome window; relaunches against the same profile directory |
| POST | `/navigate` `/back` `/forward` `/reload` | Navigation and history |
| GET | `/tabs`; POST `/tabs/open` `/tabs/close` `/tabs/select` | Tabs. The listing returns the whole tab record — `id`, `name`, `owner`, `shared` when set, `url`, `title`, `selected` — and the `name` is the handle every agent-facing parameter accepts in place of the id, so the chip the strip draws and the handle a tool addresses are the same string. `/tabs/open` also takes an optional `name` and `shared`; a tab opened from the strip carries **no owner** — only the agent tools stamp one, because a tab you opened is yours |
| POST | `/tabs/rename` | Give a tab a new name (`tabId` and `name` both required; a missing name is `tab-name-required`). The answer carries the tab, so the strip renders the result without a second round trip |
| POST | `/tabs/share` | Publish a tab to other conversations, or withdraw it (`tabId` and `shared` both required; a missing `shared` is `shared-required`). `shared` is required rather than defaulted because it is a privacy switch, and a missing field quietly answering `true` would be the one failure with no visible symptom |
| POST | `/screenshot` | One capture (`fullPage`, `scale`). `scale` defaults to 1 here, against the tool's 0.5: the panel trades fidelity for bandwidth on purpose, a capture request is asking for the picture |
| POST | `/client-report` | The client half's account of itself, stored beside the Host's own frame id so a disagreement between the two is visible in one place |
| GET | `/client-report-state` | Reads that report back. A separate path rather than the same one: the route table is keyed by path, so a GET and a POST on one would leave only one of them reachable |
| GET | `/reveal` | A monotonic counter of agent-driven browser activity plus the conversation it belongs to; the **collapsed** panel polls it and expands when the number moves. Deliberately the cheapest route here — two values out of memory, no driver work, no snapshot, no browser I/O — so it has no await that could leave a closing panel holding a socket |
| GET | `/frame` | The change-detected live frame: an unchanged page answers with metadata and no payload. It also takes an optional `?have=<frameId>` — the newest frame id the client already holds — so a panel that mounts after the Host's first capture is handed the frame it is missing instead of an "unchanged" about a frame it has never seen. The changed branch carries `url` / `title` / `frameId` / `capturedAt` as well as the image |
| POST | `/text` | Page text. Takes `maxChars`, `offset` (pass `nextOffset` from the previous read to page through a long page), `selector` (read one element), `find` (report where a substring occurs, without the whole page), `includeInventory`, `fromEnd` (keep the end rather than the beginning when the cap bites — a chat's newest turn is at the bottom) and `tabId`. Answers with `total`, `offset` and `nextOffset`, so paging is exact rather than approximate |
| POST | `/click` `/type` `/key` `/scroll` | Input actions |
| POST | `/eval-safe` | Eleven named operations (click / type / key / scroll / hover / scroll-into-view / focus / clear / select / set-checked / read), **not** arbitrary evaluation. `upload` is refused here by design — it is the one verb that would turn a client-origin request into a local-file read — and lives only on the `browser_act` path, behind the upload roots |

---

## Privacy & security

Please read this section properly. The capabilities here are strong, and so is the responsibility that comes with them.

**What it can do**

- **Read anything on the page.** `browser_read` returns the current page's rendered text. Whatever you let it open, it can read — including pages you are logged into.
- **Click and type on your pages.** `browser_act` can press buttons, enter text into fields and hit Enter to submit forms. It can take any action on a web page on your behalf.
- **Act in a real browser.** It drives a real Chrome on your machine, in a real profile, against your real logins. The window is hidden by default; raise it and you can watch everything it does.
- **Send a file from your disk, within one boundary.** `browser_act {action:"upload"}` attaches Host files to a page's file input, and the model chooses the paths. This is the only action that moves data **off** the machine rather than around a page, so it is the only one bounded by an allowlist you write down: `agentUploadRoots`. Everything else about an upload can look like success, which is why the check happens before the page is touched.

**What it does not do**

- **It sends nothing to any third party.** Beyond the sites you choose to open, no data leaves. The only runtime dependency is `ws`, used to reach the Chrome debug port on your own machine.
- **It executes no arbitrary script.** There is no `eval` tool and no route that accepts arbitrary JavaScript. The one evaluation endpoint, `/eval-safe`, accepts eleven named operations (`click` / `type` / `key` / `scroll` / `hover` / `scroll-into-view` / `focus` / `clear` / `select` / `set-checked` / `read`), each mapping onto a driver method whose page function is a literal written by this plugin, with caller values passed as serialized arguments through `Runtime.evaluate`'s `args` and never concatenated into code. It answers `upload` with `unknown-operation`, deliberately: the driver can upload, but the route is reachable from the panel's origin, and an upload is a disk read with a page attached.
- **It does not touch your everyday browser.** It runs in its own Chrome profile directory, so it never reads your normal browsing history, cookies or other signed-in sites.

**Boundaries worth knowing**

- **The login persists.** The DeepSeek session in the dedicated profile directory survives until you delete that directory — including across the window toggle, which relaunches the browser against that same directory. It defaults to a per-user path under the temp directory (`<tmp>/dsh-sidebrowser-<user>`) and can be pointed elsewhere with `userDataDir`. Delete the directory to drop the login.
- **Uninstalling the plugin closes the Chrome it started.** Deliberately: leaving a debug-enabled browser running in the background is not a good outcome.
- **The control routes are local-only.** Loopback socket, Host/Origin checks and the browser marker together keep remote and cross-site callers out. It is still an endpoint that can operate a logged-in browser, so do not expose it to a LAN or the public internet.
- **Screenshots are plaintext.** The live view in the sidebar is exactly what the host browser is showing. If the page holds sensitive information, the screenshot holds it too.
- **An upload boundary is a directory, not a file.** `agentUploadRoots` names directories, and any file inside one may be attached to any page the model has open. Point it at a dedicated folder rather than at a home directory; the default is empty and grants no upload access. Leaving the field empty is the stricter setting: it refuses every upload. The paths are checked twice, lexically and again after resolving links, so `..` and a symlink pointing out of the root both fail.

**Suggestions**

- Do not run an agent against a page holding sensitive data unless you are confident in what that model will do.
- To tighten access in layers: `agentTools: false` keeps the sidebar but denies the model browser control; `selectionPopup: false` turns off the selection box; `enabled: false` turns everything off. To remove the plugin entirely: `dsh plugin --profile <profile> remove` — note it deletes **only the `dependencies` entry**; remove the package name from `dsh.profile.bundles` by hand as well, or the Host will try to load a package that is no longer there on the next start.
- Check your DeepSeek web conversation history now and then — "AI explain" uses the real conversation and leaves a record there.

---

## Development

```bash
pnpm install
pnpm build       # tsdown: ESM for the Host half, loader-wrapped CJS for the client half
pnpm typecheck   # tsc --noEmit
pnpm test        # vitest run
pnpm verify:real # drives a REAL Chrome and a REAL page (see below)
```

### Verifying against a real browser

Every gate below launches a real Chrome in its own throwaway profile, drives real CDP, and prints `PASS`/`FAIL` per check with the measured numbers. All are headless by default.

```bash
pnpm run verify:bundle        # the client bundle's loader envelope, module shape, inject list, tab identity
pnpm run verify:real          # 40 checks — the browser_* tools and the DeepSeek-web bridge
pnpm run verify:agent-tabs    # 64 checks — tab naming, the ownership matrix, the cap and close-mine, through the tools on a real Chrome
pnpm run verify:act-actions   # 121 checks — the 19 act verbs and the ownership matrix on a real Chrome
pnpm run verify:live          # 17 checks — the live transport end to end
pnpm run verify:live:fetch    # 16 checks — the long-poll transport
pnpm run verify:live:quality  # 24 checks — resolution, flicker, cadence, JPEG quality
pnpm run verify:live:aspect   # 24 checks — the picture's aspect ratio equals the panel box's
pnpm run verify:live:flicker  # idle behaviour: a still page stops producing pictures
pnpm run verify:live:latency  # the frame's end-to-end latency
pnpm run verify:deepseek-web  # 44 checks offline, 50 with SIDEBROWSER_LIVE=1
```

Run `verify:real` after changing the `browser_*` tools, `verify:agent-tabs` after changing anything about tab names, ownership, the cap or `close-mine`, `verify:act-actions` after touching a `browser_act` verb or the permission check behind it, and `verify:live:*` after changing anything about the live view.

`verify:real` imports the production driver, the production `browser_*` tools and the production DeepSeek-web bridge, launches a real Chrome, and drives real pages against 40 assertions:

| Area | What it proves |
|---|---|
| `browser_open` / `browser_read` | a new tab is created, and the read returns the rendered text plus **real** selectors for the form and the links |
| `browser_act` | typing and clicking actually change the page's DOM; scrolling actually moves the viewport; a `file:` url is refused rather than obeyed |
| `browser_tabs` | list / select / close, and a closed tab leaves the strip; no `chrome://` blank page is ever tracked |
| `browser_screenshot` | a PNG is written to disk, and it is not empty |
| AI explain | the composer is found, the prompt is typed, Enter is sent, the streaming answer is awaited, and the extracted text is the model's reply — **without** the user's prompt and **without** the model label |
| Translation | the site is opened with the text, the result is on the page, and the engine used is reported |

That table is honest about its own age. `verify:real` predates the ownership model and most of the verb list: of the 19 `browser_act` actions it drives three (`type`, `click`, `scroll`), and its `navigate` is a refusal rather than a navigation. Tab naming, the ownership matrix, the tab cap and `close-mine` belong to `verify:agent-tabs` — **64/64, measured**, headless, in its own throwaway profile. The verb list belongs to `verify:act-actions` — **121/121, measured** the same way — which drives fifteen of them on a page it owns against a fixture that records what each verb did to it, then has a second conversation attempt all nineteen on a private tab and finds that page byte-identical afterwards. Four verbs are still spy-asserted only where the page is concerned (`select`, `setChecked`, `key`, `upload`), and [`docs/VERIFICATION.md`](docs/VERIFICATION.md) keeps those apart claim by claim rather than letting a green gate cover them.

`verify:live:quality` and `verify:live:aspect` are the two that guard the user's loudest complaint, the stretched picture. `verify:live:aspect` deliberately includes a **control**: it feeds the encoder the pre-fix pair from the old bug (a widened width with the original height, `1280 × 900` into a `564 × 900` box), measures **+126.95% distortion**, and asserts its own arithmetic rejects it. That control is what stops the aspect checks from being vacuous — a gate that cannot fail proves nothing.

Nothing in the plugin is mocked; only the page is a local stand-in, because the real sites need an account and must not be driven by a test. Set `SIDEBROWSER_CHROME` to point at a different browser. `SIDEBROWSER_HEADLESS=0` will **put a real window on your screen** — it is for watching a gate run by hand, and `docs/SESSION-HANDOFF.md` §12 records why the default must stay headless.

### Layout

```
src/
  index.ts                  Host entry: config schema, single-instance guard, effect lifetime
  browser/
    cdp-client.ts           Minimal CDP WebSocket client (ws only)
    driver.ts               Stateful controller: launches Chrome, owns tabs, turns intents into CDP calls
    screenshot-stream.ts    Timed capture with change detection and single-frame retention (the fallback when the live view is unavailable)
    screencast-bridge.ts    The live-view source: owns one Chrome screencast, follows tab switches, fans frames out
    tab-name.ts             Tab names: slugging a URL, 24-character rule, dedupe suffixes. Pure string work (no BrowserError import, or driver.ts and this file would import each other)
  host/
    routes.ts               /api/sidebrowser control routes and the trust fence
    live-gateway.ts         The /api/sidebrowser/live WebSocket: frame fan-out, input dispatch, viewport lock, viewer refcount
    agent-tools.ts          The six browser_* tools
    tab-policy.ts           The ownership matrix as one function: own tab / user's tab / another conversation's tab, per permission
    upload-guard.ts         The upload allowlist, checked twice (lexical, then realpath). Pure, so the symlink-escape and sibling-prefix cases are testable without a browser
  client/
    index.ts                Client plugin entry (JSX-free; re-exports surfaces)
    surfaces.tsx            Every registration: tab type, body, title, menu item, footer row, settings card, popup host
    panel.tsx               The sidebar panel (URL bar, navigation, text toggle, live view, tab strip)
    panel/
      live-surface.tsx      The interactive surface: the viewport handshake, and pointer/wheel/key forwarding
      use-live-frame.ts     The polled frame, and the live socket and long poll that replaced it
      use-browser-state.ts  The panel's browser-state subscription
    selection.ts            Selection recognition (word / passage) and placement maths
    selection-host.tsx      Document-wide selection listener
    selection-popup.tsx     The popup itself
    settings-card.tsx       The settings card, and the write path: Host → form → this browser
    shortcuts.ts            Parsing and validation for the retained `shortcuts` setting
    api.ts                  Typed route client that never throws an unhandled rejection
    deepseek-web.ts         Asking / translating through the DeepSeek web page (defensive extraction)
    locales.ts              Chinese and English copy
tests/                      vitest: driver, screenshot stream, selection classification, config defaults
```

Three architectural boundaries are worth remembering: **the Host half owns the Chrome process and the client half is only a same-origin asynchronous view of it**; **the plugin launches the browser lazily** — the first actual use pulls it up; and **the two halves register two different tab kinds** (`browser` and `sidebrowser-cdp`), so neither can shadow the other.

---

## Acknowledgements

Thanks to DeepSeek Harness for this plugin API — in particular the right sidebar's two-stage tab registration — and for documenting the bundle install shape. This plugin is just one implementation on its public interfaces.

---

## License

[MIT](LICENSE)