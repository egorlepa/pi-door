import { describe, expect, test } from "bun:test";
import { initialSessionState, reduceSessionMessage, type SessionState } from "../../shared/session-state";
import type { ServerEvent } from "../../shared/protocol";
import {
  adaptActionToV2,
  adaptEntryToMessages,
  adaptMcpServer,
  adaptSnapshotToEvents,
  adaptSnapshotToInit,
  adaptSummary,
  V2EventTranslator,
} from "./v2-adapter";
import type {
  V2Entry,
  V2ModelRef,
  V2SessionEvent,
  V2SessionSnapshot,
  V2SessionStats,
  V2SessionSummary,
} from "./v2-types";

const SAMPLE_MODEL: V2ModelRef = {
  provider: "anthropic",
  id: "claude-sonnet-4-5",
  name: "Claude Sonnet 4.5",
  reasoning: true,
  contextWindow: 200_000,
  maxTokens: 16_384,
};

const SAMPLE_STATS: V2SessionStats = {
  userMessages: 2,
  assistantMessages: 2,
  toolCalls: 1,
  toolResults: 1,
  totalMessages: 6,
  tokens: { input: 1000, output: 400, cacheRead: 250, cacheWrite: 50 },
  cost: 0.0123,
  contextUsage: { tokens: 1700, contextWindow: 200_000, percent: 0.85 },
};

function makeSnapshot(overrides: Partial<V2SessionSnapshot> = {}): V2SessionSnapshot {
  return {
    meta: {
      id: "sess-1",
      nodeId: "local",
      cwd: "/tmp/project",
      title: "Test Session",
      lifecycle: "active",
      scopeLabel: "Project",
      scopeRoot: "/tmp/project",
    },
    status: "idle",
    model: SAMPLE_MODEL,
    thinkingLevel: "medium",
    thinkingLevels: ["off", "low", "medium", "high"],
    isStreaming: false,
    isCompacting: false,
    lastSeq: 10,
    entries: [],
    models: [SAMPLE_MODEL],
    queue: [],
    statuses: [{ key: "mode", text: "auto" }],
    widgets: [{ key: "w1", lines: ["line 1"], placement: "above_editor" }],
    subagents: [
      {
        id: "sub-1",
        nodeId: "local",
        ref: "a1b2c3",
        name: "researcher",
        type: "explore",
        cwd: "/tmp/project",
        model: "claude-sonnet-4-5",
        thinking: "low",
        status: "running",
        currentTool: "bash",
        turns: 3,
        tokens: 1200,
        startedAt: 1_700_000_000_000,
        activeMs: 5_000,
        runStartedAt: 1_700_000_001_000,
      },
    ],
    backgroundTasks: [
      { id: "bg-1", kind: "bash", command: "npm test", startedAt: 1_700_000_000_100, running: true },
      { id: "bg-2", kind: "bash", command: "echo done", startedAt: 1_700_000_000_000, running: false, exitCode: 0 },
    ],
    skills: [
      { name: "review", description: "Code review", path: "/skills/review/SKILL.md" },
      { name: "reload", description: "Reload runtime" },
    ],
    mcpServers: [
      { name: "github", status: "connected", transport: "stdio", toolCount: 12, oauthRequired: false, scope: "global" },
      { name: "linear", status: "disconnected", transport: "http", toolCount: 0, oauthRequired: true, scope: "project", error: "Auth needed" },
    ],
    stats: SAMPLE_STATS,
    ...overrides,
  };
}

function makeEvent(seq: number, payload: V2SessionEvent["payload"], ts = 1_700_000_000_000 + seq * 100): V2SessionEvent {
  return { sessionId: "sess-1", seq, ts, payload };
}

function reduceAll(state: SessionState, events: readonly ServerEvent[]): SessionState {
  return events.reduce((acc, ev) => reduceSessionMessage(acc, ev), state);
}

