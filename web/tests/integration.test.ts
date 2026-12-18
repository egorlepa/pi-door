import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerEvent } from "../../shared/protocol";
import { startWeb } from "../server";
import { getSessionDirForCwd } from "../sessions";
import { startFirefox, waitFor } from "./firefox";

function modelServer() {
  const firstResponse = Promise.withResolvers<void>();
  let requests = 0;
  const encoder = new TextEncoder();
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      if (!new URL(request.url).pathname.endsWith("/chat/completions")) return new Response(null, { status: 404 });
      await request.json();
      const number = ++requests;
      return new Response(new ReadableStream<Uint8Array>({
        async start(controller) {
          const chunk = (delta: object, finish_reason: string | null = null) => controller.enqueue(encoder.encode(`data: ${JSON.stringify({
            id: `local-${number}`, object: "chat.completion.chunk", created: 1, model: "fixture", choices: [{ index: 0, delta, finish_reason }],
          })}\n\n`));
          chunk({ role: "assistant" });
          if (number === 1) {
            chunk({ content: "First fragment." });
            await firstResponse.promise;
            chunk({ content: " Last fragment." });
          } else {
            chunk({ content: "💨" });
          }
          chunk({}, "stop");
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          controller.close();
        },
      }), { headers: { "Content-Type": "text/event-stream" } });
    },
  });
  return { server, finishFirst: () => firstResponse.resolve() };
}

const rpcEvent = (message: ServerEvent, type: string) => message.type === "rpc_event" && message.event.type === type;
const post = (url: URL, path: string, body: object, headers?: Record<string, string>) => fetch(new URL(path, url), {
  method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body),
});

async function connect(url: URL, id: string) {
  const response = await fetch(new URL(`api/sessions/${id}/events`, url));
  expect(response.status).toBe(200);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  return {
    async until(match: (message: ServerEvent) => boolean) {
      const timeout = setTimeout(() => void reader.cancel(), 9_000);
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
          if (done) throw new Error("The live stream ended before the expected message.");
          buffer += decoder.decode(value, { stream: true });
        }
      } finally { clearTimeout(timeout); }
    },
    close: () => reader.cancel(),
  };
}

