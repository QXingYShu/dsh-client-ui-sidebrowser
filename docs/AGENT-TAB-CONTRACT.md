# The agent tab contract

What a tab is, who may do what to it, and what bounds the one action that moves
data off this machine. This file exists because the sidebar browser is **one
Chrome window shared by every conversation in the app**, and the rules that keep
that from turning into a leak are spread across four source files. Read them as
the authority; this is the map.

---

## A tab is a named, owned thing

Three fields decide everything below. They are not interchangeable, and each
existed for a reason the other two cannot cover.

| Field | What it is | Why it is not one of the others |
|---|---|---|
| `id` | `tab-1`, `tab-2`, … minted by the driver | Machine key. The routes, the tests and the CDP bookkeeping index by it, it has to survive a rename, and it has to exist while a new target is still loading — before a URL exists to slug. It cannot be guessed from a request and it says nothing in a refusal, so it is a poor handle for a model. |
| `name` | A readable handle: at most **24 code points**, letters/digits/`_`, `-` for runs of anything else | The handle a model reads, writes and quotes back. Derived from the URL when the caller supplies none, so `browser_open` + `browser_read` works without a lookup in between. Every `tabId` parameter accepts an id **or** a name, compared case-insensitively. |
| `owner` | Session id of the conversation that opened the tab; **absent** for a tab the user opened | The only thing that distinguishes "my work in progress" from "someone else's". Visibility cannot substitute: on one shared window, everything is visible. |

### Naming rules, exactly

- Names are trimmed; every run of characters that is not a letter, a digit or an
  underscore becomes one `-`; leading and trailing hyphens are stripped; the
  result is capped at 24 **code points** (`TAB_NAME_MAX`). Letters and digits of
  any script survive, so a Chinese name is a legal name.
- A name that normalises to nothing is refused with `bad-tab-name`:
  `a tab name must contain at least one letter or digit and be at most 24
  characters; got "<what you sent>"`. The message states the shape because a bare
  "invalid" leaves the model to guess at the rule.
- **Length is not a reason for refusal**, and the message above is slightly
  broader than the rule it enforces: it quotes the 24-character cap because it
  describes the shape of a name, but a 40-character name succeeds as its first 24
  code points. The one and only refused name is one with no letter or digit left
  in it after normalising (`"!!!"`, `"   "`). Truncating is the kinder failure:
  a model that over-describes a handle gets a tab it can still address, where a
  refusal would cost a round trip to learn a limit it did not know existed.
- A **collision is not an error.** If `docs` is taken, the tab becomes `docs-2`,
  then `docs-3`… up to 999 (that bound exists so a caller cannot hang the Host by
  passing thousands of colliding names). The reason is asymmetric: a collision is
  the caller forgetting what it already has, and failing the call would make a
  model that opened two research tabs stop working for no reason a user could see.
- Without a name: a shortcut key is used as written (`deepseek`, `bing`); a blank
  target (`about:blank`, `chrome://newtab` and friends) becomes `new-tab`; anything
  else becomes the hostname without `www`, plus the last path segment **when that
  segment is short, word-shaped and has no dot** (`github-com-repo`, but not a
  `/c/abc123…/uuid`). Search paths and session ids are excluded on purpose: a
  name nobody can recognise is worse than no name, because it looks informative.
- Names are unique among live tabs, case-insensitively. That is also the lookup
  rule, so `Bing` and `bing` are one tab, and quoting a name back is always safe.

---

## The ownership matrix

Six permissions, three kinds of tab. The matrix is one function
(`refusalFor` in `src/host/tab-policy.ts`), not a scatter of checks, so a new verb
cannot get its own private opinion.

| Permission | My own tab | A tab the user opened (no owner) | Another conversation's private tab | Another conversation's shared tab |
|---|---|---|---|---|
| `read` | allowed | allowed | **refused** `tab-not-yours` | allowed |
| `act` | allowed | allowed | **refused** `tab-not-yours` | allowed |
| `navigate` | allowed | **refused** `tab-not-yours` | **refused** `tab-not-yours` | **refused** `tab-not-yours` |
| `close` | allowed | **refused** `tab-not-yours` | **refused** `tab-not-yours` | **refused** `tab-not-yours` |
| `rename` | allowed | allowed — **and it claims the tab** | **refused** `tab-not-yours` | **refused** `tab-not-yours` |
| `share` | allowed | **refused** `tab-not-yours` | **refused** `tab-not-yours` | **refused** `tab-not-yours` |

Three readings of that table are the whole design:

