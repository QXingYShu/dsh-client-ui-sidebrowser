# Changelog

## 0.2.0 — 2026-11-28

### Agent workflow

- Added `browser_window` with `status`, `show` and `hide`, so an agent can hand sign-in, CAPTCHA and other website security checks to the user in the real Chrome window. It does not attempt to bypass site controls.
- Added `browser_read { fromEnd: true }` for chats, logs and feeds whose useful content is newest at the bottom.
- Marked browser opening, tab mutation and window switching as concurrency-unsafe. Reads, actions and screenshots address the same tab checked by the tool even if the sidebar selection changes.

### Reliability and safety

- Chrome is given a chance to flush its profile before a mode switch. The driver attempts to restore **all** tracked tabs instead of only the first three, preserves their logical IDs and ownership, and reports partial restoration. Unsaved form input and navigation history are not restored.
- Fixed the ownership policy: user-opened tabs may be read and acted on but not navigated, shared or closed by an agent; only the owning conversation can change another conversation's tab sharing.
- Removed the developer-specific default upload directory. A fresh install now refuses uploads until `agentUploadRoots` is configured explicitly.
- Exposed actual window/restart state through `/api/sidebrowser/state`; fixed the client state projection dropping `restarting`.
- Added a localized `▣` panel control for manual window takeover.

### Verification

- Added unit coverage for the new tool, concurrency declarations, latest-first reads and full relaunch restoration.
- Extended the real-Chrome agent-tab acceptance gate. Added a loopback fixture proving a persistent cookie and five logical tabs survive both directions of a headed/headless switch.
