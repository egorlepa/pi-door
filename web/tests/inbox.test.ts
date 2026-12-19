import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ScopesResponse, SessionSummary } from "../../shared/client";
import type { ServerEvent } from "../../shared/protocol";
import { loadScopesCatalog, resolveSessionScope } from "../scopes";
import { getSessionMetadata } from "../sessions";
import { startWeb } from "../server";
import { startFirefox, waitFor } from "./firefox";

const REPO_ROOT = resolve(import.meta.dir, "../..");

const post = (url: URL, path: string, body: object = {}) => fetch(new URL(path, url), {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

async function setupAgentDir(config: string, baseUrl: URL, extraExtensions: string[] = []): Promise<void> {
  await mkdir(join(config, "extensions"), { recursive: true });
  await writeFile(join(config, "models.json"), JSON.stringify({
    providers: {
      fixture: {
        baseUrl: baseUrl.href,
        api: "openai-completions",
        apiKey: "test",
        models: [
          { id: "fixture", name: "Fixture", reasoning: false },
          { id: "fixture-think", name: "Fixture Think", reasoning: true, thinkingLevelMap: { high: "high", xhigh: "xhigh" } },
          { id: "hidden-model", name: "Hidden" },
        ],
      },
    },
  }));
  await writeFile(join(config, "settings.json"), JSON.stringify({
    defaultProvider: "fixture",
    defaultModel: "fixture",
    defaultThinkingLevel: "off",
    enableInstallTelemetry: false,
    enabledModels: ["fixture/fixture", "fixture/fixture-think"],
    packages: [],
    extensions: [join(REPO_ROOT, "extensions", "session-lifecycle.ts"), ...extraExtensions],
  }));
}

function scriptedModelServer(replyText = "Fixture reply.") {
  let hold = false;
  let releaseHold: (() => void) | undefined;
  let num = 0;
  const encoder = new TextEncoder();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (!new URL(request.url).pathname.endsWith("/chat/completions")) {
        return new Response(null, { status: 404 });
      }
      await request.json();
      const id = ++num;
      return new Response(new ReadableStream<Uint8Array>({
        async start(controller) {
          const chunk = (delta: object, finish_reason: string | null = null) =>
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({
              id: `inbox-${id}`,
              object: "chat.completion.chunk",
              created: 1,
              model: "fixture",
              choices: [{ index: 0, delta, finish_reason }],
            })}\n\n`));
          chunk({ role: "assistant" });
          if (hold) {
            chunk({ content: "Hold..." });
            await new Promise<void>((resolve) => { releaseHold = resolve; });
          }
          chunk({ content: replyText });
          chunk({}, "stop");
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          controller.close();
        },
      }), { headers: { "Content-Type": "text/event-stream" } });
    },
  });
  return {
    server,
    setHold(value: boolean) { hold = value; },
    release() { releaseHold?.(); releaseHold = undefined; },
  };
}

async function connect(url: URL, id: string) {
  const response = await fetch(new URL(`api/sessions/${id}/events`, url));
  expect(response.status).toBe(200);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  return {
    async until(match: (message: ServerEvent) => boolean, timeoutMs = 15_000) {
      const timeout = setTimeout(() => void reader.cancel(), timeoutMs);
      try {
        for (;;) {
          const end = buffer.indexOf("\n\n");
          if (end >= 0) {
            const frame = buffer.slice(0, end);
            buffer = buffer.slice(end + 2);
            if (!frame.startsWith("data: ")) continue;
            const message = JSON.parse(frame.slice(6)) as ServerEvent;
            if (match(message)) return message;
            continue;
          }
          const { done, value } = await reader.read();
          if (done) throw new Error("SSE stream ended before expected event.");
          buffer += decoder.decode(value, { stream: true });
        }
      } finally {
        clearTimeout(timeout);
      }
    },
    close: () => reader.cancel(),
  };
}

test("loadScopesCatalog parses labels, ignores / by default, handles preset:false, and resolves longest prefix", async () => {
  const temp = await mkdtemp(join(tmpdir(), "pi-door-scopes-"));
  const config = join(temp, "agent");
  const workRoot = join(temp, "work");
  const nestedRepo = join(workRoot, "api-service");
  const hiddenScope = join(temp, "internal");
  const outsideRepo = join(temp, "standalone");
  const originalAgentDir = process.env.PI_CODING_AGENT_DIR;

  try {
    await mkdir(config, { recursive: true });
    await mkdir(nestedRepo, { recursive: true });
    await mkdir(hiddenScope, { recursive: true });
    await mkdir(outsideRepo, { recursive: true });
    process.env.PI_CODING_AGENT_DIR = config;

    await writeFile(join(config, "scopes.json"), JSON.stringify({
      scopes: [
        { root: "/", mcpFiles: ["mcp.global.json"] },
        { root: workRoot, label: "Work", skills: ["./skills"], mcpFiles: ["mcp.work.json"] },
        { root: hiddenScope, label: "Internal", preset: false },
      ],
    }));

    const catalog = loadScopesCatalog();
    const realHome = await realpath(homedir());
    const realWork = await realpath(workRoot);
    const realNested = await realpath(nestedRepo);
    const realHidden = await realpath(hiddenScope);
    const realOutside = await realpath(outsideRepo);

    expect(catalog.home).toBe(realHome);
    expect(catalog.presets.map((p) => p.label)).toEqual(["General", "Work"]);
    expect(catalog.presets.find((p) => p.label === "Work")).toMatchObject({
      path: realWork,
    });
    expect(catalog.scopes.map((s) => s.label)).toEqual(["General", "Work", "Internal"]);

    expect(resolveSessionScope(realHome, catalog)).toEqual({ scopeRoot: realHome, scopeLabel: "General" });
    expect(resolveSessionScope(realNested, catalog)).toEqual({ scopeRoot: realWork, scopeLabel: "Work" });
    expect(resolveSessionScope(realHidden, catalog)).toEqual({ scopeRoot: realHidden, scopeLabel: "Internal" });
    expect(resolveSessionScope(realOutside, catalog)).toEqual({ scopeRoot: realOutside, scopeLabel: "standalone" });

    // Malformed scopes.json falls back cleanly to General.
    await writeFile(join(config, "scopes.json"), "{ invalid json");
    const fallback = loadScopesCatalog();
    expect(fallback.presets.map((p) => p.label)).toEqual(["General"]);
  } finally {
    if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
    await rm(temp, { recursive: true, force: true });
  }
});

test("POST /api/sessions supports initial prompt, default cwd, attention persistence across idle eviction, /seen, and dialog attention", async () => {
  const temp = await mkdtemp(join(tmpdir(), "pi-door-inbox-api-"));
  const config = join(temp, "agent");
  const workDir = join(temp, "work");
  const repoDir = join(workDir, "alpha");
  const dialogExt = join(temp, "dialog-ext.ts");
  const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
  const model = scriptedModelServer("Spawned answer.");
  let app: Awaited<ReturnType<typeof startWeb>> | undefined;

  try {
    const groupDir = join(workDir, "team-a");
    const nestedSvc = join(groupDir, "payments-svc");
    const deepRepo = join(groupDir, "other", "payments-deep");
    const insideGitSubdir = join(repoDir, "internal", "payments-inside-git");
    const hiddenDir = join(workDir, ".secret-dir");
    const ignoredModules = join(workDir, "node_modules", "payments-fake");
    const siblingRoot = join(temp, "extra-root");
    const siblingProj = join(siblingRoot, "payments-tool");
    await mkdir(join(repoDir, ".git"), { recursive: true });
    await mkdir(join(nestedSvc, ".git"), { recursive: true });
    await mkdir(join(deepRepo, ".git"), { recursive: true });
    await mkdir(insideGitSubdir, { recursive: true });
    await mkdir(hiddenDir, { recursive: true });
    await mkdir(ignoredModules, { recursive: true });
    await mkdir(join(siblingProj, ".git"), { recursive: true });
    await writeFile(dialogExt, `export default function (pi) {
      pi.registerCommand("ask", {
        description: "Prompt confirm dialog",
        async handler(_args, ctx) {
          await ctx.ui.confirm("Approve deploy?", "Proceed?");
        },
      });
    }`);
    await setupAgentDir(config, model.server.url, [dialogExt]);
    await writeFile(join(config, "scopes.json"), JSON.stringify({
      scopes: [{ root: workDir, label: "Work" }],
    }));
    process.env.PI_CODING_AGENT_DIR = config;

    app = await startWeb({
      stateDir: join(temp, "state"),
      port: 0,
      idleTimeoutMs: 600,
      scavengeIntervalMs: 100,
    });

    const scopesRes = await fetch(new URL("api/scopes", app.url));
    expect(scopesRes.status).toBe(200);
    const scopes = (await scopesRes.json()) as ScopesResponse;
    expect(scopes.presets.map((p) => p.label)).toEqual(["General", "Work"]);

    // Folder search finds depth-1/depth-2 dirs under scopes + explicit root, skips node_modules & dotfiles by default.
    const searchRes = await fetch(new URL(`api/folders?${new URLSearchParams([["search", "payments"], ["root", siblingRoot]])}`, app.url));
    expect(searchRes.status).toBe(200);
    const searchBody = (await searchRes.json()) as { directories: Array<{ name: string; path: string; isGit?: boolean }> };
    const matchedPaths = searchBody.directories.map((d) => d.path);
    expect(matchedPaths).toContain(await realpath(nestedSvc));
    expect(matchedPaths).toContain(await realpath(deepRepo));
    expect(matchedPaths).toContain(await realpath(siblingProj));
    expect(matchedPaths.some((p) => p.includes("payments-inside-git"))).toBe(false);
    expect(matchedPaths.some((p) => p.includes("node_modules"))).toBe(false);
    expect(searchBody.directories.find((d) => d.name === "payments-svc")?.isGit).toBe(true);

    const hiddenDefault = (await (await fetch(new URL("api/folders?search=secret-dir", app.url))).json()) as { directories: Array<{ name: string }> };
    expect(hiddenDefault.directories.some((d) => d.name === ".secret-dir")).toBe(false);
    const hiddenExplicit = (await (await fetch(new URL("api/folders?search=.secret", app.url))).json()) as { directories: Array<{ name: string }> };
    expect(hiddenExplicit.directories.some((d) => d.name === ".secret-dir")).toBe(true);
    expect((await fetch(new URL(`api/folders?search=${"a".repeat(201)}`, app.url))).status).toBe(400);

    const modelsRes = await fetch(new URL("api/models", app.url));
    expect(modelsRes.status).toBe(200);
    const modelsText = await modelsRes.text();
    expect(modelsText).not.toContain("apiKey");
    const modelsPayload = JSON.parse(modelsText) as { models: Array<{ id: string; thinkingLevels: string[] }>; defaultModel?: { id: string } };
    expect(modelsPayload.defaultModel?.id).toBe("fixture");
    expect(modelsPayload.models.map((m) => m.id)).toEqual(["fixture", "fixture-think"]);
    expect(modelsPayload.models[0]?.thinkingLevels).toEqual(["off"]);
    expect(modelsPayload.models[1]?.thinkingLevels).toEqual(["off", "minimal", "low", "medium", "high", "xhigh"]);

    // 1. Omitting cwd defaults to ~ (General), while invalid cwd still returns 400.
    expect((await post(app.url, "api/sessions", { cwd: "relative/nope" })).status).toBe(400);
    expect((await post(app.url, "api/sessions", { cwd: repoDir, prompt: 123 as unknown as string })).status).toBe(400);
    const generalRes = await post(app.url, "api/sessions", { prompt: "Hello general" });
    expect(generalRes.status).toBe(201);
    const general = (await generalRes.json()) as SessionSummary;
    expect(general.cwd).toBe(await realpath(homedir()));
    expect(general.scopeLabel).toBe("General");

    // 2. Spawn in repoDir with initial prompt -> becomes visible immediately, settles with attention:"done".
    const spawnRes = await post(app.url, "api/sessions", { cwd: repoDir, prompt: "Run check" });
    expect(spawnRes.status).toBe(201);
    const spawned = (await spawnRes.json()) as SessionSummary;
    expect(spawned.scopeLabel).toBe("Work");
    expect(spawned.scopeRoot).toBe(await realpath(workDir));

    await waitFor(async () => {
      const cat = (await (await fetch(new URL("api/sessions", app!.url))).json()) as { sessions: SessionSummary[] };
      const row = cat.sessions.find((s) => s.id === spawned.id);
      return row?.attention === "done" ? row : undefined;
    }, "spawned session settled with unread done attention");

    // 3. Even after idle eviction (status -> "saved"), unread attention stays preserved!
    const evictedRow = await waitFor(async () => {
      const cat = (await (await fetch(new URL("api/sessions", app!.url))).json()) as { sessions: SessionSummary[] };
      const row = cat.sessions.find((s) => s.id === spawned.id);
      return row?.status === "saved" ? row : undefined;
    }, "idle eviction to saved state");
    expect(evictedRow.attention).toBe("done");
    expect(evictedRow.scopeLabel).toBe("Work");

    // 4. POST /seen clears remembered unread attention even while unloaded.
    expect((await post(app.url, `api/sessions/${spawned.id}/seen`, {})).status).toBe(200);
    const afterSeen = (await (await fetch(new URL("api/sessions", app.url))).json()) as { sessions: SessionSummary[] };
    expect(afterSeen.sessions.find((s) => s.id === spawned.id)?.attention).toBeUndefined();

    // 5. Dialog attention takes priority and does NOT clear on /seen until answered.
    const stream = await connect(app.url, spawned.id);
    await stream.until((msg) => msg.type === "init");
    const askPromise = post(app.url, `api/sessions/${spawned.id}/action`, { type: "send", message: "/ask", clientId: "ask-1" });
    const dlgEvent = await stream.until((msg) => msg.type === "ui_dialog");
    expect(dlgEvent.type).toBe("ui_dialog");

    const withDialog = await waitFor(async () => {
      const cat = (await (await fetch(new URL("api/sessions", app!.url))).json()) as { sessions: SessionSummary[] };
      const row = cat.sessions.find((s) => s.id === spawned.id);
      return row?.attention === "dialog" ? row : undefined;
    }, "dialog attention visible in catalog");
    expect(withDialog.attention).toBe("dialog");

    // /seen must not dismiss active dialog attention.
    await post(app.url, `api/sessions/${spawned.id}/seen`, {});
    const stillDialog = (await (await fetch(new URL("api/sessions", app.url))).json()) as { sessions: SessionSummary[] };
    expect(stillDialog.sessions.find((s) => s.id === spawned.id)?.attention).toBe("dialog");

    // Answering dialog clears dialog attention.
    const dialogId = dlgEvent.type === "ui_dialog" ? dlgEvent.dialog.id : "";
    await post(app.url, `api/sessions/${spawned.id}/action`, {
      type: "respond_dialog",
      id: dialogId,
      response: { confirmed: true },
    });
    await waitFor(async () => {
      const cat = (await (await fetch(new URL("api/sessions", app!.url))).json()) as { sessions: SessionSummary[] };
      const row = cat.sessions.find((s) => s.id === spawned.id);
      return row && row.attention !== "dialog" ? row : undefined;
    }, "dialog attention cleared after response");
    expect((await askPromise).status).toBe(200);
    await stream.close();
  } finally {
    await app?.close();
    model.server.stop(true);
    if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
    await rm(temp, { recursive: true, force: true });
  }
}, 30_000);

test("unified web inbox renders cross-scope sessions, spawns via draft composer with model/thinking, clears unread on open, and switches draft on mobile", async () => {
  const temp = await mkdtemp(join(tmpdir(), "pi-door-inbox-browser-"));
  const config = join(temp, "agent");
  const workDir = join(temp, "work");
  const repoA = join(workDir, "service-a");
  const personalDir = join(temp, "personal");
  const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
  const model = scriptedModelServer("Inbox E2E reply.");
  let app: Awaited<ReturnType<typeof startWeb>> | undefined;
  let browser: Awaited<ReturnType<typeof startFirefox>> | undefined;

  try {
    const repoB = join(workDir, "zeta-billing");
    await mkdir(join(repoA, ".git"), { recursive: true });
    await mkdir(join(repoB, ".git"), { recursive: true });
    await mkdir(personalDir, { recursive: true });
    await setupAgentDir(config, model.server.url);
    await writeFile(join(config, "scopes.json"), JSON.stringify({
      scopes: [
        { root: workDir, label: "Work" },
        { root: personalDir, label: "Personal" },
      ],
    }));
    process.env.PI_CODING_AGENT_DIR = config;

    app = await startWeb({ stateDir: join(temp, "state"), port: 0 });
    browser = await startFirefox(temp);

    // Seed two active sessions in different scopes.
    const sessWork = (await (await post(app.url, "api/sessions", { cwd: repoA, prompt: "Work task" })).json()) as SessionSummary;
    const sessPersonal = (await (await post(app.url, "api/sessions", { cwd: personalDir, prompt: "Personal task" })).json()) as SessionSummary;

    await waitFor(async () => {
      const cat = (await (await fetch(new URL("api/sessions", app!.url))).json()) as { sessions: SessionSummary[] };
      const a = cat.sessions.find((s) => s.id === sessWork.id);
      const b = cat.sessions.find((s) => s.id === sessPersonal.id);
      return a?.attention === "done" && b?.attention === "done" ? true : undefined;
    }, "both seeded sessions finished");

    // Verify server HTML embeds bootstrap state and versioned immutable assets for both / and /sessions/:id.
    const draftHtmlRes = await fetch(app.url, { headers: { "Accept-Encoding": "gzip" } });
    expect(draftHtmlRes.status).toBe(200);
    const draftHtml = await draftHtmlRes.text();
    expect(draftHtml).toContain('lang="en" data-booting');
    expect(draftHtml).toContain('blocking="render"');
    expect(draftHtml).toContain("<title>(2) Pi Door</title>");
    const assetMatch = draftHtml.match(/src="(\/browser\.js\?v=[0-9a-f]+)"/);
    expect(assetMatch).not.toBeNull();
    const versionedJs = await fetch(new URL(assetMatch![1], app.url), { headers: { "Accept-Encoding": "gzip" } });
    expect(versionedJs.status).toBe(200);
    expect(versionedJs.headers.get("cache-control")).toContain("immutable");
    const bootstrapMatch = draftHtml.match(/<script id="pi-bootstrap" type="application\/json">([\s\S]*?)<\/script>/);
    expect(bootstrapMatch).not.toBeNull();
    const draftBootstrap = JSON.parse(bootstrapMatch![1]) as { sessions: SessionSummary[]; scopes: { presets: unknown[] }; models?: { models: unknown[] } };
    expect(draftBootstrap.sessions.length).toBe(2);
    expect(draftBootstrap.scopes.presets.length).toBeGreaterThan(0);
    expect(draftBootstrap.models?.models.length).toBe(2);

    const sessionHtml = await (await fetch(new URL(`/sessions/${sessPersonal.id}`, app.url))).text();
    expect(sessionHtml).toContain('<div id="workspace" class="workspace-chat">');
    expect(sessionHtml).toContain('<main id="conversation">');
    expect(sessionHtml).toContain("<title>Personal task - Pi Door</title>");
    const sessionBootstrapMatch = sessionHtml.match(/<script id="pi-bootstrap" type="application\/json">([\s\S]*?)<\/script>/);
    expect(sessionBootstrapMatch).not.toBeNull();
    const sessionBootstrap = JSON.parse(sessionBootstrapMatch![1]) as { sessionEvents?: Array<{ type: string }> };
    expect(sessionBootstrap.sessionEvents?.some((ev) => ev.type === "init")).toBe(true);

    const snapRes = await fetch(new URL(`/api/sessions/${sessPersonal.id}/snapshot`, app.url));
    expect(snapRes.status).toBe(200);
    const snapBody = (await snapRes.json()) as { events: Array<{ type: string }> };
    expect(snapBody.events.some((ev) => ev.type === "init")).toBe(true);
    expect(snapBody.events.some((ev) => ev.type === "session_meta")).toBe(true);
    const missingSnapRes = await fetch(new URL("/api/sessions/nonexistent-session-id/snapshot", app.url));
    expect(missingSnapRes.status).toBe(404);

    const tab = await browser.tab({ width: 1200, height: 800 });
    await tab.navigate(app.url);

    // Bootstrapped draft page settles immediately without async /api/scopes or /api/models roundtrips.
    await waitFor(
      () => tab.evaluate<boolean>(`!document.documentElement.hasAttribute("data-booting") && document.querySelectorAll("#project-sessions .session-list-row").length === 2 && document.querySelectorAll("#project-sessions a[href]").length === 0 && document.getElementById("inbox-attention-badge").textContent === "2" && document.querySelector("#draft-composer .pill-main")?.textContent === "Fixture"`).then((ok) => ok || undefined),
      "bootstrapped draft page rendered synchronously with sessions, badge, and model",
    );
    const fetchedUrls = JSON.parse(
      await tab.evaluate<string>(`JSON.stringify(performance.getEntriesByType("resource").map((e) => new URL(e.name).pathname))`),
    ) as string[];
    expect(fetchedUrls).not.toContain("/api/scopes");
    expect(fetchedUrls).not.toContain("/api/models");
    const scopesShown = JSON.parse(await tab.evaluate<string>(`JSON.stringify([...document.querySelectorAll(".session-list-scope")].map((el) => el.textContent))`)) as string[];
    expect(scopesShown.sort()).toEqual(["Personal", "Work / service-a"]);

    // Mark window to verify all SPA transitions happen without any full-page reload.
    await tab.evaluate(`window.__spaSentinel = "spa-alive"`);

    // Clicking an unread session opens it without reloading, shows its scope pill, and clears its unread attention via /seen.
    await tab.evaluate(`document.querySelector('button.session-list-row[data-session-id="${sessPersonal.id}"]').click()`);
    await waitFor(
      () => tab.evaluate<boolean>(`location.pathname === "/sessions/${sessPersonal.id}" && document.getElementById("inbox-attention-badge").textContent === "1" && document.body.textContent.includes("Personal task")`).then((ok) => ok || undefined),
      "opening unread session clears its attention via /seen",
    );
    expect(await tab.evaluate<string>(`document.getElementById("session-scope").textContent`)).toBe("Personal");
    expect(await tab.evaluate<string>(`window.__spaSentinel`)).toBe("spa-alive");

    // Record active DOM view and type an unsent draft in sessPersonal before switching away.
    await tab.evaluate(`(() => {
      window.__personalViewNode = document.querySelector("#app .chat-view");
      const el = document.querySelector("#app textarea.prompt-input");
      el.value = "unsent draft in personal";
      el.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);

    // Switching directly to another session updates URL, header, and transcript in-place without reloading, keeping sessPersonal warm in #chat-cache.
    await tab.evaluate(`document.querySelector('button.session-list-row[data-session-id="${sessWork.id}"]').click()`);
    await waitFor(
      () => tab.evaluate<boolean>(`location.pathname === "/sessions/${sessWork.id}" && document.getElementById("session-scope").textContent === "Work / service-a" && document.getElementById("app").textContent.includes("Work task") && document.getElementById("inbox-attention-badge").hidden === true`).then((ok) => ok || undefined),
      "switched directly to second session via SPA",
    );
    expect(await tab.evaluate<string>(`window.__spaSentinel`)).toBe("spa-alive");
    expect(await tab.evaluate<number>(`document.querySelectorAll("#app .chat-view").length`)).toBe(1);
    expect(await tab.evaluate<boolean>(`document.querySelector('#chat-cache .chat-view[data-session-id="${sessPersonal.id}"]') === window.__personalViewNode`)).toBe(true);

    // Browser Back restores the exact cached DOM node and unsent draft of sessPersonal without remounting.
    await tab.evaluate(`history.back()`);
    await waitFor(
      () => tab.evaluate<boolean>(`location.pathname === "/sessions/${sessPersonal.id}" && document.getElementById("session-scope").textContent === "Personal" && document.querySelector("#app .chat-view") === window.__personalViewNode`).then((ok) => ok || undefined),
      "browser back restored cached first session via SPA",
    );
    expect(await tab.evaluate<string>(`window.__spaSentinel`)).toBe("spa-alive");
    expect(await tab.evaluate<string>(`document.querySelector("#app textarea.prompt-input").value`)).toBe("unsent draft in personal");

    await tab.evaluate(`history.forward()`);
    await waitFor(
      () => tab.evaluate<boolean>(`location.pathname === "/sessions/${sessWork.id}" && document.getElementById("session-scope").textContent === "Work / service-a" && document.body.textContent.includes("Work task")`).then((ok) => ok || undefined),
      "browser forward returned to second session via SPA",
    );
    expect(await tab.evaluate<string>(`window.__spaSentinel`)).toBe("spa-alive");

    // Clicking + from a session navigates to / draft composer without reloading, selects Work scope from dropdown, and spawns a live session with prompt!
    await tab.evaluate(`document.getElementById("new-session").click()`);
    await waitFor(
      () => tab.evaluate<boolean>(`location.pathname === "/" && document.getElementById("choose-scope") !== null`).then((ok) => ok || undefined),
      "returned to draft composer",
    );
    expect(await tab.evaluate<string>(`getComputedStyle(document.querySelector(".draft-mobile-bar")).display`)).toBe("none");
    // Open scope dropdown and launch interactive FS tree picker via Browse folder..., verify shortcuts, git badge, and inline expand.
    await tab.evaluate(`document.getElementById("choose-scope").click()`);
    await waitFor(
      () => tab.evaluate<boolean>(`[...document.querySelectorAll("#scope-menu .scope-menu-label")].some((el) => el.textContent === "Work") && document.querySelector("#scope-menu .scope-menu-browse") !== null`).then((ok) => ok || undefined),
      "scope menu opened with Work preset and Browse folder",
    );
    await tab.evaluate(`document.querySelector("#scope-menu .scope-menu-browse").click()`);
    await waitFor(
      () => tab.evaluate<boolean>(`document.getElementById("folder-picker").open && [...document.querySelectorAll("#folder-scopes-list .shortcut-btn")].some((el) => el.textContent === "Work")`).then((ok) => ok || undefined),
      "folder tree picker opened with Work shortcut",
    );
    await tab.evaluate(`[...document.querySelectorAll("#folder-scopes-list .shortcut-btn")].find((el) => el.textContent === "Work").click()`);
    await waitFor(
      () => tab.evaluate<boolean>(`document.querySelector("#folder-directories .tree-row .tree-name")?.textContent === "service-a" && document.querySelector("#folder-directories .tree-badge-git")?.textContent === "git"`).then((ok) => ok || undefined),
      "tree shows service-a with git badge under Work",
    );
    await tab.evaluate(`document.getElementById("cancel-folder-picker").click()`);
    await waitFor(
      () => tab.evaluate<boolean>(`!document.getElementById("folder-picker").open`).then((ok) => ok || undefined),
      "folder tree picker closed",
    );

    // Opening scope dropdown focuses the search input so typing filters scopes and searches folders on disk.
    await tab.evaluate(`document.getElementById("choose-scope").click()`);
    await waitFor(
      () => tab.evaluate<boolean>(`document.activeElement?.id === "scope-search"`).then((ok) => ok || undefined),
      "scope search input auto-focused on open",
    );
    await tab.evaluate(`(() => {
      const input = document.getElementById("scope-search");
      input.value = "billing";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    await waitFor(
      () => tab.evaluate<boolean>(`[...document.querySelectorAll("#scope-menu-list .scope-menu-item")].some((el) => el.querySelector(".scope-menu-label")?.textContent === "zeta-billing" && el.querySelector(".scope-menu-badge")?.textContent === "git" && el.dataset.active === "true")`).then((ok) => ok || undefined),
      "remote folder search found zeta-billing with git badge and active highlight",
    );
    await tab.evaluate(`document.getElementById("scope-search").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))`);
    await waitFor(
      () => tab.evaluate<boolean>(`document.getElementById("draft-scope-label")?.textContent === "zeta-billing"`).then((ok) => ok || undefined),
      "Enter selected remote folder zeta-billing",
    );

    // Non-matching search shows empty state while keeping Browse folder available; Escape closes and restores focus.
    await tab.evaluate(`document.getElementById("choose-scope").click()`);
    await waitFor(
      () => tab.evaluate<boolean>(`document.activeElement?.id === "scope-search"`).then((ok) => ok || undefined),
      "scope search focused on reopen",
    );
    await tab.evaluate(`(() => {
      const input = document.getElementById("scope-search");
      input.value = "zzzz-definitely-missing";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    await waitFor(
      () => tab.evaluate<boolean>(`document.querySelector("#scope-menu-list .scope-menu-empty")?.textContent === "No matching scopes or folders" && document.querySelector("#scope-menu .scope-menu-browse")?.dataset.active === "true"`).then((ok) => ok || undefined),
      "empty state rendered with Browse folder highlighted",
    );
    await tab.evaluate(`document.getElementById("scope-search").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
    await waitFor(
      () => tab.evaluate<boolean>(`document.getElementById("choose-scope").getAttribute("aria-expanded") === "false" && document.activeElement?.id === "choose-scope"`).then((ok) => ok || undefined),
      "Escape closed scope popover and restored focus",
    );

    // Typing a scope preset name filters immediately and Enter selects Work.
    await tab.evaluate(`document.getElementById("choose-scope").click()`);
    await waitFor(
      () => tab.evaluate<boolean>(`document.activeElement?.id === "scope-search"`).then((ok) => ok || undefined),
      "scope menu reopened for preset filter",
    );
    await tab.evaluate(`(() => {
      const input = document.getElementById("scope-search");
      input.value = "wor";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    await waitFor(
      () => tab.evaluate<boolean>(`document.querySelector("#scope-menu-list .scope-menu-item[data-active='true'] .scope-menu-label")?.textContent === "Work"`).then((ok) => ok || undefined),
      "filtered scope menu highlighted Work",
    );
    await tab.evaluate(`document.getElementById("scope-search").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))`);
    await waitFor(
      () => tab.evaluate<boolean>(`document.getElementById("draft-scope-label")?.textContent === "Work"`).then((ok) => ok || undefined),
      "draft scope label updated to Work via keyboard Enter",
    );
    // Pick a different model & thinking level right from the full draft composer!
    await waitFor(
      () => tab.evaluate<boolean>(`document.querySelector("#draft-composer .pill-main")?.textContent === "Fixture"`).then((ok) => ok || undefined),
      "draft composer model pill loaded",
    );
    await tab.evaluate(`document.querySelector("#draft-composer .pill-btn").click()`);
    await waitFor(
      () => tab.evaluate<boolean>(`[...document.querySelectorAll("#draft-composer .popover-item")].some((el) => el.textContent.includes("Fixture Think"))`).then((ok) => ok || undefined),
      "model popover opened",
    );
    await tab.evaluate(`[...document.querySelectorAll("#draft-composer .popover-item")].find((el) => el.textContent.includes("Fixture Think")).click()`);
    await waitFor(
      () => tab.evaluate<boolean>(`[...document.querySelectorAll("#draft-composer .thinking-steps button")].some((el) => el.textContent === "high")`).then((ok) => ok || undefined),
      "thinking steps updated for reasoning model",
    );
    await tab.evaluate(`[...document.querySelectorAll("#draft-composer .thinking-steps button")].find((el) => el.textContent === "high").click()`);
    await tab.evaluate(`(() => { const el = document.querySelector("#draft-composer textarea.prompt-input"); el.value = "Draft spawned prompt"; el.dispatchEvent(new Event("input", { bubbles: true })); })()`);
    await waitFor(
      () => tab.evaluate<boolean>(`document.querySelector('#draft-composer button[aria-label="Send"]')?.disabled === false`).then((ok) => ok || undefined),
      "draft send enabled",
    );
    await tab.evaluate(`document.querySelector('#draft-composer button[aria-label="Send"]').click()`);
    await waitFor(
      () => tab.evaluate<boolean>(`location.pathname.startsWith("/sessions/") && document.body.textContent.includes("Inbox E2E reply.")`).then((ok) => ok || undefined),
      "draft composer spawned session and streamed reply",
    );
    expect(await tab.evaluate<string>(`document.getElementById("session-scope").textContent`)).toBe("Work");
    expect(await tab.evaluate<string>(`window.__spaSentinel`)).toBe("spa-alive");
    await waitFor(
      () => tab.evaluate<boolean>(`document.querySelector("#conversation .pill-main")?.textContent === "Fixture Think" && document.querySelector("#conversation .pill-sub")?.textContent === "high"`).then((ok) => ok || undefined),
      "spawned session inherited chosen model and thinking level",
    );
    await tab.close();

    // Direct deep-link to a session (without draft models in SSR bootstrap) lazily mounts draft composer and loads /api/models on +.
    const deepTab = await browser.tab({ width: 1200, height: 800 });
    await deepTab.navigate(new URL(`/sessions/${sessPersonal.id}`, app.url));
    await waitFor(
      () => deepTab.evaluate<boolean>(`!document.documentElement.hasAttribute("data-booting") && document.getElementById("session-scope").textContent === "Personal"`).then((ok) => ok || undefined),
      "deep-linked session rendered",
    );
    await deepTab.evaluate(`window.__spaSentinel = "deep-alive"`);
    await deepTab.evaluate(`document.getElementById("new-session").click()`);
    await waitFor(
      () => deepTab.evaluate<boolean>(`location.pathname === "/" && document.getElementById("conversation").hidden === true && document.querySelector("#draft-composer .pill-main")?.textContent === "Fixture"`).then((ok) => ok || undefined),
      "deep-linked tab navigated to draft composer and loaded models lazily",
    );
    expect(await deepTab.evaluate<string>(`window.__spaSentinel`)).toBe("deep-alive");
    await deepTab.close();

    // Mobile viewport: / shows Inbox list, + toggles Draft Composer, Back returns to Inbox.
    const mobileTab = await browser.tab({ width: 390, height: 844 });
    await mobileTab.navigate(app.url);
    await waitFor(
      () => mobileTab.evaluate<boolean>(`getComputedStyle(document.getElementById("project-panel")).display !== "none" && getComputedStyle(document.getElementById("draft-stage")).display === "none"`).then((ok) => ok || undefined),
      "mobile home shows inbox list",
    );
    await mobileTab.evaluate(`document.getElementById("new-session").click()`);
    await waitFor(
      () => mobileTab.evaluate<boolean>(`getComputedStyle(document.getElementById("draft-stage")).display === "flex" && getComputedStyle(document.getElementById("project-panel")).display === "none"`).then((ok) => ok || undefined),
      "mobile + opens draft stage",
    );
    expect(await mobileTab.evaluate<string>(`getComputedStyle(document.querySelector(".draft-mobile-bar")).display`)).toBe("flex");
    await mobileTab.evaluate(`document.getElementById("back-to-inbox").click()`);
    await waitFor(
      () => mobileTab.evaluate<boolean>(`getComputedStyle(document.getElementById("project-panel")).display !== "none" && getComputedStyle(document.getElementById("draft-stage")).display === "none"`).then((ok) => ok || undefined),
      "mobile back returns to inbox",
    );
    await mobileTab.close();
  } finally {
    await browser?.close();
    await app?.close();
    model.server.stop(true);
    if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
    await rm(temp, { recursive: true, force: true });
  }
}, 45_000);

test("warm cached session views evict automatically when server idles them to saved", async () => {
  const temp = await mkdtemp(join(tmpdir(), "pi-door-warm-cache-"));
  const config = join(temp, "agent");
  const project = join(temp, "project");
  const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
  const model = scriptedModelServer("Warm cache reply.");
  let app: Awaited<ReturnType<typeof startWeb>> | undefined;
  let browser: Awaited<ReturnType<typeof startFirefox>> | undefined;
  try {
    await mkdir(project, { recursive: true });
    await setupAgentDir(config, model.server.url);
    process.env.PI_CODING_AGENT_DIR = config;

    app = await startWeb({
      stateDir: join(temp, "state"),
      port: 0,
      idleTimeoutMs: 600,
      scavengeIntervalMs: 100,
    });
    browser = await startFirefox(temp);

    const sessA = (await (await post(app.url, "api/sessions", { cwd: project, prompt: "Prompt A" })).json()) as SessionSummary;
    const sessB = (await (await post(app.url, "api/sessions", { cwd: project, prompt: "Prompt B" })).json()) as SessionSummary;
    await waitFor(async () => {
      const cat = (await (await fetch(new URL("api/sessions", app!.url))).json()) as { sessions: SessionSummary[] };
      const a = cat.sessions.find((s) => s.id === sessA.id);
      const b = cat.sessions.find((s) => s.id === sessB.id);
      return a?.attention === "done" && b?.attention === "done" ? true : undefined;
    }, "both sessions finished");

    const tab = await browser.tab({ width: 1200, height: 800 });
    await tab.navigate(new URL(`/sessions/${sessA.id}`, app.url));
    await waitFor(
      () => tab.evaluate<boolean>(`document.getElementById("app").textContent.includes("Prompt A")`).then((ok) => ok || undefined),
      "session A loaded",
    );

    // Switch to session B: session A stays warm in #chat-cache and closes its SSE so server idle eviction can proceed.
    await tab.evaluate(`document.querySelector('button.session-list-row[data-session-id="${sessB.id}"]').click()`);
    await waitFor(
      () => tab.evaluate<boolean>(`location.pathname === "/sessions/${sessB.id}" && document.getElementById("app").textContent.includes("Prompt B") && document.querySelector('#chat-cache .chat-view[data-session-id="${sessA.id}"]') !== null`).then((ok) => ok || undefined),
      "session B active and session A cached",
    );

    // Once server idle-evicts session A (status -> saved), client automatically disposes A from #chat-cache.
    await waitFor(
      () => tab.evaluate<boolean>(`document.querySelector('#chat-cache .chat-view[data-session-id="${sessA.id}"]') === null`).then((ok) => ok || undefined),
      "session A evicted from #chat-cache after server idle timeout",
    );

    // Session B (still active with live SSE) remains mounted in #app.
    expect(await tab.evaluate<boolean>(`document.querySelector('#app .chat-view[data-session-id="${sessB.id}"]') !== null`)).toBe(true);

    // Reopening session A after server eviction reloads cleanly without errors.
    await tab.evaluate(`document.querySelector('button.session-list-row[data-session-id="${sessA.id}"]').click()`);
    await waitFor(
      () => tab.evaluate<boolean>(`location.pathname === "/sessions/${sessA.id}" && document.getElementById("app").textContent.includes("Prompt A") && document.querySelector("#app .error-banner") === null`).then((ok) => ok || undefined),
      "session A reopened cleanly after eviction",
    );
    await tab.close();
  } finally {
    await browser?.close();
    await app?.close();
    model.server.stop(true);
    if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
    await rm(temp, { recursive: true, force: true });
  }
}, 45_000);

test("getSessionMetadata strips skill and attached_file XML tags from unloaded titles", async () => {
  const temp = await mkdtemp(join(tmpdir(), "pi-door-meta-title-"));
  try {
    const writeSession = async (name: string, userText: string) => {
      const file = join(temp, `${name}.jsonl`);
      const lines = [
        JSON.stringify({ type: "session", version: 3, id: name, timestamp: "2026-01-01T00:00:00.000Z", cwd: temp }),
        JSON.stringify({ type: "message", id: "u1", parentId: null, timestamp: "2026-01-01T00:00:01.000Z", message: { role: "user", content: [{ type: "text", text: userText }] } }),
      ];
      await writeFile(file, `${lines.join("\n")}\n`, "utf8");
      return getSessionMetadata(file);
    };

    const skillMeta = await writeSession("skill-title", '<skill name="grilling" location="/tmp/SKILL.md">\ninstructions\n</skill>\n\nStress-test plan');
    expect(skillMeta?.info.title).toBe("/grilling Stress-test plan");

    const fileOnlyMeta = await writeSession("file-only", '<attached_file name="notes.md">\nhello world\n</attached_file>');
    expect(fileOnlyMeta?.info.title).toBe("notes.md");

    const textAndFileMeta = await writeSession("text-and-file", 'Fix bug here\n\n<attached_file name="a.ts">\nconst x = 1;\n</attached_file>');
    expect(textAndFileMeta?.info.title).toBe("Fix bug here");
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
