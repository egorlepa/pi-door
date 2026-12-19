import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerEvent } from "../../shared/protocol";
import { startWeb } from "../server";
import { WebSession } from "../session";

function mockModelServer() {
  let requests = 0;
  let hold: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  let failNextStatus: number | undefined;
  const bodies: Array<Record<string, unknown>> = [];
  const encoder = new TextEncoder();

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (!new URL(request.url).pathname.endsWith("/chat/completions")) return new Response(null, { status: 404 });
      const body = (await request.json()) as Record<string, unknown>;
      bodies.push(body);
      const number = ++requests;
      const failStatus = failNextStatus;
      failNextStatus = undefined;
      if (failStatus) {
        if (hold) await hold.promise;
        return Response.json({ error: { message: `Forced failure ${failStatus}` } }, { status: failStatus });
      }
      const gate = hold;
      return new Response(new ReadableStream<Uint8Array>({
        async start(controller) {
          const chunk = (delta: object, finish_reason: string | null = null) => controller.enqueue(encoder.encode(`data: ${JSON.stringify({
            id: `rel-${number}`, object: "chat.completion.chunk", created: 1, model: "fixture", choices: [{ index: 0, delta, finish_reason }],
          })}\n\n`));
          chunk({ role: "assistant" });
          chunk({ content: `Reply ${number}.` });
          if (gate) await gate.promise;
          chunk({ content: " Done." });
          chunk({}, "stop");
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          controller.close();
        },
      }), { headers: { "Content-Type": "text/event-stream" } });
    },
  });

  return {
    server,
    get requests() { return requests; },
    bodies,
    holdNext() { hold = Promise.withResolvers<void>(); },
    release() { hold?.resolve(); hold = undefined; },
    failNext(status = 400) { failNextStatus = status; },
  };
}

const post = (url: URL, path: string, body: object) => fetch(new URL(path, url), {
  method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
});

async function connect(url: URL, id: string) {
  const response = await fetch(new URL(`api/sessions/${id}/events`, url));
  expect(response.status).toBe(200);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  return {
    async until(match: (message: ServerEvent) => boolean, timeoutMs = 9_000) {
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
          const next = await reader.read();
          if (next.done) throw new Error("Stream ended before the expected event arrived.");
          buffer += decoder.decode(next.value, { stream: true });
        }
      } finally {
        clearTimeout(timeout);
      }
    },
    close: () => reader.cancel(),
  };
}

const rpcEvent = (message: ServerEvent, type: string) => message.type === "rpc_event" && message.event.type === type;

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function setupAgentDir(temp: string, modelUrl: URL) {
  const config = join(temp, "agent");
  await mkdir(join(config, "extensions"), { recursive: true });
  await writeFile(join(config, "models.json"), JSON.stringify({
    providers: {
      fixture: {
        baseUrl: new URL("/v1", modelUrl).href,
        api: "openai-completions",
        apiKey: "fixture-token",
        models: [{ id: "fixture", name: "Fixture", reasoning: true, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 65536, maxTokens: 512 }],
      },
    },
  }));
  await writeFile(join(config, "settings.json"), JSON.stringify({ defaultProvider: "fixture", defaultModel: "fixture", defaultThinkingLevel: "off", compaction: { enabled: false, keepRecentTokens: 1 } }));
  await writeFile(join(config, "extensions", "fixture.ts"), [
    'import { spawn } from "node:child_process";',
    'import { writeFileSync } from "node:fs";',
    'export default function(pi) {',
    '  pi.on("session_start", async (_event, ctx) => {',
    '    if (ctx.cwd.endsWith("/slow")) await new Promise((resolve) => setTimeout(resolve, 1500));',
    '  });',
    '  pi.registerCommand("fixture-confirm", {',
    '    description: "Open a confirmation dialog",',
    '    async handler(_args, ctx) { await ctx.ui.confirm("Confirm?", "Blocking dialog"); },',
    '  });',
    '  pi.registerCommand("fixture-wait", {',
    '    description: "Hold the session mutation queue briefly",',
    '    async handler() { await new Promise((resolve) => setTimeout(resolve, 200)); },',
    '  });',
    '  pi.registerCommand("fixture-rename", {',
    '    description: "Rename session via setTitle",',
    '    handler(_args, ctx) { ctx.ui.setTitle("Async Renamed Title"); },',
    '  });',
    '  pi.registerCommand("fixture-pid", {',
    '    description: "Record current Pi PID",',
    '    handler(args) { writeFileSync(args.trim(), String(process.pid)); },',
    '  });',
    '  pi.registerCommand("fixture-bg", {',
    '    description: "Toggle background status",',
    '    handler(args, ctx) { ctx.ui.setStatus("background", args.trim() === "on" ? "bg: 1 running" : undefined); },',
    '  });',
    '  pi.registerCommand("fixture-bg-data", {',
    '    description: "Toggle structured background tasks status",',
    '    handler(args, ctx) {',
    '      const on = args.trim() === "on";',
    '      ctx.ui.setStatus("background_data", on ? JSON.stringify([{ id: "bg_1", startedAt: 1000 }]) : undefined);',
    '    },',
    '  });',
    '  pi.registerCommand("fixture-subagent", {',
    '    description: "Set subagents status",',
    '    handler(args, ctx) {',
    '      const status = args.trim();',
    '      const items = status ? [{ ref: "sub-1", name: "worker", status, turns: 1, tokens: 0, startedAt: 1, activeMs: 1 }] : [];',
    '      ctx.ui.setStatus("subagents_data", JSON.stringify(items));',
    '    },',
    '  });',
    '  pi.registerCommand("fixture-spawn", {',
    '    description: "Spawn a child sleep process and record PIDs",',
    '    handler(args) {',
    '      const child = spawn("sleep", ["30"], { stdio: "ignore" });',
    '      writeFileSync(args.trim(), JSON.stringify({ piPid: process.pid, childPid: child.pid }));',
    '    },',
    '  });',
    '}',
  ].join("\n"));
  return config;
}

