import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import dirScopeExtension, { resetDirScopeCache } from "../dir-scope.ts";
import { createMockPi, withTempAgentDir } from "./helpers.ts";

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
});
