import { describe, expect, test } from "bun:test";
import { parseGitBranchHeader, parseGitPorcelain, parseUnifiedDiff } from "../git";

describe("parseGitBranchHeader", () => {
  test("parses branch with upstream and ahead/behind counts", () => {
    expect(parseGitBranchHeader("## main...origin/main [ahead 2, behind 1]")).toEqual({
      branch: "main",
      ahead: 2,
      behind: 1,
    });
    expect(parseGitBranchHeader("## feat/git-ui...origin/feat/git-ui [ahead 3]")).toEqual({
      branch: "feat/git-ui",
      ahead: 3,
    });
    expect(parseGitBranchHeader("## main...origin/main")).toEqual({
      branch: "main",
    });
  });

  test("parses unborn and detached headers", () => {
    expect(parseGitBranchHeader("## No commits yet on main")).toEqual({ branch: "main" });
    expect(parseGitBranchHeader("## Initial commit on dev")).toEqual({ branch: "dev" });
    expect(parseGitBranchHeader("## HEAD (no branch)")).toEqual({ detached: true });
  });
});

describe("parseGitPorcelain", () => {
  test("parses modified, staged, untracked, deleted, renamed, and unicode paths", () => {
    const raw = [
      "## main...origin/main [ahead 1]",
      " M web/server.ts",
      "A  src/new file.ts",
      "R  src/renamed.ts",
      "src/old.ts",
      " D obsolete.txt",
      "?? заметка.md",
      "UU conflict.ts",
      "",
    ].join("\0");

    const parsed = parseGitPorcelain(raw, "/repo");
    expect(parsed.branch).toBe("main");
    expect(parsed.ahead).toBe(1);
    expect(parsed.totalCount).toBe(6);
    expect(parsed.truncated).toBe(false);

    const byPath = new Map(parsed.files.map((f) => [f.path, f]));
    expect(byPath.get("web/server.ts")).toMatchObject({
      absPath: "/repo/web/server.ts",
      status: "M",
      staged: false,
      unstaged: true,
      untracked: false,
    });
    expect(byPath.get("src/new file.ts")).toMatchObject({
      absPath: "/repo/src/new file.ts",
      status: "A",
      staged: true,
      unstaged: false,
    });
    expect(byPath.get("src/renamed.ts")).toMatchObject({
      status: "R",
      oldPath: "src/old.ts",
      staged: true,
    });
    expect(byPath.get("obsolete.txt")).toMatchObject({ status: "D", unstaged: true });
    expect(byPath.get("заметка.md")).toMatchObject({ status: "?", untracked: true, staged: false });
    expect(byPath.get("conflict.ts")).toMatchObject({ status: "U" });
  });

  test("respects maxFiles truncation", () => {
    const raw = ["## main", "?? a.txt", "?? b.txt", "?? c.txt", ""].join("\0");
    const parsed = parseGitPorcelain(raw, "/repo", 2);
    expect(parsed.files.length).toBe(2);
    expect(parsed.totalCount).toBe(3);
    expect(parsed.truncated).toBe(true);
  });
});

describe("parseUnifiedDiff", () => {
  test("parses hunks, dual line numbers, additions, deletions, and no-newline marker", () => {
    const raw = [
      "diff --git a/src/a.ts b/src/a.ts",
      "index 1111111..2222222 100644",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -10,4 +10,5 @@ export function demo() {",
      " const keep = 1;",
      "-const oldVal = 2;",
      "+const newVal = 3;",
      "+const extra = 4;",
      " return keep;",
      "\\ No newline at end of file",
      "",
    ].join("\n");

    const parsed = parseUnifiedDiff(raw);
    expect(parsed.additions).toBe(2);
    expect(parsed.deletions).toBe(1);
    expect(parsed.lines).toEqual([
      { kind: "hunk", text: "@@ -10,4 +10,5 @@ export function demo() {" },
      { kind: "context", text: "const keep = 1;", oldLine: 10, newLine: 10 },
      { kind: "del", text: "const oldVal = 2;", oldLine: 11 },
      { kind: "add", text: "const newVal = 3;", newLine: 11 },
      { kind: "add", text: "const extra = 4;", newLine: 12 },
      { kind: "context", text: "return keep;", oldLine: 12, newLine: 13 },
      { kind: "meta", text: "\\ No newline at end of file" },
    ]);
  });
});
