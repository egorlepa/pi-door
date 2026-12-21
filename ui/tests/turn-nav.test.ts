import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { AgentMessage } from "../../shared/protocol";
import { buildTranscriptEntries } from "../transcript";
import { computeVisibleTurnIndices, extractTurnAnchors } from "../turn-nav";
import { startFirefox } from "./firefox";

const repoRoot = resolve(import.meta.dir, "../..");

describe("extractTurnAnchors", () => {
  test("extracts user turns with keys matching buildTranscriptEntries", () => {
    const messages: AgentMessage[] = [
      { role: "system", content: "sys", timestamp: 1 },
      { role: "user", content: "  First\n\nquestion   here  ", timestamp: 10 },
      { role: "assistant", content: [{ type: "text", text: "Answer 1" }], stopReason: "stop", timestamp: 11 },
      { role: "modelChange", provider: "p", modelId: "m", timestamp: 12 },
      {
        role: "user",
        content: [{ type: "text", text: "Explain this" }],
        skill: { name: "grill", location: "/skills/grill.md", content: "..." },
        timestamp: 20,
      },
      {
        role: "user",
        content: [{ type: "image", data: "abc", mimeType: "image/png" }],
        timestamp: 30,
      },
      {
        role: "user",
        content: "",
        files: [{ name: "a.ts", content: "1" }, { name: "b.ts", content: "2" }],
        timestamp: 40,
      },
      { role: "user", content: "", timestamp: 50 },
    ];

    const anchors = extractTurnAnchors(messages);
    const userEntryKeys = buildTranscriptEntries(messages)
      .filter((e) => e.kind === "message" && e.msg.role === "user")
      .map((e) => e.key);

    expect(anchors.map((a) => a.key)).toEqual(userEntryKeys);
    expect(anchors.map((a) => a.index)).toEqual([0, 1, 2, 3, 4]);
    expect(anchors.map((a) => a.label)).toEqual([
      "First question here",
      "/grill Explain this",
      "[Image]",
      "a.ts, b.ts",
      "Turn 5",
    ]);
  });

  test("truncates very long prompts cleanly", () => {
    const longText = "word ".repeat(50).trim();
    const anchors = extractTurnAnchors([{ role: "user", content: longText, timestamp: 1 }]);
    expect(anchors).toHaveLength(1);
    expect(anchors[0]!.label.length).toBeLessThanOrEqual(140);
    expect(anchors[0]!.label.endsWith("…")).toBe(true);
  });
});

describe("computeVisibleTurnIndices", () => {
  test("highlights all turns intersecting viewport and ignores tiny slivers", () => {
    const spans = [
      { top: -900, bottom: -500 },
      { top: -500, bottom: -100 },
      { top: -100, bottom: 10 }, // 10px sliver at top (<= 24px margin)
      { top: 10, bottom: 320 },
      { top: 320, bottom: 580 },
    ];
    expect(computeVisibleTurnIndices(spans, 600)).toEqual({
      visible: [3, 4],
      current: 3,
    });
  });

  test("highlights a single tall turn spanning the entire viewport", () => {
    const spans = [
      { top: -2400, bottom: -1800 },
      { top: -400, bottom: 1400 },
      { top: 1400, bottom: 2000 },
    ];
    expect(computeVisibleTurnIndices(spans, 600)).toEqual({
      visible: [1],
      current: 1,
    });
  });

  test("falls back to nearest turn if spans miss threshold", () => {
    const spans = [
      { top: -200, bottom: 5 },
      { top: 595, bottom: 900 },
    ];
    expect(computeVisibleTurnIndices(spans, 600)).toEqual({
      visible: [0],
      current: 0,
    });
  });
});

