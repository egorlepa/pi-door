import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import agentBusExtension from "../agent-bus.ts";
import { createMockPi, withTempDir } from "./helpers.ts";

const DEAD_PID = 2_147_483_647;
const MAX_PACKET_BYTES = 512 * 1024;

interface PeerHandle {
  mock: ReturnType<typeof createMockPi>;
  ctx: any;
  id: string;
  ref: string;
  setIdle: (idle: boolean) => void;
  shutdown: () => Promise<void>;
}

async function withEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T> | T): Promise<T> {
  const prev = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(vars)) {
    prev.set(k, process.env[k]);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of prev.entries()) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

async function startPeer(
  busDir: string,
  opts: { id: string; cwd: string; mode?: string; parentId?: string; role?: string; title?: string; idle?: boolean },
): Promise<PeerHandle> {
  let idle = opts.idle ?? true;
  const mock = createMockPi();
  mock.sessionName = opts.title;
  const ctx = {
    cwd: opts.cwd,
    mode: opts.mode ?? "rpc",
    hasUI: false,
    isIdle: () => idle,
    sessionManager: { getSessionId: () => opts.id },
    ui: { notify() {} },
  };
  await withEnv(
    {
      PI_AGENT_BUS_DIR: busDir,
      PI_AGENT_BUS_PARENT: opts.parentId,
      PI_AGENT_BUS_ROLE: opts.role,
      PI_AGENT_BUS_FORCE: undefined,
    },
    async () => {
      agentBusExtension(mock.pi);
      await mock.emit("session_start", {}, ctx);
    },
  );
  return {
    mock,
    ctx,
    id: opts.id,
    ref: opts.id.replace(/[^a-zA-Z0-9]/g, "").slice(-6).toLowerCase(),
    setIdle: (next: boolean) => { idle = next; },
    shutdown: () => mock.emit("session_shutdown", {}, ctx),
  };
}

function readRecords(busDir: string): Array<{ file: string; data: any }> {
  return fs.readdirSync(busDir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => ({
      file: path.join(busDir, f),
      data: JSON.parse(fs.readFileSync(path.join(busDir, f), "utf8")),
    }));
}

function rawSocketRequest(endpoint: string, payload: string): Promise<{ raw: string; closed: boolean }> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(endpoint);
    let raw = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => { raw += chunk; });
    socket.on("error", (err) => {
      if (raw.length > 0) resolve({ raw, closed: true });
      else reject(err);
    });
    socket.on("close", () => resolve({ raw, closed: true }));
    socket.on("connect", () => { socket.write(payload); });
  });
}

