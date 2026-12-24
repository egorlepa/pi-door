import { expect, mock, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentMessage, AssistantAgentMessage, AssistantBlock } from "../../shared/protocol";
import { startFirefox } from "./firefox";
import {
  buildCompactionSummaryLinks,
  buildTranscriptEntries,
  classifyMarkdownLink,
  DOMPURIFY_CONFIG,
  getIdleAsyncActivity,
  groupAssistantBlocks,
  renderMarkdown,
  safeSetHTML,
} from "../transcript";

test("groupAssistantBlocks merges adjacent thinking blocks, sums durations, keeps earliest startedAt, and tracks streaming", () => {
  const content: AssistantBlock[] = [
    { type: "thinking", thinking: "Chunk 1", startedAt: 1000, durationMs: 2200, streaming: false },
    { type: "thinking", thinking: "Chunk 2", startedAt: 3300, streaming: true },
    { type: "text", text: "Working on it" },
    { type: "thinking", thinking: "Step 3", startedAt: 5000, durationMs: 1800, streaming: false },
    { type: "toolCall", id: "tc-1", name: "bash", arguments: { command: "ls" } },
  ];

  expect(groupAssistantBlocks(content)).toEqual([
    {
      index: 0,
      block: {
        type: "thinking",
        thinking: "Chunk 1\n\nChunk 2",
        startedAt: 1000,
        durationMs: 2200,
        streaming: true,
      },
    },
    { index: 2, block: { type: "text", text: "Working on it" } },
    {
      index: 3,
      block: {
        type: "thinking",
        thinking: "Step 3",
        startedAt: 5000,
        durationMs: 1800,
        streaming: false,
      },
    },
    { index: 4, block: { type: "toolCall", id: "tc-1", name: "bash", arguments: { command: "ls" } } },
  ]);

  const finished: AssistantBlock[] = [
    { type: "thinking", thinking: "A", startedAt: 1000, durationMs: 2200, streaming: false },
    { type: "thinking", thinking: "B", startedAt: 3300, durationMs: 1800, streaming: false },
  ];
  expect(groupAssistantBlocks(finished)).toEqual([
    {
      index: 0,
      block: { type: "thinking", thinking: "A\n\nB", startedAt: 1000, durationMs: 4000, streaming: false },
    },
  ]);
});

test("groupAssistantBlocks handles redacted blocks, empty non-streaming blocks, and sparse entries", () => {
  const content: (AssistantBlock | undefined)[] = [
    undefined,
    { type: "thinking", thinking: "   ", streaming: false },
    { type: "text", text: "" },
    { type: "thinking", thinking: "Visible", streaming: false },
    { type: "thinking", thinking: "", redacted: true, streaming: false },
  ];

  expect(groupAssistantBlocks(content)).toEqual([
    {
      index: 1,
      block: {
        type: "thinking",
        thinking: "Visible\n\n[redacted thinking]",
        startedAt: undefined,
        durationMs: undefined,
        streaming: false,
      },
    },
  ]);

  expect(groupAssistantBlocks([{ type: "thinking", thinking: "", streaming: false }])).toEqual([]);
  expect(groupAssistantBlocks([{ type: "thinking", thinking: "", startedAt: 500, streaming: true }])).toEqual([
    {
      index: 0,
      block: {
        type: "thinking",
        thinking: "",
        startedAt: 500,
        durationMs: undefined,
        streaming: true,
      },
    },
  ]);
});

test("renderMarkdown only applies strikethrough to double tildes", () => {
  const approx = "10 слоёв в VRAM (~7.6 ГБ) + 30 слоёв в ОЗУ (~20 ГБ), считает гибрид GPU+CPU";
  const approxHtml = renderMarkdown(approx).html;
  expect(approxHtml).not.toContain("<del>");
  expect(approxHtml).toContain("(~7.6 ГБ) + 30 слоёв в ОЗУ (~20 ГБ)");

  const singleTilde = renderMarkdown("range ~10-~20 and ~text~").html;
  expect(singleTilde).not.toContain("<del>");
  expect(singleTilde).toContain("~10-~20 and ~text~");

  const doubleTilde = renderMarkdown("keep ~~removed **part**~~ and ~approx~").html;
  expect(doubleTilde).toContain("<del>removed <strong>part</strong></del>");
  expect(doubleTilde).toContain("~approx~");

  const table = renderMarkdown("| A | B |\n| --- | --- |\n| mem | (~7.6 ГБ) + (~20 ГБ) |").html;
  expect(table).not.toContain("<del>");
  expect(table).toContain("(~7.6 ГБ) + (~20 ГБ)");
});

