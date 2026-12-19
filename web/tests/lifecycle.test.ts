import { expect, test } from "bun:test";
import { createDecipheriv, createECDH, hkdfSync, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { SessionSummary } from "../../shared/client";
import type { ServerEvent } from "../../shared/protocol";
import { startWeb } from "../server";
import { startFirefox, waitFor } from "./firefox";
import { appendSessionLifecycle, getSessionDirForCwd } from "../sessions";

const REPO_ROOT = resolve(import.meta.dir, "../..");

const post = (url: URL, path: string, body: object = {}) => fetch(new URL(path, url), {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

async function connect(url: URL, id: string) {
  const response = await fetch(new URL(`api/sessions/${id}/events`, url));
  expect(response.status).toBe(200);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const seen: ServerEvent[] = [];
  return {
    seen,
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
            seen.push(message);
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

function scriptedModelServer(turns: Array<{
  hold?: boolean;
  toolCall?: { id: string; name: string; args: Record<string, unknown> };
  text?: string;
}>) {
  let index = 0;
  let releaseHold: (() => void) | undefined;
  const encoder = new TextEncoder();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (!new URL(request.url).pathname.endsWith("/chat/completions")) {
        return new Response(null, { status: 404 });
      }
      await request.json();
      const turn = turns[Math.min(index++, turns.length - 1)] ?? { text: "ok" };
      const num = index;
      return new Response(new ReadableStream<Uint8Array>({
        async start(controller) {
          const chunk = (delta: object, finish_reason: string | null = null) =>
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({
              id: `life-${num}`,
              object: "chat.completion.chunk",
              created: 1,
              model: "fixture",
              choices: [{ index: 0, delta, finish_reason }],
            })}\n\n`));
          chunk({ role: "assistant" });
          if (turn.hold) {
            chunk({ content: "Working..." });
            await new Promise<void>((resolve) => { releaseHold = resolve; });
          }
          if (turn.toolCall) {
            chunk({
              tool_calls: [{
                index: 0,
                id: turn.toolCall.id,
                type: "function",
                function: { name: turn.toolCall.name, arguments: JSON.stringify(turn.toolCall.args) },
              }],
            });
            chunk({}, "tool_calls");
          } else {
            chunk({ content: turn.text ?? "Done." });
            chunk({}, "stop");
          }
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          controller.close();
        },
      }), { headers: { "Content-Type": "text/event-stream" } });
    },
  });
  return {
    server,
    release: () => { releaseHold?.(); releaseHold = undefined; },
  };
}

async function setupAgentDir(config: string, modelUrl: URL, withExtensions = true) {
  await mkdir(join(config, "extensions"), { recursive: true });
  await writeFile(join(config, "models.json"), JSON.stringify({
    providers: {
      fixture: {
        baseUrl: `${modelUrl.origin}/v1`,
        api: "openai-completions",
        apiKey: "fixture-key",
        models: [{ id: "fixture", name: "Fixture" }],
      },
    },
  }));
  await writeFile(join(config, "settings.json"), JSON.stringify({
    defaultProvider: "fixture",
    defaultModel: "fixture",
    quietStartup: true,
    hideThinkingBlock: true,
    tools: ["read", "bash", "edit", "write", "tool_search"],
  }));
  if (withExtensions) {
    await symlink(join(REPO_ROOT, "extensions/tool-search.ts"), join(config, "extensions/tool-search.ts"));
    await symlink(join(REPO_ROOT, "extensions/session-lifecycle.ts"), join(config, "extensions/session-lifecycle.ts"));
  }
}

test("legacy JSONL defaults to archived, opens read-only without spawning pi, and reopens cleanly", async () => {
  const temp = await mkdtemp(join(tmpdir(), "pi-door-life-legacy-"));
  const config = join(temp, "agent");
  const project = join(temp, "project");
  const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
  const model = scriptedModelServer([{ text: "Reopened reply" }]);
  let app: Awaited<ReturnType<typeof startWeb>> | undefined;
  let stream: Awaited<ReturnType<typeof connect>> | undefined;
  try {
    await mkdir(project, { recursive: true });
    await setupAgentDir(config, model.server.url, true);
    process.env.PI_CODING_AGENT_DIR = config;

    const sessionId = "aaaaaaaa-1111-4222-8333-444444444444";
    const sessionDir = getSessionDirForCwd(project);
    await mkdir(sessionDir, { recursive: true });
    const sessionFile = join(sessionDir, `2026-12-01T10-00-00-000Z_${sessionId}.jsonl`);
    await writeFile(sessionFile, [
      JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp: "2026-12-01T10:00:00.000Z", cwd: project }),
      JSON.stringify({ type: "message", id: "m1", parentId: null, timestamp: "2026-12-01T10:00:01.000Z", message: { role: "user", content: "Legacy hello", timestamp: 1001 } }),
      JSON.stringify({
        type: "message", id: "m2", parentId: "m1", timestamp: "2026-12-01T10:00:02.000Z",
        message: {
          role: "assistant",
          timestamp: 1002,
          stopReason: "stop",
          content: [
            { type: "thinking", thinking: "hmm", thinkingSignature: "SECRET_SIG_BLOB" },
            { type: "text", text: "Legacy answer" },
          ],
        },
      }),
    ].join("\n") + "\n");

    // Pass an invalid piPath first to prove archived read-only open never spawns pi!
    app = await startWeb({ stateDir: join(temp, "state"), port: 0, piPath: "/nonexistent/pi-never-spawned" });

    const list1 = (await (await fetch(new URL("api/sessions", app.url))).json()) as { sessions: SessionSummary[] };
    const found1 = list1.sessions.find((s) => s.id === sessionId);
    expect(found1?.lifecycle).toBe("archived");
    expect(found1?.status).toBe("saved");

    stream = await connect(app.url, sessionId);
    const archivedInit = await stream.until((m) => m.type === "init");
    expect(archivedInit.type).toBe("init");
    if (archivedInit.type !== "init") throw new Error("Expected init");
    expect(archivedInit.lifecycle).toBe("archived");
    expect(archivedInit.messages.some((m) => m.role === "user" && m.content === "Legacy hello")).toBe(true);
    expect(JSON.stringify(archivedInit)).not.toContain("SECRET_SIG_BLOB");

    // Actions on an archived session are rejected with 409 without spawning pi.
    const actionRes = await post(app.url, `api/sessions/${sessionId}/action`, { type: "send", message: "nope", clientId: "c1" });
    expect(actionRes.status).toBe(409);
    await stream.close();
    await app.close();

    // Restart with real pi and test reopen -> live init pushed to already-open archived SSE stream.
    app = await startWeb({ stateDir: join(temp, "state"), port: 0 });
    stream = await connect(app.url, sessionId);
    await stream.until((m) => m.type === "init" && m.lifecycle === "archived");

    const reopenRes = await post(app.url, `api/sessions/${sessionId}/reopen`, {});
    expect(reopenRes.status).toBe(200);
    const liveInit = await stream.until((m) => m.type === "init" && m.lifecycle === "active");
    expect(liveInit.type === "init" && liveInit.lifecycle).toBe("active");

    const list2 = (await (await fetch(new URL("api/sessions", app.url))).json()) as { sessions: SessionSummary[] };
    const found2 = list2.sessions.find((s) => s.id === sessionId);
    expect(found2?.lifecycle).toBe("active");
    expect(found2?.status).toBe("idle");

    // Archive unloaded/live session via endpoint and verify clean transition.
    const archRes = await post(app.url, `api/sessions/${sessionId}/archive`, { reason: "Done manually" });
    expect(archRes.status).toBe(200);
    const lifeEv = await stream.until((m) => m.type === "session_lifecycle");
    expect(lifeEv).toEqual({ type: "session_lifecycle", lifecycle: "archived", reason: "Done manually" });
    expect(stream.seen.some((m) => m.type === "process_exit")).toBe(false);

    const list3 = (await (await fetch(new URL("api/sessions", app.url))).json()) as { sessions: SessionSummary[] };
    const found3 = list3.sessions.find((s) => s.id === sessionId);
    expect(found3?.lifecycle).toBe("archived");
    expect(found3?.archiveReason).toBe("Done manually");
    expect(found3?.status).toBe("saved");

    // Also verify archiving an already-unloaded active session without spawning pi.
    const activeUnloadedId = "bbbbbbbb-1111-4222-8333-444444444444";
    const unloadedFile = join(sessionDir, `2026-12-02T10-00-00-000Z_${activeUnloadedId}.jsonl`);
    await writeFile(unloadedFile, [
      JSON.stringify({ type: "session", version: 3, id: activeUnloadedId, timestamp: "2026-12-02T10:00:00.000Z", cwd: project }),
      JSON.stringify({ type: "custom", customType: "pi-door:lifecycle", data: { state: "active", by: "system", at: 1 }, id: "u1", parentId: null, timestamp: "2026-12-02T10:00:01.000Z" }),
      JSON.stringify({ type: "message", id: "u2", parentId: "u1", timestamp: "2026-12-02T10:00:02.000Z", message: { role: "user", content: "Active unloaded", timestamp: 2001 } }),
    ].join("\n") + "\n");
    const unloadedArch = await post(app.url, `api/sessions/${activeUnloadedId}/archive`, { reason: "Tidied up" });
    expect(unloadedArch.status).toBe(200);
    const list4 = (await (await fetch(new URL("api/sessions", app.url))).json()) as { sessions: SessionSummary[] };
    expect(list4.sessions.find((s) => s.id === activeUnloadedId)?.lifecycle).toBe("archived");
    expect(list4.sessions.find((s) => s.id === activeUnloadedId)?.archiveReason).toBe("Tidied up");
  } finally {
    await stream?.close();
    await app?.close();
    model.server.stop(true);
    if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
    await rm(temp, { recursive: true, force: true });
  }
}, 30_000);

test("model self-archives via session_archive tool with enriched notification, clean exit, and busy-archive 409 guard", async () => {
  const temp = await mkdtemp(join(tmpdir(), "pi-door-life-self-"));
  const config = join(temp, "agent");
  const project = join(temp, "project");
  const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
  const model = scriptedModelServer([
    { toolCall: { id: "tc-load", name: "tool_search", args: { names: ["session_archive"] } } },
    { toolCall: { id: "tc-arch", name: "session_archive", args: { reason: "All tests green and landed" } } },
    { text: "Handoff complete. Everything landed cleanly." },
    { hold: true, text: "Held reply" },
  ]);
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const auth = randomBytes(16);
  const receivedPush: Array<{ kind: string; body: string; url: string }> = [];
  const decryptPush = (encryptedBody: Uint8Array): string => {
    const body = Buffer.from(encryptedBody);
    const salt = body.subarray(0, 16);
    const headerEnd = 21 + body.readUInt8(20);
    const asPublic = body.subarray(21, headerEnd);
    const ciphertext = body.subarray(headerEnd, body.length - 16);
    const authTag = body.subarray(body.length - 16);
    const shared = ecdh.computeSecret(asPublic);
    const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0"), ecdh.getPublicKey(), asPublic]);
    const ikm = Buffer.from(hkdfSync("sha256", shared, auth, keyInfo, 32));
    const cek = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16));
    const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12));
    const decipher = createDecipheriv("aes-128-gcm", cek, nonce);
    decipher.setAuthTag(authTag);
    const padded = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    let end = padded.length - 1;
    while (end >= 0 && padded[end] === 0x00) end--;
    return padded.subarray(0, end).toString("utf8");
  };
  let app: Awaited<ReturnType<typeof startWeb>> | undefined;
  let stream: Awaited<ReturnType<typeof connect>> | undefined;
  try {
    await mkdir(project, { recursive: true });
    await setupAgentDir(config, model.server.url, true);
    process.env.PI_CODING_AGENT_DIR = config;

    app = await startWeb({
      stateDir: join(temp, "state"),
      port: 0,
      pushFile: join(temp, "push.json"),
      pushSender: async (req) => {
        receivedPush.push(JSON.parse(decryptPush(req.body)));
        return { status: 201 };
      },
    });
    const subRes = await post(app.url, "api/push/subscribe", {
      endpoint: "https://updates.push.services.mozilla.com/wpush/v2/lifecycle-test",
      keys: { p256dh: ecdh.getPublicKey().toString("base64url"), auth: auth.toString("base64url") },
    });
    expect(subRes.status).toBe(200);
    const createRes = await post(app.url, "api/sessions", { cwd: project });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as SessionSummary;
    expect(created.lifecycle).toBe("active");

    stream = await connect(app.url, created.id);
    const init = await stream.until((m) => m.type === "init");
    expect(init.type === "init" && init.skills.some((s) => s.name === "archive")).toBe(true);

    const sendRes = await post(app.url, `api/sessions/${created.id}/action`, {
      type: "send",
      message: "Run /die and close yourself",
      clientId: "self-die-1",
    });
    expect(sendRes.status).toBe(200);

    // Expect clean session_lifecycle transition and enriched archive notification via push (not generic "Response ready").
    const lifeEv = await stream.until((m) => m.type === "session_lifecycle");
    const archivePush = await waitFor(async () => receivedPush[0], "archive push notification");
    expect(archivePush).toMatchObject({
      kind: "done",
      body: "Archived: All tests green and landed",
      url: `/sessions/${created.id}`,
    });
    expect(lifeEv).toEqual({
      type: "session_lifecycle",
      lifecycle: "archived",
      reason: "All tests green and landed",
    });
    expect(stream.seen.some((m) => m.type === "process_exit")).toBe(false);

    // Session should now be archived and unloaded on disk.
    const list1 = (await (await fetch(new URL("api/sessions", app.url))).json()) as { sessions: SessionSummary[] };
    const archivedRow = list1.sessions.find((s) => s.id === created.id);
    expect(archivedRow?.lifecycle).toBe("archived");
    expect(archivedRow?.archiveReason).toBe("All tests green and landed");
    expect(archivedRow?.status).toBe("saved");
    expect(archivedRow?.sessionFile).toBeTruthy();
    const rawJsonl = await readFile(archivedRow!.sessionFile!, "utf8");
    expect(rawJsonl).toContain('"pi-door:lifecycle"');
    expect(rawJsonl).toContain('"All tests green and landed"');

    // Reopen and verify busy-session 409 guard + force archive.
    expect((await post(app.url, `api/sessions/${created.id}/reopen`, {})).status).toBe(200);
    await stream.until((m) => m.type === "init" && m.lifecycle === "active");

    await post(app.url, `api/sessions/${created.id}/action`, {
      type: "send",
      message: "Long work",
      clientId: "busy-1",
    });
    await stream.until((m) => m.type === "rpc_event" && m.event.type === "agent_start");

    const conflict = await post(app.url, `api/sessions/${created.id}/archive`, {});
    expect(conflict.status).toBe(409);
    expect(((await conflict.json()) as { activeWork?: boolean }).activeWork).toBe(true);

    const forced = await post(app.url, `api/sessions/${created.id}/archive`, { force: true, reason: "Force closed" });
    expect(forced.status).toBe(200);
    const forcedEv = await stream.until((m) => m.type === "session_lifecycle" && m.reason === "Force closed");
    expect(forcedEv.type).toBe("session_lifecycle");
    model.release();
  } finally {
    model.release();
    await stream?.close();
    await app?.close();
    model.server.stop(true);
    if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
    await rm(temp, { recursive: true, force: true });
  }
}, 30_000);

test("/archive command archives cleanly and session_archive refuses active background tasks unless forced", async () => {
  const temp = await mkdtemp(join(tmpdir(), "pi-door-life-guard-"));
  const config = join(temp, "agent");
  const project = join(temp, "project");
  const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
  const model = scriptedModelServer([
    { toolCall: { id: "tc-load-bg", name: "tool_search", args: { names: ["monitor", "session_archive"] } } },
    { toolCall: { id: "tc-mon", name: "monitor", args: { command: "sleep 30", description: "long watcher" } } },
    { toolCall: { id: "tc-arch-no-force", name: "session_archive", args: { reason: "Should be blocked" } } },
    { toolCall: { id: "tc-arch-force", name: "session_archive", args: { reason: "Forced shutdown", force: true } } },
    { text: "Forced archive complete." },
  ]);
  let app: Awaited<ReturnType<typeof startWeb>> | undefined;
  let stream: Awaited<ReturnType<typeof connect>> | undefined;
  try {
    await mkdir(project, { recursive: true });
    await setupAgentDir(config, model.server.url, true);
    await symlink(join(REPO_ROOT, "extensions/background.ts"), join(config, "extensions/background.ts"));
    process.env.PI_CODING_AGENT_DIR = config;

    app = await startWeb({ stateDir: join(temp, "state"), port: 0 });
    const created = (await (await post(app.url, "api/sessions", { cwd: project })).json()) as SessionSummary;
    stream = await connect(app.url, created.id);
    await stream.until((m) => m.type === "init");

    // Send prompt that spawns a monitor, attempts non-forced session_archive (must fail), then forces archive.
    await post(app.url, `api/sessions/${created.id}/action`, {
      type: "send",
      message: "test active work guard",
      clientId: "guard-1",
    });

    const refusedResult = await stream.until(
      (m) => m.type === "rpc_event"
        && m.event.type === "message_end"
        && (m.event.message as { role?: string; toolCallId?: string } | undefined)?.toolCallId === "tc-arch-no-force",
    );
    expect(refusedResult.type).toBe("rpc_event");
    if (refusedResult.type === "rpc_event") {
      const msg = refusedResult.event.message as { isError?: boolean; content?: Array<{ text?: string }> };
      expect(msg.isError).toBe(true);
      expect(msg.content?.[0]?.text).toContain("Cannot archive while active work is running");
      expect(msg.content?.[0]?.text).toContain("long watcher");
    }

    const lifeEv = await stream.until((m) => m.type === "session_lifecycle");
    expect(lifeEv).toEqual({
      type: "session_lifecycle",
      lifecycle: "archived",
      reason: "Forced shutdown",
    });

    // Reopen and verify /archive slash command works cleanly.
    expect((await post(app.url, `api/sessions/${created.id}/reopen`, {})).status).toBe(200);
    await stream.until((m) => m.type === "init" && m.lifecycle === "active");

    const slashRes = await post(app.url, `api/sessions/${created.id}/action`, {
      type: "send",
      message: "/archive Quick wrap",
      clientId: "slash-1",
    });
    expect(slashRes.status).toBe(200);
    const slashEv = await stream.until((m) => m.type === "session_lifecycle" && m.reason === "Quick wrap");
    expect(slashEv).toEqual({
      type: "session_lifecycle",
      lifecycle: "archived",
      reason: "Quick wrap",
    });
  } finally {
    await stream?.close();
    await app?.close();
    model.server.stop(true);
    if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
    await rm(temp, { recursive: true, force: true });
  }
}, 30_000);

test("empty sessions stay hidden from catalog until first message and evict quickly when abandoned", async () => {
  const temp = await mkdtemp(join(tmpdir(), "pi-door-life-empty-"));
  const config = join(temp, "agent");
  const project = join(temp, "project");
  const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
  const model = scriptedModelServer([{ text: "First reply." }]);
  let app: Awaited<ReturnType<typeof startWeb>> | undefined;
  let streamA: Awaited<ReturnType<typeof connect>> | undefined;
  let streamB: Awaited<ReturnType<typeof connect>> | undefined;
  try {
    await mkdir(project, { recursive: true });
    await setupAgentDir(config, model.server.url, false);
    process.env.PI_CODING_AGENT_DIR = config;

    // Even with normal idle eviction disabled (idleTimeoutMs: 0), abandoned empty sessions must still evict quickly.
    app = await startWeb({ stateDir: join(temp, "state"), port: 0, idleTimeoutMs: 0, emptyIdleTimeoutMs: 250 });

    const createdA = (await (await post(app.url, "api/sessions", { cwd: project })).json()) as SessionSummary;
    const listAfterCreate = (await (await fetch(new URL("api/sessions", app.url))).json()) as { sessions: SessionSummary[] };
    expect(listAfterCreate.sessions.some((s) => s.id === createdA.id)).toBe(false);

    // Connecting keeps the empty session alive past emptyIdleTimeoutMs; /reload keeps it hidden from catalog.
    streamA = await connect(app.url, createdA.id);
    await streamA.until((m) => m.type === "init");
    await Bun.sleep(350);
    const reloadRes = await post(app.url, `api/sessions/${createdA.id}/action`, {
      type: "send",
      message: "/reload",
      clientId: "empty-reload-1",
    });
    expect(reloadRes.status).toBe(200);
    await streamA.until((m) => m.type === "ui_notice" && m.message === "Session reloaded.");
    const listAfterReload = (await (await fetch(new URL("api/sessions", app.url))).json()) as { sessions: SessionSummary[] };
    expect(listAfterReload.sessions.some((s) => s.id === createdA.id)).toBe(false);

    // Reconnecting within emptyIdleTimeoutMs keeps the empty session alive.
    await streamA.close();
    streamA = undefined;
    await Bun.sleep(80);
    streamA = await connect(app.url, createdA.id);
    await streamA.until((m) => m.type === "init");

    // Closing the last subscriber evicts the abandoned empty session after emptyIdleTimeoutMs.
    await streamA.close();
    streamA = undefined;
    await Bun.sleep(400);
    const probe = await fetch(new URL(`api/sessions/${createdA.id}/events`, app.url));
    expect(probe.status).toBe(404);

    // Sending the first message promotes a new empty session into the active catalog.
    const createdB = (await (await post(app.url, "api/sessions", { cwd: project })).json()) as SessionSummary;
    streamB = await connect(app.url, createdB.id);
    await streamB.until((m) => m.type === "init");
    const listBeforeSend = (await (await fetch(new URL("api/sessions", app.url))).json()) as { sessions: SessionSummary[] };
    expect(listBeforeSend.sessions.some((s) => s.id === createdB.id)).toBe(false);

    expect((await post(app.url, `api/sessions/${createdB.id}/action`, {
      type: "send",
      message: "Hello active session",
      clientId: "promote-1",
    })).status).toBe(200);
    await streamB.until((m) => m.type === "rpc_event" && m.event.type === "agent_settled");

    const listAfterSend = (await (await fetch(new URL("api/sessions", app.url))).json()) as { sessions: SessionSummary[] };
    const promoted = listAfterSend.sessions.find((s) => s.id === createdB.id);
    expect(promoted?.lifecycle).toBe("active");
    expect(promoted?.status).toBe("idle");
  } finally {
    await streamA?.close();
    await streamB?.close();
    await app?.close();
    model.server.stop(true);
    if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
    await rm(temp, { recursive: true, force: true });
  }
}, 30_000);

test("browser closes active session on composer archive and model self-archive, while archived sessions stay open read-only", async () => {
  const temp = await mkdtemp(join(tmpdir(), "pi-door-life-browser-"));
  const config = join(temp, "agent");
  const project = join(temp, "project");
  const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
  const model = scriptedModelServer([
    { text: "Ready to archive" },
    { toolCall: { id: "tc-load-ui", name: "tool_search", args: { names: ["session_archive"] } } },
    { toolCall: { id: "tc-arch-ui", name: "session_archive", args: { reason: "Clean handoff" } } },
    { text: "Everything landed." },
  ]);
  let app: Awaited<ReturnType<typeof startWeb>> | undefined;
  let browser: Awaited<ReturnType<typeof startFirefox>> | undefined;
  try {
    await mkdir(project, { recursive: true });
    await setupAgentDir(config, model.server.url, true);
    process.env.PI_CODING_AGENT_DIR = config;

    app = await startWeb({ stateDir: join(temp, "state"), port: 0 });
    browser = await startFirefox(temp);
    const tab = await browser.tab({ width: 1200, height: 800 });

    // 1. Composer archive button closes the active session view and returns to the project list.
    const sessionA = (await (await post(app.url, "api/sessions", { cwd: project })).json()) as SessionSummary;
    await tab.navigate(new URL(`/sessions/${sessionA.id}?folder=${encodeURIComponent(project)}`, app.url));
    await waitFor(
      () => tab.evaluate<boolean>(`Boolean(document.querySelector(".archive-btn") && !document.querySelector(".archive-btn").disabled)`).then((ok) => ok || undefined),
      "composer archive button ready",
    );
    await tab.evaluate(`window.__spaSentinel = "lc-alive"`);
    await tab.evaluate(`document.querySelector(".archive-btn").click()`);
    await waitFor(
      () => tab.evaluate<boolean>(`location.pathname === "/" && document.getElementById("conversation").hidden === true`).then((ok) => ok || undefined),
      "redirect to project view after composer archive",
    );
    expect(await tab.evaluate<string>(`window.__spaSentinel`)).toBe("lc-alive");

    // 2. Model self-archive (/die -> session_archive) closes the open session view automatically.
    const sessionB = (await (await post(app.url, "api/sessions", { cwd: project })).json()) as SessionSummary;
    await tab.navigate(new URL(`/sessions/${sessionB.id}?folder=${encodeURIComponent(project)}`, app.url));
    await waitFor(
      () => tab.evaluate<boolean>(`Boolean(document.querySelector(".archive-btn") && !document.querySelector(".archive-btn").disabled)`).then((ok) => ok || undefined),
      "second session ready",
    );
    expect((await post(app.url, `api/sessions/${sessionB.id}/action`, {
      type: "send",
      message: "Hello",
      clientId: "ui-hello-1",
    })).status).toBe(200);
    await waitFor(
      () => tab.evaluate<boolean>(`document.body.textContent.includes("Ready to archive")`).then((ok) => ok || undefined),
      "first reply rendered",
    );
    expect((await post(app.url, `api/sessions/${sessionB.id}/action`, {
      type: "send",
      message: "Close out now",
      clientId: "ui-die-1",
    })).status).toBe(200);
    await waitFor(
      () => tab.evaluate<boolean>(`location.pathname === "/" && document.getElementById("conversation").hidden === true`).then((ok) => ok || undefined),
      "redirect to project view after model self-archive",
    );

    // 3. Opening an already-archived session from the archive stays open read-only.
    await tab.navigate(new URL(`/sessions/${sessionB.id}?folder=${encodeURIComponent(project)}`, app.url));
    await waitFor(
      () => tab.evaluate<boolean>(`location.pathname === "/sessions/${sessionB.id}" && Boolean(document.querySelector(".archived-card"))`).then((ok) => ok || undefined),
      "archived session read-only banner",
    );
    await waitFor(
      () => tab.evaluate<boolean>(`
        location.pathname === "/sessions/${sessionB.id}"
        && Boolean(document.querySelector(".archived-card"))
        && document.getElementById("connection")?.textContent?.trim() === "Archived"
      `).then((ok) => ok || undefined),
      "archived session connection settled",
    );
    await tab.evaluate(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);
    expect(await tab.evaluate<string>(`location.pathname`)).toBe(`/sessions/${sessionB.id}`);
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

test("appendSessionLifecycle ignores nested ids on large lines and crash-truncated trailing lines", async () => {
  const temp = await mkdtemp(join(tmpdir(), "pi-door-lifecycle-id-"));
  try {
    const file = join(temp, "session.jsonl");
    const padding = "x".repeat(12_000);
    const lines = [
      JSON.stringify({ type: "session", version: 3, id: "s1", timestamp: "2026-01-01T00:00:00.000Z", cwd: temp }),
      JSON.stringify({ tool: { id: "nested-wrong" }, id: "real-top-id", type: "message", message: { role: "assistant", content: padding } }),
      '{"type":"message","message":{"id":"nested-truncated"}',
    ];
    await writeFile(file, lines.join("\n"), "utf8");

    const appended = await appendSessionLifecycle(file, { state: "archived", by: "user", reason: "done", at: 1700000000000 });
    expect(appended).toBe(true);
    const written = (await readFile(file, "utf8")).trimEnd().split("\n");
    const last = JSON.parse(written.at(-1)!) as { type: string; parentId: string | null };
    expect(last.type).toBe("custom");
    expect(last.parentId).toBe("real-top-id");
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