describe("agent-bus", () => {
  test("enforces private bus directory and socket modes, refuses symlink/world-readable discovery, and cleans up on shutdown", async () => {
    await withTempDir("pi-bus-", async (root) => {
      const realDir = path.join(root, "real");
      const linkDir = path.join(root, "link");
      const workDir = path.join(root, "work");
      fs.mkdirSync(realDir, { mode: 0o700 });
      fs.mkdirSync(workDir);
      fs.symlinkSync(realDir, linkDir);

      // Seed a live record inside realDir.
      fs.writeFileSync(
        path.join(realDir, "seed.json"),
        JSON.stringify({
          id: "seed-111111",
          ref: "111111",
          cwd: workDir,
          pid: process.pid,
          mode: "rpc",
          status: "idle",
          endpoint: path.join(realDir, "seed-sock"),
          startedAt: Date.now(),
        }),
        { mode: 0o600 },
      );

      // Symlinked bus dir: registration rejects and discovery returns nothing.
      await withEnv({ PI_AGENT_BUS_DIR: linkDir, PI_AGENT_BUS_PARENT: undefined }, async () => {
        const mock = createMockPi();
        const ctx = {
          cwd: workDir,
          mode: "rpc",
          hasUI: false,
          isIdle: () => true,
          sessionManager: { getSessionId: () => "caller-000000" },
          ui: { notify() {} },
        };
        agentBusExtension(mock.pi);
        try {
          await expect(mock.emit("session_start", {}, ctx)).rejects.toThrow(/not a regular directory/i);
          const listed = await mock.tools.get("agent_list").execute("c1", {}, undefined, undefined, ctx);
          expect(listed.details.count).toBe(0);
        } finally {
          await mock.emit("session_shutdown", {}, ctx);
        }
      });

      // World-readable bus dir: discovery refuses to read records inside it.
      fs.chmodSync(realDir, 0o755);
      await withEnv({ PI_AGENT_BUS_DIR: realDir, PI_AGENT_BUS_PARENT: undefined }, async () => {
        const probe = createMockPi();
        const probeCtx = {
          cwd: workDir,
          mode: "print",
          hasUI: false,
          isIdle: () => true,
          sessionManager: { getSessionId: () => "probe-000000" },
          ui: { notify() {} },
        };
        agentBusExtension(probe.pi);
        try {
          const listed = await probe.tools.get("agent_list").execute("c2", {}, undefined, undefined, probeCtx);
          expect(listed.details.count).toBe(0);
        } finally {
          await probe.emit("session_shutdown", {}, probeCtx);
        }
      });

      // Starting a peer tightens the bus dir to 0700, creates a 0600 socket, and removes both on shutdown.
      const peer = await startPeer(realDir, { id: "secure-222222", cwd: workDir });
      try {
        expect(fs.lstatSync(realDir).mode & 0o777).toBe(0o700);
        const rec = readRecords(realDir).find((r) => r.data.id === peer.id);
        expect(rec).toBeDefined();
        expect(fs.lstatSync(rec!.data.endpoint).mode & 0o777).toBe(0o600);
        await peer.shutdown();
        expect(fs.existsSync(rec!.file)).toBe(false);
        expect(fs.existsSync(rec!.data.endpoint)).toBe(false);
      } finally {
        await peer.shutdown();
      }
    });
  });

  test("dead-PID GC removes stale files inside bus dir without unlinking endpoints outside bus dir", async () => {
    await withTempDir("pi-bus-", async (root) => {
      const busDir = path.join(root, "bus");
      const outsideDir = path.join(root, "outside");
      fs.mkdirSync(busDir, { mode: 0o700 });
      fs.mkdirSync(outsideDir, { mode: 0o700 });

      const directCanary = path.join(outsideDir, "direct-canary");
      const traversalCanary = path.join(outsideDir, "traversal-canary");
      const insideStale = path.join(busDir, "stale-endpoint");
      fs.writeFileSync(directCanary, "keep-direct");
      fs.writeFileSync(traversalCanary, "keep-traversal");
      fs.writeFileSync(insideStale, "remove-me");

      const deadDirect = path.join(busDir, "dead-direct.json");
      const deadTraversal = path.join(busDir, "dead-traversal.json");
      const deadInside = path.join(busDir, "dead-inside.json");
      const writeDead = (file: string, id: string, endpoint: string) => {
        fs.writeFileSync(file, JSON.stringify({
          id,
          ref: id.slice(-6),
          cwd: root,
          pid: DEAD_PID,
          mode: "rpc",
          status: "idle",
          endpoint,
          startedAt: 1,
        }), { mode: 0o600 });
      };
      writeDead(deadDirect, "dead-dir-111111", directCanary);
      writeDead(deadTraversal, "dead-trv-222222", path.join(busDir, "..", "outside", "traversal-canary"));
      writeDead(deadInside, "dead-ins-333333", insideStale);

      await withEnv({ PI_AGENT_BUS_DIR: busDir, PI_AGENT_BUS_PARENT: undefined }, async () => {
        const mock = createMockPi();
        const ctx = {
          cwd: root,
          mode: "print",
          hasUI: false,
          isIdle: () => true,
          sessionManager: { getSessionId: () => "gc-caller-000000" },
          ui: { notify() {} },
        };
        agentBusExtension(mock.pi);
        try {
          const res = await mock.tools.get("agent_list").execute("gc1", {}, undefined, undefined, ctx);
          expect(res.details.count).toBe(0);
        } finally {
          await mock.emit("session_shutdown", {}, ctx);
        }
      });

      expect(fs.existsSync(deadDirect)).toBe(false);
      expect(fs.existsSync(deadTraversal)).toBe(false);
      expect(fs.existsSync(deadInside)).toBe(false);
      expect(fs.existsSync(insideStale)).toBe(false);
      expect(fs.readFileSync(directCanary, "utf8")).toBe("keep-direct");
      expect(fs.readFileSync(traversalCanary, "utf8")).toBe("keep-traversal");
    });
  });

  test("handles peer visibility, Unix-socket steer/followUp delivery, self-send rejection, and ambiguous-name rejection", async () => {
    await withTempDir("pi-bus-", async (root) => {
      const busDir = path.join(root, "bus");
      const peerA = await startPeer(busDir, { id: "parent-aaa111", cwd: root, title: "Parent" });
      const peerB = await startPeer(busDir, { id: "other-bbb222", cwd: root, title: "Other" });
      const peerC = await startPeer(busDir, { id: "child-ccc333", cwd: root, parentId: peerA.id, role: "worker" });
      const peerD = await startPeer(busDir, { id: "bchild-ddd444", cwd: root, parentId: peerB.id, role: "worker" });

      try {
        await withEnv({ PI_AGENT_BUS_DIR: busDir, PI_AGENT_BUS_PARENT: undefined }, async () => {
          const listed = await peerA.mock.tools.get("agent_list").execute("l1", {}, undefined, undefined, peerA.ctx);
          const refs = listed.details.peers.map((p: any) => p.ref);
          expect(refs).toContain(peerB.ref);
          expect(refs).toContain(peerC.ref);
          expect(refs).not.toContain(peerA.ref);
          expect(refs).not.toContain(peerD.ref);

          const send = peerA.mock.tools.get("agent_send");
        expect(send.exposure).toBe("direct");
        expect(peerA.mock.tools.get("agent_list").exposure).toBe("deferred");

          // Idle peer receives steer as triggered.
          const steerRes = await send.execute("s1", { to: peerB.ref, message: "hello steer", mode: "steer" }, undefined, undefined, peerA.ctx);
          expect(steerRes.details).toEqual({ to: peerB.ref, delivered: "triggered", mode: "steer" });
          expect(peerB.mock.sentMessages).toHaveLength(1);
          expect(peerB.mock.sentMessages[0].msg.customType).toBe("agent-message");
          expect(peerB.mock.sentMessages[0].msg.content).toContain("hello steer");
          expect(peerB.mock.sentMessages[0].opts).toEqual({ triggerTurn: true, deliverAs: "steer" });

          // Busy peer receives followUp as queued.
          peerB.setIdle(false);
          const followRes = await send.execute("s2", { to: peerB.ref, message: "hello follow", mode: "followUp" }, undefined, undefined, peerA.ctx);
          expect(followRes.details).toEqual({ to: peerB.ref, delivered: "queued", mode: "followUp" });
          expect(peerB.mock.sentMessages).toHaveLength(2);
          expect(peerB.mock.sentMessages[1].msg.content).toContain("hello follow");
          expect(peerB.mock.sentMessages[1].opts).toEqual({ triggerTurn: true, deliverAs: "followUp" });

          // Self-send is rejected.
          await expect(send.execute("s3", { to: peerA.ref, message: "loop" }, undefined, undefined, peerA.ctx))
            .rejects.toThrow(/Cannot send a message to yourself/);

          // Ambiguous owned subagent name is rejected with qualified id hints.
          peerA.mock.pi.events.on("pi-door:subagent-target", (register: (t: any) => void) => {
            register({ id: "sub-one-111aaa", ref: "111aaa", name: "worker", reviving: false, send: async () => { throw new Error("unreachable"); } });
            register({ id: "sub-two-222bbb", ref: "222bbb", name: "worker", reviving: false, send: async () => { throw new Error("unreachable"); } });
          });
          await expect(send.execute("s4", { to: "worker", message: "ambiguous" }, undefined, undefined, peerA.ctx))
            .rejects.toThrow(/Ambiguous target "worker".*id:sub-one-111aaa.*id:sub-two-222bbb/);
        });
      } finally {
        await Promise.all([peerA.shutdown(), peerB.shutdown(), peerC.shutdown(), peerD.shutdown()]);
      }
    });
  });

  test("rejects payloads exceeding MAX_PACKET_BYTES without crashing or delivering corrupted messages", async () => {
    await withTempDir("pi-bus-", async (root) => {
      const busDir = path.join(root, "bus");
      const peer = await startPeer(busDir, { id: "victim-999999", cwd: root });
      try {
        const rec = readRecords(busDir).find((r) => r.data.id === peer.id);
        expect(rec).toBeDefined();
        const endpoint: string = rec!.data.endpoint;

        const oversized = JSON.stringify({
          type: "message",
          from: { id: "sender-123456", ref: "123456", cwd: root },
          text: "x".repeat(MAX_PACKET_BYTES + 1024),
          mode: "steer",
        }) + "\n";

        const bad = await rawSocketRequest(endpoint, oversized);
        expect(bad.closed).toBe(true);
        const parsed = JSON.parse(bad.raw.trim());
        expect(parsed.ok).toBe(false);
        expect(parsed.error).toMatch(/maximum allowed size/i);
        expect(peer.mock.sentMessages).toHaveLength(0);

        // Peer stays healthy and accepts valid messages afterward.
        const valid = JSON.stringify({
          type: "message",
          from: { id: "sender-123456", ref: "123456", cwd: root },
          text: "still alive",
          mode: "steer",
        }) + "\n";
        const ok = await rawSocketRequest(endpoint, valid);
        expect(JSON.parse(ok.raw.trim())).toMatchObject({ ok: true, delivered: "triggered" });
        expect(peer.mock.sentMessages).toHaveLength(1);
        expect(peer.mock.sentMessages[0].msg.content).toContain("still alive");
      } finally {
        await peer.shutdown();
      }
    });
  });
});
