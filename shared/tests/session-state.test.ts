import { expect, test } from "bun:test";
import type { AgentMessage } from "../protocol";
import { buildToolRunsFromMessages, extractImages, imageSrc, initialSessionState, reduceHostMessage, reduceHostState } from "../session-state";

test("restore_draft prepends restored text and images to the current draft and focuses the editor", () => {
  const existingImg = { id: "img-cur", type: "image" as const, data: "cur", mimeType: "image/png", name: "cur.png" };
  const restoredImg = { type: "image" as const, data: "old", mimeType: "image/jpeg" };
  const state = {
    ...initialSessionState,
    draft: { ...initialSessionState.draft, text: "typed later", images: [existingImg] },
  };

  const next = reduceHostState(state, {
    type: "restore_draft",
    text: "queued steer",
    images: [restoredImg],
  });

  expect(next.draft.text).toBe("queued steer\n\ntyped later");
  expect(next.draft.images).toHaveLength(2);
  expect(next.draft.images[0].data).toBe("old");
  expect(next.draft.images[1].id).toBe("img-cur");
  expect(next.editorFocusRequest).toBe(state.editorFocusRequest + 1);
});

test("buildToolRunsFromMessages marks unexecuted aborted tool calls as stopped while preserving results", () => {
  const messages: AgentMessage[] = [
    {
      role: "assistant",
      stopReason: "aborted",
      errorMessage: "OpenAI Responses stream ended before a terminal response event",
      timestamp: 1,
      content: [
        { type: "toolCall", id: "tc-ran", name: "bash", arguments: { command: "echo hi" } },
        { type: "toolCall", id: "tc-unrun", name: "read", arguments: { path: "a.ts" } },
      ],
    },
    {
      role: "toolResult",
      toolCallId: "tc-ran",
      toolName: "bash",
      content: [{ type: "text", text: "hi" }],
      isError: false,
      timestamp: 2,
    },
    {
      role: "assistant",
      stopReason: "toolUse",
      timestamp: 3,
      content: [
        { type: "toolCall", id: "tc-normal", name: "read", arguments: { path: "b.ts" } },
      ],
    },
  ];

  const runs = buildToolRunsFromMessages(messages);
  expect(runs.get("tc-ran")?.status).toBe("done");
  expect(runs.get("tc-unrun")?.status).toBe("stopped");
  expect(runs.get("tc-normal")?.status).toBe("done");
});

test("live aborted assistant message and agent_settled mark unfinished tool calls as stopped, not error", () => {
  let state = reduceHostState(initialSessionState, {
    type: "rpc_event",
    event: { type: "agent_start" },
  });
  state = reduceHostState(state, {
    type: "rpc_event",
    event: {
      type: "message_end",
      message: {
        role: "assistant",
        stopReason: "aborted",
        errorMessage: "OpenAI Responses stream ended before a terminal response event",
        timestamp: 10,
        content: [
          { type: "toolCall", id: "tc-1", name: "bash", arguments: { command: "sleep 10" } },
        ],
      },
    },
  });
  expect(state.toolRuns.get("tc-1")?.status).toBe("stopped");

  state = reduceHostState(state, {
    type: "rpc_event",
    event: { type: "tool_execution_start", toolCallId: "tc-2", toolName: "bash", args: { command: "sleep 5" } },
  });
  state = reduceHostState(state, {
    type: "rpc_event",
    event: { type: "agent_settled", aborted: true },
  });
  expect(state.toolRuns.get("tc-2")?.status).toBe("stopped");
  expect(state.isStreaming).toBe(false);
});

test("process_exit still marks running tool calls as error", () => {
  let state = reduceHostState(initialSessionState, {
    type: "rpc_event",
    event: { type: "tool_execution_start", toolCallId: "tc-crash", toolName: "bash", args: {} },
  });
  state = reduceHostState(state, { type: "process_exit", code: 1, signal: null });
  expect(state.toolRuns.get("tc-crash")?.status).toBe("error");
});

test("queue_state preserves attached images on queued prompts", () => {
  const img = { type: "image" as const, data: "abc", mimeType: "image/png" };
  const next = reduceHostState(initialSessionState, {
    type: "queue_state",
    items: [
      { id: "q-1", text: "check this", images: [img] },
      { id: "q-2", text: "", images: [img] },
    ],
  });
  expect(next.queuedPrompts).toEqual([
    { id: "q-1", text: "check this", images: [img] },
    { id: "q-2", text: "", images: [img] },
  ]);
});

test("restore_draft restores attached text files as pending file chips", () => {
  const next = reduceHostState(initialSessionState, {
    type: "restore_draft",
    text: 'Check this\n\n<attached_file name="notes.md">\n# Heading\n</attached_file>',
  });
  expect(next.draft.text).toBe("Check this");
  expect(next.draft.files).toHaveLength(1);
  expect(next.draft.files[0].name).toBe("notes.md");
  expect(next.draft.files[0].content).toBe("# Heading");
});

