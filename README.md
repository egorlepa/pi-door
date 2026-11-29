# Pi Door

Extensions for [pi](https://github.com/earendil-works/pi) with a shared browser and VS Code chat. Pi Door adds on-demand loading for tools and skills, tool output limits, background commands, subagents, and directory-specific configuration.

## 1. Install pi

You need Node.js 22.19 or later and Git. Install Bun for the browser and VS Code session service. The editor client requires VS Code 1.95 or later.

```sh
npm install -g --ignore-scripts @earendil-works/pi-coding-agent@1.7.0
pi --version
pi
```

Inside pi, run `/login` to connect a provider and `/model` to select a model. Send a short message to check that it works, then exit pi.

## 2. Install Pi Door

```sh
pi install git:github.com/egorlepa/pi-door@v0.2.0
pi list
```

`pi install` adds the package to `~/.pi/agent/settings.json`.

## 3. Configure Pi Door

Open `~/.pi/agent/settings.json` and merge in the fields from the [settings example](examples/settings.json). Keep the `packages` entry added by `pi install`. If `defaultTools` or `extensions` already exists, append the relevant entries to the existing lists. If your `defaultTools` entries are plain tool names, add `tool_search` and `skill` without the `+` prefix.

- **Directory scopes.** Copy the [example `scopes.json`](examples/scopes.json) to `~/.pi/agent/scopes.json` and set `root` to your project directory. The scope applies to that directory and its descendants. Include `skills`, `agents`, and `mcpFiles` for the paths you use. Relative paths resolve from `~/.pi/agent/`, and `~/` refers to your home directory.
- **Skills and subagent templates.** Put scoped skills in paths such as `~/.pi/agent/work/skills/<name>/SKILL.md` and scoped subagent templates in `~/.pi/agent/work/agents/<name>.md`. Use `~/.pi/agent/skills/` and `~/.pi/agent/agents/` for resources you want in every project.
- **MCP.** For scoped servers, add your entries under `mcpServers` in the file listed in `mcpFiles`, such as `~/.pi/agent/work/mcp.json`. For global servers, use `~/.pi/agent/mcp.json`. See the [example](examples/mcp.json) and the [pi MCP configuration reference](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/mcp.md).
- **System prompt.** To use the Pi Door prompt, copy [SYSTEM.md](config/SYSTEM.md) to `~/.pi/agent/SYSTEM.md`. If you already have a `SYSTEM.md`, merge the instructions manually. Pi uses its default system prompt when the file is absent.
- **Automatic titles.** Copy the [example `auto-title.json`](examples/auto-title.json) and [auto-title.md](config/auto-title.md) to `~/.pi/agent/`. Choose the provider and model for the separate title request. The feature requires an `auto-title.json` file.

Restart pi after editing `settings.json`. For terminal use, run `pi` from your project folder.

Web search and in-session compaction are available as optional extensions. Download the source for the same release and add the absolute path of the extension to `extensions` in your personal `settings.json`.

- [`web-search.ts`](extensions/web-search.ts) uses Gemini. Set `GEMINI_API_KEY` in pi's environment. Optional settings go in `~/.pi/agent/web-search.json`. To customize the search instructions, copy [web-search.md](config/web-search.md) to `~/.pi/agent/` and edit it there.
- [`in-session-compaction.ts`](extensions/in-session-compaction.ts) customizes compaction within the current session. It uses a built-in template by default. To override the template, copy [compaction.md](config/compaction.md) to `~/.pi/agent/`.

## 4. Use the browser or VS Code

Clone the same release tag as the installed Pi package and start the session service.

```sh
git clone --branch v0.2.0 --depth 1 https://github.com/egorlepa/pi-door.git
cd pi-door
bun install --cwd vscode --frozen-lockfile
bun web/server.ts
```

Open `http://127.0.0.1:3737` in a browser. Use **Open folder** to select a project on the Pi host, then click **+** to start a session. See the [service guide](web/README.md) for Linux autostart and trusted LAN access.

For VS Code, download `pi-door-vscode-0.2.0.vsix` from the [v0.2.0 release](https://github.com/egorlepa/pi-door/releases/tag/v0.2.0) and install it from the download directory.

```sh
code --install-extension ./pi-door-vscode-0.2.0.vsix
```

Open a project folder and use the **Pi Door** sidebar to start or open a session. The browser and VS Code can join the same running session. If you change the service port, set `piDoor.webServicePort` to match. The service keeps the session running when you close a client.

## Update or roll back

1. Finish active work before restarting the service. Check [Releases](https://github.com/egorlepa/pi-door/releases) for the compatible Pi version and any settings changes.
2. In `~/.pi/agent/settings.json`, change the tag in the Pi Door entry under `packages`. If the entry is an object, edit `source` and keep its resource filters. Run `pi update` with the full new source, then check `pi list`.
3. For browser or VS Code use, update the service checkout to the same tag, run `bun install --cwd vscode --frozen-lockfile` there, and restart the service. If you use VS Code, install the matching VSIX with `code --install-extension ./pi-door-vscode-<version>.vsix --force`.

When upgrading from `v0.1.2`, start the service from step 4 before opening a session in the new VS Code extension. The `piDoor.piPath` setting previously used by the extension is now `PI_DOOR_WEB_PI` in the service environment. See the [service guide](web/README.md) for that setting and for history locations.

To roll back, repeat the version switch with the previous tag and restore any personal settings you changed for the upgrade. When rolling back to `v0.1.2`, stop the service and install the older VSIX. That version starts Pi directly.

[Build and publish a release](RELEASING.md).
