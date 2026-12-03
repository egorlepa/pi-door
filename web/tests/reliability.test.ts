import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerEvent } from "../../shared/protocol";
import { startWeb } from "../server";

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
    // send_steer_now is ignored while compacting so it does not abort compaction.
    expect((await post(app.url, action, { type: "send_steer_now" })).status).toBe(200);
    model.release();
    await compactReq;
    await streamA.until((m) => rpcEvent(m, "compaction_end"));
    await Bun.sleep(250);
    expect(JSON.stringify(model.bodies)).not.toContain("MUST_NOT_FLUSH");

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