test("renderMarkdown renders file and external links without href to suppress browser status popups", () => {
  const rendered = renderMarkdown(
    '[transcript.tsx](ui/transcript.tsx#L10) and [Docs](https://example.com/docs "API docs") and [bad](javascript:alert(1))',
  );
  expect(rendered.html).not.toContain("href=");
  expect(rendered.html).not.toContain("javascript:");
  expect([...rendered.fileLinks.values()]).toEqual(["ui/transcript.tsx#L10"]);
  expect([...rendered.externalLinks.values()]).toEqual(["https://example.com/docs"]);
});

test("DOMPurify config preserves interactive markdown attributes and copy SVG while stripping XSS", async () => {
  const rendered = renderMarkdown(
    "[transcript.tsx](ui/transcript.tsx#L10) [Docs](https://example.com/docs \"API docs\")\n\n```ts\nconst x = 1;\n```",
  );
  const hostile = `${rendered.html}<script>window.__xss = 1;</script><img src="x" onerror="window.__xss = 2"><div onclick="window.__xss = 3" data-evil="1">bad</div>`;
  const temp = await mkdtemp(join(tmpdir(), "pi-door-sanitize-"));
  const browser = await startFirefox(temp);
  const purifyScript = await Bun.file(join(import.meta.dir, "../../node_modules/dompurify/dist/purify.js")).text();
  try {
    const tab = await browser.tab({ width: 640, height: 480 });
    await tab.evaluate(purifyScript);
    const result = JSON.parse(await tab.evaluate<string>(`JSON.stringify((() => {
      const clean = window.DOMPurify.sanitize(${JSON.stringify(hostile)}, ${JSON.stringify(DOMPURIFY_CONFIG)});
      const box = document.createElement("div");
      box.innerHTML = clean;
      document.body.appendChild(box);
      const fileLink = box.querySelector("a.file-link");
      const extLink = box.querySelector("a.external-link");
      const copyBtn = box.querySelector("button.code-copy-btn");
      return {
        fileId: fileLink?.getAttribute("data-pi-file-id") ?? null,
        extId: extLink?.getAttribute("data-pi-ext-id") ?? null,
        copyId: copyBtn?.getAttribute("data-pi-copy-id") ?? null,
        ariaLabel: copyBtn?.getAttribute("aria-label") ?? null,
        fileTitle: fileLink?.getAttribute("title") ?? null,
        hasSvg: Boolean(copyBtn?.querySelector("svg")),
        hasScript: Boolean(box.querySelector("script")),
        hasImg: Boolean(box.querySelector("img")),
        hasOnerror: clean.includes("onerror"),
        hasOnclick: clean.includes("onclick"),
        hasDataEvil: clean.includes("data-evil"),
        xssTriggered: Boolean(window.__xss),
      };
    })())`)) as {
      fileId: string | null;
      extId: string | null;
      copyId: string | null;
      ariaLabel: string | null;
      fileTitle: string | null;
      hasSvg: boolean;
      hasScript: boolean;
      hasImg: boolean;
      hasOnerror: boolean;
      hasOnclick: boolean;
      hasDataEvil: boolean;
      xssTriggered: boolean;
    };
    expect(result.fileId).toBeTruthy();
    expect(result.extId).toBeTruthy();
    expect(result.copyId).toBeTruthy();
    expect(result.ariaLabel).toBe("Copy ts code");
    expect(result.fileTitle).toBe("ui/transcript.tsx#L10");
    expect(result.hasSvg).toBe(true);
    expect(result.hasScript).toBe(false);
    expect(result.hasImg).toBe(false);
    expect(result.hasOnerror).toBe(false);
    expect(result.hasOnclick).toBe(false);
    expect(result.hasDataEvil).toBe(false);
    expect(result.xssTriggered).toBe(false);
    await tab.close();
  } finally {
    await browser.close();
    await rm(temp, { recursive: true, force: true });
  }
}, 20_000);

