import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import environmentExtension, { tryFastGitInfo } from "../environment.ts";
import { createMockPi, withTempDir } from "./helpers.ts";

describe("environment extension", () => {
  test("keeps Git and Date cached across selectedTools changes and resets on session_start", async () => {
    await withTempDir("pi-env-test-", async (dir) => {
      const gitDir = path.join(dir, ".git");
      fs.mkdirSync(gitDir);
      fs.writeFileSync(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n", "utf8");

      const mock = createMockPi();
      environmentExtension(mock.pi);
      const ctx = { cwd: dir, mode: "rpc" };

      const event1 = { systemPromptOptions: { selectedTools: ["read", "bash"], sections: {} as Record<string, string> } };
      await mock.emit("before_agent_start", event1, ctx);
      const initial = event1.systemPromptOptions.sections.environment;
      expect(initial).toContain("- Git: yes (branch: main)");

      // Change branch on disk and mutate selectedTools with non-shell tools.
      fs.writeFileSync(path.join(gitDir, "HEAD"), "ref: refs/heads/feature-x\n", "utf8");
      const event2 = {
        systemPromptOptions: { selectedTools: ["read", "bash", "tool_search", "bg_stop"], sections: {} as Record<string, string> },
      };
      await mock.emit("before_agent_start", event2, ctx);
      expect(event2.systemPromptOptions.sections.environment).toBe(initial);

      // Even if shell tool set changes mid-session, Git and Date stay byte-identical.
      const event3 = { systemPromptOptions: { selectedTools: ["read"], sections: {} as Record<string, string> } };
      await mock.emit("before_agent_start", event3, ctx);
      expect(event3.systemPromptOptions.sections.environment).toContain("- Shell: no shell tool selected");
      expect(event3.systemPromptOptions.sections.environment).toContain("- Git: yes (branch: main)");

      const dateLine = (s: string) => s.split("\n").find((l) => l.startsWith("- Date: "));
      expect(dateLine(event3.systemPromptOptions.sections.environment)).toBe(dateLine(initial));

      // session_start clears cache and picks up the new branch.
      await mock.emit("session_start", {}, ctx);
      const event4 = { systemPromptOptions: { selectedTools: ["read", "bash"], sections: {} as Record<string, string> } };
      await mock.emit("before_agent_start", event4, ctx);
      expect(event4.systemPromptOptions.sections.environment).toContain("- Git: yes (branch: feature-x)");
    });
  });

  test("tryFastGitInfo returns undefined when core.worktree is configured", () => {
    withTempDir("pi-env-wt-", (dir) => {
      const gitDir = path.join(dir, ".git");
      fs.mkdirSync(gitDir);
      fs.writeFileSync(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n", "utf8");
      fs.writeFileSync(path.join(gitDir, "config"), "[core]\n\tbare = false\n", "utf8");
      expect(tryFastGitInfo(dir)).toBe("yes (branch: main)");

      fs.writeFileSync(path.join(gitDir, "config"), "[core]\n\tworktree = /tmp/other\n", "utf8");
      expect(tryFastGitInfo(dir)).toBeUndefined();

      fs.writeFileSync(path.join(gitDir, "config"), "[other]\n\tworktree = /tmp/other\n[core]\n\tbare = false\n", "utf8");
      expect(tryFastGitInfo(dir)).toBe("yes (branch: main)");
    });
  });
});