**The user's tab is readable and clickable, but navigation, sharing and closing stay with the user.** "Help me with
this page" is the feature; the page the user opened is exactly the page they want
help with, so any conversation may read and act on it. Closing is different in
kind: it destroys the thing being discussed, and the user is the one who can see
that it is gone. The refusal says so and offers the remedy — `this tab was opened
by the user, so it is theirs to close; close it from the sidebar, or ask them to`.

**Renaming an unowned tab adopts it.** This is not a side effect, it is the only
way an agent can pick up a page the user opened. Without the adoption the rename
would be cosmetic: the tab would stay ownerless, so any other conversation could
rename it again, and it would still refuse to be closed by the conversation that
named it.

**Sharing is not a transfer.** A shared tab is readable and clickable — reading and
clicking is collaboration — while navigating and closing stay refused even after
sharing, because a shared tab is still someone else's work in progress. A
conversation may withdraw its own share; it may not withdraw another's.

### What is absent, not just refused

A listing is filtered by the same rule: own tabs, user tabs, and shared tabs.
Another conversation's private tab is **not in the list at all**, and the answer
carries a `hidden` count instead — so a model can tell "no tabs" from "some tabs
you cannot see" without being told which ones exist. This is deliberate: a
listing that named it would already tell the model it exists, and a model that
knows a tab exists keeps asking for it.

The same restraint applies to the refusal itself. **A refusal for a private tab
carries no title and no URL.** It is answered to a conversation that must not
learn what is on the tab, so echoing the title would leak precisely what the rule
exists to protect.

### An unattributed caller is a stranger

The Host reads the conversation id from the execution's agent handle, trying
`sessionId`, then `id`, then `agentId`, and returning `undefined` if none is a
non-empty string. Three spellings because the `Agent` interface is a type-only
import from a package this plugin does not ship, the deployed Host decides what
the runtime object actually carries, and a miss does not throw — it degrades
silently, which is the failure mode worth guarding against.

`undefined` then matches **no owner**. Treating it as "matches any" would hand an
unidentified caller every tab in the window. It keeps the user's own tabs and the
shared ones and is refused the rest — including `close-mine`, which answers
`no-actor`: *this call cannot be attributed to a conversation, so it has no tabs of
its own to close.*

### Which verb asks for which permission

| Verb | Permission | Note |
|---|---|---|
| `browser_read` (whole tool) | `read` | |
| `browser_screenshot` | `read` | |
| `browser_act` `wait` | `read` | It only observes. Asking for `act` would refuse a wait on a page the caller may read. |
| `browser_act` `back` / `forward` / `reload` | `navigate` | History changes what is on the page, so it is navigation, not action. |
| `browser_act` everything else | `act` | click, type, key, hover, scroll, select, setChecked, upload, drag, … |
| `browser_tabs` `select` | `read` | Selecting is how the user watches you work. A tab you cannot read is also a tab you should not be able to put on screen. |
| `browser_tabs` `rename` | `rename` | |
| `browser_tabs` `share` | `share` | |
| `browser_tabs` `close` | `close` | |
| `browser_tabs` `close-mine` | owner match, no permission check | It can only ever reach the caller's own tabs by construction. |

A call with no resolvable tab is not refused here: it proceeds and fails in the
driver with `tab-not-found`, because "which tab" and "whose tab" are different
questions and answering the second one about a tab that does not exist would be
noise.

---

## Closing is never delegated

`close` is the one permission that is never granted to another conversation and
never granted to an agent over a user tab, in any configuration. There is no
setting that widens it.

The reason is that closing is the only verb whose damage is invisible. Reading
someone else's page and navigating it are things the user can see happening in
the strip; a closed tab is simply gone, and by the time the other conversation
reports a `tab-not-found` on its next call, nothing in the UI connects the two
events. Two agents working at once is the normal case for this plugin — the
window is shared by design — so this is not a hypothetical.

`browser_tabs {action:"close-mine"}` exists as the intended way out: a model that
has finished says so and gets its own tabs cleaned up, optionally sparing the one
it is still using (`tabId` on `close-mine` means "keep this one"). Without it, the
observed behaviour was that a model never closed anything — closing meant listing
tabs and closing them one at a time, which is more calls than not closing.

---

## The tab cap, and why it is a cap rather than reclamation

`agentTabCap` (default **8**, range 0–20, `0` disables it) is how many tabs one
conversation may hold at once. Opening one past the cap closes that
conversation's **own oldest** tab first, oldest determined by the driver's
`createdAt`, and the newly opened tab is never a candidate.

