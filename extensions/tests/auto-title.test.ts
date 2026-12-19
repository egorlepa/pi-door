import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import autoTitleExtension from "../auto-title.ts";
import { createMockPi, withTempAgentDir } from "./helpers.ts";

describe("auto-title config bounds", () => {
  test("rejects Infinity and huge timeoutMs/maxPromptChars safely", async () => {
    await withTempAgentDir("pi-auto-title-test-", async (agentDir) => {
      // JSON cannot encode Infinity, so simulate with 1e309 (parses to Infinity in JS).
      fs.writeFileSync(
        path.join(agentDir, "auto-title.json"),
        '{"enabled":true,"provider":"p","model":"m","timeoutMs":1e309,"maxPromptChars":1e309}',
        "utf8",
      );

      const delays: number[] = [];
      let capturedPrompt = "";
      const origSetTimeout = globalThis.setTimeout;
      globalThis.setTimeout = ((fn: Parameters<typeof setTimeout>[0], delay?: number, ...args: any[]) => {
        delays.push(Number(delay));
        return origSetTimeout(fn, delay, ...args);
      }) as typeof setTimeout;

      try {
        const mock = createMockPi();
        autoTitleExtension(mock.pi);
        const ctx = {
          mode: "rpc",
          sessionManager: { getEntries: () => [] },
          modelRegistry: {
            find: () => ({ provider: "p", id: "m", reasoning: false }),
            hasConfiguredAuth: () => true,
            streamSimple: (_model: any, input: any) => {
              capturedPrompt = input.messages[0].content[0].text;
              return {
                result: async () => ({
                  stopReason: "stop",
                  content: [{ type: "text", text: "Test Title" }],
                }),
              };
            },
          },
        };

        await mock.emit("before_agent_start", { messageType: "user", prompt: "x".repeat(5000) }, ctx);
        await new Promise((r) => origSetTimeout(r, 10));

        expect(delays[0]).toBe(15_000);
        expect(capturedPrompt.length).toBeLessThan(1200);
        expect(capturedPrompt).toContain("[...truncated...]");
        expect(mock.sessionName).toBe("Test Title");
      } finally {
        globalThis.setTimeout = origSetTimeout;
      }
    });
  });
});
