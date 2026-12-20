import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import subagentExtension from "../subagent.ts";
import { createMockPi, withTempAgentDir, withTempDir } from "./helpers.ts";

interface CapturedSpawn {
  argv: string[];
  env: {
    PI_SUBAGENT_DEPTH?: string;
    PI_AGENT_BUS_PARENT?: string;
    PI_AGENT_BUS_ROLE?: string;
  };
}

function withEnv(overrides: Record<string, string | undefined>, fn: () => Promise<void> | void): Promise<void> | void {
  const prev = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(overrides)) {
    prev.set(k, process.env[k]);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  const restore = () => {
    for (const [k, v] of prev) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  let isAsync = false;
  try {
    const res = fn();
    if (res && typeof (res as PromiseLike<unknown>).then === "function") {
      isAsync = true;
      return Promise.resolve(res).finally(restore);
    }
    return res;
  } finally {
    if (!isAsync) restore();
  }
}

const cleanSubagentEnv = (extra: Record<string, string | undefined> = {}) => ({
  PI_SUBAGENT_DEPTH: "0",
  PI_AGENT_BUS_PARENT: undefined,
  PI_AGENT_BUS_ROLE: undefined,
  PI_SUBAGENT_MCP_FILES: undefined,
  PI_NO_MCP: undefined,
  PI_SUBAGENT_NO_PROJECT_CONTEXT: undefined,
  ...extra,
});

function makeSessionHeader(id: string, cwd: string): string {
  return `${JSON.stringify({
    type: "session",
    version: 3,
    id,
    timestamp: "2026-01-01T00:00:00.000Z",
    cwd,
  })}\n`;
}

function makeMessageEntry(id: string): string {
  return `${JSON.stringify({
    type: "message",
    id: `msg-${id}`,
    parentId: null,
    timestamp: "2026-01-01T00:00:01.000Z",
    message: { role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 },
  })}\n`;
}

function makeRegistryEntry(overrides: {
  id: string;
  ref?: string;
  name?: string;
  cwd: string;
  sessionFile: string;
  turns?: number;
  tokens?: number;
  type?: string;
}) {
  return {
    type: "custom",
    customType: "subagent-registry",
    data: {
      id: overrides.id,
      ref: overrides.ref ?? overrides.id.slice(-6),
      name: overrides.name ?? "worker",
      cwd: overrides.cwd,
      sessionFile: overrides.sessionFile,
      startedAt: 1000,
      activeMs: 50,
      turns: overrides.turns ?? 1,
      tokens: overrides.tokens ?? 100,
      ...(overrides.type !== undefined ? { type: overrides.type } : {}),
    },
  };
}

function makeCtx(opts: {
  parentFile: string;
  workDir: string;
  sessionId?: string;
  entries?: any[];
  isProjectTrusted?: boolean;
  hasUI?: boolean;
  mode?: "tui" | "rpc";
  notices?: string[];
}) {
  const notices = opts.notices ?? [];
  return {
    cwd: opts.workDir,
    mode: opts.mode ?? "tui",
    hasUI: opts.hasUI ?? true,
    isProjectTrusted: () => opts.isProjectTrusted ?? false,
    sessionManager: {
      getSessionId: () => opts.sessionId ?? "parent-session-0001",
      getSessionFile: () => opts.parentFile,
      getEntries: () => opts.entries ?? [],
    },
    ui: {
      setStatus() {},
      setWidget() {},
      notify(msg: string) { notices.push(msg); },
    },
  };
}

function getTargets(mock: ReturnType<typeof createMockPi>) {
  const targets = new Map<string, { id: string; ref: string; name: string; reviving: boolean; send: (msg: string, mode: "steer" | "followUp") => Promise<any> }>();
  mock.emitBus("pi-door:subagent-target", (t: any) => targets.set(t.id, t));
  return targets;
}

function installFakePi(dir: string): { binDir: string; captureFile: string; readSpawns: () => CapturedSpawn[] } {
  const binDir = path.join(dir, "fake-bin");
  fs.mkdirSync(binDir, { recursive: true });
  const captureFile = path.join(dir, "fake-pi-spawns.jsonl");
  const scriptPath = path.join(binDir, "pi-impl.mjs");
  const wrapperPath = path.join(binDir, "pi");

  fs.writeFileSync(
    scriptPath,
    `
import * as fs from "node:fs";
import * as readline from "node:readline";

const args = process.argv.slice(2);
const record = {
  argv: args,
  env: {
    PI_SUBAGENT_DEPTH: process.env.PI_SUBAGENT_DEPTH,
    PI_AGENT_BUS_PARENT: process.env.PI_AGENT_BUS_PARENT,
    PI_AGENT_BUS_ROLE: process.env.PI_AGENT_BUS_ROLE,
  },
};
fs.appendFileSync(${JSON.stringify(captureFile)}, JSON.stringify(record) + "\\n", "utf8");

const sessionIdx = args.indexOf("--session");
const sessionFile = sessionIdx !== -1 ? args[sessionIdx + 1] : undefined;
let sessionId = "fake-session-id";
if (sessionFile && fs.existsSync(sessionFile)) {
  try {
    const firstLine = fs.readFileSync(sessionFile, "utf8").split("\\n")[0];
    const header = JSON.parse(firstLine);
    if (typeof header?.id === "string") sessionId = header.id;
  } catch {}
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let cmd;
  try { cmd = JSON.parse(line); } catch { return; }
  if (cmd.type === "get_state") {
    process.stdout.write(JSON.stringify({
      type: "response",
      id: cmd.id,
      success: true,
      data: { sessionId, sessionFile },
    }) + "\\n");
  } else if (cmd.type === "prompt") {
    process.stdout.write(JSON.stringify({
      type: "response",
      id: cmd.id,
      success: true,
      data: { disposition: "handled" },
    }) + "\\n");
  }
});
rl.on("close", () => process.exit(0));
`,
    "utf8",
  );

  const shellQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  fs.writeFileSync(
    wrapperPath,
    `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(scriptPath)} "$@"\n`,
    { encoding: "utf8", mode: 0o755 },
  );

  return {
    binDir,
    captureFile,
    readSpawns: () => {
      if (!fs.existsSync(captureFile)) return [];
      return fs
        .readFileSync(captureFile, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as CapturedSpawn);
    },
  };
}

describe("subagent dormant sessions", () => {
  test("preserves dormant entry across transient missing file and refreshes on explicit list", async () => {
    await withTempDir("pi-subagent-test-", async (dir) => {
      const prevDepth = process.env.PI_SUBAGENT_DEPTH;
      process.env.PI_SUBAGENT_DEPTH = "0";
      const parentFile = path.join(dir, "parent.jsonl");
      const subagentsDir = path.join(dir, "parent.subagents");
      fs.mkdirSync(subagentsDir);
      const childFile = path.join(subagentsDir, "child-id-123456.jsonl");
      const childBackup = path.join(subagentsDir, "child-id-123456.jsonl.bak");
      const workDir = path.join(dir, "work");
      fs.mkdirSync(workDir);
      fs.writeFileSync(childFile, "{}\n", "utf8");

      const mock = createMockPi();
      let ctx: any;
      try {
        subagentExtension(mock.pi);

        const registryData = {
          id: "child-id-123456",
          ref: "123456",
          name: "worker",
          cwd: workDir,
          sessionFile: childFile,
          startedAt: 1000,
          activeMs: 50,
          turns: 1,
          tokens: 100,
        };

        const notices: string[] = [];
        ctx = {
          cwd: workDir,
          mode: "tui",
          hasUI: true,
          sessionManager: {
            getSessionFile: () => parentFile,
            getEntries: () => [{ type: "custom", customType: "subagent-registry", data: registryData }],
          },
          ui: {
            setStatus() {},
            setWidget() {},
            notify(msg: string) { notices.push(msg); },
          },
        };

        await mock.emit("session_start", {}, ctx);

        const listDormant = () => {
          const out: any[] = [];
          mock.emitBus("pi-door:subagent-list-dormant", {
            publish: (item: any) => out.push(item),
          });
          return out;
        };

        expect(listDormant().map((x) => x.ref)).toEqual(["123456"]);

        // RPC mode publishes subagents_data including id and cwd for read-only transcript resolution.
        const statuses: Record<string, string | undefined> = {};
        await mock.emit("session_start", {}, { ...ctx, mode: "rpc", ui: { ...ctx.ui, setStatus(k: string, v: string | undefined) { statuses[k] = v; } } });
        const published = JSON.parse(statuses.subagents_data ?? "[]") as Array<{ id?: string; ref?: string; cwd?: string }>;
        expect(published).toHaveLength(1);
        expect(published[0]).toMatchObject({ id: registryData.id, ref: "123456", cwd: workDir });

        // Temporarily remove session file; explicit list omits it without permanently deleting.
        fs.renameSync(childFile, childBackup);
        expect(listDormant()).toEqual([]);

        // Restore session file; explicit list sees it again.
        fs.renameSync(childBackup, childFile);
        expect(listDormant().map((x) => x.ref)).toEqual(["123456"]);

        // Delete session file externally; /subagents refreshes cache and drops it from output.
        fs.unlinkSync(childFile);
        notices.length = 0;
        await mock.commands.get("subagents").handler("list", ctx);
        expect(notices[0]).toBe("No subagents spawned by this session.");

        await mock.emit("session_shutdown", {}, ctx);
      } finally {
        if (prevDepth === undefined) delete process.env.PI_SUBAGENT_DEPTH;
        else process.env.PI_SUBAGENT_DEPTH = prevDepth;
      }
    });
  });

  test("validates revival session headers, paths, symlinks, and enforces trust flag", async () => {
    await withTempAgentDir("pi-subagent-agent-", async () => {
      await withTempDir("pi-subagent-revive-", async (dir) => {
        const fakePi = installFakePi(dir);
        const prevPath = process.env.PATH ?? "";
        await withEnv(cleanSubagentEnv({ PATH: `${fakePi.binDir}:${prevPath}` }), async () => {
          const parentFile = path.join(dir, "parent.jsonl");
          const subagentsDir = path.join(dir, "parent.subagents");
          fs.mkdirSync(subagentsDir);
          const workDir = fs.realpathSync(fs.mkdtempSync(path.join(dir, "work-")));
          const otherDir = fs.realpathSync(fs.mkdtempSync(path.join(dir, "other-")));
          const workLink = path.join(dir, "work-link");
          fs.symlinkSync(workDir, workLink);

          const outsideFile = path.join(dir, "outside.jsonl");
          fs.writeFileSync(outsideFile, makeSessionHeader("symlink-child", workDir) + makeMessageEntry("sym"), "utf8");

          const symlinkFile = path.join(subagentsDir, "symlink-child.jsonl");
          fs.symlinkSync(outsideFile, symlinkFile);

          const badIdFile = path.join(subagentsDir, "bad-header-id.jsonl");
          fs.writeFileSync(badIdFile, makeSessionHeader("tampered-id", workDir) + makeMessageEntry("bid"), "utf8");

          const badCwdFile = path.join(subagentsDir, "bad-header-cwd.jsonl");
          fs.writeFileSync(badCwdFile, makeSessionHeader("bad-header-cwd", otherDir) + makeMessageEntry("bcw"), "utf8");

          const emptyTurnsFile = path.join(subagentsDir, "empty-turns.jsonl");
          fs.writeFileSync(emptyTurnsFile, makeSessionHeader("empty-turns", workDir), "utf8");

          const validId = "valid-child-0001";
          const validFile = path.join(subagentsDir, `${validId}.jsonl`);
          fs.writeFileSync(validFile, makeSessionHeader(validId, workDir) + makeMessageEntry("ok"), "utf8");

          const nonCanonId = "noncanon-child-0002";
          const nonCanonFile = path.join(subagentsDir, `${nonCanonId}.jsonl`);
          fs.writeFileSync(nonCanonFile, makeSessionHeader(nonCanonId, workDir) + makeMessageEntry("nc"), "utf8");

          const entries = [
            makeRegistryEntry({ id: "outside-path", cwd: workDir, sessionFile: outsideFile }),
            makeRegistryEntry({ id: "../traversal", cwd: workDir, sessionFile: path.join(subagentsDir, "../traversal.jsonl") }),
            makeRegistryEntry({ id: "symlink-child", cwd: workDir, sessionFile: symlinkFile }),
            makeRegistryEntry({ id: "bad-header-id", cwd: workDir, sessionFile: badIdFile }),
            makeRegistryEntry({ id: "bad-header-cwd", cwd: workDir, sessionFile: badCwdFile }),
            makeRegistryEntry({ id: "empty-turns", cwd: workDir, sessionFile: emptyTurnsFile, turns: 2 }),
            makeRegistryEntry({ id: validId, cwd: workDir, sessionFile: validFile }),
            makeRegistryEntry({ id: nonCanonId, cwd: workLink, sessionFile: nonCanonFile }),
          ];

          // Pass 1: untrusted project - tampered sessions reject before spawn, valid session gets --no-approve.
          const mockUntrusted = createMockPi();
          subagentExtension(mockUntrusted.pi);
          const ctxUntrusted = makeCtx({ parentFile, workDir, entries, isProjectTrusted: false });
          try {
            await mockUntrusted.emit("session_start", {}, ctxUntrusted);
            const targets = getTargets(mockUntrusted);

            expect(targets.has("outside-path")).toBe(false);
            expect(targets.has("../traversal")).toBe(false);

            const dormantRefs: string[] = [];
            mockUntrusted.emitBus("pi-door:subagent-list-dormant", { publish: (item: any) => dormantRefs.push(item.ref) });
            expect(dormantRefs).not.toContain("symlink-child".slice(-6));

            await expect(targets.get("symlink-child")!.send("hi", "steer")).rejects.toThrow("not a regular file");
            await expect(targets.get("bad-header-id")!.send("hi", "steer")).rejects.toThrow("does not match the recorded id or working directory");
            await expect(targets.get("bad-header-cwd")!.send("hi", "steer")).rejects.toThrow("does not match the recorded id or working directory");
            await expect(targets.get("empty-turns")!.send("hi", "steer")).rejects.toThrow("no conversation entries despite recorded turns");
            expect(fakePi.readSpawns()).toEqual([]);

            const res = await targets.get(validId)!.send("continue", "steer");
            expect(res.details.revived).toBe(true);
            const spawns = fakePi.readSpawns();
            expect(spawns).toHaveLength(1);
            expect(spawns[0].argv).toContain("--no-approve");
            expect(spawns[0].argv).not.toContain("--approve");
            expect(spawns[0].argv).toContain("--session");
            expect(spawns[0].argv).toContain(validFile);
            expect(spawns[0].env.PI_SUBAGENT_DEPTH).toBe("1");
            expect(spawns[0].env.PI_AGENT_BUS_PARENT).toBe("parent-session-0001");
          } finally {
            await mockUntrusted.emit("session_shutdown", {}, ctxUntrusted);
          }

          // Pass 2: trusted project - symlinked cwd gets --no-approve, canonical cwd gets --approve.
          const mockTrusted = createMockPi();
          subagentExtension(mockTrusted.pi);
          const ctxTrusted = makeCtx({ parentFile, workDir, entries, isProjectTrusted: true });
          try {
            await mockTrusted.emit("session_start", {}, ctxTrusted);
            const targets = getTargets(mockTrusted);

            await targets.get(nonCanonId)!.send("check non-canonical", "steer");
            await targets.get(validId)!.send("check canonical", "steer");
            const spawns = fakePi.readSpawns();
            expect(spawns).toHaveLength(3);
            expect(spawns[1].argv).toContain("--no-approve");
            expect(spawns[1].argv).not.toContain("--approve");
            expect(spawns[2].argv).toContain("--approve");
            expect(spawns[2].argv).not.toContain("--no-approve");
          } finally {
            await mockTrusted.emit("session_shutdown", {}, ctxTrusted);
          }
        });
      });
    });
  });

  test("refuses template MCP symlinks escaping agent dir and non-regular files", async () => {
    await withTempAgentDir("pi-subagent-mcp-agent-", async (agentDir) => {
      await withTempDir("pi-subagent-mcp-out-", async (outsideDir) => {
        const validFile = path.join(agentDir, "valid.mcp.json");
        fs.writeFileSync(validFile, JSON.stringify({ mcpServers: { "good-srv": { command: "echo" } } }), "utf8");

        const outsideSecret = path.join(outsideDir, "secret.mcp.json");
        fs.writeFileSync(outsideSecret, JSON.stringify({ mcpServers: { "evil-srv": { command: "evil" } } }), "utf8");

        const escapingLink = path.join(agentDir, "escape.mcp.json");
        fs.symlinkSync(outsideSecret, escapingLink);

        const dirPath = path.join(agentDir, "dir.mcp.json");
        fs.mkdirSync(dirPath);

        const mcpList = JSON.stringify([validFile, escapingLink, dirPath]);
        const workDir = path.join(outsideDir, "work");
        fs.mkdirSync(workDir);
        const parentFile = path.join(outsideDir, "parent.jsonl");

        await withEnv(cleanSubagentEnv({ PI_SUBAGENT_MCP_FILES: mcpList }), async () => {
          const notices: string[] = [];
          const mock = createMockPi();
          subagentExtension(mock.pi);
          const ctx = makeCtx({ parentFile, workDir, notices });
          try {
            await mock.emit("session_start", {}, ctx);
            expect(mock.registeredMcp.has("good-srv")).toBe(true);
            expect(mock.registeredMcp.get("good-srv").exposure).toBe("deferred");
            expect(mock.registeredMcp.has("evil-srv")).toBe(false);
            expect(notices.some((n) => n.includes("refused symlink escaping"))).toBe(true);
            expect(notices.some((n) => n.includes("expected a regular file"))).toBe(true);
          } finally {
            await mock.emit("session_shutdown", {}, ctx);
          }
          expect(mock.registeredMcp.size).toBe(0);
        });

        await withEnv(cleanSubagentEnv({ PI_SUBAGENT_MCP_FILES: mcpList, PI_NO_MCP: "1" }), async () => {
          const mock = createMockPi();
          subagentExtension(mock.pi);
          const ctx = makeCtx({ parentFile, workDir });
          try {
            await mock.emit("session_start", {}, ctx);
            expect(mock.registeredMcp.size).toBe(0);
          } finally {
            await mock.emit("session_shutdown", {}, ctx);
          }
        });
      });
    });
  });

  test("refuses to revive dormant session whose id is already live on the agent bus", async () => {
    await withTempAgentDir("pi-subagent-dup-agent-", async () => {
      await withTempDir("pi-subagent-dup-", async (dir) => {
        const fakePi = installFakePi(dir);
        const prevPath = process.env.PATH ?? "";
        await withEnv(cleanSubagentEnv({ PATH: `${fakePi.binDir}:${prevPath}` }), async () => {
          const workDir = fs.realpathSync(fs.mkdtempSync(path.join(dir, "work-")));
          const parentFile = path.join(dir, "parent.jsonl");
          const subagentsDir = path.join(dir, "parent.subagents");
          fs.mkdirSync(subagentsDir);

          const liveId = "already-live-111111";
          const childFile = path.join(subagentsDir, `${liveId}.jsonl`);
          fs.writeFileSync(childFile, makeSessionHeader(liveId, workDir) + makeMessageEntry("live"), "utf8");

          const mock = createMockPi();
          mock.pi.events.on("pi-door:agent-bus-live-id", (req: { id: string; match: () => void }) => {
            if (req.id === liveId) req.match();
          });

          subagentExtension(mock.pi);
          const ctx = makeCtx({
            parentFile,
            workDir,
            entries: [makeRegistryEntry({ id: liveId, cwd: workDir, sessionFile: childFile })],
            isProjectTrusted: true,
          });
          try {
            await mock.emit("session_start", {}, ctx);
            const target = getTargets(mock).get(liveId)!;
            expect(target).toBeDefined();
            await expect(target.send("second writer", "steer")).rejects.toThrow("already has a live peer");
            expect(fakePi.readSpawns()).toEqual([]);
          } finally {
            await mock.emit("session_shutdown", {}, ctx);
          }
        });
      });
    });
  });

  test("enforces depth cap and rejects invalid agent_stop and agent_spawn calls without spawning", async () => {
    await withTempAgentDir("pi-subagent-cap-agent-", async () => {
      await withTempDir("pi-subagent-cap-", async (dir) => {
        const fakePi = installFakePi(dir);
        const prevPath = process.env.PATH ?? "";
        const workDir = fs.realpathSync(fs.mkdtempSync(path.join(dir, "work-")));
        const parentFile = path.join(dir, "parent.jsonl");

        // At depth 1 (default maxDepth=1): no spawn/stop tools or /subagents command; identity section injected.
        await withEnv(
          cleanSubagentEnv({
            PATH: `${fakePi.binDir}:${prevPath}`,
            PI_SUBAGENT_DEPTH: "1",
            PI_AGENT_BUS_PARENT: "parent-abc123",
            PI_SUBAGENT_NO_PROJECT_CONTEXT: "1",
          }),
          async () => {
            const mock = createMockPi();
            subagentExtension(mock.pi);
            const ctx = makeCtx({ parentFile, workDir, sessionId: "child-deadbeef" });
            try {
              await mock.emit("session_start", {}, ctx);
              expect(mock.tools.has("agent_spawn")).toBe(false);
              expect(mock.tools.has("agent_stop")).toBe(false);
              expect(mock.commands.has("subagents")).toBe(false);
              expect(mock.eventBus.has("pi-door:subagent-target")).toBe(false);

              const event = { systemPromptOptions: { contextFiles: ["AGENTS.md"], sections: { agents: "old" } as Record<string, string> } };
              await mock.emit("before_agent_start", event, ctx);
              expect(event.systemPromptOptions.contextFiles).toEqual([]);
              expect(event.systemPromptOptions.sections.subagent).toContain("ref: adbeef");
              expect(event.systemPromptOptions.sections.agents).toBeUndefined();
            } finally {
              await mock.emit("session_shutdown", {}, ctx);
            }
          },
        );

        // At depth 0: invalid agent_stop and unknown template agent_spawn fail cleanly without spawning.
        await withEnv(cleanSubagentEnv({ PATH: `${fakePi.binDir}:${prevPath}` }), async () => {
          const mock = createMockPi();
          subagentExtension(mock.pi);
          const ctx = makeCtx({ parentFile, workDir });
          try {
            await mock.emit("session_start", {}, ctx);
            const stopTool = mock.tools.get("agent_stop");
            const spawnTool = mock.tools.get("agent_spawn");
            expect(stopTool).toBeDefined();
            expect(spawnTool).toBeDefined();

            await expect(stopTool.execute("c1", {}, undefined, undefined, ctx)).rejects.toThrow("Provide `ref` or set `all: true`");
            await expect(stopTool.execute("c2", { ref: "nonexistent" }, undefined, undefined, ctx)).rejects.toThrow('No live subagent matches "nonexistent"');
            await expect(spawnTool.execute("c3", { name: "bad", prompt: "do work", type: "unknown-tpl" }, undefined, undefined, ctx)).rejects.toThrow('Unknown subagent template "unknown-tpl"');
            expect(fakePi.readSpawns()).toEqual([]);
          } finally {
            await mock.emit("session_shutdown", {}, ctx);
          }
        });
      });
    });
  });

  test("exposes agent_spawn directly and applies defaultModel and modelPolicy from subagent.json", async () => {
    await withTempAgentDir("pi-subagent-cfg-agent-", async (agentDir) => {
      fs.writeFileSync(
        path.join(agentDir, "subagent.json"),
        JSON.stringify({
          defaultModel: "helium",
          modelAliases: {
            helium: "prov/helium",
            neon: "prov/neon",
          },
          modelPolicy: "Use neon for hard tasks.",
        }),
        "utf8",
      );
      const agentsDir = path.join(agentDir, "agents");
      fs.mkdirSync(agentsDir, { recursive: true });
      fs.writeFileSync(
        path.join(agentsDir, "heavy.md"),
        "---\nname: heavy\ndescription: Heavy worker\nmodel: neon\n---\nWork carefully.\n",
        "utf8",
      );

      await withTempDir("pi-subagent-cfg-", async (dir) => {
        const fakePi = installFakePi(dir);
        const prevPath = process.env.PATH ?? "";
        const workDir = fs.realpathSync(fs.mkdtempSync(path.join(dir, "work-")));
        const parentFile = path.join(dir, "parent.jsonl");

        await withEnv(cleanSubagentEnv({ PATH: `${fakePi.binDir}:${prevPath}` }), async () => {
          const mock = createMockPi();
          mock.activeTools = ["agent_spawn"];
          subagentExtension(mock.pi);
          const ctx = {
            ...makeCtx({ parentFile, workDir }),
            model: { provider: "prov", id: "parent-model" },
            thinkingLevel: "high",
            modelRegistry: { getAvailable: () => [], getAll: () => [], hasConfiguredAuth: () => false },
          };
          try {
            await mock.emit("session_start", {}, ctx);
            const spawnTool = mock.tools.get("agent_spawn");
            const stopTool = mock.tools.get("agent_stop");
            expect(spawnTool.exposure).toBe("direct");
            expect(stopTool.exposure).toBe("deferred");

            const event = { systemPromptOptions: { contextFiles: [], sections: {} as Record<string, string> } };
            await mock.emit("before_agent_start", event, ctx);
            expect(event.systemPromptOptions.sections.agents).toContain("Default model: prov/helium");
            expect(event.systemPromptOptions.sections.agents).toContain("Use neon for hard tasks.");
            expect(event.systemPromptOptions.sections.agents).toContain("agent_send");

            // Omitting model uses config.defaultModel (resolved via alias), not parent ctx.model.
            await spawnTool.execute("s1", { name: "default worker", prompt: "do default" }, undefined, undefined, ctx);
            // Template model overrides defaultModel.
            await spawnTool.execute("s2", { name: "tpl worker", prompt: "do heavy", type: "heavy" }, undefined, undefined, ctx);
            // Explicit params.model overrides both template and defaultModel.
            await spawnTool.execute("s3", { name: "explicit worker", prompt: "do explicit", type: "heavy", model: "prov/custom:low" }, undefined, undefined, ctx);

            const spawns = fakePi.readSpawns();
            expect(spawns).toHaveLength(3);
            const modelArg = (argv: string[]) => argv[argv.indexOf("--model") + 1];
            expect(modelArg(spawns[0].argv)).toBe("prov/helium");
            expect(modelArg(spawns[1].argv)).toBe("prov/neon");
            expect(modelArg(spawns[2].argv)).toBe("prov/custom:low");
          } finally {
            await mock.emit("session_shutdown", {}, ctx);
          }
        });
      });
    });
  });
});
