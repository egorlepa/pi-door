import { expect, test } from "bun:test";
import type { AgentMessage, SessionEvent, WireEntry } from "../protocol";
import { draftFromQueue, buildToolRunsFromMessages, canSubmit, canTriggerComposerAction, composeActionMessage, computeCacheHit, describeToolName, entriesToMessages, formatModelDisplayName, getActivityLabel, initialSessionState, readStreamedArgs, reduceSessionMessage, reduceWireEvent } from "../session-state";

const wireEv = (seq: number, payload: SessionEvent["payload"], ts = 1000 + seq): SessionEvent => ({
  sessionId: "s1", seq, ts, payload,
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

test("live aborted assistant entry and turn_ended mark unfinished tool calls as stopped, not error", () => {
  let state = reduceSessionMessage(initialSessionState, {
    type: "wire_event",
    event: wireEv(1, { type: "turn_started", entryId: "e-1" }, 10),
  });
  state = reduceSessionMessage(state, {
    type: "wire_event",
    event: wireEv(2, {
      type: "entry_appended",
      entry: {
        id: "e-1", sessionId: "s1", seq: 2, createdAt: 10,
        payload: {
          kind: "assistant",
          stopReason: "aborted",
          errorMessage: "OpenAI Responses stream ended before a terminal response event",
          content: [{ type: "toolCall", id: "tc-1", name: "bash", arguments: { command: "sleep 10" } }],
        },
      },
    }, 10),
  });
  expect(state.toolRuns.get("tc-1")?.status).toBe("stopped");

  state = reduceSessionMessage(state, {
    type: "wire_event",
    event: wireEv(3, { type: "tool_started", toolCallId: "tc-2", toolName: "bash", args: { command: "sleep 5" } }, 12),
  });
  state = reduceSessionMessage(state, {
    type: "wire_event",
    event: wireEv(4, { type: "turn_ended", entryId: "e-2", stopReason: "aborted", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }, 15),
  });
  expect(state.toolRuns.get("tc-2")?.status).toBe("stopped");
  expect(state.isStreaming).toBe(false);
});

test("init requests editor focus only on initial load and preserves draft and timer across reconnect", () => {
  const first = reduceSessionMessage(initialSessionState, {
    type: "init",
    state: { sessionId: "s1", isStreaming: true, isCompacting: false, thinkingLevel: "low", messageCount: 0, pendingMessageCount: 0 },
    messages: [], models: [], thinkingLevels: ["low"], statuses: [], widgets: [], subagents: [], skills: [],
  });
  expect(first.loaded).toBe(true);
  expect(first.editorFocusRequest).toBe(1);
  expect(first.runStartedAt).not.toBeNull();

  const withDraft = { ...first, draft: { ...first.draft, text: "in progress" } };
  const reconnectedStreaming = reduceSessionMessage(withDraft, {
    type: "init",
    state: { sessionId: "s1", isStreaming: true, isCompacting: false, thinkingLevel: "low", messageCount: 0, pendingMessageCount: 0 },
    messages: [], models: [], thinkingLevels: ["low"], statuses: [], widgets: [], subagents: [], skills: [],
  });
  expect(reconnectedStreaming.editorFocusRequest).toBe(1);
  expect(reconnectedStreaming.draft.text).toBe("in progress");
  expect(reconnectedStreaming.runStartedAt).toBe(first.runStartedAt);

  const reconnectedDone = reduceSessionMessage(reconnectedStreaming, {
    type: "init",
    state: { sessionId: "s1", isStreaming: false, isCompacting: false, thinkingLevel: "low", messageCount: 1, pendingMessageCount: 0 },
    messages: [], models: [], thinkingLevels: ["low"], statuses: [], widgets: [], subagents: [], skills: [],
  });
  expect(reconnectedDone.editorFocusRequest).toBe(1);
  expect(reconnectedDone.draft.text).toBe("in progress");
  expect(reconnectedDone.runStartedAt).toBeNull();
});

test("restore_draft recovers text, files, and images prepended ahead of existing draft", () => {
  const existingImg = { id: "img-existing", type: "image" as const, name: "existing.png", data: "aaa", mimeType: "image/png" };
  const recoveredImg = { type: "image" as const, data: "bbb", mimeType: "image/png" };
  const base = {
    ...initialSessionState,
    loaded: true,
    draft: {
      text: "new typing",
      images: [existingImg],
      files: [{ id: "file-existing", name: "keep.ts", content: "export const x = 1;", size: 19 }],
      decodingCount: 0,
      generation: 1,
    },
  };
  const restored = reduceSessionMessage(base, {
    type: "restore_draft",
    text: 'original prompt\n\n<attached_file name="notes.md">\nhello\n</attached_file>',
    images: [recoveredImg],
  });
  expect(restored.draft.text).toBe("original prompt\n\nnew typing");
  expect(restored.draft.files.map((f) => f.name)).toEqual(["notes.md", "keep.ts"]);
  expect(restored.draft.images.map((i) => i.data)).toEqual(["bbb", "aaa"]);
});

test("messages taken back from the queue become one draft with their files, images and skill command", () => {
  const image = { type: "image" as const, data: "bbb", mimeType: "image/png" };
  const taken = draftFromQueue([
    { id: "q1", text: "first", files: [{ name: "a.md", content: "A" }] },
    { id: "q2", text: "the plan", skill: { name: "grilling", location: "/s", content: "body" }, images: [image] },
  ]);
  expect(taken).toEqual({ text: "first\n\n/grilling the plan", files: [{ name: "a.md", content: "A" }], images: [image] });
  const restored = reduceSessionMessage({ ...initialSessionState, draft: { ...initialSessionState.draft, text: "typing" } }, { type: "restore_draft", ...taken });
  expect(restored.draft.text).toBe("first\n\n/grilling the plan\n\ntyping");
  expect(restored.draft.files.map((f) => f.name)).toEqual(["a.md"]);
  expect(restored.draft.images.map((i) => i.data)).toEqual(["bbb"]);
});

test("messages_replaced swaps history to compacted projection while keeping streamingMsg and running toolRuns", () => {
  let state = reduceSessionMessage(initialSessionState, {
    type: "init",
    state: { sessionId: "s1", isStreaming: true, isCompacting: false, thinkingLevel: "low", messageCount: 2, pendingMessageCount: 0 },
    messages: [
      { role: "user", content: "old turn", timestamp: 1 },
      { role: "assistant", content: [{ type: "toolCall", id: "old-call", name: "bash", arguments: {} }], timestamp: 2 },
      { role: "toolResult", toolCallId: "old-call", toolName: "bash", content: [{ type: "text", text: "old out" }], isError: false, timestamp: 3 },
    ],
    models: [], thinkingLevels: ["low"], statuses: [], widgets: [], subagents: [], skills: [],
  });
  state = reduceSessionMessage(state, {
    type: "wire_event",
    event: wireEv(1, { type: "turn_started", entryId: "e-live" }, 4),
  });
  state = reduceSessionMessage(state, {
    type: "wire_event",
    event: wireEv(2, { type: "content_delta", entryId: "e-live", blockIndex: 0, delta: { deltaType: "text", text: "continuing..." } }, 4),
  });
  state = reduceSessionMessage(state, {
    type: "wire_event",
    event: wireEv(3, { type: "tool_started", toolCallId: "live-call", toolName: "bash", args: { command: "ls" } }, 5),
  });
  const streamingMsg = state.streamingMsg;

  const replaced: AgentMessage[] = [
    { role: "compactionSummary", summary: "compacted", tokensBefore: 5000, timestamp: 10 },
    { role: "user", content: "kept turn", timestamp: 11 },
  ];
  const next = reduceSessionMessage(state, { type: "messages_replaced", messages: replaced });
  expect(next.messages).toEqual(replaced);
  expect(next.streamingMsg).toEqual(streamingMsg);
  expect(next.toolRuns.has("old-call")).toBe(false);
  expect(next.toolRuns.get("live-call")?.status).toBe("running");
});

test("compaction_state clears stale contextUsage tokens on success and errorMsg clears on next run or compaction", () => {
  let state = reduceSessionMessage(initialSessionState, {
    type: "stats_update",
    stats: {
      userMessages: 2, assistantMessages: 2, toolCalls: 0, toolResults: 0, totalMessages: 4,
      tokens: { input: 1000, output: 200, cacheRead: 360000, cacheWrite: 0, total: 361200 },
      cost: 0.1,
      contextUsage: { tokens: 368287, contextWindow: 512000, percent: 71.9 },
    },
  });

  state = reduceSessionMessage(state, {
    type: "wire_event",
    event: wireEv(1, { type: "compaction_state", active: false, error: "Compaction failed: Nothing to compact (session too small)" }),
  });
  expect(state.errorMsg).toBe("Compaction failed: Nothing to compact (session too small)");
  expect(state.stats?.contextUsage?.tokens).toBe(368287);

  const afterRunStart = reduceSessionMessage(state, {
    type: "wire_event",
    event: wireEv(2, { type: "turn_started", entryId: "e-next" }),
  });
  expect(afterRunStart.errorMsg).toBeNull();

  const afterCompactStart = reduceSessionMessage(state, {
    type: "wire_event",
    event: wireEv(3, { type: "compaction_state", active: true }),
  });
  expect(afterCompactStart.errorMsg).toBeNull();

  const afterCompactSuccess = reduceSessionMessage(state, {
    type: "wire_event",
    event: wireEv(4, { type: "compaction_state", active: false }),
  });
  expect(afterCompactSuccess.errorMsg).toBeNull();
  expect(afterCompactSuccess.stats?.contextUsage).toEqual({ tokens: null, contextWindow: 512000, percent: null });
});

test("live state_update model switches insert, collapse, and revert dividers appropriately", () => {
  const modelA = { provider: "acme", id: "vendor/model-alpha", name: "Model Alpha" };
  const modelB = { provider: "acme", id: "vendor/model-beta", name: "Model Beta" };
  const modelC = { provider: "acme", id: "vendor/model-gamma", name: "Model Gamma" };

  let state = reduceSessionMessage(initialSessionState, {
    type: "init",
    state: { sessionId: "s1", model: modelA, thinkingLevel: "high", isStreaming: false, isCompacting: false, messageCount: 0, pendingMessageCount: 0 },
    messages: [], models: [modelA, modelB, modelC], thinkingLevels: ["low", "high"], statuses: [], widgets: [], subagents: [], skills: [],
  });
  state = reduceSessionMessage(state, {
    type: "state_update",
    state: { sessionId: "s1", model: modelB, thinkingLevel: "high", isStreaming: false, isCompacting: false, messageCount: 0, pendingMessageCount: 0 },
  });
  expect(state.messages).toEqual([]);

  state = reduceSessionMessage(state, {
    type: "wire_event",
    event: wireEv(1, { type: "entry_appended", entry: { id: "u1", sessionId: "s1", seq: 1, createdAt: 1, payload: { kind: "user", content: [{ type: "text", text: "hi" }] } } }),
  });
  state = reduceSessionMessage(state, {
    type: "wire_event",
    event: wireEv(2, { type: "entry_appended", entry: { id: "a1", sessionId: "s1", seq: 2, createdAt: 2, payload: { kind: "assistant", provider: modelB.provider, model: modelB.id, content: [{ type: "text", text: "hello" }] } } }),
  });
  state = reduceSessionMessage(state, {
    type: "state_update",
    state: { sessionId: "s1", model: modelC, thinkingLevel: "high", isStreaming: false, isCompacting: false, messageCount: 2, pendingMessageCount: 0 },
  });
  expect(state.messages.map((m) => m.role)).toEqual(["user", "assistant", "modelChange"]);
  expect(state.messages[2]).toMatchObject({ role: "modelChange", modelId: modelC.id, modelName: "Model Gamma" });

  state = reduceSessionMessage(state, {
    type: "state_update",
    state: { sessionId: "s1", model: modelA, thinkingLevel: "high", isStreaming: false, isCompacting: false, messageCount: 2, pendingMessageCount: 0 },
  });
  expect(state.messages.map((m) => m.role)).toEqual(["user", "assistant", "modelChange"]);
  expect(state.messages[2]).toMatchObject({ role: "modelChange", modelId: modelA.id, modelName: "Model Alpha" });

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
    models: [modelA, modelB], thinkingLevels: ["high"], statuses: [], widgets: [], subagents: [], skills: [],
  });
  state = reduceSessionMessage(state, {
    type: "wire_event",
    event: wireEv(1, { type: "turn_started", entryId: "e-a" }, 2),
  });
  state = reduceSessionMessage(state, {
    type: "state_update",
    state: { sessionId: "s1", model: modelB, thinkingLevel: "high", isStreaming: true, isCompacting: false, messageCount: 1, pendingMessageCount: 0 },
  });
  expect(state.messages.map((m) => m.role)).toEqual(["user"]);
  expect(state.pendingModelChange?.modelId).toBe(modelB.id);

  state = reduceSessionMessage(state, {
    type: "wire_event",
    event: wireEv(2, {
      type: "entry_appended",
      entry: {
        id: "e-a", sessionId: "s1", seq: 2, createdAt: 2,
        payload: { kind: "assistant", provider: modelA.provider, model: modelA.id, content: [{ type: "text", text: "from A" }], stopReason: "end_turn" },
      },
    }, 2),
  });
  expect(state.pendingModelChange).toBeNull();
  expect(state.messages.map((m) => m.role)).toEqual(["user", "assistant", "modelChange"]);
  expect(state.messages[2]).toMatchObject({ role: "modelChange", modelId: modelB.id, modelName: "Model Beta" });
});