describe("adaptSummary", () => {
  test("maps attention 'none' to undefined and preserves active subagents", () => {
    const v2: V2SessionSummary = {
      id: "sess-1",
      nodeId: "local",
      cwd: "/repo/app",
      title: "Fix bug",
      status: "idle",
      lifecycle: "active",
      attention: "none",
      attentionAt: 12345,
      activeWork: false,
      scopeLabel: "Repo",
      scopeRoot: "/repo",
      model: SAMPLE_MODEL,
      thinkingLevel: "medium",
      lastSeq: 42,
      lastSeenSeq: 42,
      createdAt: 1000,
      updatedAt: 2000,
      subagents: [
        {
          id: "sub-1",
          nodeId: "local",
          ref: "abc123",
          name: "worker",
          status: "running",
          turns: 2,
          tokens: 500,
          startedAt: 1500,
          activeMs: 300,
          runStartedAt: 1600,
        },
      ],
    };

    const adapted = adaptSummary(v2);
    expect(adapted.attention).toBeUndefined();
    expect(adapted.attentionAt).toBeUndefined();
    expect(adapted.id).toBe("sess-1");
    expect(adapted.status).toBe("idle");
    expect(adapted.lifecycle).toBe("active");
    expect(adapted.scopeLabel).toBe("Repo");
    expect(adapted.scopeRoot).toBe("/repo");
    expect(adapted.subagents).toEqual([
      {
        id: "sub-1",
        ref: "abc123",
        name: "worker",
        status: "running",
        turns: 2,
        tokens: 500,
        startedAt: 1500,
        activeMs: 300,
        runStartedAt: 1600,
      },
    ]);
  });

  test("preserves done, error, dialog attention and archiveReason", () => {
    const base: V2SessionSummary = {
      id: "sess-2",
      nodeId: "local",
      cwd: "/repo",
      title: "Deploy",
      status: "stopped",
      lifecycle: "archived",
      archiveReason: "completed",
      attention: "dialog",
      attentionAt: 9999,
      activeWork: true,
      model: SAMPLE_MODEL,
      thinkingLevel: "off",
      lastSeq: 5,
      lastSeenSeq: 3,
      createdAt: 100,
      updatedAt: 200,
      subagents: [],
    };

    const adapted = adaptSummary(base);
    expect(adapted.attention).toBe("dialog");
    expect(adapted.attentionAt).toBe(9999);
    expect(adapted.archiveReason).toBe("completed");
    expect(adapted.subagents).toBeUndefined();
  });
});

describe("adaptMcpServer", () => {
  test("does not misinterpret config scope (global/project) as tool exposure", () => {
    expect(adaptMcpServer({
      name: "srv-global",
      status: "connected",
      transport: "stdio",
      toolCount: 4,
      scope: "global",
    })).toEqual({
      name: "srv-global",
      state: "connected",
      exposure: "direct",
      toolCount: 4,
    });

    expect(adaptMcpServer({
      name: "srv-project",
      status: "disconnected",
      transport: "http",
      toolCount: 0,
      oauthRequired: true,
      scope: "project",
    })).toEqual({
      name: "srv-project",
      state: "needs-auth",
      exposure: "direct",
      toolCount: 0,
    });
  });
});

describe("adaptEntryToMessages", () => {
  test("converts all entry payload kinds and resolves blobHash image URLs", () => {
    const entries: V2Entry[] = [
      {
        id: "e1",
        sessionId: "sess-1",
        seq: 1,
        createdAt: 1000,
        payload: {
          kind: "user",
          content: [
            { type: "text", text: "Check these screenshots" },
            { type: "image", mimeType: "image/png", blobHash: "a".repeat(64) },
          ],
        },
      },
      {
        id: "e2",
        sessionId: "sess-1",
        seq: 2,
        createdAt: 2000,
        payload: {
          kind: "assistant",
          model: "claude-sonnet-4-5",
          provider: "anthropic",
          stopReason: "tool_use",
          content: [
            { type: "thinking", thinking: "Need to inspect", durationMs: 420 },
            { type: "text", text: "Running ls" },
            { type: "toolCall", id: "tc-1", name: "bash", arguments: { command: "ls" } },
          ],
        },
      },
      {
        id: "e3",
        sessionId: "sess-1",
        seq: 3,
        createdAt: 3000,
        payload: {
          kind: "tool_result",
          toolCallId: "tc-1",
          toolName: "bash",
          isError: false,
          durationMs: 55,
          details: { exitCode: 0 },
          content: [
            { type: "text", text: "README.md" },
            { type: "image", mimeType: "image/png", blobHash: "c".repeat(64) },
          ],
        },
      },
      {
        id: "e4",
        sessionId: "sess-1",
        seq: 4,
        createdAt: 4000,
        payload: { kind: "compaction", summary: "Compacted earlier turns.", tokensBefore: 42_000 },
      },
      {
        id: "e5",
        sessionId: "sess-1",
        seq: 5,
        createdAt: 5000,
        payload: { kind: "branch_summary", summary: "Branched from main." },
      },
      {
        id: "e6",
        sessionId: "sess-1",
        seq: 6,
        createdAt: 6000,
        payload: {
          kind: "model_change",
          provider: "openai",
          modelId: "gpt-5",
          modelName: "GPT-5",
          previousProvider: "anthropic",
          previousModelId: "claude-sonnet-4-5",
        },
      },
      {
        id: "e7",
        sessionId: "sess-1",
        seq: 7,
        createdAt: 7000,
        payload: {
          kind: "custom",
          customType: "subagent_result",
          display: true,
          content: [{ type: "text", text: "<subagent_result ref=\"abc\" status=\"done\"/>" }],
          details: { ref: "abc" },
        },
      },
      {
        id: "e8",
        sessionId: "sess-1",
        seq: 8,
        createdAt: 8000,
        payload: { kind: "system_update", section: "env", content: "cwd updated" },
      },
    ];

    const msgs = entries.flatMap(adaptEntryToMessages);
    expect(msgs).toHaveLength(8);

    expect(msgs[0]).toEqual({
      role: "user",
      timestamp: 1000,
      content: [
        { type: "text", text: "Check these screenshots" },
        { type: "image", data: "", mimeType: "image/png", url: `/api/blobs/${"a".repeat(64)}` },
      ],
    });

    expect(msgs[1]).toEqual({
      role: "assistant",
      model: "claude-sonnet-4-5",
      provider: "anthropic",
      stopReason: "toolUse",
      timestamp: 2000,
      content: [
        { type: "thinking", thinking: "Need to inspect", durationMs: 420, streaming: false },
        { type: "text", text: "Running ls" },
        { type: "toolCall", id: "tc-1", name: "bash", arguments: { command: "ls" } },
      ],
    });

    expect(msgs[2]).toEqual({
      role: "toolResult",
      toolCallId: "tc-1",
      toolName: "bash",
      isError: false,
      durationMs: 55,
      details: { exitCode: 0 },
      timestamp: 3000,
      content: [
        { type: "text", text: "README.md" },
        { type: "image", data: "", mimeType: "image/png", url: `/api/blobs/${"c".repeat(64)}` },
      ],
    });

    expect(msgs[3]).toEqual({
      role: "compactionSummary",
      summary: "Compacted earlier turns.",
      tokensBefore: 42_000,
      timestamp: 4000,
    });
    expect(msgs[4]).toEqual({ role: "branchSummary", summary: "Branched from main.", timestamp: 5000 });
    expect(msgs[5]).toEqual({
      role: "modelChange",
      provider: "openai",
      modelId: "gpt-5",
      modelName: "GPT-5",
      previousProvider: "anthropic",
      previousModelId: "claude-sonnet-4-5",
      timestamp: 6000,
    });
    expect(msgs[6]).toEqual({
      role: "custom",
      customType: "subagent_result",
      display: true,
      content: [{ type: "text", text: "<subagent_result ref=\"abc\" status=\"done\"/>" }],
      details: { ref: "abc" },
      timestamp: 7000,
    });
    expect(msgs[7]).toEqual({ role: "system", content: "cwd updated", timestamp: 8000 });
  });
});