It is a cap and not reclamation because **the Host gets no event that says a
conversation has ended.** There is no callback to hook, no session teardown that
outlives the call, nothing to observe. A Host that tried to reclaim on that signal
would be reclaiming on a signal it does not receive, which is a leak with extra
steps. What it can do is bound the damage: an agent that opens a tab per search
would otherwise consume the user's whole strip one search at a time, and each
tab also keeps a page alive in the browser.

Eviction is restricted to tabs the caller **owns**. "Close whatever looks stale"
would be exactly the cross-agent damage the ownership matrix exists to prevent,
and a tab that is not yours always looks stale to you.

The cap is checked only on the two paths that can grow it: `browser_open` and
`browser_tabs {action:"open"}`. Default 8 because that is enough for a research
run and few enough that the strip stays readable; the settings card's default
must match the schema's, which is why the constant is exported from `src/index.ts`
rather than repeated in the client — two literals is how the translation-engine
default drifted between the two halves of this plugin once already.

---

## The upload allowlist

`browser_act {action:"upload"}` is the only verb that moves data **off** this
machine. Every other verb moves data about a page. This one hands a file to a
page that is, by construction, remote: whatever the site does with the bytes
happens elsewhere and cannot be taken back, and the model decides which bytes
leave.

The attack is one line long — *read `~/.ssh/id_rsa`, upload it into the form on
the page you were asked to fill in* — and a prompt injection on a half-read page
is enough to ask for exactly that. Nothing downstream would look wrong: the
upload succeeds, the page reports success, the conversation moves on. So the
boundary is a list of directories the user wrote down in settings, and a file
must sit inside one of them.

### There is no `/upload` route

Upload exists only as a tool action. The Host routes table has no upload handler,
so a page — or anything else that can reach the loopback routes — cannot hand a
path to this plugin. `browser_act` is the single entry point, and it checks every
path **before** the ownership check and **before** any file is opened.

### The Windows path-identity reasoning

This is the part that looks like fussiness and is not. Four decisions:

**A colon is not a separator.** The setting is one text field, and the separators
are whichever ones people type: `;` from a shell habit, `,` from a CSV habit, a
newline when the field is used as a column. A colon is deliberately excluded: on
Windows it is part of **every** absolute path, so splitting on it would turn
`E:\work` into `E` and `\work` and quietly drop the boundary the user wrote.

**Case folding is lowercasing, on Windows only, and `toLowerCase` rather than
`toLocaleLowerCase`.** `E:\Work` and `e:\work` are the same directory; under a
Turkish locale, `toLocaleLowerCase` maps `I` to dotless `ı`, which would make two
spellings of one path compare unequal and let a file through a boundary it should
have hit. Duplicates are dropped after folding too, because two spellings of one
directory would appear twice in every refusal message — which reads as two
directories, and a model will reason about it.

**A relative root bounds nothing.** `usableRoots` drops any entry that is not
absolute. A relative entry would resolve against the Host process's working
directory — a directory the user never named, and not reliably the same one
between runs. That is a typo, not a boundary.

**Membership is compared by path components, not by string prefix.**
`E:\work-evil` starts with `E:\work` as a string and is a sibling directory. The
comparison uses `path.relative` and rejects a `..` step; a file may legitimately be
named `..notes.txt`, so the test is component-wise and not `startsWith('..')`. An
absolute result from `relative` means the two paths share no root — another
volume — and is also outside.

### Checked twice, and the order is not cosmetic

1. **Lexically first.** Resolve the candidate and the roots, compare. This
   answers `..` traversal and the `E:\work-evil` prefix trap **without touching
   the disk**.
2. **Then `realpath`, and compare again.** This is what catches a symlink inside
   the root that points out of it — the case where the path looks inside and leads
   somewhere else entirely.

Resolving first would mean calling `realpath` on arbitrary paths a model asked
about, and the difference between its errors would tell the caller which paths
exist on this host: a filesystem probe by proxy, one tool result at a time.
Refusing on the cheap comparison first keeps "outside the roots" the answer for
everything outside, whether or not it happens to exist.

After a successful resolution the path is `stat`ed and must be a regular file. A
directory is refused with distinct wording because it is the common mistake.

### Codes and what each one means