test("session actions: abort unblocks dialog, session_meta updates live, failed compaction discards queue, thinking persists", async () => {
  const temp = await mkdtemp(join(tmpdir(), "pi-door-rel-actions-"));
  const workspace = join(temp, "fast");
  const model = mockModelServer();
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  let app: Awaited<ReturnType<typeof startWeb>> | undefined;
  let streamA: Awaited<ReturnType<typeof connect>> | undefined;
  let streamB: Awaited<ReturnType<typeof connect>> | undefined;
  try {
    await mkdir(workspace, { recursive: true });
    process.env.PI_CODING_AGENT_DIR = await setupAgentDir(temp, model.server.url);
    app = await startWeb({ port: 0 });
    const created = await (await post(app.url, "api/sessions", { cwd: workspace })).json();
    const action = `api/sessions/${created.id}/action`;

    streamA = await connect(app.url, created.id);
    await streamA.until((m) => m.type === "init");
    const initialMeta = await streamA.until((m) => m.type === "session_meta");
    expect(initialMeta.type === "session_meta" && initialMeta.session.id).toBe(created.id);

    // 1. Abort unblocks a slash command holding mutation lock on a pending dialog.
    const dialogCmd = post(app.url, action, { type: "send", message: "/fixture-confirm", clientId: "dlg-1" });
    await streamA.until((m) => m.type === "ui_dialog");
    const abortStarted = Date.now();
    const [abortRes, closed, cmdRes] = await Promise.all([
      post(app.url, action, { type: "abort" }),
      streamA.until((m) => m.type === "ui_dialog_closed"),
      dialogCmd,
    ]);
    expect(abortRes.status).toBe(200);
    expect(cmdRes.status).toBe(200);
    expect(closed.type).toBe("ui_dialog_closed");
    expect(Date.now() - abortStarted).toBeLessThan(3_000);

    // 2. Async setTitle emits session_meta on the session SSE stream immediately.
    expect((await post(app.url, action, { type: "send", message: "/fixture-rename", clientId: "ren-1" })).status).toBe(200);
    const renamed = await streamA.until((m) => m.type === "session_meta" && m.session.title === "Async Renamed Title");
    expect(renamed.type === "session_meta" && renamed.session.title).toBe("Async Renamed Title");

    // 3. Thinking level change survives SSE reconnect snapshot.
    expect((await post(app.url, action, { type: "set_thinking_level", level: "low" })).status).toBe(200);
    streamB = await connect(app.url, created.id);
    const initB = await streamB.until((m) => m.type === "init");
    expect(initB.type === "init" && initB.state.thinkingLevel).toBe("low");
    const metaB = await streamB.until((m) => m.type === "session_meta");
    expect(metaB.type === "session_meta" && metaB.session.title).toBe("Async Renamed Title");
    await streamB.close();
    streamB = undefined;

    // 4. Failed compaction discards compaction-queued prompt instead of flushing it to the model.
    expect((await post(app.url, action, { type: "send", message: "Seed turn one " + "x".repeat(400), clientId: "seed-1" })).status).toBe(200);
    await streamA.until((m) => rpcEvent(m, "agent_settled"));
    expect((await post(app.url, action, { type: "send", message: "Seed turn two " + "y".repeat(400), clientId: "seed-2" })).status).toBe(200);
    await streamA.until((m) => rpcEvent(m, "agent_settled"));
    expect(model.requests).toBe(2);

    model.holdNext();
    model.failNext(400);
    const compactReq = post(app.url, action, { type: "compact" });
    await streamA.until((m) => rpcEvent(m, "compaction_start"));
    expect((await post(app.url, action, { type: "send", message: "MUST_NOT_FLUSH", clientId: "cmp-1" })).status).toBe(200);
    await streamA.until((m) => m.type === "queue_state" && m.items.some((i) => i.text === "MUST_NOT_FLUSH"));
    // send_steer_now and duplicate compact are ignored while compacting so they do not abort compaction.
    expect((await post(app.url, action, { type: "send_steer_now" })).status).toBe(200);
    expect((await post(app.url, action, { type: "compact" })).status).toBe(200);
    model.release();
    expect((await compactReq).status).toBe(200);
    await streamA.until((m) => m.type === "rpc_event" && m.event.type === "compaction_end" && typeof m.event.errorMessage === "string");
    await Bun.sleep(250);
    expect(JSON.stringify(model.bodies)).not.toContain("MUST_NOT_FLUSH");

    // 4b. Duplicate compact during compaction or post-compaction flush/stream is ignored, and next turn clears stale errorMsg for new SSE subscribers.
    model.holdNext();
    const compactOkReq = post(app.url, action, { type: "compact" });
    await streamA.until((m) => rpcEvent(m, "compaction_start"));
    expect((await post(app.url, action, { type: "send", message: "FLUSH_AFTER_COMPACT", clientId: "cmp-ok-1" })).status).toBe(200);
    await streamA.until((m) => m.type === "queue_state" && m.items.some((i) => i.text === "FLUSH_AFTER_COMPACT"));
    expect((await post(app.url, action, { type: "compact" })).status).toBe(200);
    model.release();
    await streamA.until((m) => m.type === "rpc_event" && m.event.type === "compaction_end" && !m.event.errorMessage && !m.event.aborted);
    expect((await compactOkReq).status).toBe(200);
    // Late compact arriving right after compaction_end while queued prompt flushes/streams must be ignored.
    expect((await post(app.url, action, { type: "compact" })).status).toBe(200);
    await streamA.until((m) => m.type === "rpc_event" && m.event.type === "agent_settled" && m.event.aborted !== true);
    expect(JSON.stringify(model.bodies)).toContain("FLUSH_AFTER_COMPACT");
    const streamC = await connect(app.url, created.id);
    try {
      const seen: ServerEvent[] = [];
      await streamC.until((m) => { seen.push(m); return m.type === "mcp_servers"; });
      expect((await post(app.url, action, { type: "set_thinking_level", level: "off" })).status).toBe(200);
      await streamC.until((m) => { seen.push(m); return m.type === "state_update"; });
      expect(seen.some((m) => m.type === "error")).toBe(false);
    } finally {
      await streamC.close();
    }

    // 5. send_steer_now interrupts an active stream and immediately sends the entire queue together.
    const requestsBefore = model.requests;
    model.holdNext();
    expect((await post(app.url, action, { type: "send", message: "Slow first turn", clientId: "now-1" })).status).toBe(200);
    await streamA.until((m) => rpcEvent(m, "message_update"));
    expect((await post(app.url, action, { type: "send", message: "First queued", clientId: "now-2" })).status).toBe(200);
    expect((await post(app.url, action, { type: "send", message: "Second queued", clientId: "now-3" })).status).toBe(200);
    await streamA.until((m) => m.type === "queue_state" && m.items.length === 2);

    const sendNowReq = post(app.url, action, { type: "send_steer_now" });
    await streamA.until((m) => m.type === "rpc_event" && m.event.type === "message_end" && (m.event.message as { stopReason?: string } | undefined)?.stopReason === "aborted");
    model.release();
    expect((await sendNowReq).status).toBe(200);
    await streamA.until((m) => rpcEvent(m, "message_end") && JSON.stringify(m).includes(`Reply ${requestsBefore + 2}.`));
    await streamA.until((m) => rpcEvent(m, "agent_settled"));
    expect(model.requests).toBe(requestsBefore + 2);
    const sentMessages = (model.bodies[requestsBefore + 1]?.messages ?? []) as Array<{ role?: string; content?: unknown }>;
    const lastUser = [...sentMessages].reverse().find((msg) => msg.role === "user");
    expect(JSON.stringify(lastUser?.content)).toContain("First queued\\n\\nSecond queued");

    // 6. Stop arriving during pending send_steer_now cancels the replacement prompt and returns restore_draft to the Stop caller.
    const requestsBeforeStop = model.requests;
    model.holdNext();
    expect((await post(app.url, action, { type: "send", message: "Slow for stop race", clientId: "stp-1" })).status).toBe(200);
    await streamA.until((m) => rpcEvent(m, "message_update"));
    expect((await post(app.url, action, { type: "send", message: "Queued A", clientId: "stp-2" })).status).toBe(200);
    expect((await post(app.url, action, { type: "send", message: "Queued B", clientId: "stp-3" })).status).toBe(200);
    await streamA.until((m) => m.type === "queue_state" && m.items.length === 2);

    const holdMutate = post(app.url, action, { type: "send", message: "/fixture-wait", clientId: "stp-wait" });
    await Bun.sleep(30);
    const sendNowRace = post(app.url, action, { type: "send_steer_now" });
    await Bun.sleep(30);
    const stopRace = post(app.url, action, { type: "abort" });
    const [holdRes, sendNowRes, stopRes] = await Promise.all([holdMutate, sendNowRace, stopRace]);
    expect(holdRes.status).toBe(200);
    expect(sendNowRes.status).toBe(200);
    expect(stopRes.status).toBe(200);
    const sendNowBody = (await sendNowRes.json()) as { message?: ServerEvent };
    const stopBody = (await stopRes.json()) as { message?: ServerEvent };
    expect(sendNowBody.message).toBeUndefined();
    expect(stopBody.message).toEqual({ type: "restore_draft", text: "Queued A\n\nQueued B", images: [] });
    await streamA.until((m) => rpcEvent(m, "agent_settled"));
    expect(model.requests).toBe(requestsBeforeStop + 1);
    model.release();
  } finally {
    model.release();
    await streamA?.close();
    await streamB?.close();
    await app?.close();
    await model.server.stop(true);
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(temp, { recursive: true, force: true });
  }
}, 25_000);