describe("adaptSnapshotToInit & adaptSnapshotToEvents", () => {
  test("maps all snapshot fields including blob images, stats total, running bg tasks, and follow-up events", () => {
    const snapshot = makeSnapshot({
      entries: [
        {
          id: "e1",
          sessionId: "sess-1",
          seq: 1,
          createdAt: 1000,
          payload: {
            kind: "user",
            content: [{ type: "image", mimeType: "image/webp", blobHash: "f".repeat(64) }],
          },
        },
      ],
      queue: [{ id: "q1", mode: "steer", text: "follow up", imageCount: 0, createdAt: 1500 }],
      activeDialog: { kind: "confirm", id: "d1", title: "Proceed?", message: "Delete file?" },
    });

    const init = adaptSnapshotToInit(snapshot);
    expect(init.type).toBe("init");
    expect(init.state).toEqual({
      model: SAMPLE_MODEL,
      thinkingLevel: "medium",
      isStreaming: false,
      isCompacting: false,
      sessionId: "sess-1",
      sessionName: "Test Session",
      messageCount: 1,
      pendingMessageCount: 1,
    });
    expect(init.messages).toHaveLength(1);
    expect(init.messages[0]).toEqual({
      role: "user",
      timestamp: 1000,
      content: [{ type: "image", data: "", mimeType: "image/webp", url: `/api/blobs/${"f".repeat(64)}` }],
    });
    expect(init.thinkingLevels).toEqual(["off", "low", "medium", "high"]);
    expect(init.widgets).toEqual([{ key: "w1", lines: ["line 1"], placement: "aboveEditor" }]);
    expect(init.backgroundTasks).toEqual([{ id: "bg-1", startedAt: 1_700_000_000_100 }]);
    expect(init.skills).toEqual([
      { name: "review", command: "skill:review", description: "Code review" },
      { name: "reload", command: "reload", description: "Reload runtime" },
    ]);
    expect(init.stats?.tokens.total).toBe(1700);
    expect(init.lifecycle).toBe("active");

    const allEvents = adaptSnapshotToEvents(snapshot);
    expect(allEvents.map((e) => e.type)).toEqual([
      "session_meta",
      "init",
      "queue_state",
      "mcp_servers",
      "ui_dialog",
    ]);
    expect(allEvents[3]).toEqual({
      type: "mcp_servers",
      servers: [
        { name: "github", state: "connected", exposure: "direct", toolCount: 12 },
        { name: "linear", state: "needs-auth", exposure: "direct", toolCount: 0, error: "Auth needed" },
      ],
    });
    expect(allEvents[4]).toEqual({
      type: "ui_dialog",
      dialog: { id: "d1", method: "confirm", title: "Proceed?", message: "Delete file?" },
    });
  });

  test("synthesizes SubagentViewMeta when parentSessionId is present and readOnlySubagent is true", () => {
    const snapshot = makeSnapshot({
      meta: {
        id: "sub-1",
        nodeId: "local",
        cwd: "/tmp/project",
        title: "Explore worker",
        lifecycle: "active",
        parentSessionId: "sess-parent",
      },
      status: "running",
      isStreaming: true,
    });

    const init = adaptSnapshotToInit(snapshot, { parentTitle: "Parent Chat", readOnlySubagent: true });
    expect(init.subagent).toBeDefined();
    expect(init.subagent?.parentId).toBe("sess-parent");
    expect(init.subagent?.parentTitle).toBe("Parent Chat");
    expect(init.subagent?.status).toBe("running");
  });
});