test("init requests editor focus only on initial load and preserves draft and timer across reconnect", () => {
  const first = reduceHostMessage(initialSessionState, {
    type: "init",
    state: { sessionId: "s1", isStreaming: true, isCompacting: false, thinkingLevel: "low", messageCount: 0, pendingMessageCount: 0 },
    messages: [],
    models: [],
    thinkingLevels: ["low"],
    statuses: [],
    widgets: [],
    subagents: [],
    skills: [],
  });
  expect(first.loaded).toBe(true);
  expect(first.editorFocusRequest).toBe(1);
  expect(first.runStartedAt).not.toBeNull();

  const withDraft = { ...first, draft: { ...first.draft, text: "in progress" } };
  const reconnectedStreaming = reduceHostMessage(withDraft, {
    type: "init",
    state: { sessionId: "s1", isStreaming: true, isCompacting: false, thinkingLevel: "low", messageCount: 0, pendingMessageCount: 0 },
    messages: [],
    models: [],
    thinkingLevels: ["low"],
    statuses: [],
    widgets: [],
    subagents: [],
    skills: [],
  });
  expect(reconnectedStreaming.editorFocusRequest).toBe(1);
  expect(reconnectedStreaming.draft.text).toBe("in progress");
  expect(reconnectedStreaming.runStartedAt).toBe(first.runStartedAt);

  const reconnectedDone = reduceHostMessage(reconnectedStreaming, {
    type: "init",
    state: { sessionId: "s1", isStreaming: false, isCompacting: false, thinkingLevel: "low", messageCount: 1, pendingMessageCount: 0 },
    messages: [],
    models: [],
    thinkingLevels: ["low"],
    statuses: [],
    widgets: [],
    subagents: [],
    skills: [],
  });
  expect(reconnectedDone.editorFocusRequest).toBe(1);
  expect(reconnectedDone.draft.text).toBe("in progress");
  expect(reconnectedDone.runStartedAt).toBeNull();
});

test("restore_draft still recovers text, files, and images after process_exit while other events remain ignored", () => {
  const existingImg = { id: "img-existing", type: "image" as const, name: "existing.png", data: "aaa", mimeType: "image/png" };
  const recoveredImg = { type: "image" as const, data: "bbb", mimeType: "image/jpeg" };
  const base = {
    ...initialSessionState,
    loaded: true,
    draft: {
      ...initialSessionState.draft,
      text: "existing",
      images: [existingImg],
      files: [{ id: "file-existing", name: "keep.ts", content: "export {};", size: 10 }],
    },
  };
  const restoreMsg = {
    type: "restore_draft" as const,
    text: `<attached_file name="notes.md">\nhello\n</attached_file>\n\nrecovered`,
    images: [recoveredImg],
  };

  // process_exit before restore_draft
  let afterExit = reduceHostMessage(base, { type: "process_exit", code: 1, signal: null });
  afterExit = reduceHostMessage(afterExit, restoreMsg);
  afterExit = reduceHostMessage(afterExit, { type: "rpc_event", event: { type: "agent_start" } });
  expect(afterExit.exited).toContain("code=1");
  expect(afterExit.isStreaming).toBe(false);
  expect(afterExit.draft.text).toBe("recovered\n\nexisting");
  expect(afterExit.draft.files.map((file) => file.name)).toEqual(["notes.md", "keep.ts"]);
  expect(afterExit.draft.images.map((img) => img.data)).toEqual(["bbb", "aaa"]);

  // restore_draft before process_exit
  let beforeExit = reduceHostMessage(base, restoreMsg);
  beforeExit = reduceHostMessage(beforeExit, { type: "process_exit", code: 1, signal: null });
  expect(beforeExit.exited).toContain("code=1");
  expect(beforeExit.draft.text).toBe("recovered\n\nexisting");
  expect(beforeExit.draft.files.map((file) => file.name)).toEqual(["notes.md", "keep.ts"]);
  expect(beforeExit.draft.images.map((img) => img.data)).toEqual(["bbb", "aaa"]);
});

test("background_tasks updates active tasks, persists across init, and clears on process_exit", () => {
  const task = { id: "bg_1", startedAt: 1000 };
  let state = reduceHostMessage(initialSessionState, {
    type: "init",
    state: { sessionId: "s1", isStreaming: false, isCompacting: false, thinkingLevel: "low", messageCount: 0, pendingMessageCount: 0 },
    messages: [],
    models: [],
    thinkingLevels: ["low"],
    statuses: [],
    widgets: [],
    subagents: [],
    backgroundTasks: [task],
    skills: [],
  });
  expect(state.backgroundTasks).toEqual([task]);

  state = reduceHostMessage(state, { type: "background_tasks", tasks: [] });
  expect(state.backgroundTasks).toEqual([]);

  state = reduceHostMessage(state, { type: "background_tasks", tasks: [task] });
  expect(state.backgroundTasks).toEqual([task]);

  state = reduceHostMessage(state, { type: "process_exit", code: 0, signal: null });
  expect(state.backgroundTasks).toEqual([]);
});

