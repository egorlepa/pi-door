import { expect, test } from "bun:test";
import type { AgentMessage } from "../protocol";
import { buildToolRunsFromMessages, canSubmit, formatModelDisplayName, getActivityLabel, initialSessionState, normalizeModelChangeMessages, reduceSessionMessage } from "../session-state";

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
  let state = reduceSessionMessage(initialSessionState, {
    type: "rpc_event",
    event: { type: "agent_start" },
  });
  state = reduceSessionMessage(state, {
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

  state = reduceSessionMessage(state, {
    type: "rpc_event",
    event: { type: "tool_execution_start", toolCallId: "tc-2", toolName: "bash", args: { command: "sleep 5" } },
  });
  state = reduceSessionMessage(state, {
    type: "rpc_event",
    event: { type: "agent_settled", aborted: true },
  });
  expect(state.toolRuns.get("tc-2")?.status).toBe("stopped");
  expect(state.isStreaming).toBe(false);

  state = reduceSessionMessage(state, {
    type: "rpc_event",
    event: { type: "tool_execution_start", toolCallId: "tc-crash", toolName: "bash", args: {} },
  });
  state = reduceSessionMessage(state, { type: "process_exit", code: 1, signal: null });
  expect(state.toolRuns.get("tc-crash")?.status).toBe("error");
});

