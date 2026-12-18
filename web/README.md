# Pi Door session service

The local service runs your installed Pi. VS Code and the browser use the same catalogue and can connect to the same running session.

## Start the service

Install Bun and Pi Door (`pi install git:github.com/egorlepa/pi-door@v0.3.0`), then run the service from the installed package directory.

```sh
bun ~/.pi/agent/git/github.com/egorlepa/pi-door/web/server.ts
```

When developing from a local source checkout instead of `pi install`, install root dependencies once and start from the repository root:

```sh
bun install --frozen-lockfile
bun web/server.ts
```

Open `http://127.0.0.1:3737` on the host. The browser app is a single-page application (SPA) with server-side bootstrap data and a warm DOM cache for switching sessions without full reloads:

- **Unified Inbox**: lists sessions across all folders, ordered by attention state (`dialog`, `error`, `done`), active work, recency, and archived status. Opening a session clears its `done`/`error` attention mark via `/api/sessions/:id/seen`.
- **Scopes**: optional `~/.pi/agent/scopes.json` groups session labels and composer presets (with a built-in `General` preset for the home directory).
- **Draft Composer**: opens at `/` (or `/?new=1` / `/?folder=<path>`) to pick a folder, model, and thinking level before starting a session on the first send. Use the folder picker to browse directories, pick a recent path, or complete an absolute/`~/` path.
- **VS Code**: use the sidebar **+** or **Pi Door: New Session in Folder...**. The folder is on the computer running Pi.

## Start automatically on Linux

Use the included [systemd user unit](pi-door-web.service) to keep the server independent of the editor. Point `PI_DOOR_ROOT` to the package directory installed by `pi install` (or to your local repository root after running `bun install --frozen-lockfile`), create the local configuration, and link the unit once.

```sh
PI_DOOR_ROOT="$HOME/.pi/agent/git/github.com/egorlepa/pi-door"
mkdir -p ~/.config/pi-door-web ~/.config/systemd/user
printf 'PI_DOOR_WEB_ROOT="%s"\nPI_DOOR_WEB_PI="%s"\n' "$PI_DOOR_ROOT" "$(command -v pi)" > ~/.config/pi-door-web/service.env
ln -sf "$PI_DOOR_ROOT/web/pi-door-web.service" ~/.config/systemd/user/pi-door-web.service
systemctl --user daemon-reload
systemctl --user enable --now pi-door-web.service
```

Use `journalctl --user -u pi-door-web.service` for service diagnostics. If Bun or Node.js (used by `pi`) is outside the service's `PATH`, set `PATH` explicitly in a local systemd override.

## Access on a trusted LAN

Set `PI_DOOR_WEB_LAN_HOST` to the host's LAN IPv4 address in the service environment and restart the service. It listens on that address and on `127.0.0.1`, using the same port and session catalogue. Open `http://<LAN-address>:3737` from the other device.

Allow the port in the host firewall for the networks you use. LAN access gives clients access to Pi sessions without a login, so use it on a trusted network.

To enable HTTPS on the LAN listener (required for full PWA installation and Web Push on mobile browsers while keeping loopback `127.0.0.1` on plain HTTP for VS Code), set `PI_DOOR_WEB_TLS_CERT` and `PI_DOOR_WEB_TLS_KEY` to PEM files readable by the service. Use a certificate trusted by each client device, with the LAN IP address or hostname used in the URL listed in `subjectAltName`. For a local CA, install its CA certificate on the client device. A browser may show the page after a certificate warning while still refusing to register the service worker required for Web Push. VAPID keys and browser push subscriptions are stored with mode `0600` in `<PI_DOOR_WEB_STATE_DIR>/push.json`. Push endpoints are checked against IP literals and localhost only; the LAN listener is trusted, so DNS names resolving to private addresses are not blocked.

## Session lifetime and history

Closing a page or an editor window detaches that client. The session process continues running with the service. Connecting again restores the transcript and the latest partial reply. A scavenger runs once a minute and stops detached sessions that have been idle for `PI_DOOR_WEB_IDLE_MINUTES` (default `10`; set `0` to disable) with no connected clients, active streaming/compaction, queued prompts, pending dialogs, running subagents, or background tasks/monitors. Archived sessions can be viewed read-only and reopened via `/api/sessions/:id/reopen`. A service restart interrupts current operations. Reopening a saved session starts a new Pi from its history file. Sending `/reload` in an idle session restarts its Pi worker in place on the same history file to pick up updated configs, extensions, skills, and MCP servers without restarting the service.

Pi writes new histories in its native session directory. The catalogue also opens histories from the previous web prototype at their existing paths. Saved histories from the standard Pi session directory are available in both clients. An empty new chat becomes persistent when Pi writes its first history file.

| Environment variable | Purpose |
| --- | --- |
| `PI_DOOR_WEB_ROOT` | Installed Pi Door package directory (or repository root) used by `pi-door-web.service` to run `web/server.ts`. |
| `PI_DOOR_WEB_PORT` | HTTP port (`1`-`65535`). Defaults to `3737`. Set `piDoor.webServicePort` to match in VS Code. |
| `PI_DOOR_WEB_LAN_HOST` | Optional additional listener on a specific LAN IPv4 address. |
| `PI_DOOR_WEB_ALLOWED_HOSTS` | Optional comma-separated Host/Origin aliases accepted on the LAN listener (for example, a VPN NAT alias). |
| `PI_DOOR_WEB_TLS_CERT` | Optional PEM certificate file enabling HTTPS on the LAN listener (requires `PI_DOOR_WEB_LAN_HOST` and `PI_DOOR_WEB_TLS_KEY`). |
| `PI_DOOR_WEB_TLS_KEY` | Optional PEM private key file for the LAN HTTPS listener. |
| `PI_DOOR_WEB_NOTIFICATION_SOUND` | Optional audio file served at `/notification-sound` for browser push notifications (disabled when unset, or set `off`/`none`). |
| `PI_DOOR_WEB_PI` | Optional explicit path to the Pi executable. |
| `PI_DOOR_WEB_STATE_DIR` | Previous web prototype directory for reading existing histories and storing `push.json`. Defaults to `$XDG_STATE_HOME/pi-door-web` or `~/.local/state/pi-door-web`. |
| `PI_DOOR_WEB_IDLE_MINUTES` | Minutes before the scavenger unloads a detached idle session process. Defaults to `10`; set `0` to disable. |

## Verification

```sh
bun test web/tests
PI_DOOR_WEB_TEST_FIREFOX=1 bun test web/tests
```

The integration test uses the installed Pi with a temporary configuration and a deterministic local model endpoint. The second command adds a headless Firefox run with a phone-sized viewport. Set `PI_DOOR_WEB_TEST_LAN_HOST` to a local LAN IPv4 address to run the browser over LAN HTTP and the API clients over loopback.
