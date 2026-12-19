import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import backgroundExtension from "../background.ts";
import { createMockPi, withTempAgentDir } from "./helpers.ts";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    if (err?.code === "ESRCH") return false;
    return true;
  }
}

async function waitFor(fn: () => boolean, label: string, timeoutMs = 1000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (fn()) return;
    await sleep(10);
  }
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`);
}

async function readPidFile(pidFile: string): Promise<number> {
  let pid = 0;
  await waitFor(() => {
    try {
      const n = Number(fs.readFileSync(pidFile, "utf8").trim());
      if (Number.isInteger(n) && n > 0) {
        pid = n;
        return true;
      }
    } catch {}
    return false;
  }, `pid file ${pidFile}`);
  return pid;
}

function forceKillGroup(pid: number | undefined): void {
  if (!pid || pid <= 0) return;
  try { process.kill(-pid, "SIGKILL"); } catch {}
  try { process.kill(pid, "SIGKILL"); } catch {}
}

function makeCtx(cwd: string, overrides: Record<string, any> = {}) {
  let status: string | undefined;
  const ctx: any = {
    cwd,
    mode: "tui",
    hasUI: true,
    isIdle: () => true,
    signal: undefined,
    sessionManager: {
      getSessionId: () => "bg-test-session",
      getSessionFile: () => undefined,
    },
    ui: {
      setStatus(_key: string, value: string | undefined) { status = value; },
      notify() {},
    },
    ...overrides,
  };
  return { ctx, getStatus: () => status };
}

function setupBackground(agentDir: string, cfg: Record<string, unknown>, ctxOverrides: Record<string, any> = {}) {
  fs.writeFileSync(path.join(agentDir, "background.json"), JSON.stringify(cfg), "utf8");
  const mock = createMockPi();
  mock.allTools = [{ name: "bash" }, { name: "monitor" }, { name: "bg_stop" }];
  mock.activeTools = ["bash", "monitor"];
  backgroundExtension(mock.pi);
  const { ctx, getStatus } = makeCtx(agentDir, ctxOverrides);
  return { mock, ctx, getStatus };
}

describe("background extension", () => {
  test("bg_stop kills entire monitor process group", async () => {
    await withTempAgentDir("pi-bg-stop-", async (dir) => {
      const { mock, ctx } = setupBackground(dir, { startupGraceMs: 0 });
      const pidFile = path.join(dir, "child.pid");
      let parentPid: number | undefined;
      let childPid: number | undefined;
      try {
        await mock.emit("session_start", {}, ctx);
        const start = await mock.tools.get("monitor").execute(
          "tc-1",
          {
            command: `sh -c 'sleep 30 & echo $! > "${pidFile}"; wait'`,
            description: "group stop test",
          },
          undefined,
          undefined,
          ctx,
        );
        parentPid = start.details.pid;
        const taskId = start.details.id;
        childPid = await readPidFile(pidFile);

        expect(isPidAlive(parentPid!)).toBe(true);
        expect(isPidAlive(childPid)).toBe(true);
        expect(mock.activeTools).toContain("bg_stop");

        const stopped = await mock.tools.get("bg_stop").execute("tc-2", { id: taskId }, undefined, undefined, ctx);
        expect(stopped.isError).toBeUndefined();
        expect(stopped.details.stopped).toBe(true);

        await waitFor(() => !isPidAlive(parentPid!) && !isPidAlive(childPid!), "process group exit");
        expect(() => process.kill(parentPid!, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
        expect(() => process.kill(childPid!, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
        expect(mock.sentMessages).toHaveLength(0);
      } finally {
        await mock.emit("session_shutdown", {}, ctx);
        forceKillGroup(parentPid);
        forceKillGroup(childPid);
      }
    });
  });

  test("session_shutdown kills active background bash process group and suppresses notification", async () => {
    await withTempAgentDir("pi-bg-shut-", async (dir) => {
      const { mock, ctx } = setupBackground(dir, { startupGraceMs: 0 });
      const pidFile = path.join(dir, "child.pid");
      let parentPid: number | undefined;
      let childPid: number | undefined;
      try {
        await mock.emit("session_start", {}, ctx);
        const start = await mock.tools.get("bash").execute(
          "tc-1",
          {
            command: `sh -c 'sleep 30 & echo $! > "${pidFile}"; wait'`,
            run_in_background: true,
          },
          undefined,
          undefined,
          ctx,
        );
        parentPid = start.details.pid;
        childPid = await readPidFile(pidFile);

        expect(isPidAlive(parentPid!)).toBe(true);
        expect(isPidAlive(childPid)).toBe(true);

        await mock.emit("session_shutdown", {}, ctx);

        await waitFor(() => !isPidAlive(parentPid!) && !isPidAlive(childPid!), "shutdown cleanup");
        expect(() => process.kill(parentPid!, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
        expect(() => process.kill(childPid!, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
        expect(mock.sentMessages).toHaveLength(0);
      } finally {
        await mock.emit("session_shutdown", {}, ctx);
        forceKillGroup(parentPid);
        forceKillGroup(childPid);
      }
    });
  });

  test("buffers monitor and bash wakeups during compaction and flushes in order on release", async () => {
    await withTempAgentDir("pi-bg-compact-", async (dir) => {
      const { mock, ctx, getStatus } = setupBackground(dir, { startupGraceMs: 0, monitorBatchMs: 50 });
      const goFile = path.join(dir, "go");
      let monPid: number | undefined;
      let bgPid: number | undefined;
      try {
        await mock.emit("session_start", {}, ctx);
        await mock.emit("session_before_compact", {}, ctx);

        const mon = await mock.tools.get("monitor").execute(
          "tc-1",
          {
            command: `sh -c 'echo first-evt; while [ ! -f "${goFile}" ]; do sleep 0.02; done; echo second-evt'`,
            description: "compact monitor",
          },
          undefined,
          undefined,
          ctx,
        );
        monPid = mon.details.pid;
        const monLog = mon.details.logPath;

        // Wait until first-evt hits disk and allow one monitorBatchMs cycle to buffer it.
        await waitFor(() => fs.existsSync(monLog) && fs.readFileSync(monLog, "utf8").includes("first-evt"), "first-evt log");
        await sleep(100);
        expect(mock.sentMessages).toHaveLength(0);

        fs.writeFileSync(goFile, "go", "utf8");
        await waitFor(() => getStatus() === undefined, "monitor finish");
        // Yield once so finalizeTask finishes buffering monitor-ended.
        await sleep(15);
        expect(mock.sentMessages).toHaveLength(0);

        // Manual compaction while busy must keep buffering until agent_settled.
        const busyCtx = { ...ctx, isIdle: () => false, signal: undefined };
        await mock.emit("session_compact", { reason: "manual" }, busyCtx);
        await sleep(25);
        expect(mock.sentMessages).toHaveLength(0);

        await mock.emit("agent_settled", {}, ctx);
        expect(mock.sentMessages).toHaveLength(2);
        expect(mock.sentMessages[0].msg.details.event).toBe("stdout");
        expect(mock.sentMessages[0].msg.content).toContain("first-evt");
        expect(mock.sentMessages[1].msg.details.event).toBe("ended");
        expect(mock.sentMessages[1].msg.details.status).toBe("completed");
        expect(mock.sentMessages[1].msg.content).toContain("second-evt");

        // Auto/idle compaction flushes buffered bash exit immediately.
        mock.sentMessages.length = 0;
        await mock.emit("session_before_compact", {}, ctx);
        const bg = await mock.tools.get("bash").execute(
          "tc-2",
          { command: "echo bg-after-compact", run_in_background: true },
          undefined,
          undefined,
          ctx,
        );
        bgPid = bg.details.pid;
        await waitFor(() => getStatus() === undefined, "bg finish");
        await sleep(15);
        expect(mock.sentMessages).toHaveLength(0);

        await mock.emit("session_compact", { reason: "auto" }, ctx);
        expect(mock.sentMessages).toHaveLength(1);
        expect(mock.sentMessages[0].msg.details.event).toBe("exit");
        expect(mock.sentMessages[0].msg.content).toContain("bg-after-compact");
      } finally {
        await mock.emit("session_shutdown", {}, ctx);
        forceKillGroup(monPid);
        forceKillGroup(bgPid);
      }
    });
  });

  test("enforces monitorFirehoseMaxEvents and merges one-shot EOF output cleanly", async () => {
    await withTempAgentDir("pi-bg-firehose-", async (dir) => {
      const { mock, ctx, getStatus } = setupBackground(dir, {
        startupGraceMs: 0,
        monitorBatchMs: 50,
        monitorFirehoseWindowMs: 1000,
        monitorFirehoseMaxEvents: 2,
      });
      let noisyPid: number | undefined;
      let eofPid: number | undefined;
      try {
        await mock.emit("session_start", {}, ctx);
        const noisy = await mock.tools.get("monitor").execute(
          "tc-1",
          {
            command: `sh -c 'i=0; while true; do i=$((i+1)); echo "burst-$i"; sleep 0.08; done'`,
            description: "noisy monitor",
          },
          undefined,
          undefined,
          ctx,
        );
        noisyPid = noisy.details.pid;

        await waitFor(
          () => mock.sentMessages.some((m) => m.msg.details?.event === "ended"),
          "rate_limited end event",
          1500,
        );
        await waitFor(() => !isPidAlive(noisyPid!), "noisy process exit");

        const stdoutEvents = mock.sentMessages.filter((m) => m.msg.details?.event === "stdout");
        const endedEvents = mock.sentMessages.filter((m) => m.msg.details?.event === "ended");
        expect(stdoutEvents.length).toBeLessThanOrEqual(2);
        expect(endedEvents).toHaveLength(1);
        expect(endedEvents[0].msg.details.status).toBe("rate_limited");
        expect(endedEvents[0].msg.content).toContain("Auto-stopped: >2 events");

        // Clean EOF monitor merges unflushed stdout into a single completed event.
        mock.sentMessages.length = 0;
        const eof = await mock.tools.get("monitor").execute(
          "tc-2",
          { command: "echo eof-only", description: "eof monitor" },
          undefined,
          undefined,
          ctx,
        );
        eofPid = eof.details.pid;
        await waitFor(
          () => getStatus() === undefined && mock.sentMessages.length > 0,
          "eof monitor finish",
        );
        expect(mock.sentMessages).toHaveLength(1);
        expect(mock.sentMessages[0].msg.details.event).toBe("ended");
        expect(mock.sentMessages[0].msg.details.status).toBe("completed");
        expect(mock.sentMessages[0].msg.details.exitCode).toBe(0);
        expect(mock.sentMessages[0].msg.content).toContain("eof-only");
      } finally {
        await mock.emit("session_shutdown", {}, ctx);
        forceKillGroup(noisyPid);
        forceKillGroup(eofPid);
      }
    });
  });

  test("foreground bash timeout and abort kill entire child process group", async () => {
    await withTempAgentDir("pi-bg-fg-", async (dir) => {
      const { mock, ctx } = setupBackground(dir, { startupGraceMs: 0 });
      const abortPidFile = path.join(dir, "abort.pid");
      const timeoutPidFile = path.join(dir, "timeout.pid");
      let abortChildPid: number | undefined;
      let timeoutChildPid: number | undefined;
      try {
        await mock.emit("session_start", {}, ctx);

        // Abort path.
        const controller = new AbortController();
        const abortRun = mock.tools.get("bash").execute(
          "tc-abort",
          { command: `sh -c 'sleep 30 & echo $! > "${abortPidFile}"; wait'` },
          controller.signal,
          undefined,
          ctx,
        );
        abortChildPid = await readPidFile(abortPidFile);
        expect(isPidAlive(abortChildPid)).toBe(true);
        controller.abort();
        await expect(abortRun).rejects.toThrow("Command aborted");
        await waitFor(() => !isPidAlive(abortChildPid!), "aborted child exit");
        expect(() => process.kill(abortChildPid!, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));

        // Timeout path.
        const timeoutRun = mock.tools.get("bash").execute(
          "tc-timeout",
          { command: `sh -c 'sleep 30 & echo $! > "${timeoutPidFile}"; wait'`, timeout: 0.2 },
          undefined,
          undefined,
          ctx,
        );
        timeoutChildPid = await readPidFile(timeoutPidFile);
        expect(isPidAlive(timeoutChildPid)).toBe(true);
        await expect(timeoutRun).rejects.toThrow("Command timed out after 0.2 seconds");
        await waitFor(() => !isPidAlive(timeoutChildPid!), "timed out child exit");
        expect(() => process.kill(timeoutChildPid!, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
      } finally {
        await mock.emit("session_shutdown", {}, ctx);
        forceKillGroup(abortChildPid);
        forceKillGroup(timeoutChildPid);
      }
    });
  });
});