test("service lifecycle: slow worker does not block catalogue, resume reaps crashed children, LAN failure preserves loopback", async () => {
  const temp = await mkdtemp(join(tmpdir(), "pi-door-rel-svc-"));
  const fastDir = join(temp, "fast");
  const slowDir = join(temp, "slow");
  const pidFile = join(temp, "pids.json");
  const model = mockModelServer();
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  let app: Awaited<ReturnType<typeof startWeb>> | undefined;
  let stream: Awaited<ReturnType<typeof connect>> | undefined;
  let childPid: number | undefined;
  try {
    await mkdir(fastDir, { recursive: true });
    await mkdir(slowDir, { recursive: true });
    process.env.PI_CODING_AGENT_DIR = await setupAgentDir(temp, model.server.url);

    // 1. Unavailable LAN IP keeps loopback alive.
    app = await startWeb({ port: 0, lanHost: "192.0.2.1" });
    expect(app.lanUrl).toBeUndefined();
    expect((await fetch(new URL("api/sessions", app.url))).status).toBe(200);

    // Create and save a session in fastDir.
    const fast = await (await post(app.url, "api/sessions", { cwd: fastDir })).json();
    const fastAction = `api/sessions/${fast.id}/action`;
    stream = await connect(app.url, fast.id);
    await stream.until((m) => m.type === "init");
    expect((await post(app.url, fastAction, { type: "send", message: "Save history", clientId: "save-1" })).status).toBe(200);
    await stream.until((m) => rpcEvent(m, "agent_settled"));

    // 2. Crashed worker child process group is reaped when session resumes.
    expect((await post(app.url, fastAction, { type: "send", message: `/fixture-spawn ${pidFile}`, clientId: "spawn-1" })).status).toBe(200);
    const { piPid, childPid: spawnedChild } = JSON.parse(await readFile(pidFile, "utf8")) as { piPid: number; childPid: number };
    childPid = spawnedChild;
    expect(isAlive(childPid)).toBe(true);
    process.kill(piPid, "SIGKILL");
    await stream.until((m) => m.type === "process_exit");
    await stream.close();
    stream = undefined;
    expect(isAlive(childPid)).toBe(true);

    stream = await connect(app.url, fast.id);
    await stream.until((m) => m.type === "init");
    expect(isAlive(childPid)).toBe(false);
    await stream.close();
    stream = undefined;

    // 3. Restart service so fast is saved-only, then start slowDir worker (1500ms delay) and verify catalogue + fastDir are unblocked.
    await app.close();
    app = await startWeb({ port: 0 });
    const slowCreate = post(app.url, "api/sessions", { cwd: slowDir });
    await Bun.sleep(100);
    const t0 = Date.now();
    const listRes = await fetch(new URL("api/sessions", app.url));
    const listMs = Date.now() - t0;
    expect(listRes.status).toBe(200);
    expect(listMs).toBeLessThan(900);
    const slowRes = await slowCreate;
    expect(slowRes.status).toBe(201);

    // 4. CLI port=0 validation rejects ephemeral port in standalone CLI mode.
    const cli = Bun.spawn([process.execPath, "web/server.ts"], {
      env: { ...process.env, PI_DOOR_WEB_PORT: "0" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const code = await cli.exited;
    const stderr = await new Response(cli.stderr).text();
    expect(code).not.toBe(0);
    expect(stderr).toContain("Invalid PI_DOOR_WEB_PORT.");
  } finally {
    if (childPid && isAlive(childPid)) {
      try { process.kill(childPid, "SIGKILL"); } catch {}
    }
    await stream?.close();
    await app?.close();
    await model.server.stop(true);
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(temp, { recursive: true, force: true });
  }
}, 25_000);

test("allowedHosts accepts explicit LAN NAT alias Host/Origin while rejecting others", async () => {
  await expect(startWeb({ port: 0, allowedHosts: ["bad host!"] })).rejects.toThrow("PI_DOOR_WEB_ALLOWED_HOSTS");
  const lanHost = process.env.PI_DOOR_WEB_TEST_LAN_HOST;
  if (!lanHost) return;
  const app = await startWeb({ port: 0, lanHost, allowedHosts: ["10.7.1.33"] });
  try {
    expect(app.lanUrl).toBeDefined();
    const aliasPort = app.lanUrl!.port;
    const ok = await fetch(new URL("api/sessions", app.lanUrl!), {
      headers: { Host: `10.7.1.33:${aliasPort}`, Origin: `http://10.7.1.33:${aliasPort}` },
    });
    expect(ok.status).toBe(200);
    const badOrigin = await fetch(new URL("api/sessions", app.lanUrl!), {
      headers: { Host: `10.7.1.33:${aliasPort}`, Origin: `http://${lanHost}:${aliasPort}` },
    });
    expect(badOrigin.status).toBe(403);
    const badHost = await fetch(new URL("api/sessions", app.lanUrl!), {
      headers: { Host: `10.7.1.99:${aliasPort}` },
    });
    expect(badHost.status).toBe(403);
    const loopReject = await fetch(new URL("api/sessions", app.url), {
      headers: { Host: `10.7.1.33:${app.url.port}` },
    });
    expect(loopReject.status).toBe(403);
  } finally {
    await app.close();
  }
});

test("idle scavenger evicts detached idle sessions while keeping subscribers, streaming, background tasks, and running subagents alive", async () => {
  const temp = await mkdtemp(join(tmpdir(), "pi-door-rel-idle-"));
  const workspace = join(temp, "fast");
  const pidFile = join(temp, "pi.pid");
  const model = mockModelServer();
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  let app: Awaited<ReturnType<typeof startWeb>> | undefined;
  let stream: Awaited<ReturnType<typeof connect>> | undefined;
  const sessionStatus = async (id: string) => {
    const body = await (await fetch(new URL("api/sessions", app!.url))).json() as { sessions: Array<{ id: string; status: string }> };
    return body.sessions.find((entry) => entry.id === id)?.status;
  };
  const waitForStatus = async (id: string, expected: string, timeoutMs = 4_000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if ((await sessionStatus(id)) === expected) return;
      await Bun.sleep(40);
    }
    expect(await sessionStatus(id)).toBe(expected);
  };
  try {
    await mkdir(workspace, { recursive: true });
    process.env.PI_CODING_AGENT_DIR = await setupAgentDir(temp, model.server.url);
    app = await startWeb({ port: 0, idleTimeoutMs: 250, scavengeIntervalMs: 50 });
    const created = await (await post(app.url, "api/sessions", { cwd: workspace })).json();
    const action = `api/sessions/${created.id}/action`;

    // 1. Connected subscriber keeps an idle session alive past idleTimeoutMs.
    stream = await connect(app.url, created.id);
    await stream.until((m) => m.type === "init");
    expect((await post(app.url, action, { type: "send", message: "Remember me", clientId: "idle-seed" })).status).toBe(200);
    await stream.until((m) => rpcEvent(m, "agent_settled"));
    expect((await post(app.url, action, { type: "send", message: `/fixture-pid ${pidFile}`, clientId: "pid-1" })).status).toBe(200);
    const pid1 = Number((await readFile(pidFile, "utf8")).trim());
    expect(isAlive(pid1)).toBe(true);
    await Bun.sleep(450);
    expect(await sessionStatus(created.id)).toBe("idle");
    expect(isAlive(pid1)).toBe(true);

    // 2. Active background_data streams live updates, persists in init snapshot, and prevents eviction.
    expect((await post(app.url, action, { type: "send", message: "/fixture-bg-data on", clientId: "bg-data-on" })).status).toBe(200);
    const bgUpdate = await stream.until((message) => message.type === "background_tasks" && message.tasks.length === 1);
    expect(bgUpdate).toMatchObject({
      type: "background_tasks",
      tasks: [{ id: "bg_1", startedAt: 1000 }],
    });
    const recheck = await connect(app.url, created.id);
    const recheckInit = await recheck.until((message) => message.type === "init");
    expect(recheckInit).toMatchObject({
      type: "init",
      backgroundTasks: [{ id: "bg_1", startedAt: 1000 }],
    });
    await recheck.close();

    // Active background status prevents eviction even with 0 subscribers.
    expect((await post(app.url, action, { type: "send", message: "/fixture-bg on", clientId: "bg-on" })).status).toBe(200);
    await stream.close();
    stream = undefined;
    await Bun.sleep(450);
    expect(await sessionStatus(created.id)).toBe("idle");
    expect(isAlive(pid1)).toBe(true);

    // 3. Clearing background status but having a running subagent still prevents eviction.
    expect((await post(app.url, action, { type: "send", message: "/fixture-subagent running", clientId: "sub-run" })).status).toBe(200);
    expect((await post(app.url, action, { type: "send", message: "/fixture-bg off", clientId: "bg-off" })).status).toBe(200);
    expect((await post(app.url, action, { type: "send", message: "/fixture-bg-data off", clientId: "bg-data-off" })).status).toBe(200);
    await Bun.sleep(450);
    expect(await sessionStatus(created.id)).toBe("idle");
    expect(isAlive(pid1)).toBe(true);

    // 4. Streaming with 0 subscribers prevents eviction, then settles and evicts cleanly.
    model.holdNext();
    expect((await post(app.url, action, { type: "send", message: "/fixture-subagent idle", clientId: "sub-idle" })).status).toBe(200);
    expect((await post(app.url, action, { type: "send", message: "Still working", clientId: "idle-stream" })).status).toBe(200);
    await Bun.sleep(450);
    expect(await sessionStatus(created.id)).toBe("running");
    expect(isAlive(pid1)).toBe(true);
    model.release();

    // 5. After streaming settles with 0 subscribers, scavenger evicts the process to saved.
    await waitForStatus(created.id, "saved");
    const killDeadline = Date.now() + 3_000;
    while (isAlive(pid1) && Date.now() < killDeadline) await Bun.sleep(40);
    expect(isAlive(pid1)).toBe(false);

    // 6. Reconnecting resumes history from JSONL on a fresh Pi process.
    stream = await connect(app.url, created.id);
    const resumed = await stream.until((m) => m.type === "init");
    expect(resumed.type === "init" && resumed.messages.some((m) => m.role === "user")).toBe(true);
    expect((await post(app.url, action, { type: "send", message: `/fixture-pid ${pidFile}`, clientId: "pid-2" })).status).toBe(200);
    const pid2 = Number((await readFile(pidFile, "utf8")).trim());
    expect(pid2).not.toBe(pid1);
    expect(isAlive(pid2)).toBe(true);

    // 7. CLI PI_DOOR_WEB_IDLE_MINUTES rejects invalid values.
    const cli = Bun.spawn([process.execPath, "web/server.ts"], {
      env: { ...process.env, PI_DOOR_WEB_IDLE_MINUTES: "abc" },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await cli.exited).not.toBe(0);
    expect(await new Response(cli.stderr).text()).toContain("Invalid PI_DOOR_WEB_IDLE_MINUTES.");
  } finally {
    model.release();
    await stream?.close();
    await app?.close();
    await model.server.stop(true);
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(temp, { recursive: true, force: true });
  }
}, 25_000);

test("/reload restarts an idle session worker in place, preserves history and SSE, picks up new skills, and rejects while busy", async () => {
  const temp = await mkdtemp(join(tmpdir(), "pi-door-rel-reload-"));
  const workspace = join(temp, "fast");
  const pidFile = join(temp, "pi.pid");
  const model = mockModelServer();
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  let app: Awaited<ReturnType<typeof startWeb>> | undefined;
  let stream: Awaited<ReturnType<typeof connect>> | undefined;
  try {
    await mkdir(workspace, { recursive: true });
    const agentDir = await setupAgentDir(temp, model.server.url);
    process.env.PI_CODING_AGENT_DIR = agentDir;
    app = await startWeb({ port: 0, idleTimeoutMs: 0 });
    const created = await (await post(app.url, "api/sessions", { cwd: workspace })).json();
    const action = `api/sessions/${created.id}/action`;

    stream = await connect(app.url, created.id);
    const initial = await stream.until((m) => m.type === "init");
    expect(initial.type === "init" && initial.skills.some((s) => s.name === "reload" && s.command === "reload")).toBe(true);
    expect(initial.type === "init" && initial.skills.some((s) => s.name === "reloaded-skill")).toBe(false);

    // Seed history and capture initial worker PID.
    expect((await post(app.url, action, { type: "send", message: "Remember me", clientId: "rel-seed" })).status).toBe(200);
    await stream.until((m) => rpcEvent(m, "agent_settled"));
    expect((await post(app.url, action, { type: "send", message: `/fixture-pid ${pidFile}`, clientId: "rel-pid-1" })).status).toBe(200);
    const pid1 = Number((await readFile(pidFile, "utf8")).trim());
    expect(isAlive(pid1)).toBe(true);

    // 1. Rejects /reload with image attachments.
    const withImage = await (await post(app.url, action, {
      type: "send",
      message: "/reload",
      images: [{ type: "image", data: "AAAA", mimeType: "image/png" }],
      clientId: "rel-img",
    })).json() as { message: ServerEvent };
    expect(withImage.message).toMatchObject({ type: "send_result", clientId: "rel-img", ok: false });
    expect(isAlive(pid1)).toBe(true);

    // 2. Rejects /reload while background task or subagent or streaming is active.
    expect((await post(app.url, action, { type: "send", message: "/fixture-bg on", clientId: "rel-bg-on" })).status).toBe(200);
    const busyBg = await (await post(app.url, action, { type: "send", message: "/reload", clientId: "rel-busy-bg" })).json() as { message: ServerEvent };
    expect(busyBg.message).toMatchObject({ type: "send_result", clientId: "rel-busy-bg", ok: false });
    expect((await post(app.url, action, { type: "send", message: "/fixture-bg off", clientId: "rel-bg-off" })).status).toBe(200);

    expect((await post(app.url, action, { type: "send", message: "/fixture-subagent running", clientId: "rel-sub-on" })).status).toBe(200);
    const busySub = await (await post(app.url, action, { type: "send", message: "/reload", clientId: "rel-busy-sub" })).json() as { message: ServerEvent };
    expect(busySub.message).toMatchObject({ type: "send_result", clientId: "rel-busy-sub", ok: false });
    expect((await post(app.url, action, { type: "send", message: "/fixture-subagent idle", clientId: "rel-sub-off" })).status).toBe(200);

    model.holdNext();
    expect((await post(app.url, action, { type: "send", message: "Mid-stream", clientId: "rel-stream" })).status).toBe(200);
    await stream.until((m) => rpcEvent(m, "agent_start"));
    const busyStream = await (await post(app.url, action, { type: "send", message: "/reload", clientId: "rel-busy-stream" })).json() as { message: ServerEvent };
    expect(busyStream.message).toMatchObject({ type: "send_result", clientId: "rel-busy-stream", ok: false });
    model.release();
    await stream.until((m) => rpcEvent(m, "agent_settled"));
    expect(isAlive(pid1)).toBe(true);

    // 3. Add a new skill on disk, then /reload on idle session.
    const skillDir = join(agentDir, "skills", "reloaded-skill");
    await mkdir(skillDir, { recursive: true });
    await writeFile(join(skillDir, "SKILL.md"), "---\nname: reloaded-skill\ndescription: Added before reload\n---\nBody\n");

    const reloadedRes = await (await post(app.url, action, { type: "send", message: "  /reload  ", clientId: "rel-ok" })).json() as { message: ServerEvent };
    expect(reloadedRes.message).toEqual({ type: "send_result", clientId: "rel-ok", ok: true });

    // Existing SSE stream stays open (no process_exit) and receives fresh init + ui_notice.
    let sawExit = false;
    const nextInit = await stream.until((m) => {
      if (m.type === "process_exit") sawExit = true;
      return m.type === "init";
    });
    expect(sawExit).toBe(false);
    expect(nextInit.type === "init" && nextInit.skills.some((s) => s.name === "reloaded-skill")).toBe(true);
    const userTexts = nextInit.type === "init"
      ? nextInit.messages.filter((m) => m.role === "user").map((m) => typeof m.content === "string" ? m.content : m.content.map((b) => "text" in b ? b.text : "").join(""))
      : [];
    expect(userTexts).toContain("Remember me");
    expect(userTexts.some((text) => text.includes("/reload"))).toBe(false);

    const notice = await stream.until((m) => m.type === "ui_notice");
    expect(notice).toEqual({ type: "ui_notice", level: "info", message: "Session reloaded." });

    // Old worker terminated, new worker PID is alive.
    const killDeadline = Date.now() + 3_000;
    while (isAlive(pid1) && Date.now() < killDeadline) await Bun.sleep(40);
    expect(isAlive(pid1)).toBe(false);

    expect((await post(app.url, action, { type: "send", message: `/fixture-pid ${pidFile}`, clientId: "rel-pid-2" })).status).toBe(200);
    const pid2 = Number((await readFile(pidFile, "utf8")).trim());
    expect(pid2).not.toBe(pid1);
    expect(isAlive(pid2)).toBe(true);

    // 4. Retrying with the same clientId is idempotent and does not respawn again.
    const dupRes = await (await post(app.url, action, { type: "send", message: "/reload", clientId: "rel-ok" })).json() as { message: ServerEvent };
    expect(dupRes.message).toEqual({ type: "send_result", clientId: "rel-ok", ok: true });
    expect((await post(app.url, action, { type: "send", message: `/fixture-pid ${pidFile}`, clientId: "rel-pid-3" })).status).toBe(200);
    expect(Number((await readFile(pidFile, "utf8")).trim())).toBe(pid2);
  } finally {
    model.release();
    await stream?.close();
    await app?.close();
    await model.server.stop(true);
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(temp, { recursive: true, force: true });
  }
}, 25_000);

test("stats_update refreshes mid-turn after assistant message_end and after set_model", async () => {
  const temp = await mkdtemp(join(tmpdir(), "pi-door-web-stats-"));
  const project = join(temp, "project");
  const stateDir = join(temp, "state");
  await mkdir(project, { recursive: true });

  const encoder = new TextEncoder();
  let requests = 0;
  const secondStepGate = Promise.withResolvers<void>();
  const modelServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (!new URL(request.url).pathname.endsWith("/chat/completions")) return new Response(null, { status: 404 });
      await request.json();
      const step = ++requests;
      return new Response(new ReadableStream<Uint8Array>({
        async start(controller) {
          const send = (payload: object) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
          if (step === 1) {
            send({
              id: "stats-1", object: "chat.completion.chunk", created: 1, model: "fixture",
              choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "bash", arguments: '{"command":"echo hi"}' } }] }, finish_reason: null }],
            });
            send({
              id: "stats-1", object: "chat.completion.chunk", created: 1, model: "fixture",
              choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
              usage: { prompt_tokens: 1200, completion_tokens: 40, total_tokens: 1240 },
            });
          } else {
            send({
              id: `stats-${step}`, object: "chat.completion.chunk", created: 1, model: "fixture",
              choices: [{ index: 0, delta: { role: "assistant", content: "Done." }, finish_reason: null }],
            });
            await secondStepGate.promise;
            send({
              id: `stats-${step}`, object: "chat.completion.chunk", created: 1, model: "fixture",
              choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
              usage: { prompt_tokens: 2400, completion_tokens: 50, total_tokens: 2450 },
            });
          }
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          controller.close();
        },
      }), { headers: { "Content-Type": "text/event-stream" } });
    },
  });

  const agentDir = join(temp, "agent");
  await mkdir(agentDir, { recursive: true });
  await writeFile(join(agentDir, "models.json"), JSON.stringify({
    providers: {
      fixture: {
        baseUrl: new URL("/v1", modelServer.url).href,
        api: "openai-completions",
        apiKey: "fixture-token",
        models: [
          { id: "fixture", name: "Fixture", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 65536, maxTokens: 512 },
          { id: "fixture-large", name: "Fixture Large", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 131072, maxTokens: 512 },
        ],
      },
    },
  }));
  await writeFile(join(agentDir, "settings.json"), JSON.stringify({
    defaultProvider: "fixture", defaultModel: "fixture", defaultThinkingLevel: "off", compaction: { enabled: false },
  }));

  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;

  let app: Awaited<ReturnType<typeof startWeb>> | undefined;
  let stream: Awaited<ReturnType<typeof connect>> | undefined;
  try {
    app = await startWeb({ port: 0, stateDir });
    const created = await (await post(app.url, "api/sessions", { cwd: project })).json() as { id: string };
    const id = created.id;
    const action = `api/sessions/${id}/action`;
    stream = await connect(app.url, id);
    const init = await stream.until((m) => m.type === "init");
    expect(init.type === "init" && init.stats?.contextUsage?.contextWindow).toBe(65536);

    expect((await post(app.url, action, { type: "send", message: "Run a tool", clientId: "stats-1" })).status).toBe(200);

    // Mid-turn stats_update arrives after step 1's assistant message_end while step 2 is still streaming.
    // Also verify non-assistant message_start events (user/toolResult) are never echoed over SSE.
    let settled = false;
    const messageStartRoles: string[] = [];
    const messageEndRoles: string[] = [];
    const recordMessageRoles = (m: { type: string; event?: Record<string, unknown> }) => {
      if (m.type !== "rpc_event" || !m.event) return;
      const role = (m.event.message as { role?: string } | undefined)?.role;
      if (!role) return;
      if (m.event.type === "message_start") messageStartRoles.push(role);
      if (m.event.type === "message_end") messageEndRoles.push(role);
    };
    const midStats = await stream.until((m) => {
      recordMessageRoles(m);
      if (rpcEvent(m, "agent_settled")) settled = true;
      return m.type === "stats_update" && (m.stats.contextUsage?.tokens ?? 0) > 0;
    });
    expect(messageStartRoles).toEqual(["assistant"]);
    expect(messageEndRoles).toContain("user");
    expect(messageEndRoles).toContain("assistant");
    expect(settled).toBe(false);
    expect(midStats.type === "stats_update" && midStats.stats.toolCalls).toBe(1);
    expect(midStats.type === "stats_update" && midStats.stats.tokens.input).toBe(1200);
    expect(midStats.type === "stats_update" && midStats.stats.tokens.output).toBe(40);
    expect(midStats.type === "stats_update" && midStats.stats.contextUsage?.tokens).toBe(1240);

    // Release step 2 and verify final stats_update captures the second step too.
    secondStepGate.resolve();
    const finalStats = await stream.until((m) => m.type === "stats_update" && m.stats.tokens.input >= 3600);
    expect(finalStats.type === "stats_update" && finalStats.stats.tokens.output).toBe(90);
    expect(finalStats.type === "stats_update" && finalStats.stats.contextUsage?.tokens).toBe(2450);

    // Switching models updates contextWindow in stats_update immediately.
    expect((await post(app.url, action, { type: "set_model", provider: "fixture", modelId: "fixture-large" })).status).toBe(200);
    const switchedStats = await stream.until((m) => m.type === "stats_update" && m.stats.contextUsage?.contextWindow === 131072);
    expect(switchedStats.type === "stats_update" && switchedStats.stats.contextUsage?.contextWindow).toBe(131072);
  } finally {
    secondStepGate.resolve();
    await stream?.close();
    await app?.close();
    await modelServer.stop(true);
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(temp, { recursive: true, force: true });
  }
}, 25_000);

