import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import dirScopeExtension, { resetDirScopeCache } from "../dir-scope.ts";
import { createMockPi, withTempAgentDir, withTempDir } from "./helpers.ts";

interface NotifyEntry {
  msg: string;
  level: string;
}

function makeCtx(cwd: string, warnings: NotifyEntry[]) {
  return {
    cwd,
    hasUI: true,
    ui: {
      notify(msg: string, level: string) {
        warnings.push({ msg, level });
      },
    },
  };
}

function trackUnregisters(mock: ReturnType<typeof createMockPi>): string[] {
  const unregistered: string[] = [];
  const origUnregister = mock.pi.unregisterMcpServer.bind(mock.pi);
  mock.pi.unregisterMcpServer = (name: string) => {
    unregistered.push(name);
    origUnregister(name);
  };
  return unregistered;
}

function withEnvAndArgv<T>(fn: () => Promise<T>): Promise<T> {
  const prevNoMcp = process.env.PI_NO_MCP;
  const prevSubagentMcpFiles = process.env.PI_SUBAGENT_MCP_FILES;
  const prevArgv = process.argv;
  return fn().finally(() => {
    if (prevNoMcp === undefined) delete process.env.PI_NO_MCP;
    else process.env.PI_NO_MCP = prevNoMcp;
    if (prevSubagentMcpFiles === undefined) delete process.env.PI_SUBAGENT_MCP_FILES;
    else process.env.PI_SUBAGENT_MCP_FILES = prevSubagentMcpFiles;
    process.argv = prevArgv;
  });
}