test("TurnNav renders dots for visible turns without popover and jumps cleanly in Firefox", async () => {
  const temp = await mkdtemp(join(tmpdir(), "door-turn-nav-"));
  const harnessPath = join(temp, "harness.ts");
  const indexPath = join(import.meta.dir, "../index.tsx");
  const css = readFileSync(resolve(repoRoot, "core/ui-v2/app.css"), "utf8");
  await Bun.write(harnessPath, `
import { mountChat } from ${JSON.stringify(indexPath)};
const listeners = new Set<(msg: unknown) => void>();
(window as any).__emit = (msg: unknown) => { for (const l of listeners) l(msg); };
(window as any).__errors = [];
window.addEventListener("error", (e) => (window as any).__errors.push("ERR:" + e.message));
window.addEventListener("unhandledrejection", (e) => (window as any).__errors.push("REJ:" + String(e.reason)));
mountChat(document.getElementById("root")!, {
  sendAction() {},
  archive() {},
  reopen() {},
  openFile() {},
  onMessage(l) { listeners.add(l); return () => listeners.delete(l); },
});
`);

  const bundled = await Bun.build({
    entrypoints: [harnessPath],
    target: "browser",
    minify: false,
    tsconfig: join(import.meta.dir, "../tsconfig.json"),
  });
  expect(bundled.success).toBe(true);
  const js = await bundled.outputs[0]!.text();

  const srv = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/app.js") return new Response(js, { headers: { "Content-Type": "application/javascript" } });
      if (path === "/app.css") return new Response(css, { headers: { "Content-Type": "text/css" } });
      return new Response(
        `<!doctype html><html><head><link rel="stylesheet" href="/app.css"></head><body><div id="root" style="height:100vh;width:100vw"></div><script type="module" src="/app.js"></script></body></html>`,
        { headers: { "Content-Type": "text/html" } },
      );
    },
  });

  const browser = await startFirefox(temp);
  try {
    const tab = await browser.tab({ width: 1024, height: 640 });
    await tab.navigate(`http://127.0.0.1:${srv.port}/`);
    await tab.waitBool(`typeof window.__emit === "function"`, "chat harness");

    // 1 turn -> rail hidden
    await tab.evaluate(`window.__emit({
      type: "init",
      state: { isStreaming: false, isCompacting: false, sessionId: "s1", messageCount: 2, pendingMessageCount: 0, model: { provider: "p", id: "m" }, thinkingLevel: "high" },
      messages: [
        { role: "user", content: "Only one question", timestamp: 1 },
        { role: "assistant", content: [{ type: "text", text: "Single answer" }], stopReason: "stop", timestamp: 2 },
      ],
      models: [], thinkingLevels: ["high"], statuses: [], widgets: [], subagents: [], backgroundTasks: [], skills: [], lifecycle: "active",
    })`);
    await Bun.sleep(60);
    expect(await tab.evaluate<number>(`document.querySelectorAll(".turn-nav-tick").length`)).toBe(0);

    // 5 turns with tall answers -> pinned at bottom, rail shows 5 ticks, bottom ticks visible
    const longPara = (n: number) => Array.from({ length: 12 }, (_, j) => `Turn ${n} line ${j + 1}: detailed response text.`).join("\n\n");
    const messages = [1, 2, 3, 4, 5].flatMap((n) => [
      { role: "user", content: `Question number ${n}`, timestamp: n * 10 },
      { role: "assistant", content: [{ type: "text", text: n >= 4 ? `Short reply ${n}` : longPara(n) }], stopReason: "stop", timestamp: n * 10 + 1 },
    ]);

    await tab.evaluate(`window.__emit({
      type: "init",
      state: { isStreaming: false, isCompacting: false, sessionId: "s1", messageCount: ${messages.length}, pendingMessageCount: 0, model: { provider: "p", id: "m" }, thinkingLevel: "high" },
      messages: ${JSON.stringify(messages)},
      models: [], thinkingLevels: ["high"], statuses: [], widgets: [], subagents: [], backgroundTasks: [], skills: [], lifecycle: "active",
    })`);
    await Bun.sleep(100);

    const initial = JSON.parse(await tab.evaluate<string>(`(() => {
      const ticks = [...document.querySelectorAll(".turn-nav-tick")];
      const dotRect = document.querySelector(".turn-nav-dot")?.getBoundingClientRect();
      const railRect = document.querySelector(".turn-nav-rail")?.getBoundingClientRect();
      const bubbleRect = document.querySelector(".user-bubble")?.getBoundingClientRect();
      const list = document.querySelector(".messages");
      return JSON.stringify({
        tickCount: ticks.length,
        dotWidth: Math.round(dotRect?.width ?? 0),
        dotHeight: Math.round(dotRect?.height ?? 0),
        visibleIndices: ticks.flatMap((el, i) => el.classList.contains("is-visible") ? [i] : []),
        railRight: railRect?.right ?? 0,
        bubbleLeft: bubbleRect?.left ?? 0,
        scrollTop: list?.scrollTop ?? 0,
      });
    })()`));

    expect(initial.tickCount).toBe(5);
    expect(initial.dotWidth).toBe(7);
    expect(initial.dotHeight).toBe(7);
    expect(initial.scrollTop).toBeGreaterThan(200);
    expect(initial.visibleIndices).toContain(4);
    expect(initial.visibleIndices).not.toContain(0);
    expect(initial.railRight).toBeLessThanOrEqual(initial.bubbleLeft);

    // Clicking dot 1 directly jumps to top, updates active dot, and shows jump-to-bottom
    await tab.evaluate(`document.querySelectorAll(".turn-nav-tick")[0]?.click()`);
    await tab.waitBool(`(document.querySelector(".messages")?.scrollTop ?? 999) < 40`, "scrolled to turn 1", 4000);
    await Bun.sleep(80);

    const afterJump = JSON.parse(await tab.evaluate<string>(`(() => {
      const ticks = [...document.querySelectorAll(".turn-nav-tick")];
      return JSON.stringify({
        visibleIndices: ticks.flatMap((el, i) => el.classList.contains("is-visible") ? [i] : []),
        currentIndices: ticks.flatMap((el, i) => el.getAttribute("aria-current") === "true" ? [i] : []),
        hasJumpBottom: Boolean(document.querySelector(".jump-to-bottom")),
        errors: window.__errors,
      });
    })()`));

    expect(afterJump.visibleIndices).toContain(0);
    expect(afterJump.currentIndices).toEqual([0]);
    expect(afterJump.hasJumpBottom).toBe(true);
    expect(afterJump.errors).toEqual([]);
  } finally {
    await browser.close();
    srv.stop(true);
    await rm(temp, { recursive: true, force: true });
  }
}, 25_000);
