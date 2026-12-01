# Changelog

## [0.3.0] - 2026-12-01

### Added
- Optional LAN HTTPS (`PI_DOOR_WEB_TLS_CERT`, `PI_DOOR_WEB_TLS_KEY`), installable PWA manifest and service worker, and Web Push notifications for mobile and desktop browsers.
- Unified session notifications across browser and VS Code for finished runs, failures, and extension input dialogs.
- In-place `/reload` for idle session workers in the web service without restarting the service.
- Text file attachments in browser and VS Code chat via `+`, clipboard paste, and drag-and-drop (including files from VS Code Explorer).
- `mcpFiles` and `projectContext` support in `extensions/subagent.ts`, hiding unreachable prompt sections.

### Changed
- Simplified installation and updates: UI runtime dependencies (`preact`, `marked`, `highlight.js`) now live in the root `package.json`, so `pi install` and `pi update` install everything needed to run the session service directly from `~/.pi/agent/git/github.com/egorlepa/pi-door` without a second `git clone` or manual `bun install`.
- Separated shared protocol/state (`shared/`), host-agnostic Preact UI (`ui/` with `--pi-*` CSS tokens), web service (`web/`), and VS Code adapter (`vscode/`).
- Aligned prompt guidance on push notifications and scope/risk/verification work estimates.

### Fixed
- Reconnect stale SSE connections after device sleep and avoid unexpected mobile input focus.
- Refresh session token/context stats mid-turn after assistant `message_end` and `set_model`.
- Restore queued attached text files as chips on draft restore, require double tildes (`~~`) for Markdown strikethrough, match VS Code Dark+ inline/preformat code colors, and remove stray focus outlines and container tab stops.

## [0.2.0] - 2026-11-29

- Shared browser and VS Code sessions backed by a local Bun session service, project folder browser, steering while running, idle session scavenging, and trusted LAN listener.

## [0.1.2] - 2026-11-28

- VS Code extension packaging and reliability fixes.

## [0.1.1] - 2026-11-28

- English documentation and setup guide.

## [0.1.0] - 2026-11-28

- Initial public release of Pi Door extensions and VS Code client.