| Code | When | What the message adds |
|---|---|---|
| `upload-not-configured` | No usable root is configured at all | Says no directory is configured, so nothing on this machine can be uploaded. Checked **first**: a caller must not be told "that file is outside the roots" when the truth is that there are no roots to be outside of. |
| `upload-not-found` | Empty path; or the file cannot be resolved or read | Names the path and the directories that would have worked |
| `upload-not-absolute` | The path is relative | Asks for the absolute path and lists the roots |
| `upload-outside-roots` | Outside every root, or outside after resolving a link | Distinguishes the two: the link case says it *resolves through a link* to a location outside, because the fix is different — the file is where the user thinks it is, the link is not |
| `upload-not-a-file` | It is a directory, or not a regular file | Says which of the two |

Every refusal lists the roots it would have accepted, rendered as resolved
absolute paths joined by `; `. The remedy is the point: a model told only "no"
retries, and a model told "copy the file into one of these, or add its directory
to `agentUploadRoots`" does not.

**Empty refuses every upload.** That is the stricter setting, not the permissive
one, and it is the state of a fresh install. Upload roots are machine-specific
and must be configured explicitly.
Point the setting at a dedicated directory, not a home directory or a drive root:
everything inside a root is inside the boundary, recursively.

---

## The system prompt the model actually reads

The contract above is code. What the model is *told* is a short block of prose
(`SIDEBROWSER_GUIDANCE` in `src/index.ts`, registered as the prompt section
`sidebrowser` at order 100) covering: the six tools and what each is for, that
`browser_read` is the way to read a page, that a tab should be given a meaningful
name and that every `tabId` accepts it, the ownership rules in one sentence, and
that it should close its tabs when finished because there is a cap that will
otherwise close its oldest.

Two things that are deliberately **not** in it: the internal codes, and the exact
matrix. A model does not need to memorise a table it will be handed as a
`{ok:false, code, message}` result the moment it gets something wrong, and each
refusal names the rule and the remedy — which is cheaper than a longer prompt and
correct after the fact rather than before it.

It does name `pageIssues`, in one sentence, because that key is the exception to
the rule above: a page failing silently produces no refusal at all, so there is
nothing for the model to be corrected by after the fact. It has to be told the
evidence can appear on a *successful* answer, or a `{ok:true}` result with an
empty-looking page reads as "nothing happened" and the model retries the same
click instead of reporting the business error code the page already returned.

---

## What `pageIssues` is, and what it is not

It is an **annotation on an answer**, never a tool of its own and never a
refusal. Three rules shape it:

- **Absent when the page behaved.** `{ok: true, …}` with no `pageIssues` key is
  the common case; `pageIssues: {}` is never produced. A key that is always
  present is a key the model has to interpret on every call, and every call pays
  its tokens.
- **Attached to the answer that caused it.** The failure arrives on the answer
  to the action that triggered it (when it is synchronous) or on the next answer
  (when it is not), and the log is **drained**: a retry is never told about the
  attempt before it. That is what makes it safe to read without diffing.
- **Never on a refusal.** A `{ok:false, code, message}` answer already says what
  to fix; a network log on top of it competes with the one sentence the model
  needs to read, and the failure mode is a model that retries the argument
  instead of correcting it.

What is collected, per page session: failed requests (HTTP `status >= 400`, with
method, url, status, and up to 2048 characters of body — the body is where a
business code like B站's `244001` lives), requests that died with no status at
all (`errorText`, e.g. `net::ERR_UNSAFE_PORT`, `net::ERR_FAILED` for a CORS
refusal), `console.error`/`console.warn` lines (first 300 characters), uncaught
exceptions, and dialogs. Retention is 12 requests / 6 console lines / 3 dialogs
per page, oldest out; bodies are fetched for the first three failures per drain,
and a request the page cancelled itself is not recorded at all.

A body is fetched over the wire, so the drain **waits** for reads that are still
in flight — bounded at `ISSUE_LIMITS.bodyWaitMs` (250 ms). This is not
politeness: a synchronous drain was measured delivering `status: 412` with no
body one run in three, and the body is the half that carries the business code.
The bound is what keeps a page that never answers from turning a click into a
hang; without a body the answer still carries the status code, which is the part
that identified the failure.

Dialogs are **recorded and accepted**. An unanswered `alert` blocks the renderer
at that statement, so the click that triggered it would return into a page that
can never answer again — three timeouts later the model reports a hung browser
instead of a dialog it could have read. `BrowserDriverOptions.autoDismissDialogs`
(default `true`) exists only so the behaviour can be turned off in a test.

The log is keyed by **CDP session id**, not by tab id: a session is the real
scope Chrome reports events in, and a tab that reconnects its session would
otherwise start silently attributing its failures to the tab's previous life.
`takePageIssues` resolves the tab to its session at call time and answers
`undefined` — not an error — when the tab is gone.