test("out-of-band model switch on entry_appended inserts divider once without duplicating on late state_update", () => {
  const modelA = { provider: "acme", id: "vendor/model-alpha", name: "Model Alpha" };
  const modelB = { provider: "acme", id: "vendor/model-beta", name: "Model Beta" };

  let state = reduceSessionMessage(initialSessionState, {
    type: "init",
    state: { sessionId: "s1", model: modelA, thinkingLevel: "high", isStreaming: false, isCompacting: false, messageCount: 3, pendingMessageCount: 0 },
    messages: [
      { role: "user", content: "q1", timestamp: 1 },
      { role: "assistant", provider: modelA.provider, model: modelA.id, content: [{ type: "text", text: "a1" }], timestamp: 2 },
      { role: "user", content: "q2", timestamp: 3 },
    ],
    models: [modelA, modelB], thinkingLevels: ["high"], statuses: [], widgets: [], subagents: [], skills: [],
  });

  state = reduceSessionMessage(state, {
    type: "wire_event",
    event: wireEv(1, {
      type: "entry_appended",
      entry: {
        id: "e-b", sessionId: "s1", seq: 1, createdAt: 4,
        payload: { kind: "assistant", provider: modelB.provider, model: modelB.id, content: [{ type: "text", text: "a2" }], stopReason: "end_turn" },
      },
    }, 4),
  });
  expect(state.messages.map((m) => m.role)).toEqual(["user", "assistant", "user", "modelChange", "assistant"]);
  expect(state.messages[3]).toMatchObject({ role: "modelChange", modelId: modelB.id, modelName: "Model Beta" });

  state = reduceSessionMessage(state, {
    type: "state_update",
    state: { sessionId: "s1", model: modelB, thinkingLevel: "high", isStreaming: false, isCompacting: false, messageCount: 4, pendingMessageCount: 0 },
  });
  expect(state.messages.map((m) => m.role)).toEqual(["user", "assistant", "user", "modelChange", "assistant"]);
});