test("init requests editor focus only on initial load and preserves draft and timer across reconnect", () => {
  const first = reduceSessionMessage(initialSessionState, {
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
  const reconnectedStreaming = reduceSessionMessage(withDraft, {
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

  const reconnectedDone = reduceSessionMessage(reconnectedStreaming, {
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
  let afterExit = reduceSessionMessage(base, { type: "process_exit", code: 1, signal: null });
  afterExit = reduceSessionMessage(afterExit, restoreMsg);
  afterExit = reduceSessionMessage(afterExit, { type: "rpc_event", event: { type: "agent_start" } });
  expect(afterExit.exited).toContain("code=1");
  expect(afterExit.isStreaming).toBe(false);
  expect(afterExit.draft.text).toBe("recovered\n\nexisting");
  expect(afterExit.draft.files.map((file) => file.name)).toEqual(["notes.md", "keep.ts"]);
  expect(afterExit.draft.images.map((img) => img.data)).toEqual(["bbb", "aaa"]);
  expect(afterExit.editorFocusRequest).toBe(base.editorFocusRequest + 1);

  // restore_draft before process_exit
  let beforeExit = reduceSessionMessage(base, restoreMsg);
  beforeExit = reduceSessionMessage(beforeExit, { type: "process_exit", code: 1, signal: null });
  expect(beforeExit.exited).toContain("code=1");
  expect(beforeExit.draft.text).toBe("recovered\n\nexisting");
  expect(beforeExit.draft.files.map((file) => file.name)).toEqual(["notes.md", "keep.ts"]);
  expect(beforeExit.draft.images.map((img) => img.data)).toEqual(["bbb", "aaa"]);
});

test("messages_replaced swaps history to compacted projection while keeping streamingMsg, running toolRuns, and postCompactTokens", () => {
  const streamingMsg = { role: "assistant" as const, content: [{ type: "text" as const, text: "continuing..." }], timestamp: 4 };
  let state = reduceSessionMessage(initialSessionState, {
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
  state = reduceSessionMessage(state, {
    type: "rpc_event",
    event: { type: "compaction_end", result: { summary: "compacted", tokensBefore: 5000, estimatedTokensAfter: 900 } },
  });
  state = reduceSessionMessage(state, { type: "rpc_event", event: { type: "message_start", message: streamingMsg } });
  state = reduceSessionMessage(state, { type: "rpc_event", event: { type: "tool_execution_start", toolCallId: "live-call", toolName: "bash", args: { command: "ls" } } });

  const replaced: AgentMessage[] = [
    { role: "compactionSummary", summary: "compacted", tokensBefore: 5000, timestamp: 10 },
    { role: "user", content: "kept turn", timestamp: 11 },
  ];
  const next = reduceSessionMessage(state, { type: "messages_replaced", messages: replaced });
  expect(next.messages).toEqual(replaced);
  expect(next.streamingMsg).toEqual(streamingMsg);
  expect(next.postCompactTokens).toBe(900);
  expect(next.toolRuns.has("old-call")).toBe(false);
  expect(next.toolRuns.get("live-call")?.status).toBe("running");
});

test("compaction_end clears stale contextUsage tokens on success and errorMsg clears on next run or compaction", () => {
  let state = reduceSessionMessage(initialSessionState, {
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

  state = reduceSessionMessage(state, {
    type: "rpc_event",
    event: { type: "compaction_end", aborted: false, errorMessage: "Compaction failed: Nothing to compact (session too small)" },
  });
  expect(state.errorMsg).toBe("Compaction failed: Nothing to compact (session too small)");
  expect(state.stats?.contextUsage?.tokens).toBe(368287);

  // Starting a new agent turn clears the stale error banner.
  const afterRunStart = reduceSessionMessage(state, { type: "rpc_event", event: { type: "agent_start" } });
  expect(afterRunStart.errorMsg).toBeNull();

  // Starting a new compaction clears the stale error banner too.
  const afterCompactStart = reduceSessionMessage(state, { type: "rpc_event", event: { type: "compaction_start" } });
  expect(afterCompactStart.errorMsg).toBeNull();

  // Successful compaction clears stale contextUsage tokens/percent until stats_update arrives.
  const afterCompactSuccess = reduceSessionMessage(state, {
    type: "rpc_event",
    event: { type: "compaction_end", aborted: false, result: { summary: "summary", tokensBefore: 368287, estimatedTokensAfter: 18000 } },
  });
  expect(afterCompactSuccess.errorMsg).toBeNull();
  expect(afterCompactSuccess.postCompactTokens).toBe(18000);
  expect(afterCompactSuccess.stats?.contextUsage).toEqual({ tokens: null, contextWindow: 512000, percent: null });
});

test("live state_update model switches insert, collapse, and revert dividers appropriately", () => {
  const modelA = { provider: "acme", id: "vendor/model-alpha", name: "Model Alpha" };
  const modelB = { provider: "acme", id: "vendor/model-beta", name: "Model Beta" };
  const modelC = { provider: "acme", id: "vendor/model-gamma", name: "Model Gamma" };

  // Empty session: picking another model before any message does not emit a divider.
  let state = reduceSessionMessage(initialSessionState, {
    type: "init",
    state: { sessionId: "s1", model: modelA, thinkingLevel: "high", isStreaming: false, isCompacting: false, messageCount: 0, pendingMessageCount: 0 },
    messages: [],
    models: [modelA, modelB, modelC],
    thinkingLevels: ["low", "high"],
    statuses: [],
    widgets: [],
    subagents: [],
    skills: [],
  });
  state = reduceSessionMessage(state, {
    type: "state_update",
    state: { sessionId: "s1", model: modelB, thinkingLevel: "high", isStreaming: false, isCompacting: false, messageCount: 0, pendingMessageCount: 0 },
  });
  expect(state.messages).toEqual([]);

  // After a conversation turn on model B, switching to model C appends a divider.
  state = reduceSessionMessage(state, {
    type: "rpc_event",
    event: { type: "message_end", message: { role: "user", content: "hi", timestamp: 1 } },
  });
  state = reduceSessionMessage(state, {
    type: "rpc_event",
    event: { type: "message_end", message: { role: "assistant", provider: modelB.provider, model: modelB.id, content: [{ type: "text", text: "hello" }], timestamp: 2 } },
  });
  state = reduceSessionMessage(state, {
    type: "state_update",
    state: { sessionId: "s1", model: modelC, thinkingLevel: "high", isStreaming: false, isCompacting: false, messageCount: 2, pendingMessageCount: 0 },
  });
  expect(state.messages.map((m) => m.role)).toEqual(["user", "assistant", "modelChange"]);
  expect(state.messages[2]).toMatchObject({ role: "modelChange", modelId: modelC.id, modelName: "Model Gamma" });

  // Switching again before sending replaces the trailing divider instead of stacking.
  state = reduceSessionMessage(state, {
    type: "state_update",
    state: { sessionId: "s1", model: modelA, thinkingLevel: "high", isStreaming: false, isCompacting: false, messageCount: 2, pendingMessageCount: 0 },
  });
  expect(state.messages.map((m) => m.role)).toEqual(["user", "assistant", "modelChange"]);
  expect(state.messages[2]).toMatchObject({ role: "modelChange", modelId: modelA.id, modelName: "Model Alpha" });

  // Switching back to the established model removes the trailing divider.
  state = reduceSessionMessage(state, {
    type: "state_update",
    state: { sessionId: "s1", model: modelB, thinkingLevel: "high", isStreaming: false, isCompacting: false, messageCount: 2, pendingMessageCount: 0 },
  });
  expect(state.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
});

test("model switch during streaming defers divider until the in-flight assistant message finishes", () => {
  const modelA = { provider: "acme", id: "vendor/model-alpha", name: "Model Alpha" };
  const modelB = { provider: "acme", id: "vendor/model-beta", name: "Model Beta" };

  let state = reduceSessionMessage(initialSessionState, {
    type: "init",
    state: { sessionId: "s1", model: modelA, thinkingLevel: "high", isStreaming: false, isCompacting: false, messageCount: 1, pendingMessageCount: 0 },
    messages: [{ role: "user", content: "hello", timestamp: 1 }],
    models: [modelA, modelB],
    thinkingLevels: ["high"],
    statuses: [],
    widgets: [],
    subagents: [],
    skills: [],
  });

  state = reduceSessionMessage(state, {
    type: "rpc_event",
    event: { type: "message_start", message: { role: "assistant", provider: modelA.provider, model: modelA.id, content: [], timestamp: 2 } },
  });
  state = reduceSessionMessage(state, {
    type: "state_update",
    state: { sessionId: "s1", model: modelB, thinkingLevel: "high", isStreaming: true, isCompacting: false, messageCount: 1, pendingMessageCount: 0 },
  });
  // Not inserted ahead of the currently streaming assistant message.
  expect(state.messages.map((m) => m.role)).toEqual(["user"]);
  expect(state.pendingModelChange?.modelId).toBe(modelB.id);

  // When the streaming message finishes on model A, the divider appears right after it.
  state = reduceSessionMessage(state, {
    type: "rpc_event",
    event: {
      type: "message_end",
      message: { role: "assistant", provider: modelA.provider, model: modelA.id, content: [{ type: "text", text: "from A" }], stopReason: "stop", timestamp: 2 },
    },
  });
  expect(state.pendingModelChange).toBeNull();
  expect(state.messages.map((m) => m.role)).toEqual(["user", "assistant", "modelChange"]);
  expect(state.messages[2]).toMatchObject({ role: "modelChange", modelId: modelB.id, modelName: "Model Beta" });
});

test("out-of-band model switch on message_end inserts divider once without duplicating on late state_update", () => {
  const modelA = { provider: "acme", id: "vendor/model-alpha", name: "Model Alpha" };
  const modelB = { provider: "acme", id: "vendor/model-beta", name: "Model Beta" };

  let state = reduceSessionMessage(initialSessionState, {
    type: "init",
    state: { sessionId: "s1", model: modelA, thinkingLevel: "high", isStreaming: false, isCompacting: false, messageCount: 2, pendingMessageCount: 0 },
    messages: [
      { role: "user", content: "q1", timestamp: 1 },
      { role: "assistant", provider: modelA.provider, model: modelA.id, content: [{ type: "text", text: "a1" }], timestamp: 2 },
      { role: "user", content: "q2", timestamp: 3 },
    ],
    models: [modelA, modelB],
    thinkingLevels: ["high"],
    statuses: [],
    widgets: [],
    subagents: [],
    skills: [],
  });

  state = reduceSessionMessage(state, {
    type: "rpc_event",
    event: {
      type: "message_end",
      message: { role: "assistant", provider: modelB.provider, model: modelB.id, content: [{ type: "text", text: "a2" }], stopReason: "stop", timestamp: 4 },
    },
  });
  expect(state.messages.map((m) => m.role)).toEqual(["user", "assistant", "user", "modelChange", "assistant"]);
  expect(state.messages[3]).toMatchObject({ role: "modelChange", modelId: modelB.id, modelName: "Model Beta" });

  // Late state_update syncing currentModel to model B must not append a duplicate divider.
  state = reduceSessionMessage(state, {
    type: "state_update",
    state: { sessionId: "s1", model: modelB, thinkingLevel: "high", isStreaming: false, isCompacting: false, messageCount: 4, pendingMessageCount: 0 },
  });
  expect(state.messages.map((m) => m.role)).toEqual(["user", "assistant", "user", "modelChange", "assistant"]);
});

test("normalizeModelChangeMessages and formatModelDisplayName handle initial changes, mid-stream ordering, and name fallbacks", () => {
  const models = [
    { provider: "acme", id: "vendor/model-alpha", name: "Model Alpha" },
    { provider: "acme", id: "vendor/model-beta", name: "Model Beta" },
  ];
  expect(formatModelDisplayName({ provider: "acme", modelId: "vendor/model-beta" }, models)).toBe("Model Beta");
  expect(formatModelDisplayName({ provider: "acme", modelId: "vendor/removed/old-model-v1" }, models)).toBe("old-model-v1");

  const normalized = normalizeModelChangeMessages(
    [
      { role: "modelChange", provider: "acme", modelId: "vendor/model-alpha", timestamp: 1 },
      { role: "user", content: "hi", timestamp: 2 },
      // Mid-stream switch recorded right before the previous model's assistant message landed.
      { role: "modelChange", provider: "acme", modelId: "vendor/model-beta", timestamp: 3 },
      { role: "assistant", provider: "acme", model: "vendor/model-alpha", content: [{ type: "text", text: "still alpha" }], timestamp: 4 },
      { role: "user", content: "next", timestamp: 5 },
      { role: "assistant", provider: "acme", model: "vendor/model-beta", content: [{ type: "text", text: "now beta" }], timestamp: 6 },
    ],
    { models },
  );

  expect(normalized.map((m) => m.role)).toEqual(["user", "assistant", "modelChange", "user", "assistant"]);
  expect(normalized[2]).toMatchObject({ role: "modelChange", modelId: "vendor/model-beta", modelName: "Model Beta" });
});

test("compaction_end appends compactionPoint for non-empty transcripts and trailing model switches stay after it", () => {
  const modelA = { provider: "acme", id: "vendor/model-alpha", name: "Model Alpha" };
  const modelB = { provider: "acme", id: "vendor/model-beta", name: "Model Beta" };
  let state = reduceSessionMessage(initialSessionState, {
    type: "init",
    state: { sessionId: "s1", model: modelA, thinkingLevel: "low", isStreaming: false, isCompacting: false, messageCount: 2, pendingMessageCount: 0 },
    messages: [
      { role: "user", content: "hello", timestamp: 1 },
      { role: "assistant", provider: modelA.provider, model: modelA.id, content: [{ type: "text", text: "hi" }], timestamp: 2 },
    ],
    models: [modelA, modelB],
    thinkingLevels: ["low"],
    statuses: [],
    widgets: [],
    subagents: [],
    skills: [],
  });

  state = reduceSessionMessage(state, {
    type: "rpc_event",
    event: { type: "compaction_end", aborted: false, result: { summary: "sum", tokensBefore: 42000, estimatedTokensAfter: 5000 } },
  });
  expect(state.messages.map((m) => m.role)).toEqual(["user", "assistant", "compactionPoint"]);
  expect(state.messages[2]).toMatchObject({ role: "compactionPoint", tokensBefore: 42000 });

  // Switching models after compaction appends a modelChange after compactionPoint and reverts cleanly.
  state = reduceSessionMessage(state, {
    type: "state_update",
    state: { sessionId: "s1", model: modelB, thinkingLevel: "low", isStreaming: false, isCompacting: false, messageCount: 2, pendingMessageCount: 0 },
  });
  expect(state.messages.map((m) => m.role)).toEqual(["user", "assistant", "compactionPoint", "modelChange"]);

  state = reduceSessionMessage(state, {
    type: "state_update",
    state: { sessionId: "s1", model: modelA, thinkingLevel: "low", isStreaming: false, isCompacting: false, messageCount: 2, pendingMessageCount: 0 },
  });
  expect(state.messages.map((m) => m.role)).toEqual(["user", "assistant", "compactionPoint"]);
});

test("session_lifecycle transitions disable submission on archive without setting exited, and restore on reopen", () => {
  let state = reduceSessionMessage(initialSessionState, {
    type: "init",
    state: {
      thinkingLevel: "high",
      isStreaming: false,
      isCompacting: false,
      sessionId: "s-life",
      messageCount: 1,
      pendingMessageCount: 0,
    },
    messages: [{ role: "user", content: "hi", timestamp: 1 }],
    models: [],
    thinkingLevels: ["low", "high"],
    statuses: [],
    widgets: [],
    subagents: [{ ref: "a1", name: "worker", status: "running", turns: 1, tokens: 10, startedAt: 1, activeMs: 0 }],
    backgroundTasks: [{ id: "bg1", startedAt: 1 }],
    skills: [],
    lifecycle: "active",
  });
  state = { ...state, draft: { ...state.draft, text: "next prompt" } };
  expect(state.lifecycle).toBe("active");
  expect(canSubmit(state)).toBe(true);

  const archived = reduceSessionMessage(state, {
    type: "session_lifecycle",
    lifecycle: "archived",
    reason: "PR merged",
  });
  expect(archived.lifecycle).toBe("archived");
  expect(archived.archiveReason).toBe("PR merged");
  expect(archived.exited).toBeNull();
  expect(archived.isStreaming).toBe(false);
  expect(archived.subagents).toEqual([]);
  expect(archived.backgroundTasks).toEqual([]);
  expect(canSubmit(archived)).toBe(false);

  const reopened = reduceSessionMessage(archived, {
    type: "init",
    state: {
      thinkingLevel: "high",
      isStreaming: false,
      isCompacting: false,
      sessionId: "s-life",
      messageCount: 1,
      pendingMessageCount: 0,
    },
    messages: [{ role: "user", content: "hi", timestamp: 1 }],
    models: [],
    thinkingLevels: ["low", "high"],
    statuses: [],
    widgets: [],
    subagents: [],
    backgroundTasks: [],
    skills: [],
    lifecycle: "active",
  });
  expect(reopened.lifecycle).toBe("active");
  expect(reopened.archiveReason).toBeUndefined();
  expect(canSubmit(reopened)).toBe(true);
});

test("subagent read-only view disables submit, marks trailing pending toolCalls as running, and updates on subagent_view_update", () => {
  const subMeta = {
    parentId: "parent-1",
    parentTitle: "Main task",
    id: "sub-1",
    ref: "sub111",
    name: "fixer",
    model: "magpie/gemini-4-neon",
    status: "running" as const,
    currentTool: "bash: bun test",
    turns: 1,
    tokens: 1200,
    startedAt: 1000,
    activeMs: 500,
    runStartedAt: 2000,
  };
  let state = reduceSessionMessage(initialSessionState, {
    type: "init",
    state: {
      thinkingLevel: "high",
      isStreaming: true,
      isCompacting: false,
      sessionId: "sub-1",
      sessionName: "fixer",
      messageCount: 2,
      pendingMessageCount: 0,
    },
    messages: [
      { role: "user", content: "Fix bug", timestamp: 10 },
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "tc-1", name: "bash", arguments: { command: "bun test" } }],
        timestamp: 20,
      },
    ],
    models: [],
    thinkingLevels: [],
    statuses: [],
    widgets: [],
    subagents: [],
    backgroundTasks: [],
    skills: [],
    lifecycle: "active",
    subagent: subMeta,
  });

  state = { ...state, draft: { ...state.draft, text: "should not send" } };
  expect(state.subagentView).toEqual(subMeta);
  expect(state.editorFocusRequest).toBe(0);
  expect(state.isStreaming).toBe(true);
  expect(state.runStartedAt).toBe(2000);
  expect(state.toolRuns.get("tc-1")?.status).toBe("running");
  expect(getActivityLabel(state)).toBe("Running bash: bun test...");
  expect(canSubmit(state)).toBe(false);

  state = reduceSessionMessage(state, {
    type: "messages_replaced",
    messages: [
      ...state.messages,
      { role: "toolResult", toolCallId: "tc-1", toolName: "bash", content: [{ type: "text", text: "ok" }], isError: false, timestamp: 30 },
      { role: "assistant", content: [{ type: "toolCall", id: "tc-2", name: "read", arguments: { path: "a.ts" } }], timestamp: 40 },
    ],
  });
  expect(state.toolRuns.get("tc-1")?.status).toBe("done");
  expect(state.toolRuns.get("tc-2")?.status).toBe("running");

  state = reduceSessionMessage(state, {
    type: "subagent_view_update",
    subagent: { ...subMeta, status: "idle", currentTool: undefined, runStartedAt: undefined, turns: 2, activeMs: 3500 },
  });
  expect(state.isStreaming).toBe(false);
  expect(state.runStartedAt).toBeNull();
  expect(state.toolRuns.get("tc-2")?.status).toBe("done");
  expect(getActivityLabel(state)).toBeNull();
  expect(canSubmit(state)).toBe(false);
});

test("ui_notice warning persists across agent_start, deduplicates, and clears on init", () => {
  let state = reduceSessionMessage(initialSessionState, {
    type: "ui_notice",
    level: "warning",
    message: "Auto-title failed (local/qwen): connection refused",
  });
  expect(state.warnings).toEqual(["Auto-title failed (local/qwen): connection refused"]);
  expect(state.errorMsg).toBeNull();

  // Duplicate warning is ignored.
  state = reduceSessionMessage(state, {
    type: "ui_notice",
    level: "warning",
    message: "Auto-title failed (local/qwen): connection refused",
  });
  expect(state.warnings).toHaveLength(1);

  // Starting a turn clears errorMsg but keeps warnings visible.
  state = reduceSessionMessage(state, { type: "rpc_event", event: { type: "agent_start" } });
  expect(state.warnings).toEqual(["Auto-title failed (local/qwen): connection refused"]);

  // Error notice sets errorMsg without adding to warnings.
  state = reduceSessionMessage(state, { type: "ui_notice", level: "error", message: "Rate limited" });
  expect(state.errorMsg).toBe("Rate limited");
  expect(state.warnings).toHaveLength(1);

  // Re-init clears stale warnings.
  state = reduceSessionMessage(state, {
    type: "init",
    state: { thinkingLevel: "off", isStreaming: false, isCompacting: false, sessionId: "s1", messageCount: 0, pendingMessageCount: 0 },
    messages: [],
    models: [],
    thinkingLevels: [],
    statuses: [],
    widgets: [],
    subagents: [],
    skills: [],
    lifecycle: "active",
  });
  expect(state.warnings).toEqual([]);
});
