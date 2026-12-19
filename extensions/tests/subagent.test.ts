import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import subagentExtension from "../subagent.ts";
import { createMockPi, withTempDir } from "./helpers.ts";

describe("subagent dormantCache", () => {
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
          out.push({ mutated: true });
          return out.filter((x) => !x.mutated);
        };

        // Initial list returns worker and mutating caller array does not corrupt cache.
        expect(listDormant().map((x) => x.ref)).toEqual(["123456"]);
        expect(listDormant().map((x) => x.ref)).toEqual(["123456"]);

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
});