test("formatModelDisplayName handles catalog names and fallback basenames", () => {
  const models = [
    { provider: "acme", id: "vendor/model-alpha", name: "Model Alpha" },
    { provider: "acme", id: "vendor/model-beta", name: "Model Beta" },
  ];
  expect(formatModelDisplayName({ provider: "acme", modelId: "vendor/model-beta" }, models)).toBe("Model Beta");
  expect(formatModelDisplayName({ provider: "acme", modelId: "vendor/removed/old-model-v1" }, models)).toBe("old-model-v1");
});

test("session_lifecycle transitions disable submission on archive without setting exited, and restore on reopen", () => {
  let state = reduceSessionMessage(initialSessionState, {
    type: "init",
    state: { sessionId: "s1", isStreaming: true, isCompacting: false, thinkingLevel: "low", messageCount: 0, pendingMessageCount: 0 },
    messages: [], models: [], thinkingLevels: ["low"], statuses: [], widgets: [], subagents: [], skills: [], lifecycle: "active",
  });
  state = { ...state, draft: { ...state.draft, text: "hello" } };
  expect(canSubmit(state)).toBe(true);

  const archived = reduceSessionMessage(state, { type: "session_lifecycle", lifecycle: "archived", reason: "done" });
  expect(archived.lifecycle).toBe("archived");
  expect(archived.archiveReason).toBe("done");
  expect(archived.exited).toBeNull();
  expect(canSubmit(archived)).toBe(false);

  const reopened = reduceSessionMessage(archived, { type: "session_lifecycle", lifecycle: "active" });
  expect(reopened.lifecycle).toBe("active");
  expect(reopened.archiveReason).toBeUndefined();
  expect(canSubmit(reopened)).toBe(true);
});