test("classifyMarkdownLink rejects host:port and ticket:id while allowing file:line paths", () => {
  expect(classifyMarkdownLink("localhost:3000")).toBeUndefined();
  expect(classifyMarkdownLink("JIRA:123")).toBeUndefined();
  expect(classifyMarkdownLink("RFC:1234")).toBeUndefined();
  expect(classifyMarkdownLink("javascript:123")).toBeUndefined();

  expect(classifyMarkdownLink("src/app.ts:42")).toEqual({ kind: "file", href: "src/app.ts:42" });
  expect(classifyMarkdownLink("foo.ts:10-20")).toEqual({ kind: "file", href: "foo.ts:10-20" });
  expect(classifyMarkdownLink("dir/Makefile:5")).toEqual({ kind: "file", href: "dir/Makefile:5" });
  expect(classifyMarkdownLink(".env:3")).toEqual({ kind: "file", href: ".env:3" });
});

test("renderMarkdown does not double-escape rejected links and stays XSS-safe", () => {
  const amp = renderMarkdown("[a & b](javascript:void(0))").html;
  expect(amp).toContain("a &amp; b");
  expect(amp).not.toContain("&amp;amp;");

  const entity = renderMarkdown("[a &amp; b](javascript:void(0))").html;
  expect(entity).toContain("a &amp; b");
  expect(entity).not.toContain("&amp;amp;");

  const xss = renderMarkdown("[<script>alert(1)</script>](javascript:void(0))").html;
  expect(xss).not.toContain("<script>");
  expect(xss).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
});

test("safeSetHTML falls back to safe plain text and cools down when dompurify import fails", async () => {
  let importAttempts = 0;
  mock.module("dompurify", () => {
    importAttempts += 1;
    throw new Error("404 chunk missing");
  });

  const el1 = {
    isConnected: true,
    innerHTML: "",
    textContent: "",
  } as unknown as HTMLElement;
  safeSetHTML(el1, "<p>Safe <strong>text</strong></p><script>alert(1)</script><style>.x{color:red}</style>");
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(el1.textContent).toBe("Safe text");
  expect(el1.innerHTML).toBe("");
  expect(importAttempts).toBe(1);

  const el2 = {
    isConnected: true,
    innerHTML: "",
    textContent: "",
  } as unknown as HTMLElement;
  safeSetHTML(el2, "<p>Second <em>chunk</em></p><script>bad()</script>");
  expect(el2.textContent).toBe("Second chunk");
  expect(el2.innerHTML).toBe("");
  expect(importAttempts).toBe(1);
});

test("buildTranscriptEntries groups multi-message worklogs across toolResult and hidden custom messages", () => {
  const messages: AgentMessage[] = [
    { role: "user", content: "Fix bug", timestamp: 100 },
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "Inspect files", durationMs: 1200 },
        { type: "toolCall", id: "tc-1", name: "bash", arguments: { command: "ls" } },
      ],
      stopReason: "toolUse",
      timestamp: 200,
    },
    { role: "toolResult", toolCallId: "tc-1", toolName: "bash", content: [{ type: "text", text: "a.ts" }], isError: false, timestamp: 210 },
    { role: "custom", customType: "background-state", content: "<active/>", display: false, timestamp: 215 },
    {
      role: "assistant",
      content: [
        { type: "toolCall", id: "tc-2", name: "edit", arguments: { path: "a.ts" } },
      ],
      stopReason: "toolUse",
      timestamp: 220,
    },
    { role: "toolResult", toolCallId: "tc-2", toolName: "edit", content: [{ type: "text", text: "ok" }], isError: false, timestamp: 230 },
    {
      role: "assistant",
      content: [
        { type: "text", text: "Fixed the bug." },
      ],
      stopReason: "stop",
      timestamp: 240,
    },
  ];

  const entries = buildTranscriptEntries(messages);
  expect(entries.map((e) => e.kind)).toEqual(["message", "worklog", "assistantText"]);
  const wl = entries[1];
  expect(wl?.kind).toBe("worklog");
  if (wl?.kind === "worklog") {
    expect(wl.items.map((i) => i.kind)).toEqual(["thinking", "toolCall", "toolCall"]);
  }
  const txt = entries[2];
  expect(txt?.kind).toBe("assistantText");
  if (txt?.kind === "assistantText") {
    expect(txt.text).toBe("Fixed the bug.");
    expect(txt.actionsText).toBe("Fixed the bug.");
  }
});

