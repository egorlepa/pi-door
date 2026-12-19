import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import outputGuardExtension from "../output-guard.ts";
import { createMockPi, withTempDir } from "./helpers.ts";

describe("output-guard extension", () => {
  test("truncates oversized output and ignores fullOutputPath outside tmpdir", async () => {
    await withTempDir("pi-outguard-test-", async (dir) => {
      const customTmp = path.join(dir, "tmp");
      const outsideDir = path.join(dir, "outside");
      fs.mkdirSync(customTmp);
      fs.mkdirSync(outsideDir);
      const outsideFile = path.join(outsideDir, "outside.txt");
      fs.writeFileSync(outsideFile, "secret\n".repeat(3000), "utf8");
      const prevTmpDir = process.env.TMPDIR;
      process.env.TMPDIR = customTmp;
      try {
        const mock = createMockPi();
        outputGuardExtension(mock.pi);

        const bigText = "x".repeat(20_000);
        const res = await mock.emit("tool_result", {
          toolName: "bash",
          toolCallId: "tc-outguard-1",
          isError: false,
          content: [{ type: "text", text: bigText }],
          details: { fullOutputPath: outsideFile },
        });

        expect(res?.content?.[0]?.text).toContain("<persisted-output>");
        const created = res?.details?.fullOutputPath;
        expect(typeof created).toBe("string");
        expect(created).not.toBe(outsideFile);
        expect(path.dirname(created)).toBe(os.tmpdir());
        fs.rmSync(created, { force: true });
      } finally {
        if (prevTmpDir === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = prevTmpDir;
      }
    });
  });
});