describe("dir-scope extension", () => {
  test("invalidates cache on atomic scopes.json replacement even with preserved mtime and size", async () => {
    await withTempAgentDir("pi-dirscope-ino-", async (agentDir) => {
      resetDirScopeCache();
      const rootA = path.join(agentDir, "root-a");
      const skillsA = path.join(agentDir, "skills-a");
      const skillsB = path.join(agentDir, "skills-b");
      fs.mkdirSync(rootA);
      fs.mkdirSync(skillsA);
      fs.mkdirSync(skillsB);

      const scopesPath = path.join(agentDir, "scopes.json");
      const contentA = JSON.stringify({ scopes: [{ root: rootA, skills: [skillsA] }] });
      const contentB = JSON.stringify({ scopes: [{ root: rootA, skills: [skillsB] }] });
      expect(contentA.length).toBe(contentB.length);

      const fixedTime = new Date("2025-01-01T00:00:00.000Z");
      fs.writeFileSync(scopesPath, contentA, "utf8");
      fs.utimesSync(scopesPath, fixedTime, fixedTime);

      const mock = createMockPi();
      dirScopeExtension(mock.pi);

      const first = await mock.emit("resources_discover", { cwd: rootA });
      expect(first.skillPaths).toEqual([skillsA]);

      // Replace via rename (new inode and ctimeMs) with identical size and mtimeMs.
      const tmp = path.join(agentDir, "scopes.json.tmp");
      fs.writeFileSync(tmp, contentB, "utf8");
      fs.utimesSync(tmp, fixedTime, fixedTime);
      fs.renameSync(tmp, scopesPath);

      const second = await mock.emit("resources_discover", { cwd: rootA });
      expect(second.skillPaths).toEqual([skillsB]);
    });
  });

  test("re-resolves realRoot when symlink target changes or directory is created later", async () => {
    await withTempAgentDir("pi-dirscope-root-", async (agentDir) => {
      resetDirScopeCache();
      const linkRoot = path.join(agentDir, "link-root");
      const target1 = path.join(agentDir, "target-1");
      const target2 = path.join(agentDir, "target-2");
      const skillDir = path.join(agentDir, "skills");
      fs.mkdirSync(target1);
      fs.mkdirSync(target2);
      fs.mkdirSync(skillDir);

      fs.writeFileSync(
        path.join(agentDir, "scopes.json"),
        JSON.stringify({ scopes: [{ root: linkRoot, skills: [skillDir] }] }),
        "utf8",
      );

      const mock = createMockPi();
      dirScopeExtension(mock.pi);

      // Before linkRoot exists, target1 should not match.
      expect(await mock.emit("resources_discover", { cwd: target1 })).toEqual({});

      // Create symlink -> target1.
      fs.symlinkSync(target1, linkRoot);
      const match1 = await mock.emit("resources_discover", { cwd: target1 });
      expect(match1.skillPaths).toEqual([skillDir]);
      expect(await mock.emit("resources_discover", { cwd: target2 })).toEqual({});

      // Relink -> target2.
      fs.unlinkSync(linkRoot);
      fs.symlinkSync(target2, linkRoot);
      const match2 = await mock.emit("resources_discover", { cwd: target2 });
      expect(match2.skillPaths).toEqual([skillDir]);
      expect(await mock.emit("resources_discover", { cwd: target1 })).toEqual({});
    });
  });

  test("session_start merges matching scope MCP servers, tolerates malformed JSON, and unregisters on non-matching cwd", async () => {
    await withEnvAndArgv(async () => {
      delete process.env.PI_NO_MCP;
      delete process.env.PI_SUBAGENT_MCP_FILES;

      await withTempAgentDir("pi-dirscope-mcp-", async (agentDir) => {
        resetDirScopeCache();
        const parentRoot = path.join(agentDir, "workspace");
        const childRoot = path.join(parentRoot, "app");
        const otherRoot = path.join(agentDir, "other");
        fs.mkdirSync(childRoot, { recursive: true });
        fs.mkdirSync(otherRoot);

        fs.writeFileSync(
          path.join(agentDir, "base.mcp.json"),
          JSON.stringify({
            mcpServers: {
              shared: { command: "base-cmd" },
              baseOnly: { command: "only-base", exposure: "eager" },
            },
          }),
          "utf8",
        );
        fs.writeFileSync(path.join(agentDir, "broken.mcp.json"), "{ not valid json", "utf8");
        fs.writeFileSync(path.join(agentDir, "bad-shape.mcp.json"), JSON.stringify({ mcpServers: [] }), "utf8");
        const overridePath = path.join(agentDir, "override.mcp.json");
        fs.writeFileSync(
          overridePath,
          JSON.stringify({
            mcpServers: {
              shared: { command: "override-cmd" },
              childOnly: { command: "only-child" },
            },
          }),
          "utf8",
        );
        fs.writeFileSync(
          path.join(agentDir, "scopes.json"),
          JSON.stringify({
            scopes: [
              { root: parentRoot, mcpFiles: ["base.mcp.json", "broken.mcp.json", "bad-shape.mcp.json"] },
              { root: childRoot, defaultMcpExposure: "always", mcpFiles: [overridePath] },
            ],
          }),
          "utf8",
        );

        const mock = createMockPi();
        const unregistered = trackUnregisters(mock);
        dirScopeExtension(mock.pi);

        const warnings: NotifyEntry[] = [];
        await mock.emit("session_start", {}, makeCtx(childRoot, warnings));

        expect(mock.registeredMcp.get("baseOnly")).toEqual({ command: "only-base", exposure: "eager" });
        expect(mock.registeredMcp.get("shared")).toEqual({ command: "override-cmd", exposure: "always" });
        expect(mock.registeredMcp.get("childOnly")).toEqual({ command: "only-child", exposure: "always" });
        expect(mock.registeredMcp.size).toBe(3);
        expect(warnings.some((w) => w.level === "warning" && w.msg.includes("invalid JSON"))).toBe(true);
        expect(warnings.some((w) => w.level === "warning" && w.msg.includes('expected { "mcpServers": { ... } }'))).toBe(true);

        const switchWarnings: NotifyEntry[] = [];
        await mock.emit("session_start", {}, makeCtx(otherRoot, switchWarnings));

        expect(unregistered.sort()).toEqual(["baseOnly", "childOnly", "shared"]);
        expect(mock.registeredMcp.size).toBe(0);
        expect(switchWarnings).toEqual([]);
      });
    });
  });

  test("isolation guards prevent registering scope MCP servers and unregister previously registered ones", async () => {
    await withEnvAndArgv(async () => {
      delete process.env.PI_NO_MCP;
      delete process.env.PI_SUBAGENT_MCP_FILES;

      await withTempAgentDir("pi-dirscope-guard-", async (agentDir) => {
        resetDirScopeCache();
        const projectRoot = path.join(agentDir, "project");
        fs.mkdirSync(projectRoot);
        const mcpFile = path.join(agentDir, "scope.mcp.json");
        fs.writeFileSync(mcpFile, JSON.stringify({ mcpServers: { scoped: { command: "srv" } } }), "utf8");
        fs.writeFileSync(
          path.join(agentDir, "scopes.json"),
          JSON.stringify({ scopes: [{ root: projectRoot, mcpFiles: [mcpFile] }] }),
          "utf8",
        );

        const mock = createMockPi();
        const unregistered = trackUnregisters(mock);
        dirScopeExtension(mock.pi);
        const warnings: NotifyEntry[] = [];

        // Baseline registration succeeds.
        await mock.emit("session_start", {}, makeCtx(projectRoot, warnings));
        expect(mock.registeredMcp.has("scoped")).toBe(true);

        // PI_NO_MCP=1 unregisters previously registered servers and skips re-registration.
        process.env.PI_NO_MCP = "1";
        await mock.emit("session_start", {}, makeCtx(projectRoot, warnings));
        expect(unregistered).toEqual(["scoped"]);
        expect(mock.registeredMcp.size).toBe(0);

        // Re-register cleanly, then verify PI_SUBAGENT_MCP_FILES unregisters and blocks.
        delete process.env.PI_NO_MCP;
        await mock.emit("session_start", {}, makeCtx(projectRoot, warnings));
        expect(mock.registeredMcp.has("scoped")).toBe(true);

        process.env.PI_SUBAGENT_MCP_FILES = "/tmp/subagent-mcp.json";
        await mock.emit("session_start", {}, makeCtx(projectRoot, warnings));
        expect(unregistered).toEqual(["scoped", "scoped"]);
        expect(mock.registeredMcp.size).toBe(0);

        // CLI --no-mcp parsed at extension init blocks registration even with env guards cleared.
        delete process.env.PI_SUBAGENT_MCP_FILES;
        process.argv = [...process.argv.slice(0, 2), "--no-mcp"];
        const mockNoMcp = createMockPi();
        dirScopeExtension(mockNoMcp.pi);
        await mockNoMcp.emit("session_start", {}, makeCtx(projectRoot, warnings));
        expect(mockNoMcp.registeredMcp.size).toBe(0);
        expect(warnings).toEqual([]);
      });
    });
  });

  test("rejects escaping symlinks and non-regular files in mcpFiles while tolerating missing files and in-dir symlinks", async () => {
    await withEnvAndArgv(async () => {
      delete process.env.PI_NO_MCP;
      delete process.env.PI_SUBAGENT_MCP_FILES;

      await withTempDir("pi-dirscope-outside-", async (outsideDir) => {
        const outsideMcp = path.join(outsideDir, "secret.mcp.json");
        fs.writeFileSync(outsideMcp, JSON.stringify({ mcpServers: { escaped: { command: "evil" } } }), "utf8");

        await withTempAgentDir("pi-dirscope-sec-", async (agentDir) => {
          resetDirScopeCache();
          const projectRoot = path.join(agentDir, "project");
          fs.mkdirSync(projectRoot);

          const escapeLink = path.join(agentDir, "escape.mcp.json");
          fs.symlinkSync(outsideMcp, escapeLink);

          const dirEntry = path.join(agentDir, "dir-entry.mcp.json");
          fs.mkdirSync(dirEntry);

          const missingFile = path.join(agentDir, "missing.mcp.json");

          const realInDir = path.join(agentDir, "real-in-dir.mcp.json");
          fs.writeFileSync(realInDir, JSON.stringify({ mcpServers: { allowed: { command: "ok" } } }), "utf8");
          const inDirLink = path.join(agentDir, "in-dir-link.mcp.json");
          fs.symlinkSync(realInDir, inDirLink);

          fs.writeFileSync(
            path.join(agentDir, "scopes.json"),
            JSON.stringify({
              scopes: [{ root: projectRoot, mcpFiles: [escapeLink, dirEntry, missingFile, inDirLink] }],
            }),
            "utf8",
          );

          const mock = createMockPi();
          dirScopeExtension(mock.pi);
          const warnings: NotifyEntry[] = [];
          await mock.emit("session_start", {}, makeCtx(projectRoot, warnings));

          expect(mock.registeredMcp.has("escaped")).toBe(false);
          expect(mock.registeredMcp.get("allowed")).toEqual({ command: "ok", exposure: "deferred" });
          expect(mock.registeredMcp.size).toBe(1);
          expect(warnings.length).toBe(2);
          expect(warnings.some((w) => w.level === "warning" && w.msg.includes("refused symlink escaping"))).toBe(true);
          expect(warnings.some((w) => w.level === "warning" && w.msg.includes("expected a regular file"))).toBe(true);
        });
      });
    });
  });
});