test("SSE gzip, image externalization, thinkingSignature stripping, and live compaction sync", async () => {
  const temp = await mkdtemp(join(tmpdir(), "pi-door-opt-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const model = mockModelServer();
  let app: Awaited<ReturnType<typeof startWeb>> | undefined;
  let browserStream: Awaited<ReturnType<typeof connect>> | undefined;
  let freshStream: Awaited<ReturnType<typeof connect>> | undefined;

  // Minimal valid 1x1 PNGs with distinct payloads.
  const pngA = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==";
  const pngB = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const signatureBlob = "SIG_" + "Z".repeat(2048);

  try {
    const project = join(temp, "project");
    await mkdir(project, { recursive: true });
    const agentDir = await setupAgentDir(temp, model.server.url);
    process.env.PI_CODING_AGENT_DIR = agentDir;

    // Pre-seed a native JSONL session with images, thinkingSignature, multiple turns, and a later session_info entry.
    const sessionId = "11111111-2222-4333-8444-555555555555";
    const safePath = `--${project.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
    const sessionDir = join(agentDir, "sessions", safePath);
    await mkdir(sessionDir, { recursive: true });
    const sessionFile = join(sessionDir, `2026-12-04T12-00-00-000Z_${sessionId}.jsonl`);
    const lines = [
      JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp: "2026-12-04T12:00:00.000Z", cwd: project }),
      JSON.stringify({
        type: "message", id: "e1", parentId: null, timestamp: "2026-12-04T12:00:01.000Z",
        message: {
          role: "user", timestamp: 1001,
          content: [
            { type: "text", text: "OLD_TURN_ONE " + "a".repeat(500) },
            { type: "image", mimeType: "image/png", data: pngA },
          ],
        },
      }),
      JSON.stringify({
        type: "message", id: "e2", parentId: "e1", timestamp: "2026-12-04T12:00:02.000Z",
        message: {
          role: "assistant", timestamp: 1002, stopReason: "toolUse",
          content: [
            { type: "thinking", thinking: "pondering", thinkingSignature: signatureBlob },
            { type: "toolCall", id: "call-img", name: "read", arguments: { path: "img.png" } },
          ],
        },
      }),
      JSON.stringify({
        type: "message", id: "e3", parentId: "e2", timestamp: "2026-12-04T12:00:03.000Z",
        message: {
          role: "toolResult", toolCallId: "call-img", toolName: "read", isError: false, timestamp: 1003,
          content: [
            { type: "text", text: "loaded image" },
            { type: "image", mimeType: "image/png", data: pngB },
          ],
        },
      }),
      JSON.stringify({
        type: "message", id: "e4", parentId: "e3", timestamp: "2026-12-04T12:00:04.000Z",
        message: { role: "assistant", timestamp: 1004, stopReason: "stop", content: [{ type: "text", text: "OLD_REPLY_ONE " + "b".repeat(500) }] },
      }),
      JSON.stringify({
        type: "message", id: "e5", parentId: "e4", timestamp: "2026-12-04T12:00:05.000Z",
        message: { role: "user", timestamp: 1005, content: "OLD_TURN_TWO " + "c".repeat(500) },
      }),
      JSON.stringify({
        type: "message", id: "e6", parentId: "e5", timestamp: "2026-12-04T12:00:06.000Z",
        message: { role: "assistant", timestamp: 1006, stopReason: "stop", content: [{ type: "text", text: "OLD_REPLY_TWO " + "d".repeat(500) }] },
      }),
      JSON.stringify({ type: "session_info", id: "e7", parentId: "e6", timestamp: "2026-12-04T12:00:07.000Z", name: "Optimized Session Title" }),
      JSON.stringify({ type: "custom", customType: "pi-door:lifecycle", data: { state: "active", by: "system", at: 1007 }, id: "e8", parentId: "e7", timestamp: "2026-12-04T12:00:08.000Z" }),
    ];
    await writeFile(sessionFile, lines.join("\n") + "\n");

    app = await startWeb({ stateDir: join(temp, "state"), port: 0 });

    // 1. readSessionMeta fast-path still resolves late session_info title.
    const listRes = await fetch(new URL("api/sessions", app.url));
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as { sessions: Array<{ id: string; title: string }> };
    expect(listed.sessions.find((s) => s.id === sessionId)?.title).toBe("Optimized Session Title");

    // 2. Default browser SSE with Accept-Encoding: gzip compresses the stream, strips thinkingSignature, and externalizes images.
    const gzipRes = await fetch(new URL(`api/sessions/${sessionId}/events`, app.url), {
      headers: { "Accept-Encoding": "gzip" },
    });
    expect(gzipRes.status).toBe(200);
    expect(gzipRes.headers.get("content-encoding")).toBe("gzip");
    expect(gzipRes.headers.get("vary")).toBe("Accept-Encoding");
    const gzipReader = gzipRes.body!.getReader();
    const decoder = new TextDecoder();
    let gzipBuf = "";
    browserStream = {
      async until(match: (message: ServerEvent) => boolean, timeoutMs = 9_000) {
        const timeout = setTimeout(() => void gzipReader.cancel(), timeoutMs);
        try {
          for (;;) {
            const end = gzipBuf.indexOf("\n\n");
            if (end >= 0) {
              const frame = gzipBuf.slice(0, end);
              gzipBuf = gzipBuf.slice(end + 2);
              if (!frame.startsWith("data: ")) continue;
              const message = JSON.parse(frame.slice(6)) as ServerEvent;
              if (match(message)) return message;
              continue;
            }
            const next = await gzipReader.read();
            if (next.done) throw new Error("Stream ended before the expected event arrived.");
            gzipBuf += decoder.decode(next.value, { stream: true });
          }
        } finally {
          clearTimeout(timeout);
        }
      },
      close: () => gzipReader.cancel(),
    };

    const browserInit = await browserStream.until((m) => m.type === "init");
    expect(browserInit.type).toBe("init");
    if (browserInit.type !== "init") throw new Error("Expected init");
    const browserInitJson = JSON.stringify(browserInit);
    expect(browserInitJson).not.toContain("thinkingSignature");
    expect(browserInitJson).not.toContain(signatureBlob);
    expect(browserInitJson).not.toContain(pngA);
    expect(browserInitJson).not.toContain(pngB);

    const userMsg = browserInit.messages.find((m) => m.role === "user");
    const userImg = userMsg && Array.isArray(userMsg.content)
      ? userMsg.content.find((b) => b.type === "image")
      : undefined;
    expect(userImg && userImg.type === "image" ? userImg.data : null).toBe("");
    expect(userImg && userImg.type === "image" ? userImg.url : "").toMatch(new RegExp(`^/api/sessions/${sessionId}/images/[0-9a-f]{32}$`));

    const toolMsg = browserInit.messages.find((m) => m.role === "toolResult");
    const toolImg = toolMsg && Array.isArray(toolMsg.content)
      ? toolMsg.content.find((b) => b.type === "image")
      : undefined;
    expect(toolImg && toolImg.type === "image" ? toolImg.data : null).toBe("");
    expect(toolImg && toolImg.type === "image" ? toolImg.url : "").toMatch(new RegExp(`^/api/sessions/${sessionId}/images/[0-9a-f]{32}$`));

    // 3. Image endpoint returns exact PNG bytes with immutable cache headers and 404 for unknown hash.
    const imgARes = await fetch(new URL(userImg!.type === "image" ? userImg!.url! : "", app.url));
    expect(imgARes.status).toBe(200);
    expect(imgARes.headers.get("content-type")).toBe("image/png");
    expect(imgARes.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
    expect(imgARes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(Buffer.from(await imgARes.arrayBuffer()).toString("base64")).toBe(pngA);

    const imgBRes = await fetch(new URL(toolImg!.type === "image" ? toolImg!.url! : "", app.url));
    expect(imgBRes.status).toBe(200);
    expect(Buffer.from(await imgBRes.arrayBuffer()).toString("base64")).toBe(pngB);

    const missingImg = await fetch(new URL(`api/sessions/${sessionId}/images/${"0".repeat(32)}`, app.url));
    expect(missingImg.status).toBe(404);

    // 4. Explicit Accept-Encoding: identity returns uncompressed SSE.
    const plainRes = await fetch(new URL(`api/sessions/${sessionId}/events`, app.url), {
      headers: { "Accept-Encoding": "identity" },
    });
    expect(plainRes.status).toBe(200);
    expect(plainRes.headers.get("content-encoding")).toBeNull();
    await plainRes.body?.cancel();

    // 5. /reload re-emits init with externalized image URLs.
    const action = `api/sessions/${sessionId}/action`;
    const reloadRes = await post(app.url, action, { type: "send", message: "/reload", clientId: "opt-reload" });
    expect(reloadRes.status).toBe(200);
    const browserAfterReload = await browserStream.until((m) => m.type === "init");
    expect(JSON.stringify(browserAfterReload)).not.toContain(pngA);
    expect(JSON.stringify(browserAfterReload)).toContain("/images/");

    // 6. Successful live compaction emits messages_replaced with pi post-compaction projection and trims snapshot for new clients.
    const compactRes = await post(app.url, action, { type: "compact" });
    expect(compactRes.status).toBe(200);
    const replaced = await browserStream.until((m) => m.type === "messages_replaced");
    expect(replaced.type).toBe("messages_replaced");
    if (replaced.type !== "messages_replaced") throw new Error("Expected messages_replaced");
    expect(replaced.messages[0]?.role).toBe("compactionSummary");
    expect(replaced.messages.at(-1)?.role).toBe("compactionPoint");
    expect(JSON.stringify(replaced.messages)).not.toContain("OLD_TURN_ONE");
    expect(JSON.stringify(replaced.messages)).not.toContain("thinkingSignature");

    // Fresh client connecting after live compaction receives the trimmed history in init.
    freshStream = await connect(app.url, sessionId);
    const freshInit = await freshStream.until((m) => m.type === "init");
    expect(freshInit.type === "init" && freshInit.messages[0]?.role === "compactionSummary").toBe(true);
    expect(freshInit.type === "init" && freshInit.messages.at(-1)?.role === "compactionPoint").toBe(true);
    expect(JSON.stringify(freshInit)).not.toContain("OLD_TURN_ONE");
  } finally {
    await freshStream?.close();
    await browserStream?.close();
    await app?.close();
    await model.server.stop(true);
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(temp, { recursive: true, force: true });
  }
}, 25_000);

test("WebSession.images enforces LRU count and byte caps while keeping the newest image", () => {
  const session = Object.create(WebSession.prototype) as {
    images: Map<string, { mimeType: string; bytes: Buffer }>;
    storedImageBytes: number;
    imageUrlPrefix: string;
    storeImage: (image: { type: "image"; mimeType: string; data: string }) => { type: "image"; mimeType: string; data: string; url?: string };
    getImage: (hash: string) => { mimeType: string; bytes: Buffer } | undefined;
  };
  session.images = new Map();
  session.storedImageBytes = 0;
  session.imageUrlPrefix = "/api/sessions/test/images/";

  const hashOf = (url?: string) => url!.slice(session.imageUrlPrefix.length);
  const hashes: string[] = [];
  for (let i = 0; i < 130; i++) {
    const res = session.storeImage({ type: "image", mimeType: "image/png", data: Buffer.from(`img-${i}`).toString("base64") });
    hashes.push(hashOf(res.url));
  }
  expect(session.images.size).toBe(128);
  expect(session.getImage(hashes[0]!)).toBeUndefined();
  expect(session.getImage(hashes[1]!)).toBeUndefined();
  // Touch oldest remaining entry (hashes[2]) so hashes[3] is evicted next.
  expect(session.getImage(hashes[2]!)).toBeDefined();
  const next = hashOf(session.storeImage({ type: "image", mimeType: "image/png", data: Buffer.from("img-130").toString("base64") }).url);
  expect(session.images.size).toBe(128);
  expect(session.getImage(hashes[2]!)).toBeDefined();
  expect(session.getImage(hashes[3]!)).toBeUndefined();
  expect(session.getImage(next)).toBeDefined();

  // Byte cap (64 MiB): 3 x 25 MiB evicts the oldest so only 2 remain.
  const byteSession = Object.create(WebSession.prototype) as typeof session;
  byteSession.images = new Map();
  byteSession.storedImageBytes = 0;
  byteSession.imageUrlPrefix = "/api/sessions/test/images/";
  const makeBig = (fill: number, size: number) => Buffer.alloc(size, fill).toString("base64");
  const big1 = hashOf(byteSession.storeImage({ type: "image", mimeType: "image/png", data: makeBig(1, 25 * 1024 * 1024) }).url);
  const big2 = hashOf(byteSession.storeImage({ type: "image", mimeType: "image/png", data: makeBig(2, 25 * 1024 * 1024) }).url);
  const big3 = hashOf(byteSession.storeImage({ type: "image", mimeType: "image/png", data: makeBig(3, 25 * 1024 * 1024) }).url);
  expect(byteSession.images.size).toBe(2);
  expect(byteSession.getImage(big1)).toBeUndefined();
  expect(byteSession.getImage(big2)).toBeDefined();
  expect(byteSession.getImage(big3)).toBeDefined();

  // A single image larger than the cap is still kept.
  const huge = hashOf(byteSession.storeImage({ type: "image", mimeType: "image/png", data: makeBig(4, 70 * 1024 * 1024) }).url);
  expect(byteSession.images.size).toBe(1);
  expect(byteSession.getImage(huge)).toBeDefined();
});
