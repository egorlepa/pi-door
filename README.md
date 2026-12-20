# pi-door (`door`)

Standalone Rust agent runtime, HTTP/SSE server, CLI, and Preact web workspace.

- **Architecture:** [core/ARCHITECTURE.md](core/ARCHITECTURE.md)
- **Operator Guide & CLI Reference:** [core/README.md](core/README.md)

## Repository Layout

- [core/](core/) - Rust Cargo workspace (`door-proto`, `door-store`, `door-llm`, `door-tools`, `door-mcp`, `door-ext`, `door-runtime`, `door-server`, `door-cli`), systemd/config examples, and browser bundle entrypoint ([core/ui-v2/](core/ui-v2/)).
- [ui/](ui/) and [shared/](shared/) - Preact web workspace components (transcript, composer, file explorer/viewer, git diff, session inbox).
- [config/](config/) - Portable system prompt templates (`SYSTEM.md`, `compaction.md`, `auto-title.md`, `web-search.md`).

## Quick Start

```bash
# Build Rust binary and web UI bundle
(cd core && cargo build --release -p door-cli)
bun install && bun run build:ui

# Initialize XDG configuration (~/.config/door/)
./core/target/release/door init

# Start HTTP/SSE server + web UI
./core/target/release/door serve --ui-dir ./core/dist-ui

# Run a single headless prompt from CLI
./core/target/release/door run -p "Check git status"
```

## Verification

```bash
(cd core && cargo clippy --workspace --all-targets -- -D warnings && RUSTFLAGS="-D warnings" cargo test --workspace)
bun run typecheck && bun run test
```
