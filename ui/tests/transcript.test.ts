import { expect, mock, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentMessage, AssistantAgentMessage, AssistantBlock, BackgroundTaskItem, SubagentItem, ToolExecutionState } from "../../shared/protocol";
import { startFirefox } from "../../web/tests/firefox";
import {
  buildTranscriptEntries,
  classifyMarkdownLink,
  DOMPURIFY_CONFIG,
  getIdleAsyncActivity,
  groupAssistantBlocks,
  renderMarkdown,
  safeSetHTML,
  summarizeWorklog,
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
    expect(wl.isLive).toBe(false);
  }
  const txt = entries[2];
  expect(txt?.kind).toBe("assistantText");
  if (txt?.kind === "assistantText") {
    expect(txt.text).toBe("Fixed the bug.");
    expect(txt.actionsText).toBe("Fixed the bug.");
  }
});

test("buildTranscriptEntries keeps standalone thinking/custom flat, folds single toolCall, splits on text/status, and keeps stable keys across streaming commit", () => {
  const standaloneThinking: AgentMessage[] = [
    { role: "assistant", content: [{ type: "thinking", thinking: "Quick thought" }, { type: "text", text: "Answer" }], timestamp: 10 },
  ];
  expect(buildTranscriptEntries(standaloneThinking).map((e) => e.kind)).toEqual(["thinking", "assistantText"]);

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
  expect(buildTranscriptEntries(singleCustom).map((e) => e.kind)).toEqual(["custom"]);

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

  // Key stability when streamingMsg commits into messages[]
  const base: AgentMessage[] = [{ role: "user", content: "Go", timestamp: 1 }];
  const liveMsg: AssistantAgentMessage = {
    role: "assistant",
    content: [{ type: "toolCall", id: "t3", name: "bash", arguments: { command: "ls" } }],
    stopReason: "toolUse",
    timestamp: 500,
  };
  const duringStream = buildTranscriptEntries(base, liveMsg);
  const afterCommit = buildTranscriptEntries([...base, liveMsg], null);
  expect(duringStream[1]?.kind).toBe("worklog");
  expect(afterCommit[1]?.kind).toBe("worklog");
  expect(duringStream[1]?.key).toBe(afterCommit[1]?.key);
});

test("summarizeWorklog formats single-tool vs multi-tool runs, async events, errors, and live async badges", () => {
  const entries = buildTranscriptEntries([
    {
      role: "custom",
      customType: "agent-message",
      content: "ping",
      details: { from: "p1", fromName: "infra-deploy", text: "Check port" },
      timestamp: 100,
    },
    {
      role: "custom",
      customType: "subagent-result",
      content: "sub1",
      details: { name: "fs-audit", ref: "s1", status: "done", text: "ok" },
      timestamp: 101,
    },
    {
      role: "custom",
      customType: "subagent-result",
      content: "sub2",
      details: { name: "sse-audit", ref: "s2", status: "error", text: "timeout" },
      timestamp: 102,
    },
    {
      role: "custom",
      customType: "background-task-event",
      content: "bg",
      details: { id: "bg-done", kind: "bash", event: "exit", status: "failed", exitCode: 1 },
      timestamp: 103,
    },
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "Check", durationMs: 1500 },
        { type: "toolCall", id: "tc-bg", name: "bash", arguments: { command: "bun test" } },
        { type: "toolCall", id: "tc-spawn", name: "agent_spawn", arguments: { name: "css-audit" } },
        { type: "toolCall", id: "tc-run", name: "edit", arguments: { path: "ui/transcript.tsx" } },
      ],
      stopReason: "toolUse",
      timestamp: 104,
    },
  ]);

  const wl = entries[0];
  expect(wl?.kind).toBe("worklog");
  if (wl?.kind !== "worklog") return;

  const toolRuns = new Map<string, ToolExecutionState>([
    ["tc-bg", { toolCallId: "tc-bg", toolName: "bash", args: { command: "bun test" }, status: "done", output: "", durationMs: 500, backgroundTaskId: "bg-1" }],
    ["tc-spawn", { toolCallId: "tc-spawn", toolName: "agent_spawn", args: { name: "css-audit" }, status: "done", output: "", durationMs: 100, spawnedSubagentRef: "sub-live" }],
    ["tc-run", { toolCallId: "tc-run", toolName: "edit", args: { path: "ui/transcript.tsx" }, status: "running", output: "" }],
  ]);
  const activeBg = new Map<string, BackgroundTaskItem>([["bg-1", { id: "bg-1", startedAt: 5000 }]]);
  const subagents = new Map<string, SubagentItem>([
    ["sub-live", { id: "id-live", ref: "sub-live", name: "css-audit", type: "research", status: "running", turns: 1, tokens: 100, startedAt: 6000, activeMs: 1000 }],
  ]);

  const summary = summarizeWorklog(wl.items, toolRuns, activeBg, subagents);
  expect(summary.headline).toBe("from infra-deploy · 2 subagents · 1 bg event · 3 calls");
  expect(summary.detail).toBe("1 bash, 1 agent_spawn, 1 edit");
  expect(summary.errorCount).toBe(2);
  expect(summary.totalDurationMs).toBe(2100);
  expect(summary.runningTools).toEqual([{ name: "edit", text: "ui/transcript.tsx", mono: true }]);
  expect(summary.activeBgTasks).toEqual([{ id: "bg-1", startedAt: 5000 }]);
  expect(summary.activeSubagentCount).toBe(1);

  // Single tool type omits redundant detail
  const singleTypeEntries = buildTranscriptEntries([
    {
      role: "assistant",
      content: [
        { type: "toolCall", id: "b1", name: "bash", arguments: { command: "ls" } },
        { type: "toolCall", id: "b2", name: "bash", arguments: { command: "pwd" } },
      ],
      stopReason: "toolUse",
      timestamp: 200,
    },
  ]);
  const singleWl = singleTypeEntries[0];
  if (singleWl?.kind === "worklog") {
    const singleSummary = summarizeWorklog(singleWl.items, new Map(), new Map(), new Map());
    expect(singleSummary.headline).toBe("2 bash");
    expect(singleSummary.detail).toBe("");
  }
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
