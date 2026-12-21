import { describe, expect, test } from "bun:test";
import { parseUnifiedDiff } from "../git";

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