test("subagent read-only view disables submit, marks trailing pending toolCalls as running, and updates on subagent_view_update", () => {
  const subMeta = {
    parentId: "parent-1", parentTitle: "Main task", id: "sub-1", ref: "sub111", name: "fixer",
    model: "magpie/gemini-4-neon", status: "running" as const, currentTool: "bash: bun test",
    turns: 1, tokens: 1200, startedAt: 1000, activeMs: 500, runStartedAt: 2000,
  };
  let state = reduceSessionMessage(initialSessionState, {
    type: "init",
    state: { thinkingLevel: "high", isStreaming: true, isCompacting: false, sessionId: "sub-1", sessionName: "fixer", messageCount: 2, pendingMessageCount: 0 },
    messages: [
      { role: "user", content: "Fix bug", timestamp: 10 },
      { role: "assistant", content: [{ type: "toolCall", id: "tc-1", name: "bash", arguments: { command: "bun test" } }], timestamp: 20 },
    ],
    models: [], thinkingLevels: [], statuses: [], widgets: [], subagents: [], backgroundTasks: [], skills: [], lifecycle: "active", subagent: subMeta,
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

test("ui_notice warning persists across turn_started, deduplicates, and clears on init", () => {
  let state = reduceSessionMessage(initialSessionState, {
    type: "ui_notice", level: "warning", message: "Auto-title failed (local/qwen): connection refused",
  });
  expect(state.warnings).toEqual(["Auto-title failed (local/qwen): connection refused"]);
  expect(state.errorMsg).toBeNull();

  state = reduceSessionMessage(state, {
    type: "ui_notice", level: "warning", message: "Auto-title failed (local/qwen): connection refused",
  });
  expect(state.warnings).toHaveLength(1);

  state = reduceSessionMessage(state, {
    type: "wire_event", event: wireEv(1, { type: "turn_started", entryId: "e-1" }),
  });
  expect(state.warnings).toEqual(["Auto-title failed (local/qwen): connection refused"]);

  state = reduceSessionMessage(state, { type: "ui_notice", level: "error", message: "Rate limited" });
  expect(state.errorMsg).toBe("Rate limited");
  expect(state.warnings).toHaveLength(1);

  state = reduceSessionMessage(state, {
    type: "init",
    state: { thinkingLevel: "off", isStreaming: false, isCompacting: false, sessionId: "s1", messageCount: 0, pendingMessageCount: 0 },
    messages: [], models: [], thinkingLevels: [], statuses: [], widgets: [], subagents: [], skills: [], lifecycle: "active",
  });
  expect(state.warnings).toEqual([]);
});

test("computeCacheHit computes percentages and tones while avoiding false alarms on cold first turn", () => {
  expect(computeCacheHit(null)).toBeNull();
  expect(computeCacheHit({ input: 0, cacheRead: 0, cacheWrite: 0 })).toBeNull();

  expect(computeCacheHit({ input: 10_000, cacheRead: 0, cacheWrite: 0 }, 1)).toEqual({
    percent: 0,
    cacheRead: 0,
    totalInput: 10_000,
    tone: "ok",
  });
  expect(computeCacheHit({ input: 10_000, cacheRead: 0, cacheWrite: 0 }, 2)).toEqual({
    percent: 0,
    cacheRead: 0,
    totalInput: 10_000,
    tone: "miss",
  });
  expect(computeCacheHit({ input: 4_000, cacheRead: 6_000, cacheWrite: 0 }, 3)).toEqual({
    percent: 60,
    cacheRead: 6_000,
    totalInput: 10_000,
    tone: "warn",
  });
  expect(computeCacheHit({ input: 500, cacheRead: 9_500, cacheWrite: 0 }, 3)).toEqual({
    percent: 95,
    cacheRead: 9_500,
    totalInput: 10_000,
    tone: "ok",
  });
});

test("pausedForRestart keeps activity timer alive and clears when turn resumes", () => {
  const meta = { id: "s1", nodeId: "local", cwd: "/repo", title: "Session", lifecycle: "active" as const };
  const model = { provider: "anthropic", id: "claude-sonnet-4-5" };
  let state = reduceSessionMessage(initialSessionState, {
    type: "wire_snapshot",
    snapshot: {
      meta, status: "running", model, thinkingLevel: "high", thinkingLevels: ["high"],
      isStreaming: true, isCompacting: false, pausedForRestart: false,
      lastSeq: 1, entries: [], models: [model], queue: [], statuses: [], widgets: [],
      subagents: [], backgroundTasks: [], skills: [], mcpServers: [],
      stats: { userMessages: 0, assistantMessages: 0, toolCalls: 0, toolResults: 0, totalMessages: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, cost: 0 },
    },
  });
  const initialStartedAt = state.runStartedAt;
  expect(initialStartedAt).not.toBeNull();
  expect(getActivityLabel(state)).toBe("Working...");

  state = reduceSessionMessage(state, {
    type: "wire_event",
    event: wireEv(2, {
      type: "session_meta_updated",
      meta, model, thinkingLevel: "high", thinkingLevels: ["high"],
      status: "idle", pausedForRestart: true,
    }),
  });
  expect(state.isStreaming).toBe(false);
  expect(state.pausedForRestart).toBe(true);
  expect(state.runStartedAt).toBe(initialStartedAt);
  expect(getActivityLabel(state)).toBe("Paused for restart...");

  // Reconnecting with a paused snapshot also preserves the indicator and starts a live timer.
  const reconnected = reduceSessionMessage(initialSessionState, {
    type: "wire_snapshot",
    snapshot: {
      meta, status: "idle", model, thinkingLevel: "high", thinkingLevels: ["high"],
      isStreaming: false, isCompacting: false, pausedForRestart: true,
      lastSeq: 2, entries: [], models: [model], queue: [], statuses: [], widgets: [],
      subagents: [], backgroundTasks: [], skills: [], mcpServers: [],
      stats: { userMessages: 0, assistantMessages: 0, toolCalls: 0, toolResults: 0, totalMessages: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, cost: 0 },
    },
  });
  expect(reconnected.pausedForRestart).toBe(true);
  expect(reconnected.runStartedAt).not.toBeNull();
  expect(getActivityLabel(reconnected)).toBe("Paused for restart...");

  // Resuming clears pausedForRestart.
  state = reduceSessionMessage(state, {
    type: "wire_event",
    event: wireEv(3, {
      type: "session_meta_updated",
      meta, model, thinkingLevel: "high", thinkingLevels: ["high"],
      status: "running", pausedForRestart: false,
    }),
  });
  expect(state.pausedForRestart).toBe(false);
  expect(state.isStreaming).toBe(true);
  expect(getActivityLabel(state)).toBe("Working...");
});

test("entriesToMessages places compactionSummary at top, drops pre-kept head, and inserts compactionPoint when kept turns exist", () => {
  const entries: WireEntry[] = [
    { id: "e1", sessionId: "s1", seq: 1, createdAt: 10, payload: { kind: "user", content: [{ type: "text", text: "old head" }] } },
    { id: "e2", sessionId: "s1", seq: 2, createdAt: 20, payload: { kind: "assistant", content: [{ type: "text", text: "old reply" }] } },
    { id: "e3", sessionId: "s1", seq: 3, createdAt: 30, payload: { kind: "user", content: [{ type: "text", text: "kept prompt" }] } },
    { id: "e4", sessionId: "s1", seq: 4, createdAt: 40, payload: { kind: "assistant", content: [{ type: "text", text: "kept reply" }] } },
    { id: "e5", sessionId: "s1", seq: 5, createdAt: 50, payload: { kind: "compaction", summary: "Compacted summary", tokensBefore: 42000, keptFromEntryId: "e3" } },
    { id: "e6", sessionId: "s1", seq: 6, createdAt: 60, payload: { kind: "user", content: [{ type: "text", text: "post prompt" }] } },
  ];

  const projected = entriesToMessages(entries);
  expect(projected.map((m) => m.role)).toEqual([
    "compactionSummary", "user", "assistant", "compactionPoint", "user",
  ]);
  expect(projected[0]).toMatchObject({ role: "compactionSummary", summary: "Compacted summary", tokensBefore: 42000, timestamp: 50 });
  expect(projected[1]).toMatchObject({ role: "user", content: [{ type: "text", text: "kept prompt" }] });
  expect(projected[3]).toMatchObject({ role: "compactionPoint", tokensBefore: 42000, timestamp: 50 });
  expect(projected[4]).toMatchObject({ role: "user", content: [{ type: "text", text: "post prompt" }] });

  // When no prior entries are kept (e.g. emergency overflow compaction), omit redundant compactionPoint.
  const noKept = entriesToMessages([
    { id: "e5", sessionId: "s1", seq: 5, createdAt: 50, payload: { kind: "compaction", summary: "Only summary", tokensBefore: 90000 } },
    { id: "e6", sessionId: "s1", seq: 6, createdAt: 60, payload: { kind: "user", content: [{ type: "text", text: "next" }] } },
  ]);
  expect(noKept.map((m) => m.role)).toEqual(["compactionSummary", "user"]);
});

test("entries_replaced after live compaction replaces head with compactionSummary and compactionPoint and keeps trailing model switch after it", () => {
  const modelA = { provider: "acme", id: "vendor/model-alpha", name: "Model Alpha" };
  const modelB = { provider: "acme", id: "vendor/model-beta", name: "Model Beta" };
  const meta = { id: "s1", nodeId: "local", cwd: "/tmp", title: "Compact", lifecycle: "active" as const };
  let state = reduceSessionMessage(initialSessionState, {
    type: "wire_snapshot",
    snapshot: {
      meta, status: "idle", model: modelA, thinkingLevel: "low", thinkingLevels: ["low"],
      isStreaming: false, isCompacting: true, lastSeq: 4,
      entries: [
        { id: "e1", sessionId: "s1", seq: 1, createdAt: 10, payload: { kind: "user", content: [{ type: "text", text: "old" }] } },
        { id: "e2", sessionId: "s1", seq: 2, createdAt: 20, payload: { kind: "assistant", provider: modelA.provider, model: modelA.id, content: [{ type: "text", text: "old reply" }] } },
        { id: "e3", sessionId: "s1", seq: 3, createdAt: 30, payload: { kind: "user", content: [{ type: "text", text: "kept" }] } },
        { id: "e4", sessionId: "s1", seq: 4, createdAt: 40, payload: { kind: "assistant", provider: modelA.provider, model: modelA.id, content: [{ type: "text", text: "kept reply" }] } },
      ],
      models: [modelA, modelB], queue: [], statuses: [], widgets: [],
      subagents: [], backgroundTasks: [], skills: [], mcpServers: [],
      stats: { userMessages: 2, assistantMessages: 2, toolCalls: 0, toolResults: 0, totalMessages: 4, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, cost: 0 },
    },
  });

  state = reduceSessionMessage(state, {
    type: "wire_event",
    event: wireEv(5, {
      type: "entries_replaced",
      entries: [
        { id: "e3", sessionId: "s1", seq: 3, createdAt: 30, payload: { kind: "user", content: [{ type: "text", text: "kept" }] } },
        { id: "e4", sessionId: "s1", seq: 4, createdAt: 40, payload: { kind: "assistant", provider: modelA.provider, model: modelA.id, content: [{ type: "text", text: "kept reply" }] } },
        { id: "e5", sessionId: "s1", seq: 5, createdAt: 50, payload: { kind: "compaction", summary: "Fresh summary", tokensBefore: 55000, keptFromEntryId: "e3" } },
      ],
    }),
  });
  expect(state.lastSeq).toBe(5);
  expect(state.messages.map((m) => m.role)).toEqual(["compactionSummary", "user", "assistant", "compactionPoint"]);

  state = reduceSessionMessage(state, {
    type: "wire_event",
    event: wireEv(6, {
      type: "session_meta_updated",
      meta, model: modelB, thinkingLevel: "low", thinkingLevels: ["low"], status: "idle",
    }),
  });
  expect(state.messages.map((m) => m.role)).toEqual(["compactionSummary", "user", "assistant", "compactionPoint", "modelChange"]);
});

test("describeToolName hides the harness prefix and names real MCP servers", () => {
  expect(describeToolName("bash")).toEqual({ short: "bash", label: "bash" });
  expect(describeToolName("mcp__tools__bash")).toEqual({ short: "bash", label: "bash" });
  expect(describeToolName("mcp__docs__get_page")).toEqual({ short: "get_page", label: "docs / get_page", server: "docs" });
});

test("a streamed tool call gets its arguments when its own JSON closes, not when the turn ends", () => {
  const delta = (seq: number, blockIndex: number, d: Extract<SessionEvent["payload"], { type: "content_delta" }>["delta"]) =>
    wireEv(seq, { type: "content_delta", entryId: "e1", blockIndex, delta: d });
  const call = (state: typeof initialSessionState, index: number) => {
    const block = state.streamingMsg?.content[index];
    return block?.type === "toolCall" ? block : undefined;
  };
  let state = reduceWireEvent(initialSessionState, delta(1, 0, { deltaType: "tool_call_start", id: "a", name: "bash" }));
  state = reduceWireEvent(state, delta(2, 0, { deltaType: "tool_call_args", partialJson: '{"command":"echo ${A}' }));
  expect(call(state, 0)?.arguments).toEqual({});
  state = reduceWireEvent(state, delta(3, 0, { deltaType: "tool_call_args", partialJson: '","description":"First"}' }));
  expect(call(state, 0)?.arguments).toEqual({ command: "echo ${A}", description: "First" });
  expect(call(state, 0)?.partialJson).toBeDefined();
  state = reduceWireEvent(state, delta(4, 1, { deltaType: "tool_call_start", id: "b", name: "bash" }));
  expect(call(state, 0)?.arguments).toEqual({ command: "echo ${A}", description: "First" });
  expect(call(state, 1)?.arguments).toEqual({});
});

test("readStreamedArgs shows finished fields and the start of a long unfinished one", () => {
  expect(readStreamedArgs('{"command":"echo \\"a\\": \\"b\\"","descr')).toEqual({ command: 'echo "a": "b"' });
  expect(readStreamedArgs('{"description":"Build it","command":"cd /x')).toEqual({ description: "Build it" });
  expect(readStreamedArgs('{"command":"make')).toEqual({});
  const long = "x".repeat(200);
  expect(readStreamedArgs(`{"command":"cd /some/dir && make ${long}`)).toEqual({ command: `make ${long}` });
  expect(readStreamedArgs(`{"command":"make ${long}\\u04`)).toEqual({ command: `make ${long}` });
  expect(readStreamedArgs(`{"command":"make ${long}\\`)).toEqual({ command: `make ${long}` });
});

test("a history reloaded in the middle of a parallel batch keeps unfinished calls running", () => {
  const messages: AgentMessage[] = [
    { role: "user", content: "Go", timestamp: 1 },
    {
      role: "assistant", stopReason: "toolUse", timestamp: 2,
      content: [
        { type: "toolCall", id: "p1", name: "bash", arguments: { command: "sleep 9" } },
        { type: "toolCall", id: "p2", name: "bash", arguments: { command: "sleep 1" } },
      ],
    },
  ];
  const working = { ...initialSessionState, isStreaming: true };
  let state = reduceSessionMessage(working, { type: "messages_replaced", messages });
  expect([...state.toolRuns.values()].map((run) => run.status)).toEqual(["running", "running"]);
  expect(getActivityLabel(state)).toBe("Running 2 tools...");

  state = reduceWireEvent(state, wireEv(5, { type: "tool_finished", toolCallId: "p2", toolName: "bash", isError: false, durationMs: 1000 }));
  state = reduceSessionMessage(state, { type: "messages_replaced", messages });
  expect(state.toolRuns.get("p1")?.status).toBe("running");
  expect(state.toolRuns.get("p2")?.status).toBe("done");
  expect(getActivityLabel(state)).toBe("Running bash...");

  const idle = reduceSessionMessage(initialSessionState, { type: "messages_replaced", messages });
  expect(idle.toolRuns.get("p1")?.status).toBe("done");
});

test("composer quick actions are disabled while busy or when images are attached", () => {
  const ready = { ...initialSessionState, loaded: true };
  expect(canTriggerComposerAction(ready)).toBe(true);
  expect(canTriggerComposerAction({ ...ready, loaded: false })).toBe(false);
  expect(canTriggerComposerAction({ ...ready, isStreaming: true })).toBe(false);
  expect(canTriggerComposerAction({ ...ready, isCompacting: true })).toBe(false);
  expect(canTriggerComposerAction({ ...ready, pausedForRestart: true })).toBe(false);
  expect(canTriggerComposerAction({ ...ready, lifecycle: "archived" })).toBe(false);
  expect(canTriggerComposerAction({ ...ready, exited: "done" })).toBe(false);
  expect(canTriggerComposerAction({
    ...ready,
    draft: { ...ready.draft, images: [{ id: "1", name: "a.png", type: "image", data: "x", mimeType: "image/png" }] },
  })).toBe(false);
  expect(canTriggerComposerAction({
    ...ready,
    draft: { ...ready.draft, files: [{ id: "1", name: "notes.txt", content: "hi", size: 2 }] },
  })).toBe(true);
});

test("composeActionMessage appends trimmed draft text without duplicating the command prefix", () => {
  expect(composeActionMessage("/die", "")).toBe("/die");
  expect(composeActionMessage(" /checkpoint ", "   ")).toBe("/checkpoint");
  expect(composeActionMessage("/checkpoint", "fix css")).toBe("/checkpoint fix css");
  expect(composeActionMessage("/checkpoint", "  /checkpoint fix css  ")).toBe("/checkpoint fix css");
  expect(composeActionMessage("/die", "/die")).toBe("/die");
});