test("buildTranscriptEntries groups single and multi worklog items, splits on text/status, and keeps stable keys across streaming commit", () => {
  const standaloneThinking: AgentMessage[] = [
    { role: "assistant", content: [{ type: "thinking", thinking: "Quick thought" }, { type: "text", text: "Answer" }], timestamp: 10 },
  ];
  const thinkingEntries = buildTranscriptEntries(standaloneThinking);
  expect(thinkingEntries.map((e) => e.kind)).toEqual(["worklog", "assistantText"]);
  if (thinkingEntries[0]?.kind === "worklog") {
    expect(thinkingEntries[0].items.map((i) => i.kind)).toEqual(["thinking"]);
  }

  const singleTool: AgentMessage[] = [
    { role: "assistant", content: [{ type: "toolCall", id: "t1", name: "bash", arguments: { command: "pwd" } }], stopReason: "toolUse", timestamp: 20 },
  ];
  expect(buildTranscriptEntries(singleTool).map((e) => e.kind)).toEqual(["worklog"]);

  const singleCustom: AgentMessage[] = [
    {
      role: "custom",
      customType: "subagent-result",
      content: "done",
      details: { name: "auditor", ref: "a1", status: "done", text: "All good" },
      timestamp: 30,
    },
  ];
  const customEntries = buildTranscriptEntries(singleCustom);
  expect(customEntries.map((e) => e.kind)).toEqual(["worklog"]);
  if (customEntries[0]?.kind === "worklog") {
    expect(customEntries[0].items.map((i) => i.kind)).toEqual(["custom"]);
  }

  const asyncFanIn: AgentMessage[] = [
    {
      role: "custom",
      customType: "subagent-result",
      content: "r1",
      details: { name: "a", ref: "r1", status: "done", text: "ok 1" },
      timestamp: 40,
    },
    {
      role: "custom",
      customType: "subagent-result",
      content: "r2",
      details: { name: "b", ref: "r2", status: "error", text: "failed" },
      timestamp: 41,
    },
    {
      role: "assistant",
      content: [
        { type: "toolCall", id: "t2", name: "bash", arguments: { command: "bun test" } },
      ],
      stopReason: "aborted",
      timestamp: 42,
    },
  ];
  const fanInEntries = buildTranscriptEntries(asyncFanIn);
  expect(fanInEntries.map((e) => e.kind)).toEqual(["worklog", "assistantStatus"]);

  // Key stability when thinking streams and a tool call arrives, and when streamingMsg commits into messages[]
  const base: AgentMessage[] = [{ role: "user", content: "Go", timestamp: 1 }];
  const thinkingOnly: AssistantAgentMessage = {
    role: "assistant",
    content: [{ type: "thinking", thinking: "Plan", streaming: true }],
    timestamp: 500,
  };
  const thinkingWithTool: AssistantAgentMessage = {
    role: "assistant",
    content: [
      { type: "thinking", thinking: "Plan", streaming: false },
      { type: "toolCall", id: "t3", name: "bash", arguments: { command: "ls" } },
    ],
    stopReason: "toolUse",
    timestamp: 500,
  };
  const duringThinking = buildTranscriptEntries(base, thinkingOnly);
  const duringTool = buildTranscriptEntries(base, thinkingWithTool);
  const afterCommit = buildTranscriptEntries([...base, { ...thinkingWithTool, timestamp: 900 }], null);
  expect(duringThinking[1]?.kind).toBe("worklog");
  expect(duringTool[1]?.kind).toBe("worklog");
  expect(afterCommit[1]?.kind).toBe("worklog");
  expect(duringThinking[1]?.key).toBe(duringTool[1]?.key);
  expect(duringTool[1]?.key).toBe(afterCommit[1]?.key);
});

