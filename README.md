# Pi Door

Extensions for [pi](https://github.com/earendil-works/pi) with a shared browser and VS Code chat. Pi Door adds on-demand loading for tools and skills, tool output limits, background commands, subagents, and directory-specific configuration.

## 1. Install pi

You need Node.js 22.19 or later and Git. The session service from the source checkout also needs Bun. The editor client requires VS Code 1.95 or later.

```sh
npm install -g --ignore-scripts @earendil-works/pi-coding-agent@1.7.0
pi --version
pi
```

Inside pi, run `/login` to connect a provider and `/model` to select a model. Send a short message to check that it works, then exit pi.

## 2. Install Pi Door

```sh
pi install git:github.com/egorlepa/pi-door@v0.1.2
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

For your first run, the changes to `settings.json` are enough. Restart pi after editing the configuration. If you already have a session open in VS Code, reload the window and start a new session.

Web search and in-session compaction are available as optional extensions. Download the source for the same release and add the absolute path of the extension to `extensions` in your personal `settings.json`.

- [`web-search.ts`](extensions/web-search.ts) uses Gemini. Set `GEMINI_API_KEY` in pi's environment. Optional settings go in `~/.pi/agent/web-search.json`. To customize the search instructions, copy [web-search.md](config/web-search.md) to `~/.pi/agent/` and edit it there.
- [`in-session-compaction.ts`](extensions/in-session-compaction.ts) customizes compaction within the current session. It uses a built-in template by default. To override the template, copy [compaction.md](config/compaction.md) to `~/.pi/agent/`.

## 4. Open a graphical client

### Browser and VS Code from the source checkout

Start the [session service](web/README.md) and open `http://127.0.0.1:3737`. Use **Open folder** to select a project on the Pi host, then click **+** or open a session from the project sidebar. The service can also listen on a [trusted LAN](web/README.md#access-on-a-trusted-lan) for use from another device.

For VS Code, run `bun run package` in `vscode/` after installing the dependencies, then install the generated `.vsix` with **Extensions: Install from VSIX...**. Open a project folder and click **+** in the **Pi Door** sidebar. The browser and VS Code can attach to the same running session. The service keeps the Pi process running when a client closes.

### VS Code release v0.1.2

Download `pi-door-vscode-0.1.2.vsix` from [Releases](https://github.com/egorlepa/pi-door/releases) and run this command from the download directory.

```sh
code --install-extension ./pi-door-vscode-0.1.2.vsix
```

In v0.1.2, the extension starts Pi directly. Open a project folder and click **+** in the **Pi Door** sidebar. Set `piDoor.piPath` if the extension needs an explicit path to Pi.

To use Pi Door in a terminal, run `pi` from the project folder.

## Update or roll back

1. Check [Releases](https://github.com/egorlepa/pi-door/releases) for compatibility with your version of pi. Keep the current tag handy for rollback. Apply any changes to personal settings listed in the release notes.
2. Close pi and the VS Code window running Pi Door. In `~/.pi/agent/settings.json`, change the tag in the Pi Door entry under `packages`. If the entry is an object, change its `source` and keep its resource filters. Run `pi update` with the full new source, then check `pi list`. For example, to switch to `v0.2.0`, run `pi update git:github.com/egorlepa/pi-door@v0.2.0`.
3. Install the matching `.vsix` with `code --install-extension ./pi-door-vscode-<version>.vsix --force`. Reopen your project and start a session.

To roll back, restore the previous tag, run `pi update` with the previous source, and reinstall the matching older `.vsix` with `--force`. Revert any settings you changed for the newer release. Update files copied into `~/.pi/agent/` manually.

[Build and publish a release](RELEASING.md).