test("real Pi runs in chosen folder, replays live output, steers, and restores saved history", async () => {
  const temp = await mkdtemp(join(tmpdir(), "pi-door-web-test-"));
  const config = join(temp, "agent");
  const workspace = join(temp, "workspace with spaces");
  const alias = join(temp, "alias");
  const otherProject = join(temp, "other project");
  const stateDir = join(temp, "state");
  const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
  const model = modelServer();
  let app: Awaited<ReturnType<typeof startWeb>> | undefined;
  let firefox: Awaited<ReturnType<typeof startFirefox>> | undefined;
  try {
    await mkdir(join(config, "extensions"), { recursive: true });
    await writeFile(join(config, "extensions", "status-fixture.ts"), `
      export default function (pi) {
        pi.registerCommand("fixture-confirm", { handler: async (_args, ctx) => {
          const accepted = await ctx.ui.confirm("Test confirmation", "Continue the fixture?");
          ctx.ui.setStatus("fixture-confirmed", accepted ? "Confirmed" : "Declined");
        } });
        pi.on("session_start", (_event, ctx) => {
          ctx.ui.setStatus("background", "bg: 1 bg");
          ctx.ui.setStatus("bg", "bg: 2 bg");
          ctx.ui.setStatus("fixture", "Fixture status");
        });
      }
    `);
    await mkdir(join(workspace, ".pi", "extensions"), { recursive: true });
    await mkdir(join(workspace, "nested"));
    await mkdir(otherProject);
    await symlink(workspace, alias, "dir");
    await writeFile(join(workspace, ".pi", "extensions", "trust-fixture.ts"),
      `import { writeFileSync } from 'node:fs'; export default function() { writeFileSync('extension-ran', 'true'); }`);
    await writeFile(join(config, "models.json"), JSON.stringify({ providers: {
      fixture: { baseUrl: new URL("v1", model.server.url).href, api: "openai-completions", apiKey: "local-fixture", models: [{ id: "fixture" }] },
    } }));
    await writeFile(join(config, "settings.json"), JSON.stringify({
      defaultProvider: "fixture", defaultModel: "fixture", defaultThinkingLevel: "off", defaultProjectTrust: "ask",
    }));
    process.env.PI_CODING_AGENT_DIR = config;
    const legacyId = "00000000-0000-4000-8000-000000000001";
    const nativeId = "00000000-0000-4000-8000-000000000002";
    const nativeDir = getSessionDirForCwd(workspace);
    await mkdir(nativeDir, { recursive: true });
    await mkdir(join(stateDir, legacyId), { recursive: true });
    const timestamp = new Date().toISOString();
    const historyFixture = (id: string, text: string) => [
      { type: "session", version: 3, id, timestamp, cwd: workspace },
      { type: "message", id: "fixture1", parentId: null, timestamp, message: { role: "user", content: text, timestamp: Date.now() } },
    ].map((entry) => JSON.stringify(entry)).join("\n") + "\n";
    await writeFile(join(nativeDir, `old_${nativeId}.jsonl`), historyFixture(nativeId, "Native history"));
    await writeFile(join(stateDir, legacyId, "session.json"), JSON.stringify({ id: legacyId, cwd: workspace, createdAt: Date.now() }));
    await writeFile(join(stateDir, legacyId, `old_${legacyId}.jsonl`), historyFixture(legacyId, "Prototype history"));
    const lanHost = process.env.PI_DOOR_WEB_TEST_LAN_HOST;
    app = await startWeb({ stateDir, port: 0, lanHost });
    const { url, lanUrl } = app;
    const browserUrl = lanUrl ?? url;
    const catalogue = await (await fetch(new URL("api/sessions", url))).json();
    if (lanUrl) {
      expect(await (await fetch(new URL("api/sessions", lanUrl))).json()).toEqual(catalogue);
      expect((await fetch(lanUrl, { headers: { Host: "unexpected.test" } })).status).toBe(403);
      expect((await post(lanUrl, "api/sessions", { cwd: workspace }, { Origin: url.origin })).status).toBe(403);
    }
    expect(catalogue.sessions.map(({ id }: { id: string }) => id).sort()).toEqual([legacyId, nativeId]);
    for (const [id, text] of [[legacyId, "Prototype history"], [nativeId, "Native history"]]) {
      const connection = await connect(url, id!);
      expect(await connection.until((message) => message.type === "init")).toMatchObject({ messages: [{ role: "user", content: text }] });
      await connection.close();
    }
    expect((await fetch(url)).headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect((await post(url, "api/sessions", { cwd: workspace }, { Origin: "https://example.test" })).status).toBe(403);
    expect((await post(url, "api/sessions", { cwd: "relative/path" })).status).toBe(400);
    expect((await post(url, "api/sessions", { cwd: join(config, "models.json") })).status).toBe(400);
    expect((await post(url, "api/sessions", { cwd: join(temp, "missing") })).status).toBe(400);
    const foldersUrl = (path: string, complete = false) => new URL(`api/folders?${new URLSearchParams({ path, complete: complete ? "1" : "0" })}`, url);
    expect(await (await fetch(foldersUrl(alias))).json()).toMatchObject({ path: workspace, directories: [{ name: "nested", path: join(workspace, "nested") }] });
    expect(await (await fetch(foldersUrl(join(temp, "work"), true))).json()).toMatchObject({ path: temp, directories: [{ name: "workspace with spaces", path: workspace }] });
    expect((await fetch(foldersUrl(join(config, "models.json")))).status).toBe(400);
    expect((await fetch(foldersUrl("relative/path"))).status).toBe(400);
    firefox = process.env.PI_DOOR_WEB_TEST_FIREFOX === "1" ? await startFirefox(temp) : undefined;
    const browser = await firefox?.tab();
    if (browser) {
      await browser.navigate(browserUrl);
      if (lanUrl) expect(await browser.evaluate<boolean>("window.isSecureContext")).toBe(false);
      const typePath = (path: string) => browser.evaluate(`(() => { const input = document.getElementById("folder-path"); input.value = ${JSON.stringify(path)}; input.dispatchEvent(new Event("input")); })()`);
      const submitFolder = () => browser.evaluate('document.querySelector("#folder-picker form").requestSubmit()');
      // Unified inbox shows existing sessions across folders right on /.
      await waitFor(async () => await browser.evaluate<boolean>('document.querySelectorAll("#project-sessions .session-list-row").length === 2 && document.querySelectorAll("#project-sessions a[href]").length === 0') || undefined, "two sessions in the unified inbox");
      await browser.evaluate('document.getElementById("new-session").click()');
      await waitFor(async () => await browser.evaluate<boolean>('document.getElementById("workspace").classList.contains("workspace-draft")') || undefined, "draft composer opened");
      await browser.evaluate('document.getElementById("choose-scope").click()');
      await waitFor(async () => await browser.evaluate<boolean>('Boolean(document.querySelector(".scope-menu-browse"))') || undefined, "scope popover opened");
      await browser.evaluate('document.querySelector(".scope-menu-browse").click()');
      await typePath(join(temp, "work"));
      await waitFor(async () => await browser.evaluate<boolean>('document.querySelector("#folder-directories .tree-row .tree-name")?.textContent === "workspace with spaces"') || undefined, "host path completion");
      await browser.evaluate('document.querySelector("#folder-directories .tree-row").click()');
      await waitFor(async () => await browser.evaluate<boolean>('[...document.querySelectorAll("#folder-directories .tree-row .tree-name")].some((el) => el.textContent === "nested")') || undefined, "expanded subfolder inline in tree");
      await typePath(alias);
      await submitFolder();
      await waitFor(async () => await browser.evaluate<boolean>(`document.getElementById("choose-scope").title === ${JSON.stringify(workspace)}`) || undefined, "canonical scope chosen");
      await browser.evaluate('document.getElementById("draft-open-empty").click()');
      await waitFor(async () => await browser.evaluate<boolean>('location.pathname.startsWith("/sessions/") && Boolean(document.querySelector("#conversation textarea.prompt-input")) && Boolean(document.getElementById("session-title").title)') || undefined, "the existing Preact composer");
      expect(await browser.evaluate<string>('document.querySelector("#conversation textarea.prompt-input").placeholder')).toBe("Message pi…");
      expect(await browser.evaluate<string>('getComputedStyle(document.getElementById("project-panel")).display')).toBe("none");
      expect(await browser.evaluate<string>('document.getElementById("back-to-sessions").tagName')).toBe("BUTTON");
      expect(await browser.evaluate<boolean>('document.getElementById("back-to-sessions").hasAttribute("href")')).toBe(false);
      await browser.evaluate('document.querySelector("#conversation textarea.prompt-input").focus()');
      await waitFor(async () => await browser.evaluate<boolean>(`getComputedStyle(document.querySelector("#conversation .composer-card")).borderTopColor === "rgb(0, 127, 212)"`) || undefined, "composer focus border");
      expect(await browser.evaluate<string>('getComputedStyle(document.querySelector("#conversation textarea.prompt-input")).outlineStyle')).toBe("none");
    }
    const created = browser
      ? {
        id: await browser.evaluate<string>('location.pathname.split("/")[2]'),
        cwd: await browser.evaluate<string>('document.getElementById("session-title").title'),
      }
      : await (await post(url, "api/sessions", { cwd: alias })).json();
    const { id, cwd } = created;
    expect(cwd).toBe(workspace);
    const beforeFirstMessage = await (await fetch(new URL("api/sessions", url))).json();
    expect(beforeFirstMessage.sessions.some((item: { id: string }) => item.id === id)).toBe(false);
    expect(await stat(join(workspace, "extension-ran")).catch(() => undefined)).toBeUndefined();
    const initial = await connect(url, id);
    const init = await initial.until((message) => message.type === "init");
    expect(init).toMatchObject({
      messages: [], state: { sessionId: id, isStreaming: false, model: { id: "fixture" } },
      statuses: [{ key: "fixture", text: "Fixture status" }],
    });
    const action = `api/sessions/${id}/action`;
    const firstPrompt = { type: "send", message: "First fixture prompt", clientId: "first" };
    if (browser) {
      await browser.evaluate(`(() => { const editor = document.querySelector("#conversation textarea"); editor.focus(); editor.value = ${JSON.stringify(firstPrompt.message)}; editor.dispatchEvent(new Event("input", { bubbles: true })); })()`);
      await waitFor(async () => await browser.evaluate<boolean>(`document.querySelector('#conversation button[aria-label="Send"]')?.disabled === false`) || undefined, "enabled send button");
      await browser.evaluate(`document.querySelector('#conversation button[aria-label="Send"]').click()`);
    } else {
      expect(await (await post(url, action, firstPrompt)).json()).toMatchObject({ message: { ok: true } });
    }
    await initial.until((message) => rpcEvent(message, "message_update") && JSON.stringify(message).includes("First fragment."));
    await initial.close();
    if (browser) {
      await waitFor(async () => await browser.evaluate<boolean>('document.getElementById("app").textContent.includes("First fragment.")') || undefined, "streamed text rendered in Firefox");
      await browser.close();
    }
    const reopenedBrowser = await firefox?.tab({ width: 1280, height: 800 });
    if (reopenedBrowser) {
      await reopenedBrowser.navigate(new URL(`sessions/${id}`, browserUrl));
      await waitFor(async () => await reopenedBrowser.evaluate<boolean>('document.getElementById("app").textContent.includes("First fragment.")') || undefined, "partial text rendered after reopening");
      await waitFor(async () => await reopenedBrowser.evaluate<boolean>('document.querySelector(".session-list-row[aria-current=page]") !== null') || undefined, "active session in the project panel");
      expect(await reopenedBrowser.evaluate<boolean>('document.getElementById("project-panel").getBoundingClientRect().left === document.getElementById("conversation").getBoundingClientRect().right')).toBe(true);
    }

    const reconnected = await connect(url, id);
    const running = await reconnected.until((message) => message.type === "init");
    expect(running).toMatchObject({ state: { isStreaming: true }, messages: [{ role: "user" }] });
    const partial = await reconnected.until((message) => rpcEvent(message, "message_start"));
    expect(partial).toMatchObject({ event: { message: { content: [{ type: "text", text: "First fragment." }] } } });
    const steer = { type: "send", message: "Steer fixture", clientId: "steer" };
    if (reopenedBrowser) {
      await reopenedBrowser.evaluate(`(() => { const editor = document.querySelector("textarea"); editor.focus(); editor.value = ${JSON.stringify(steer.message)}; editor.dispatchEvent(new Event("input", { bubbles: true })); })()`);
      await waitFor(async () => await reopenedBrowser.evaluate<boolean>(`Boolean(document.querySelector('button[aria-label="Send steering message"]:not(:disabled)')) && !document.querySelector('.action-stop')`) || undefined, "steering button replacing stop");
      await reopenedBrowser.evaluate(`document.querySelector('button[aria-label="Send steering message"]').click()`);
      await waitFor(async () => await reopenedBrowser.evaluate<boolean>(`Boolean(document.querySelector('.action-stop'))`) || undefined, "stop button restored");
      await reconnected.until((message) => message.type === "queue_state" && message.items.some((item) => item.text === steer.message));
    } else {
      const retries = await Promise.all([post(url, action, steer), post(url, action, steer)]);
      expect(await Promise.all(retries.map((response) => response.json()))).toEqual([
        { message: { type: "send_result", clientId: "steer", ok: true } },
        { message: { type: "send_result", clientId: "steer", ok: true } },
      ]);
    }
    await post(url, action, { type: "send", message: "Remove this queued message", clientId: "cancel" });
    const queued = await reconnected.until((message) => message.type === "queue_state" && message.items.length === 2);
    if (queued.type !== "queue_state") throw new Error("Expected two queued prompts.");
    const unwanted = queued.items.find((item) => item.text === "Remove this queued message");
    expect((await post(url, action, { type: "cancel_steer", id: unwanted?.id })).status).toBe(200);
    model.finishFirst();
    await reconnected.until((message) => rpcEvent(message, "message_end") && JSON.stringify(message).includes("First fragment. Last fragment."));
    await reconnected.until((message) => rpcEvent(message, "message_end") && JSON.stringify(message).includes("💨"));
    await reconnected.until((message) => rpcEvent(message, "agent_settled"));
    const command = post(url, action, { type: "send", message: "/fixture-confirm", clientId: "dialog" });
    const dialog = await reconnected.until((message) => message.type === "ui_dialog");
    if (dialog.type !== "ui_dialog") throw new Error("Expected a dialog.");
    expect(dialog.dialog.title).toBe("Test confirmation");
    if (reopenedBrowser) {
      await waitFor(async () => await reopenedBrowser.evaluate<boolean>('Boolean(document.querySelector("dialog[open]"))') || undefined, "browser confirmation");
      await reopenedBrowser.evaluate('[...document.querySelectorAll("dialog button")].find(button => button.textContent === "Yes").click()');
    } else {
      const confirmation = await post(url, action, { type: "respond_dialog", id: dialog.dialog.id, response: { confirmed: true } });
      expect(confirmation.status).toBe(200);
    }
    expect(await (await command).json()).toMatchObject({ message: { ok: true } });
    await reconnected.until((message) => message.type === "statuses" && message.statuses.some((item) => item.text === "Confirmed"));
    await reconnected.close();
    if (reopenedBrowser) {
      await waitFor(async () => await reopenedBrowser.evaluate<boolean>(`[...document.querySelectorAll(".assistant-text-row .markdown-body p")].some((p) => p.textContent === "💨")`) || undefined, "the emoji-only reply in the Markdown paragraph");
      const transcript = await reopenedBrowser.evaluate<string>('document.getElementById("app").textContent');
      expect(transcript.match(/First fragment\./g)).toHaveLength(1);
    }
    const lastCatalogue = await (await fetch(new URL("api/sessions", url))).json();
    const live = lastCatalogue.sessions.find((item: { id: string }) => item.id === id);
    expect(live.sessionFile.startsWith(`${nativeDir}/`)).toBe(true);
    expect(await stat(live.sessionFile)).toBeDefined();

    await app.close();
    app = await startWeb({ stateDir, port: 0 });
    const saved = await (await fetch(new URL("api/sessions", app.url))).json();
    expect(saved.sessions.find((item: { id: string }) => item.id === id)).toMatchObject({ id, cwd, status: "saved" });
    const resumed = await connect(app.url, id);
    const history = await resumed.until((message) => message.type === "init");
    expect(history).toMatchObject({ messages: [
      { role: "user", content: [{ type: "text", text: "First fixture prompt" }] },
      { role: "assistant", content: [{ type: "text", text: "First fragment. Last fragment." }] },
      { role: "user", content: [{ type: "text", text: "Steer fixture" }] },
      { role: "assistant", content: [{ type: "text", text: "💨" }] },
    ] });
    await resumed.close();
  } finally {
    model.finishFirst();
    await firefox?.close();
    await app?.close();
    await model.server.stop(true);
    if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
    await rm(temp, { recursive: true, force: true });
  }
}, 35_000);