test("getIdleAsyncActivity reports running subagents and background tasks with earliest startedAt", () => {
  expect(getIdleAsyncActivity({ backgroundTasks: [], subagents: [], exited: null, lifecycle: "active" })).toBeNull();
  expect(getIdleAsyncActivity({
    backgroundTasks: [{ id: "bg-1", startedAt: 2000 }],
    subagents: [
      { ref: "a", name: "a", type: "research", status: "running", turns: 1, tokens: 0, startedAt: 1500, runStartedAt: 1800, activeMs: 0 },
      { ref: "b", name: "b", type: "research", status: "stopped", turns: 1, tokens: 0, startedAt: 1000, activeMs: 500 },
    ],
    exited: null,
    lifecycle: "active",
  })).toEqual({ label: "Waiting · 1 agent, 1 bg running", startedAt: 1800 });

  expect(getIdleAsyncActivity({
    backgroundTasks: [{ id: "bg-1", startedAt: 2000 }],
    subagents: [],
    exited: null,
    lifecycle: "archived",
  })).toBeNull();
});

test("ThinkingCard and ToolCallCard keep stable hook order when live timers toggle during streaming", async () => {
  const temp = await mkdtemp(join(tmpdir(), "pi-door-live-elapsed-"));
  const harnessPath = join(temp, "harness.ts");
  await Bun.write(harnessPath, `
import { mountChat } from "${join(import.meta.dir, "../index.tsx")}";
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
      if (new URL(req.url).pathname === "/app.js") {
        return new Response(js, { headers: { "Content-Type": "application/javascript" } });
      }
      return new Response("<!doctype html><html><body><div id=\"root\"></div><script type=\"module\" src=\"/app.js\"></script></body></html>", {
        headers: { "Content-Type": "text/html" },
      });
    },
  });
  const browser = await startFirefox(temp);
  try {
    const tab = await browser.tab({ width: 960, height: 640 });
    await tab.navigate(`http://127.0.0.1:${srv.port}/`);
    await tab.waitBool(`typeof window.__emit === "function"`, "chat harness");

    await tab.evaluate(`window.__emit({
      type: "init",
      state: { isStreaming: false, isCompacting: false, sessionId: "s1", messageCount: 1, pendingMessageCount: 0, model: { provider: "p", id: "m" }, thinkingLevel: "high" },
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 }],
      models: [], thinkingLevels: ["high"], statuses: [], widgets: [], subagents: [], backgroundTasks: [], skills: [], lifecycle: "active",
    })`);

    // Start streaming thinking (ThinkingCard active=true) then transition to text (active=false)
    await tab.evaluate(`(() => {
      window.__emit({ type: "wire_event", event: { sessionId: "s1", seq: 1, ts: 100, payload: { type: "turn_started", entryId: "e-1" } } });
      window.__emit({ type: "wire_event", event: { sessionId: "s1", seq: 2, ts: 110, payload: { type: "content_delta", entryId: "e-1", blockIndex: 0, delta: { deltaType: "thinking", thinking: "thought 1" } } } });
    })()`);
    await Bun.sleep(60);

    await tab.evaluate(`(() => {
      window.__emit({ type: "wire_event", event: { sessionId: "s1", seq: 3, ts: 150, payload: { type: "content_delta", entryId: "e-1", blockIndex: 1, delta: { deltaType: "text", text: "Part 1 " } } } });
    })()`);
    await Bun.sleep(60);

    // Re-render ThinkingCard with updated props and commit final text via entry_appended + turn_ended
    await tab.evaluate(`(() => {
      window.__emit({ type: "wire_event", event: { sessionId: "s1", seq: 4, ts: 180, payload: { type: "content_delta", entryId: "e-1", blockIndex: 1, delta: { deltaType: "text", text: "Part 2" } } } });
      window.__emit({ type: "wire_event", event: { sessionId: "s1", seq: 5, ts: 220, payload: { type: "entry_appended", entry: {
        id: "e-1", sessionId: "s1", seq: 5, createdAt: 100,
        payload: {
          kind: "assistant",
          content: [
            { type: "thinking", thinking: "thought 1", durationMs: 120 },
            { type: "text", text: "Part 1 Part 2 Final" },
          ],
          stopReason: "end_turn",
        },
      } } } });
      window.__emit({ type: "wire_event", event: { sessionId: "s1", seq: 6, ts: 220, payload: { type: "turn_ended", entryId: "e-1", stopReason: "end_turn", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } } });
    })()`);

    // Toggle ToolCallCard live background task timer false -> true -> false on the same mounted card
    await tab.evaluate(`(() => {
      window.__emit({ type: "wire_event", event: { sessionId: "s1", seq: 7, ts: 250, payload: { type: "entry_appended", entry: {
        id: "e-2", sessionId: "s1", seq: 7, createdAt: 200,
        payload: {
          kind: "assistant",
          content: [{ type: "toolCall", id: "tc-bg", name: "bash", arguments: { command: "sleep 1" } }],
          stopReason: "tool_use",
        },
      } } } });
      window.__emit({ type: "wire_event", event: { sessionId: "s1", seq: 8, ts: 260, payload: {
        type: "tool_finished", toolCallId: "tc-bg", toolName: "bash", isError: false, durationMs: 10,
        details: { kind: "bash", backgrounded: true, id: "bg-1" },
      } } });
      window.__emit({ type: "background_tasks", tasks: [{ id: "bg-1", startedAt: Date.now() }] });
    })()`);
    await Bun.sleep(60);
    await tab.evaluate(`window.__emit({ type: "background_tasks", tasks: [] })`);
    await Bun.sleep(60);
    await tab.evaluate(`window.__emit({ type: "background_tasks", tasks: [{ id: "bg-1", kind: "bash", command: "sleep 1", startedAt: Date.now(), running: true }] })`);
    await Bun.sleep(60);
    await tab.evaluate(`window.__emit({ type: "background_tasks", tasks: [] })`);

    // Wait past one 1000ms interval tick to verify no leaked timer crashes on unmounted/toggled hook state.
    await Bun.sleep(1150);

    const result = JSON.parse(await tab.evaluate<string>(`JSON.stringify({
      texts: [...document.querySelectorAll(".msg-assistant .markdown-body")].map((el) => el.textContent?.trim() ?? ""),
      errors: window.__errors,
    })`));
    expect(result.errors).toEqual([]);
    expect(result.texts).toEqual(["Part 1 Part 2 Final"]);
  } finally {
    await browser.close();
    srv.stop(true);
    await rm(temp, { recursive: true, force: true });
  }
}, 20_000);