describe("V2EventTranslator", () => {
  test("P0 regression: never drops ephemeral events when seq === snapshot.lastSeq, only deduplicates persisted entry_appended", () => {
    const translator = new V2EventTranslator();
    const snapshot = makeSnapshot({
      lastSeq: 5,
      entries: [
        {
          id: "u1",
          sessionId: "sess-1",
          seq: 5,
          createdAt: 1_700_000_000_000,
          payload: { kind: "user", content: [{ type: "text", text: "Run tests" }] },
        },
      ],
    });
    translator.syncFromSnapshot(snapshot);
    expect(translator.getLastSeq()).toBe(5);

    let state = reduceAll(initialSessionState, adaptSnapshotToEvents(snapshot));
    expect(state.messages).toHaveLength(1);

    // All ephemeral streaming events arrive with seq === 5 (same as lastPersistedSeq).
    state = reduceAll(state, translator.translate(makeEvent(5, { type: "turn_started", entryId: "a1" })));
    expect(state.isStreaming).toBe(true);
    expect(state.streamingMsg).not.toBeNull();

    state = reduceAll(state, translator.translate(makeEvent(5, {
      type: "content_delta",
      entryId: "a1",
      blockIndex: 0,
      delta: { deltaType: "text", text: "Running " },
    })));
    state = reduceAll(state, translator.translate(makeEvent(5, {
      type: "content_delta",
      entryId: "a1",
      blockIndex: 0,
      delta: { deltaType: "text", text: "tests now." },
    })));
    state = reduceAll(state, translator.translate(makeEvent(5, {
      type: "content_delta",
      entryId: "a1",
      blockIndex: 1,
      delta: { deltaType: "tool_call_start", id: "tc-5", name: "bash" },
    })));
    state = reduceAll(state, translator.translate(makeEvent(5, {
      type: "content_delta",
      entryId: "a1",
      blockIndex: 1,
      delta: { deltaType: "tool_call_args", partialJson: '{"command":"bun test"}' },
    })));
    expect(state.streamingMsg?.content).toMatchObject([
      { type: "text", text: "Running tests now." },
      { type: "toolCall", id: "tc-5", name: "bash", partialJson: '{"command":"bun test"}' },
    ]);

    state = reduceAll(state, translator.translate(makeEvent(5, {
      type: "tool_started",
      toolCallId: "tc-5",
      toolName: "bash",
      args: { command: "bun test" },
    })));
    expect(state.toolRuns.get("tc-5")?.status).toBe("running");

    state = reduceAll(state, translator.translate(makeEvent(5, {
      type: "tool_output_delta",
      toolCallId: "tc-5",
      chunk: "all green\n",
    })));
    expect(state.toolRuns.get("tc-5")?.output).toBe("all green\n");

    state = reduceAll(state, translator.translate(makeEvent(5, {
      type: "tool_finished",
      toolCallId: "tc-5",
      toolName: "bash",
      isError: false,
      durationMs: 12,
    })));
    expect(state.toolRuns.get("tc-5")?.status).toBe("done");

    state = reduceAll(state, translator.translate(makeEvent(5, {
      type: "turn_ended",
      entryId: "a1",
      stopReason: "end_turn",
      usage: { input: 50, output: 20, cacheRead: 0, cacheWrite: 0 },
    })));
    expect(state.isStreaming).toBe(false);
    expect(state.messages).toHaveLength(2);
    expect(state.messages[1]).toMatchObject({
      role: "assistant",
      stopReason: "stop",
      content: [
        { type: "text", text: "Running tests now." },
        { type: "toolCall", id: "tc-5", name: "bash", arguments: { command: "bun test" } },
      ],
    });
    expect(translator.getLastSeq()).toBe(5);

    // Replayed persisted entry_appended with seq <= 5 MUST be dropped.
    expect(translator.translate(makeEvent(5, {
      type: "entry_appended",
      entry: {
        id: "u1",
        sessionId: "sess-1",
        seq: 5,
        createdAt: 1_700_000_000_000,
        payload: { kind: "user", content: [{ type: "text", text: "Run tests" }] },
      },
    }))).toEqual([]);
    expect(translator.getLastSeq()).toBe(5);

    // New persisted entry_appended with seq === 6 advances lastSeq to 6 (even if assistant was already finalized).
    expect(translator.translate(makeEvent(6, {
      type: "entry_appended",
      entry: {
        id: "a1",
        sessionId: "sess-1",
        seq: 6,
        createdAt: 1_700_000_001_000,
        payload: { kind: "assistant", stopReason: "end_turn", content: [{ type: "text", text: "Running tests now." }] },
      },
    }))).toEqual([]);
    expect(translator.getLastSeq()).toBe(6);

    // New persisted user entry at seq 7 is emitted and advances lastSeq to 7.
    const nextUser = translator.translate(makeEvent(7, {
      type: "entry_appended",
      entry: {
        id: "u2",
        sessionId: "sess-1",
        seq: 7,
        createdAt: 1_700_000_002_000,
        payload: { kind: "user", content: [{ type: "text", text: "Next" }] },
      },
    }));
    expect(nextUser).toHaveLength(1);
    expect(translator.getLastSeq()).toBe(7);

    // entries_replaced updates lastSeq from the last entry's seq.
    const replaced = translator.translate(makeEvent(7, {
      type: "entries_replaced",
      entries: [
        { id: "r1", sessionId: "sess-1", seq: 8, createdAt: 100, payload: { kind: "user", content: [{ type: "text", text: "A" }] } },
        { id: "r2", sessionId: "sess-1", seq: 14, createdAt: 200, payload: { kind: "assistant", content: [{ type: "text", text: "B" }] } },
      ],
    }));
    expect(replaced).toHaveLength(1);
    expect(translator.getLastSeq()).toBe(14);
  });

  test("translates full multi-turn streaming + tool execution and reduces cleanly through SessionState", () => {
    const translator = new V2EventTranslator();
    const snapshot = makeSnapshot();
    translator.syncFromSnapshot(snapshot);

    let state = reduceAll(initialSessionState, adaptSnapshotToEvents(snapshot));
    expect(state.loaded).toBe(true);
    expect(state.isStreaming).toBe(false);

    // Turn 1: thinking -> text -> tool call -> tool_use stop
    state = reduceAll(state, translator.translate(makeEvent(10, { type: "turn_started", entryId: "asst-1" })));
    expect(state.isStreaming).toBe(true);
    expect(state.streamingMsg?.content).toEqual([]);

    state = reduceAll(state, translator.translate(makeEvent(10, {
      type: "content_delta",
      entryId: "asst-1",
      blockIndex: 0,
      delta: { deltaType: "thinking", thinking: "Checking files..." },
    })));
    expect(state.streamingMsg?.content[0]).toMatchObject({ type: "thinking", thinking: "Checking files...", streaming: true });

    state = reduceAll(state, translator.translate(makeEvent(10, {
      type: "content_delta",
      entryId: "asst-1",
      blockIndex: 1,
      delta: { deltaType: "text", text: "Let me check." },
    })));
    expect(state.streamingMsg?.content[0]).toMatchObject({ type: "thinking", streaming: false });
    expect(state.streamingMsg?.content[1]).toEqual({ type: "text", text: "Let me check." });

    state = reduceAll(state, translator.translate(makeEvent(10, {
      type: "content_delta",
      entryId: "asst-1",
      blockIndex: 2,
      delta: { deltaType: "tool_call_start", id: "tc-1", name: "bash" },
    })));
    state = reduceAll(state, translator.translate(makeEvent(10, {
      type: "content_delta",
      entryId: "asst-1",
      blockIndex: 2,
      delta: { deltaType: "tool_call_args", partialJson: '{"command":' },
    })));
    state = reduceAll(state, translator.translate(makeEvent(10, {
      type: "content_delta",
      entryId: "asst-1",
      blockIndex: 2,
      delta: { deltaType: "tool_call_args", partialJson: '"ls -la"}' },
    })));
    expect(state.streamingMsg?.content[2]).toMatchObject({
      type: "toolCall",
      id: "tc-1",
      name: "bash",
      partialJson: '{"command":"ls -la"}',
    });

    state = reduceAll(state, translator.translate(makeEvent(10, {
      type: "turn_ended",
      entryId: "asst-1",
      stopReason: "tool_use",
      usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0 },
    })));
    expect(state.streamingMsg).toBeNull();
    expect(state.isStreaming).toBe(true);
    expect(state.messages).toHaveLength(1);
    expect(state.messages[0]).toMatchObject({
      role: "assistant",
      stopReason: "toolUse",
      content: [
        { type: "thinking", thinking: "Checking files...", streaming: false },
        { type: "text", text: "Let me check." },
        { type: "toolCall", id: "tc-1", name: "bash", arguments: { command: "ls -la" } },
      ],
    });

    // Duplicate entry_appended for same assistant entryId must be ignored while advancing lastSeq
    const dupEvents = translator.translate(makeEvent(11, {
      type: "entry_appended",
      entry: {
        id: "asst-1",
        sessionId: "sess-1",
        seq: 11,
        createdAt: 1_700_000_002_000,
        payload: {
          kind: "assistant",
          stopReason: "tool_use",
          content: [{ type: "text", text: "Let me check." }],
        },
      },
    }));
    expect(dupEvents).toEqual([]);
    expect(translator.getLastSeq()).toBe(11);

    // Tool execution with streaming output chunks
    state = reduceAll(state, translator.translate(makeEvent(11, {
      type: "tool_started",
      toolCallId: "tc-1",
      toolName: "bash",
      args: { command: "ls -la" },
    })));
    expect(state.toolRuns.get("tc-1")).toMatchObject({ status: "running", toolName: "bash", output: "" });

    state = reduceAll(state, translator.translate(makeEvent(11, {
      type: "tool_output_delta",
      toolCallId: "tc-1",
      chunk: "file1.ts\n",
    })));
    state = reduceAll(state, translator.translate(makeEvent(11, {
      type: "tool_output_delta",
      toolCallId: "tc-1",
      chunk: "file2.ts\n",
    })));
    expect(state.toolRuns.get("tc-1")?.output).toBe("file1.ts\nfile2.ts\n");

    state = reduceAll(state, translator.translate(makeEvent(11, {
      type: "tool_finished",
      toolCallId: "tc-1",
      toolName: "bash",
      isError: false,
      durationMs: 88,
      details: { outputMimeType: "text/plain" },
    })));
    expect(state.toolRuns.get("tc-1")).toMatchObject({
      status: "done",
      output: "file1.ts\nfile2.ts\n",
      durationMs: 88,
      outputMimeType: "text/plain",
    });

    state = reduceAll(state, translator.translate(makeEvent(12, {
      type: "entry_appended",
      entry: {
        id: "tr-1",
        sessionId: "sess-1",
        seq: 12,
        createdAt: 1_700_000_003_000,
        payload: {
          kind: "tool_result",
          toolCallId: "tc-1",
          toolName: "bash",
          isError: false,
          durationMs: 88,
          content: [{ type: "text", text: "file1.ts\nfile2.ts\n" }],
        },
      },
    })));
    expect(state.messages).toHaveLength(2);
    expect(state.messages[1]?.role).toBe("toolResult");

    // Turn 2: final answer
    state = reduceAll(state, translator.translate(makeEvent(12, { type: "turn_started", entryId: "asst-2" })));
    state = reduceAll(state, translator.translate(makeEvent(12, {
      type: "content_delta",
      entryId: "asst-2",
      blockIndex: 0,
      delta: { deltaType: "text", text: "Found 2 files." },
    })));
    state = reduceAll(state, translator.translate(makeEvent(12, {
      type: "turn_ended",
      entryId: "asst-2",
      stopReason: "end_turn",
      usage: { input: 200, output: 20, cacheRead: 0, cacheWrite: 0 },
    })));
    expect(state.isStreaming).toBe(false);
    expect(state.messages).toHaveLength(3);
    expect(state.messages[2]).toMatchObject({
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: "Found 2 files." }],
    });
  });

  test("tracks messageCount and pendingMessageCount in session_meta_updated and handles compaction, dialogs, notices, entries_replaced", () => {
    const translator = new V2EventTranslator();
    translator.syncFromSnapshot(makeSnapshot({
      lastSeq: 10,
      entries: [
        { id: "e1", sessionId: "sess-1", seq: 1, createdAt: 100, payload: { kind: "user", content: [{ type: "text", text: "hi" }] } },
        { id: "e2", sessionId: "sess-1", seq: 2, createdAt: 200, payload: { kind: "assistant", content: [{ type: "text", text: "hello" }] } },
      ],
      queue: [{ id: "q0", mode: "steer", text: "queued 0", imageCount: 0, createdAt: 250 }],
    }));

    expect(translator.translate(makeEvent(10, { type: "compaction_state", active: true }))).toEqual([
      { type: "rpc_event", event: { type: "compaction_start" } },
    ]);
    expect(translator.translate(makeEvent(10, { type: "compaction_state", active: false, error: "Context too small" }))).toEqual([
      { type: "rpc_event", event: { type: "compaction_end", errorMessage: "Context too small" } },
    ]);

    expect(translator.translate(makeEvent(10, {
      type: "dialog_requested",
      dialog: { kind: "select", id: "dlg-1", title: "Choose", options: ["a", "b"] },
    }))).toEqual([
      { type: "ui_dialog", dialog: { id: "dlg-1", method: "select", title: "Choose", options: ["a", "b"] } },
    ]);
    expect(translator.getDialogKind("dlg-1")).toBe("select");

    expect(translator.translate(makeEvent(10, {
      type: "dialog_requested",
      dialog: { kind: "oauth", id: "dlg-2", title: "MCP Login", url: "https://example.com/auth", serverName: "linear" },
    }))).toEqual([
      {
        type: "ui_dialog",
        dialog: {
          id: "dlg-2",
          method: "oauth",
          title: "MCP Login",
          message: "Open the authorization page for linear. This dialog closes automatically once login completes.",
          url: "https://example.com/auth",
        },
      },
    ]);

    expect(translator.translate(makeEvent(10, { type: "dialog_closed", id: "dlg-1" }))).toEqual([
      { type: "ui_dialog_closed", id: "dlg-1" },
    ]);
    expect(translator.getDialogKind("dlg-1")).toBeUndefined();

    expect(translator.translate(makeEvent(10, { type: "notice", level: "warn", message: "Slow network" }))).toEqual([
      { type: "ui_notice", level: "warning", message: "Slow network" },
    ]);
    expect(translator.translate(makeEvent(10, { type: "notice", level: "error", message: "Rate limited" }))).toEqual([
      { type: "ui_notice", level: "error", message: "Rate limited" },
    ]);
    expect(translator.translate(makeEvent(10, { type: "notice", level: "info", message: "Reloaded" }))).toEqual([
      { type: "ui_notice", level: "info", message: "Reloaded" },
    ]);

    // Append a new message and update queue to 2 items -> session_meta_updated reports 3 and 2.
    translator.translate(makeEvent(11, {
      type: "entry_appended",
      entry: { id: "e3", sessionId: "sess-1", seq: 11, createdAt: 300, payload: { kind: "user", content: [{ type: "text", text: "more" }] } },
    }));
    translator.translate(makeEvent(11, {
      type: "queue_updated",
      items: [
        { id: "q1", mode: "steer", text: "a", imageCount: 0, createdAt: 310 },
        { id: "q2", mode: "steer", text: "b", imageCount: 0, createdAt: 320 },
      ],
    }));

    const metaEvents = translator.translate(makeEvent(11, {
      type: "session_meta_updated",
      meta: {
        id: "sess-1",
        nodeId: "local",
        cwd: "/tmp/project",
        title: "Renamed",
        lifecycle: "archived",
        archiveReason: "done",
      },
      model: SAMPLE_MODEL,
      thinkingLevel: "high",
      thinkingLevels: ["off", "low", "medium", "high"],
      status: "stopped",
    }));
    expect(metaEvents.map((e) => e.type)).toEqual(["session_meta", "state_update", "session_lifecycle"]);
    expect(metaEvents[1]).toMatchObject({
      type: "state_update",
      state: {
        messageCount: 3,
        pendingMessageCount: 2,
        thinkingLevel: "high",
      },
    });
    expect(metaEvents[2]).toEqual({ type: "session_lifecycle", lifecycle: "archived", reason: "done" });

    const replaced = translator.translate(makeEvent(12, {
      type: "entries_replaced",
      entries: [
        {
          id: "e-new",
          sessionId: "sess-1",
          seq: 12,
          createdAt: 9000,
          payload: { kind: "user", content: [{ type: "text", text: "Fresh start" }] },
        },
      ],
    }));
    expect(replaced).toEqual([
      {
        type: "messages_replaced",
        messages: [{ role: "user", content: [{ type: "text", text: "Fresh start" }], timestamp: 9000 }],
      },
    ]);
    const metaAfterReplace = translator.translate(makeEvent(12, {
      type: "session_meta_updated",
      meta: { id: "sess-1", nodeId: "local", cwd: "/tmp/project", title: "Renamed", lifecycle: "archived" },
      model: SAMPLE_MODEL,
      thinkingLevel: "high",
      thinkingLevels: ["off", "low", "medium", "high"],
      status: "idle",
    }));
    expect(metaAfterReplace[1]).toMatchObject({
      type: "state_update",
      state: { messageCount: 1, pendingMessageCount: 2 },
    });
  });

  test("handles queue, subagents, background tasks, mcp, statuses, widgets, and stats updates", () => {
    const translator = new V2EventTranslator();
    expect(translator.translate(makeEvent(1, {
      type: "queue_updated",
      items: [{ id: "q1", mode: "steer", text: "stop and fix", imageCount: 0, createdAt: 100 }],
    }))).toEqual([{ type: "queue_state", items: [{ id: "q1", text: "stop and fix" }] }]);

    expect(translator.translate(makeEvent(2, {
      type: "subagents_updated",
      agents: [],
    }))).toEqual([{ type: "subagents", agents: [] }]);

    expect(translator.translate(makeEvent(3, {
      type: "background_tasks_updated",
      tasks: [
        { id: "t1", kind: "bash", command: "sleep 10", startedAt: 100, running: true },
        { id: "t2", kind: "bash", command: "true", startedAt: 90, running: false, exitCode: 0 },
      ],
    }))).toEqual([{ type: "background_tasks", tasks: [{ id: "t1", startedAt: 100 }] }]);

    expect(translator.translate(makeEvent(4, {
      type: "mcp_servers_updated",
      servers: [{ name: "fs", status: "connected", transport: "stdio", toolCount: 5, scope: "project" }],
    }))).toEqual([{
      type: "mcp_servers",
      servers: [{ name: "fs", state: "connected", exposure: "direct", toolCount: 5 }],
    }]);

    expect(translator.translate(makeEvent(5, {
      type: "statuses_updated",
      statuses: [{ key: "git", text: "main" }],
    }))).toEqual([{ type: "statuses", statuses: [{ key: "git", text: "main" }] }]);

    expect(translator.translate(makeEvent(6, {
      type: "widgets_updated",
      widgets: [{ key: "k", lines: ["a"], placement: "belowEditor" }],
    }))).toEqual([{ type: "widgets", widgets: [{ key: "k", lines: ["a"], placement: "belowEditor" }] }]);

    expect(translator.translate(makeEvent(7, {
      type: "stats_updated",
      stats: SAMPLE_STATS,
    }))).toEqual([{
      type: "stats_update",
      stats: {
        ...SAMPLE_STATS,
        tokens: { ...SAMPLE_STATS.tokens, total: 1700 },
      },
    }]);
  });
});