test("extractImages and imageSrc support both inline data and externalized image URLs", () => {
  const inlineImg = { type: "image" as const, mimeType: "image/png", data: "AQID" };
  const urlImg = { type: "image" as const, mimeType: "image/png", data: "", url: "/api/sessions/s1/images/0123456789abcdef0123456789abcdef" };
  const emptyImg = { type: "image" as const, mimeType: "image/png", data: "" };

  const extracted = extractImages([
    { type: "text", text: "hi" },
    inlineImg,
    urlImg,
    emptyImg,
  ]);
  expect(extracted).toEqual([inlineImg, urlImg]);
  expect(imageSrc(inlineImg)).toBe("data:image/png;base64,AQID");
  expect(imageSrc(urlImg)).toBe("/api/sessions/s1/images/0123456789abcdef0123456789abcdef");
});

test("messages_replaced swaps history to compacted projection while keeping streamingMsg, running toolRuns, and postCompactTokens", () => {
  const streamingMsg = { role: "assistant" as const, content: [{ type: "text" as const, text: "continuing..." }], timestamp: 4 };
  let state = reduceHostState(initialSessionState, {
    type: "init",
    state: { sessionId: "s1", isStreaming: true, isCompacting: false, thinkingLevel: "low", messageCount: 2, pendingMessageCount: 0 },
    messages: [
      { role: "user", content: "old turn", timestamp: 1 },
      { role: "assistant", content: [{ type: "toolCall", id: "old-call", name: "bash", arguments: {} }], timestamp: 2 },
      { role: "toolResult", toolCallId: "old-call", toolName: "bash", content: [{ type: "text", text: "old out" }], isError: false, timestamp: 3 },
    ],
    models: [],
    thinkingLevels: ["low"],
    statuses: [],
    widgets: [],
    subagents: [],
    skills: [],
  });
  state = reduceHostState(state, {
    type: "rpc_event",
    event: { type: "compaction_end", result: { summary: "compacted", tokensBefore: 5000, estimatedTokensAfter: 900 } },
  });
  state = reduceHostState(state, { type: "rpc_event", event: { type: "message_start", message: streamingMsg } });
  state = reduceHostState(state, { type: "rpc_event", event: { type: "tool_execution_start", toolCallId: "live-call", toolName: "bash", args: { command: "ls" } } });

  const replaced: AgentMessage[] = [
    { role: "compactionSummary", summary: "compacted", tokensBefore: 5000, timestamp: 10 },
    { role: "user", content: "kept turn", timestamp: 11 },
  ];
  const next = reduceHostState(state, { type: "messages_replaced", messages: replaced });
  expect(next.messages).toEqual(replaced);
  expect(next.streamingMsg).toEqual(streamingMsg);
  expect(next.postCompactTokens).toBe(900);
  expect(next.toolRuns.has("old-call")).toBe(false);
  expect(next.toolRuns.get("live-call")?.status).toBe("running");
});

test("compaction_end clears stale contextUsage tokens on success and errorMsg clears on next run or compaction", () => {
  let state = reduceHostState(initialSessionState, {
    type: "stats_update",
    stats: {
      userMessages: 2,
      assistantMessages: 2,
      toolCalls: 0,
      toolResults: 0,
      totalMessages: 4,
      tokens: { input: 1000, output: 200, cacheRead: 360000, cacheWrite: 0, total: 361200 },
      cost: 0.1,
      contextUsage: { tokens: 368287, contextWindow: 512000, percent: 71.9 },
    },
  });

  state = reduceHostState(state, {
    type: "rpc_event",
    event: { type: "compaction_end", aborted: false, errorMessage: "Compaction failed: Nothing to compact (session too small)" },
  });
  expect(state.errorMsg).toBe("Compaction failed: Nothing to compact (session too small)");
  expect(state.stats?.contextUsage?.tokens).toBe(368287);

  // Starting a new agent turn clears the stale error banner.
  const afterRunStart = reduceHostState(state, { type: "rpc_event", event: { type: "agent_start" } });
  expect(afterRunStart.errorMsg).toBeNull();

  // Starting a new compaction clears the stale error banner too.
  const afterCompactStart = reduceHostState(state, { type: "rpc_event", event: { type: "compaction_start" } });
  expect(afterCompactStart.errorMsg).toBeNull();

  // Successful compaction clears stale contextUsage tokens/percent until stats_update arrives.
  const afterCompactSuccess = reduceHostState(state, {
    type: "rpc_event",
    event: { type: "compaction_end", aborted: false, result: { summary: "summary", tokensBefore: 368287, estimatedTokensAfter: 18000 } },
  });
  expect(afterCompactSuccess.errorMsg).toBeNull();
  expect(afterCompactSuccess.postCompactTokens).toBe(18000);
  expect(afterCompactSuccess.stats?.contextUsage).toEqual({ tokens: null, contextWindow: 512000, percent: null });
});