test("buildTranscriptEntries groups typed harnessEvent messages inside worklog, not as user bubbles", () => {
  const msgs: AgentMessage[] = [
    { role: "user", content: "Start", timestamp: 1 },
    {
      role: "harnessEvent",
      event: {
        eventKind: "background_task",
        id: "bg-1",
        taskKind: "bash",
        event: "exit",
        status: "done",
        exitCode: 0,
        output: "ok",
      },
      timestamp: 2,
    },
    {
      role: "harnessEvent",
      event: {
        eventKind: "subagent_result",
        subagentId: "sub-1",
        ref: "a1",
        name: "auditor",
        status: "done",
        text: "Looks good",
      },
      timestamp: 3,
    },
    { role: "assistant", content: [{ type: "text", text: "All done." }], stopReason: "stop", timestamp: 4 },
  ];
  const entries = buildTranscriptEntries(msgs);
  expect(entries.map((e) => e.kind)).toEqual(["message", "worklog", "assistantText"]);
  if (entries[1]?.kind === "worklog") {
    expect(entries[1].items.map((i) => i.kind)).toEqual(["harnessEvent", "harnessEvent"]);
  }
});

test("buildCompactionSummaryLinks maps compactionPoint markers to the preceding compactionSummary id", () => {
  const msgs: AgentMessage[] = [
    { role: "compactionSummary", summary: "Summary text", tokensBefore: 50000, timestamp: 10 },
    { role: "user", content: "Kept prompt", timestamp: 20 },
    { role: "assistant", content: [{ type: "text", text: "Kept answer" }], stopReason: "stop", timestamp: 30 },
    { role: "compactionPoint", tokensBefore: 50000, timestamp: 40 },
    { role: "user", content: "New prompt", timestamp: 50 },
  ];
  const { summaryIds, pointTargets } = buildCompactionSummaryLinks(msgs, "sum");
  expect(summaryIds.get(0)).toBe("sum-0");
  expect(pointTargets.get(3)).toBe("sum-0");
  expect(buildTranscriptEntries(msgs).map((e) => e.kind)).toEqual([
    "message", "message", "assistantText", "message", "message",
  ]);
});