describe("adaptActionToV2", () => {
  test("translates every SessionAction variant cleanly", () => {
    expect(adaptActionToV2({
      type: "send",
      message: "Hello",
      clientId: "c1",
    })).toEqual({
      type: "send",
      message: "Hello",
      images: [],
      clientId: "c1",
    });

    expect(adaptActionToV2({
      type: "send",
      message: "Look",
      images: [{ type: "image", data: "YWJj", mimeType: "image/png" }],
      clientId: "c2",
    })).toEqual({
      type: "send",
      message: "Look",
      images: [{ type: "image", data: "YWJj", mimeType: "image/png" }],
      clientId: "c2",
    });

    expect(adaptActionToV2({
      type: "send",
      message: "  /reload  ",
      clientId: "c3",
    })).toEqual({ type: "reload" });

    expect(adaptActionToV2({ type: "abort" })).toEqual({ type: "abort" });
    expect(adaptActionToV2({ type: "set_model", provider: "anthropic", modelId: "claude-sonnet-4-5" })).toEqual({
      type: "set_model",
      provider: "anthropic",
      modelId: "claude-sonnet-4-5",
    });
    expect(adaptActionToV2({ type: "set_thinking_level", level: "high" })).toEqual({
      type: "set_thinking_level",
      level: "high",
    });
    expect(adaptActionToV2({ type: "cancel_steer", id: "q-9" })).toEqual({
      type: "cancel_queued",
      id: "q-9",
    });
    expect(adaptActionToV2({ type: "send_steer_now" })).toEqual({ type: "send_steer_now" });
    expect(adaptActionToV2({ type: "compact" })).toEqual({ type: "compact" });
    expect(adaptActionToV2({ type: "refresh_mcp" })).toEqual({ type: "refresh_mcp" });
    expect(adaptActionToV2({ type: "mcp_action", action: "reconnect", serverName: "github" })).toEqual({
      type: "mcp_action",
      action: "reconnect",
      serverName: "github",
    });

    expect(adaptActionToV2({
      type: "respond_dialog",
      id: "d1",
      response: { confirmed: true },
    }, "confirm")).toEqual({
      type: "respond_dialog",
      id: "d1",
      response: { kind: "confirm", confirmed: true },
    });

    expect(adaptActionToV2({
      type: "respond_dialog",
      id: "d2",
      response: { value: "opt-a" },
    }, "select")).toEqual({
      type: "respond_dialog",
      id: "d2",
      response: { kind: "select", value: "opt-a" },
    });

    expect(adaptActionToV2({
      type: "respond_dialog",
      id: "d3",
      response: { value: "typed text" },
    }, "input")).toEqual({
      type: "respond_dialog",
      id: "d3",
      response: { kind: "input", value: "typed text" },
    });

    expect(adaptActionToV2({
      type: "respond_dialog",
      id: "d4",
      response: { cancelled: true },
    })).toEqual({
      type: "respond_dialog",
      id: "d4",
      response: { kind: "cancelled" },
    });
  });
});
