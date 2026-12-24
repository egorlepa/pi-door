# Door (`core/`)

Door is a single-binary Rust agent runtime and HTTP/SSE web server (`door`), paired with the `core/ui-v2` static web frontend.

## Building

### Rust binary (`door`)

```bash
cd core
cargo build --release -p door-cli
# Binary output: core/target/release/door
```

Install locally if desired:

```bash
install -Dm755 core/target/release/door ~/.local/bin/door
```

### macOS binary from Linux

No Mac and no Apple SDK needed, only `zig` and `cargo-zigbuild`:

```bash
rustup target add x86_64-apple-darwin   # Intel; aarch64-apple-darwin for Apple Silicon
core/cross/macos/build.sh x86_64        # or aarch64
```

Sign the result on the Mac (`codesign -f -s <identity> -i <identifier> <file>`) before it replaces an installed binary. macOS ties permissions such as Full Disk Access to the signature, so keep the identity and the identifier the same between updates.

### Web UI bundle (`core/ui-v2` -> `core/dist-ui`)

```bash
bun run core/ui-v2/build.ts
```

This builds `core/dist-ui/` (`index.html`, `assets/`, `icons/`, `manifest.json`, `sw.js`). `door serve` auto-detects `./core/dist-ui`, `./dist-ui`, or `<exe_dir>/../../dist-ui` unless `--ui-dir` or `server.ui_dist_dir` is set.

## XDG Paths

Door never reads or writes `~/.pi/agent/`. All state uses XDG directories:

- Config: `$XDG_CONFIG_HOME/door/` (default `~/.config/door/`, override with `--config-dir` or `DOOR_CONFIG_DIR`)
  - `config.toml` - server, defaults, output guard, compaction, auto-title, subagents, hooks
  - `providers.toml` - LLM providers, API key sources, `/v1/models` discovery, protocol routes
  - `scopes.toml` - workspace scopes and scope-specific hints/skills/agents
  - `mcp.toml` and `mcp.d/*.toml` - global MCP servers (merged in sorted filename order)
  - `hooks/*.lua` - Lua 5.4 extensions (reloaded on `/reload`)
  - `skills/`, `agents/` - global skills and subagent templates
- Data: `$XDG_DATA_HOME/door/` (default `~/.local/share/door/`, override with `--data-dir` or `DOOR_DATA_DIR`)
  - `door.db` - SQLite WAL database (`0600`) for sessions, entries, FTS5 search index, OAuth tokens, push subscriptions
  - `blobs/` - content-addressed large tool outputs and images
- Runtime: `$XDG_RUNTIME_DIR/door/`
- Logging: `--log-level <LEVEL>` or `DOOR_LOG_LEVEL` (default `info`, written to stderr)

## Quick Start

### 1. Initialize starter configuration

```bash
door init
```

Creates `config.toml`, `providers.toml` (pre-configured for local `magpie` at `http://127.0.0.1:3425`), `scopes.toml`, `mcp.toml`, and `hooks/rtk.lua`. Existing files are skipped unless `--force` is passed. Reference copies live in `core/examples/`.

### 2. Start the server

```bash
door serve
# Optional overrides:
door serve --host 127.0.0.1 --port 7700 --lan-host 192.0.2.10 --ui-dir ./core/dist-ui
```

Flags:
- `--no-discover` - skip startup `GET /v1/models` discovery
- `--no-mcp` - skip connecting global MCP servers

Sending `SIGHUP` to `door serve` reloads static UI assets from `ui_dist_dir` in memory without dropping active sessions.

### Checkpointed graceful restart (`door restart`)

`door restart` schedules a round-barrier drain on the local loopback server (`http://<host>:<port>/api/system/restart`): running turns pause cleanly after the current tool round, running background tasks finish and queue their completion events, state is checkpointed to `kv_state["restart_checkpoint"]`, and `door serve` exits with code `75` so a supervisor restarts it and automatically resumes paused/queued sessions.

```bash
door restart           # schedule drain and return immediately (safe inside agent bash)
door restart --status  # inspect drain state and active blockers
door restart --cancel  # cancel drain and resume paused sessions in-place
door restart --kill-bg # stop running background/monitor tasks blocking the barrier
door restart --wait    # wait until a new daemon PID responds (interactive terminal)
```

For systemd user units, configure `RestartForceExitStatus=75` (and e.g. `RestartSec=0.5`).

### 3. Run a headless turn (`door run`)

`door run` connects to the running `door serve` daemon (configured via `[server]` in `config.toml` or `--host`/`--port`), reusing its live MCP connections, model catalog, and Inbox SSE stream:

```bash
door run -p "Summarize the workspace layout"
door run -p "Run cargo test" --cwd ~/projects/my-app --model codex/gpt-5.3 --thinking low
echo "Explain this error" | door run
door run -p - < prompt.txt
```

Resume an existing session, fire-and-forget into the Inbox (`--detach`), or stream raw `SessionEvent` NDJSON lines:

```bash
door run --session <SESSION_ID> -p "Now add unit tests"
door run --detach -p "Audit nightly logs"
door run -p "List files" --json
```

Pressing `Ctrl-C` (`SIGINT`) sends `Abort` to the active turn on the daemon.

### 4. Manage MCP servers (`door mcp`)

```bash
door mcp list
door mcp login <SERVER> [--port <PORT>]
door mcp logout <SERVER>
```

`door mcp login` starts an OAuth 2.1 PKCE browser flow, prints the authorization URL, waits for the localhost callback, and persists credentials in `door.db`.

### 5. Browse, search, and export sessions

```bash
door sessions
door sessions --archived
door sessions --search "compaction"
door export <SESSION_ID> --format markdown
door export <SESSION_ID> --format jsonl
```

Both `door export` and `door run --session` accept either a full session ID or a unique prefix.

### 6. Import historical `pi` JSONL sessions

```bash
door import-pi /path/to/sessions --dry-run
door import-pi /path/to/sessions
door import-pi /path/to/sessions --overwrite
```

Recursively scans `.jsonl` transcripts (including `.subagents/` trees), preserves original entry IDs and DAG branches across skipped metadata entries, links subagent sessions via `subagent-registry`, offloads inline base64 images to `blobs/`, and populates `entries_fts`. Existing sessions are skipped unless `--overwrite` is passed.

## Systemd User Service

Copy the unit file from `core/examples/door.service`:

```bash
install -Dm644 core/examples/door.service ~/.config/systemd/user/door.service
systemctl --user daemon-reload
systemctl --user enable --now door.service
```

Reload rebuilt UI assets with zero session downtime:

```bash
bun run core/ui-v2/build.ts && systemctl --user reload door.service
```
