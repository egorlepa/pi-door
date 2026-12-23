import { describe, expect, test } from "bun:test";
import { sessionAttention, type SessionSummary } from "../../shared/client";
import type {
  PiModel,
  SessionEvent,
  SessionSnapshot,
  WireEntry,
  WireSessionStats,
} from "../../shared/protocol";
import {
  adaptMcpServer,
  entryToMessages,
  initialSessionState,
  buildToolRunsFromMessages,
  normalizeSendAction,
  summarizeToolArgs,
  reduceWireEvent,
  reduceWireSnapshot,
  synthesizeSubagentViewMeta,
  type SessionState,
} from "../../shared/session-state";

const SAMPLE_MODEL: PiModel = {
  provider: "anthropic",
  id: "claude-sonnet-4-5",
  name: "Claude Sonnet 4.5",
  reasoning: true,
  contextWindow: 200_000,
  maxTokens: 16_384,
};

const SAMPLE_STATS: WireSessionStats = {
  userMessages: 2,
  assistantMessages: 2,
  toolCalls: 1,
  toolResults: 1,
  totalMessages: 6,
  tokens: { input: 1000, output: 400, cacheRead: 250, cacheWrite: 50 },
  cost: 0.0123,
  contextUsage: { tokens: 1700, contextWindow: 200_000, percent: 0.85 },
};

function makeSnapshot(overrides: Partial<SessionSnapshot> = {}): SessionSnapshot {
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

const makeEvent = (seq: number, payload: SessionEvent["payload"], ts = 1_700_000_000_000 + seq * 100): SessionEvent => ({
  sessionId: "sess-1", seq, ts, payload,
});

const applyEvents = (state: SessionState, events: readonly SessionEvent[]): SessionState =>
  events.reduce((acc, ev) => reduceWireEvent(acc, ev), state);

describe("sessionAttention", () => {
  test("maps 'none' to undefined and preserves done, error, dialog", () => {
    const base: SessionSummary = {
      id: "sess-1", nodeId: "local", cwd: "/repo/app", title: "Fix bug",
      status: "idle", lifecycle: "active", attention: "none", attentionAt: 12345,
      activeWork: false, createdAt: 1000, updatedAt: 2000,
    };
    expect(sessionAttention(base)).toBeUndefined();
    expect(sessionAttention({ ...base, attention: "done" })).toBe("done");
    expect(sessionAttention({ ...base, attention: "error" })).toBe("error");
    expect(sessionAttention({ ...base, attention: "dialog" })).toBe("dialog");
  });
});

describe("adaptMcpServer", () => {
  test("maps statuses and oauthRequired without misinterpreting config scope", () => {
    expect(adaptMcpServer({
      name: "fs", status: "connected", transport: "stdio", toolCount: 5, scope: "global",
    })).toEqual({ name: "fs", state: "connected", toolCount: 5 });

    expect(adaptMcpServer({
      name: "linear", status: "disconnected", transport: "http", toolCount: 0, oauthRequired: true, scope: "project", error: "Auth needed",
    })).toEqual({ name: "linear", state: "needs-auth", toolCount: 0, error: "Auth needed" });

    expect(adaptMcpServer({
      name: "broken", status: "error", transport: "stdio", toolCount: 0, scope: "project",
    }).state).toBe("failed");

    expect(adaptMcpServer({
      name: "booting", status: "connecting", transport: "stdio", toolCount: 0, scope: "global",
    }).state).toBe("starting");

    expect(adaptMcpServer({
      name: "off", status: "disabled", transport: "stdio", toolCount: 0, scope: "global",
    }).state).toBe("disabled");
  });
});

describe("entryToMessages", () => {
  test("converts all entry payload kinds and resolves blobHash image URLs", () => {
    const entries: WireEntry[] = [
      {
        id: "e1", sessionId: "sess-1", seq: 1, createdAt: 100,
        payload: {
          kind: "user",
          content: [
            { type: "text", text: "look at this" },
            { type: "image", mimeType: "image/png", blobHash: "abc/123" },
          ],
        },
      },
      {
        id: "e2", sessionId: "sess-1", seq: 2, createdAt: 200,
        payload: {
          kind: "assistant", model: "claude-sonnet-4-5", provider: "anthropic", stopReason: "tool_use",
          content: [
            { type: "thinking", thinking: "hmm", durationMs: 42 },
            { type: "text", text: "running" },
            { type: "toolCall", id: "tc-1", name: "bash", arguments: { command: "ls" } },
          ],
        },
      },
      {
        id: "e3", sessionId: "sess-1", seq: 3, createdAt: 300,
        payload: {
          kind: "tool_result", toolCallId: "tc-1", toolName: "bash", isError: false, durationMs: 15,
          content: [{ type: "text", text: "file.ts" }, { type: "image", mimeType: "image/jpeg", url: "https://example.com/a.jpg" }],
          details: { exitCode: 0 },
        },
      },
      { id: "e4", sessionId: "sess-1", seq: 4, createdAt: 400, payload: { kind: "compaction", summary: "sum", tokensBefore: 9000 } },
      { id: "e5", sessionId: "sess-1", seq: 5, createdAt: 500, payload: { kind: "branch_summary", summary: "branch" } },
      { id: "e6", sessionId: "sess-1", seq: 6, createdAt: 600, payload: { kind: "model_change", provider: "openai", modelId: "gpt-5", modelName: "GPT 5" } },
      { id: "e7", sessionId: "sess-1", seq: 7, createdAt: 700, payload: { kind: "custom", customType: "note", content: [{ type: "text", text: "hi" }], display: true } },
      { id: "e8", sessionId: "sess-1", seq: 8, createdAt: 800, payload: { kind: "system_update", section: "time", content: "now" } },
    ];

    const msgs = entries.flatMap(entryToMessages);
    expect(msgs.map((m) => m.role)).toEqual([
      "user", "assistant", "toolResult", "compactionSummary", "branchSummary", "modelChange", "custom", "system",
    ]);
    expect(msgs[0]).toMatchObject({
      role: "user",
      content: [
        { type: "text", text: "look at this" },
        { type: "image", data: "", mimeType: "image/png", url: "/api/blobs/abc%2F123" },
      ],
    });
    expect(msgs[1]).toMatchObject({
      role: "assistant",
      stopReason: "toolUse",
      content: [
        { type: "thinking", thinking: "hmm", durationMs: 42, streaming: false },
        { type: "text", text: "running" },
        { type: "toolCall", id: "tc-1", name: "bash", arguments: { command: "ls" } },
      ],
    });
    expect(msgs[2]).toMatchObject({
      role: "toolResult",
      toolCallId: "tc-1",
      durationMs: 15,
      details: { exitCode: 0 },
    });
    expect(msgs[4]).toEqual({ role: "branchSummary", summary: "branch", timestamp: 500 });
  });
});

describe("reduceWireSnapshot & synthesizeSubagentViewMeta", () => {
  test("maps all snapshot fields including blob images, stats total, running bg tasks, and skills", () => {
    const snapshot = makeSnapshot({
      entries: [
        {
          id: "u-1", sessionId: "sess-1", seq: 1, createdAt: 100,
          payload: { kind: "user", content: [{ type: "image", mimeType: "image/png", blobHash: "h1" }] },
        },
      ],
      queue: [{
        id: "q-1",
        mode: "steer",
        text: "wait",
        files: [{ name: "notes.txt", content: "hello" }],
        images: [{ type: "image", mimeType: "image/png", blobHash: "qimg1" }],
        imageCount: 1,
        createdAt: 200,
      }],
    });
    const state = reduceWireSnapshot(initialSessionState, snapshot);
    expect(state.loaded).toBe(true);
    expect(state.lastSeq).toBe(10);
    expect(state.stats?.tokens.total).toBe(1700);
    expect(state.backgroundTasks).toEqual([{ id: "bg-1", startedAt: 1_700_000_000_100 }]);
    expect(state.widgets).toEqual([{ key: "w1", lines: ["line 1"], placement: "aboveEditor" }]);
    expect(state.skills).toEqual([
      { name: "review", command: "skill:review", description: "Code review" },
      { name: "reload", command: "reload", description: "Reload runtime" },
    ]);
    expect(state.mcpServers.map((s) => [s.name, s.state])).toEqual([["github", "connected"], ["linear", "needs-auth"]]);
    expect(state.queuedPrompts).toEqual([{
      id: "q-1",
      text: "wait",
      files: [{ name: "notes.txt", content: "hello" }],
      images: [{ type: "image", data: "", mimeType: "image/png", url: "/api/blobs/qimg1" }],
    }]);
    expect(state.messages[0]).toMatchObject({
      role: "user",
      content: [{ type: "image", data: "", mimeType: "image/png", url: "/api/blobs/h1" }],
    });
  });

  test("synthesizes SubagentViewMeta when parentSessionId is present and readOnlySubagent is true", () => {
    const snapshot = makeSnapshot({
      meta: { id: "sub-9999abcd", nodeId: "local", cwd: "/tmp/sub", title: "Helper", lifecycle: "active", parentSessionId: "parent-1" },
      status: "running",
      isStreaming: true,
    });
    const meta = synthesizeSubagentViewMeta(snapshot, { parentTitle: "Main" });
    expect(meta).toMatchObject({
      parentId: "parent-1",
      parentTitle: "Main",
      id: "sub-9999abcd",
      ref: "sub-9999",
      name: "Helper",
      status: "running",
      turns: 2,
      tokens: 1700,
    });
    const state = reduceWireSnapshot(initialSessionState, snapshot, { parentTitle: "Main", readOnlySubagent: true });
    expect(state.subagentView).toEqual(meta ?? null);
    expect(state.editorFocusRequest).toBe(0);
  });
});

describe("reduceWireEvent", () => {
  test("P0 regression: never drops ephemeral events when seq === snapshot.lastSeq, only deduplicates persisted entry_appended", () => {
    let state = reduceWireSnapshot(initialSessionState, makeSnapshot({ lastSeq: 10 }));

    // Ephemeral events with seq === 10 MUST be applied.
    state = applyEvents(state, [
      makeEvent(10, { type: "turn_started", entryId: "e-live" }, 1000),
      makeEvent(10, { type: "content_delta", entryId: "e-live", blockIndex: 0, delta: { deltaType: "text", text: "hello " } }, 1010),
      makeEvent(10, { type: "content_delta", entryId: "e-live", blockIndex: 0, delta: { deltaType: "text", text: "world" } }, 1020),
      makeEvent(10, { type: "tool_started", toolCallId: "tc-1", toolName: "bash", args: { command: "echo hi" } }, 1030),
      makeEvent(10, { type: "tool_output_delta", toolCallId: "tc-1", chunk: "hi\n" }, 1040),
    ]);
    expect(state.isStreaming).toBe(true);
    expect(state.streamingMsg?.content).toEqual([{ type: "text", text: "hello world" }]);
    expect(state.toolRuns.get("tc-1")?.output).toBe("hi\n");

    // Persisted entry_appended with entry.seq <= 10 MUST be dropped.
    state = reduceWireEvent(state, makeEvent(10, {
      type: "entry_appended",
      entry: { id: "e-stale", sessionId: "sess-1", seq: 10, createdAt: 900, payload: { kind: "user", content: [{ type: "text", text: "stale" }] } },
    }));
    expect(state.messages).toHaveLength(0);

    // turn_ended finalizes e-live and records it in finalizedEntryIds.
    state = reduceWireEvent(state, makeEvent(10, {
      type: "turn_ended", entryId: "e-live", stopReason: "end_turn",
      usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
    }, 1100));
    expect(state.messages).toHaveLength(1);
    expect(state.isStreaming).toBe(false);

    // Persisted echo of e-live advances lastSeq to 11 but does NOT duplicate the assistant message.
    state = reduceWireEvent(state, makeEvent(11, {
      type: "entry_appended",
      entry: { id: "e-live", sessionId: "sess-1", seq: 11, createdAt: 1100, payload: { kind: "assistant", content: [{ type: "text", text: "hello world" }], stopReason: "end_turn" } },
    }));
    expect(state.lastSeq).toBe(11);
    expect(state.messages).toHaveLength(1);
  });

  test("reduces full multi-turn streaming + tool execution cleanly", () => {
    let state = reduceWireSnapshot(initialSessionState, makeSnapshot({ lastSeq: 0 }));
    state = applyEvents(state, [
      makeEvent(1, { type: "turn_started", entryId: "a-1" }, 1000),
      makeEvent(2, { type: "content_delta", entryId: "a-1", blockIndex: 0, delta: { deltaType: "thinking", thinking: "plan" } }, 1050),
      makeEvent(3, { type: "content_delta", entryId: "a-1", blockIndex: 1, delta: { deltaType: "tool_call_start", id: "tc-1", name: "bash" } }, 1150),
      makeEvent(4, { type: "content_delta", entryId: "a-1", blockIndex: 1, delta: { deltaType: "tool_call_args", partialJson: '{"command":"ls"}' } }, 1160),
      makeEvent(5, { type: "turn_ended", entryId: "a-1", stopReason: "tool_use", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } }, 1200),
      makeEvent(6, { type: "tool_started", toolCallId: "tc-1", toolName: "bash", args: { command: "ls" } }, 1210),
      makeEvent(7, { type: "tool_output_delta", toolCallId: "tc-1", chunk: "README.md\n" }, 1220),
      makeEvent(8, { type: "tool_finished", toolCallId: "tc-1", toolName: "bash", isError: false, durationMs: 20 }, 1230),
      makeEvent(9, { type: "entry_appended", entry: { id: "tr-1", sessionId: "sess-1", seq: 9, createdAt: 1230, payload: { kind: "tool_result", toolCallId: "tc-1", toolName: "bash", content: [{ type: "text", text: "README.md\n" }], isError: false, durationMs: 20 } } }, 1230),
      makeEvent(10, { type: "turn_started", entryId: "a-2" }, 1300),
      makeEvent(11, { type: "content_delta", entryId: "a-2", blockIndex: 0, delta: { deltaType: "text", text: "Done." } }, 1310),
      makeEvent(12, { type: "turn_ended", entryId: "a-2", stopReason: "end_turn", usage: { input: 2, output: 2, cacheRead: 0, cacheWrite: 0 } }, 1400),
    ]);

    expect(state.messages.map((m) => m.role)).toEqual(["assistant", "toolResult", "assistant"]);
    expect(state.messages[0]).toMatchObject({
      role: "assistant",
      stopReason: "toolUse",
      content: [
        { type: "thinking", thinking: "plan", durationMs: 100, streaming: false },
        { type: "toolCall", id: "tc-1", name: "bash", arguments: { command: "ls" } },
      ],
    });
    expect(state.toolRuns.get("tc-1")).toMatchObject({ status: "done", output: "README.md\n", durationMs: 20 });
    expect(state.isStreaming).toBe(false);
  });

  test("handles compaction, notices, entries_replaced, queue, subagents, bg tasks, mcp, statuses, widgets, stats, and meta updates", () => {
    let state = reduceWireSnapshot(initialSessionState, makeSnapshot({ lastSeq: 5 }));
    state = applyEvents(state, [
      makeEvent(6, { type: "compaction_state", active: true }),
      makeEvent(7, { type: "compaction_state", active: false, error: "too small" }),
      makeEvent(8, { type: "notice", level: "warning", message: "Heads up" }),
      makeEvent(9, {
        type: "queue_updated",
        items: [{
          id: "q-1",
          mode: "steer",
          text: "next",
          files: [{ name: "spec.md", content: "# spec" }],
          images: [{ type: "image", mimeType: "image/webp", url: "/api/blobs/qimg2" }],
          imageCount: 1,
          createdAt: 10,
        }],
      }),
      makeEvent(10, { type: "subagents_updated", agents: [] }),
      makeEvent(11, { type: "background_tasks_updated", tasks: [{ id: "bg-9", kind: "bash", command: "sleep 1", startedAt: 99, running: true }] }),
      makeEvent(12, { type: "mcp_servers_updated", servers: [{ name: "s", status: "connected", transport: "stdio", toolCount: 2, scope: "global" }] }),
      makeEvent(13, { type: "statuses_updated", statuses: [{ key: "k", text: "v" }] }),
      makeEvent(14, { type: "widgets_updated", widgets: [{ key: "w", lines: ["x"], placement: "below_editor" }] }),
      makeEvent(15, { type: "stats_updated", stats: SAMPLE_STATS }),
      makeEvent(16, {
        type: "session_meta_updated",
        meta: { id: "sess-1", nodeId: "local", cwd: "/tmp/project", title: "Renamed", lifecycle: "active" },
        model: SAMPLE_MODEL, thinkingLevel: "high", thinkingLevels: ["low", "high"], status: "running",
      }),
    ]);

    expect(state.errorMsg).toBe("too small");
    expect(state.warnings).toEqual(["Heads up"]);
    expect(state.queuedPrompts).toEqual([{
      id: "q-1",
      text: "next",
      files: [{ name: "spec.md", content: "# spec" }],
      images: [{ type: "image", data: "", mimeType: "image/webp", url: "/api/blobs/qimg2" }],
    }]);
    expect(state.subagents).toEqual([]);
    expect(state.backgroundTasks).toEqual([{ id: "bg-9", startedAt: 99 }]);
    expect(state.mcpServers).toEqual([{ name: "s", state: "connected", toolCount: 2 }]);
    expect(state.statuses).toEqual([{ key: "k", text: "v" }]);
    expect(state.widgets).toEqual([{ key: "w", lines: ["x"], placement: "belowEditor" }]);
    expect(state.stats?.tokens.total).toBe(1700);
    expect(state.thinkingLevel).toBe("high");
    expect(state.isStreaming).toBe(true);

    // entries_replaced resets lastSeq and finalizedEntryIds.
    state = reduceWireEvent(state, makeEvent(17, {
      type: "entries_replaced",
      entries: [
        { id: "c-1", sessionId: "sess-1", seq: 20, createdAt: 200, payload: { kind: "compaction", summary: "compact", tokensBefore: 5000 } },
      ],
    }));
    expect(state.lastSeq).toBe(20);
    expect(state.messages).toEqual([{ role: "compactionSummary", summary: "compact", tokensBefore: 5000, timestamp: 200 }]);
  });
});

describe("normalizeSendAction", () => {
  test("converts bare /reload send into reload action and leaves other actions untouched", () => {
    expect(normalizeSendAction({ type: "send", message: "  /reload  ", clientId: "c1" })).toEqual({ type: "reload" });
    expect(normalizeSendAction({
      type: "send", message: "/reload", images: [{ type: "image", data: "abc", mimeType: "image/png" }], clientId: "c2",
    })).toEqual({
      type: "send", message: "/reload", images: [{ type: "image", data: "abc", mimeType: "image/png" }], clientId: "c2",
    });
    expect(normalizeSendAction({ type: "cancel_queued", id: "q-9" })).toEqual({ type: "cancel_queued", id: "q-9" });
    expect(normalizeSendAction({ type: "mcp_action", action: "reconnect", serverName: "github" })).toEqual({
      type: "mcp_action", action: "reconnect", serverName: "github",
    });
    expect(normalizeSendAction({ type: "respond_dialog", id: "d1", response: { kind: "select", value: "opt-a" } })).toEqual({
      type: "respond_dialog", id: "d1", response: { kind: "select", value: "opt-a" },
    });
  });
});

describe("workspace DOM ids", () => {
  test("every byId() lookup in core/ui-v2/*.ts exists in workspace.html", async () => {
    const html = await Bun.file(new URL("./workspace.html", import.meta.url)).text();
    const htmlIds = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
    const dir = new URL("./", import.meta.url);
    const missing: string[] = [];
    for (const file of ["browser.ts", "projects.ts", "dialogs.ts", "folder-picker.ts"]) {
      const src = await Bun.file(new URL(file, dir)).text();
      for (const m of src.matchAll(/\bbyId(?:<[^>]+>)?\("([^"]+)"\)/g)) {
        if (!htmlIds.has(m[1])) missing.push(`${file}: #${m[1]}`);
      }
    }
    expect(missing).toEqual([]);
  });
});

describe("typed HarnessEvent, ToolDisplay, and structured User fields", () => {
  test("entryToMessages maps harness_event, structured user skill/files, and typed tool display", () => {
    const entries: WireEntry[] = [
      {
        id: "u1", sessionId: "s1", seq: 1, createdAt: 100,
        payload: {
          kind: "user",
          content: [{ type: "text", text: "Check file" }],
          skill: { name: "die", location: "/cfg/skills/die", content: "Close out." },
          files: [{ name: "a.ts", content: "export const x = 1;" }],
        },
      },
      {
        id: "h1", sessionId: "s1", seq: 2, createdAt: 200,
        payload: {
          kind: "harness_event",
          event: {
            eventKind: "background_task",
            id: "bg-1",
            taskKind: "bash",
            event: "exit",
            description: "Run grep",
            status: "done",
            exitCode: 0,
            elapsedSeconds: 1.5,
            output: "match",
          },
        },
      },
      {
        id: "t1", sessionId: "s1", seq: 3, createdAt: 300,
        payload: {
          kind: "tool_result",
          toolCallId: "c1",
          toolName: "agent_list",
          content: [{ type: "text", text: "[]" }],
          isError: false,
          display: {
            kind: "agent_list",
            peers: [{ ref: "a1", status: "idle", title: "Helper", cwd: "/repo" }],
          },
        },
      },
      {
        id: "t2", sessionId: "s1", seq: 4, createdAt: 310,
        payload: {
          kind: "tool_result",
          toolCallId: "c2",
          toolName: "agent_send",
          content: [{ type: "text", text: "ok" }],
          isError: false,
          display: {
            kind: "agent_send",
            to: "a1",
            delivered: "triggered",
            mode: "followUp",
            revived: true,
          },
        },
      },
      {
        id: "t3", sessionId: "s1", seq: 5, createdAt: 320,
        payload: {
          kind: "tool_result",
          toolCallId: "c3",
          toolName: "web_search",
          content: [{ type: "text", text: "# Result" }],
          isError: false,
          display: { kind: "markdown" },
        },
      },
      {
        id: "t4", sessionId: "s1", seq: 6, createdAt: 330,
        payload: {
          kind: "tool_result",
          toolCallId: "c4",
          toolName: "bash",
          content: [{ type: "text", text: "bg" }],
          isError: false,
          display: { kind: "background_task", id: "bg-9", taskKind: "bash" },
        },
      },
    ];

    const msgs = entries.flatMap(entryToMessages);
    expect(msgs[0]).toMatchObject({
      role: "user",
      skill: { name: "die", location: "/cfg/skills/die", content: "Close out." },
      files: [{ name: "a.ts", content: "export const x = 1;" }],
    });
    expect(msgs[1]).toEqual({
      role: "harnessEvent",
      event: {
        eventKind: "background_task",
        id: "bg-1",
        taskKind: "bash",
        event: "exit",
        description: "Run grep",
        status: "done",
        exitCode: 0,
        elapsedSeconds: 1.5,
        output: "match",
      },
      timestamp: 200,
    });

    const runs = buildToolRunsFromMessages(msgs);
    expect(runs.get("c1")?.agentList).toEqual({
      peers: [{ ref: "a1", status: "idle", title: "Helper", cwd: "/repo" }],
      olderDormant: undefined,
    });
    expect(runs.get("c2")?.agentSend).toEqual({
      to: "a1",
      delivered: "triggered",
      mode: "followUp",
      revived: true,
    });
    expect(runs.get("c3")?.outputMimeType).toBe("text/markdown");
    expect(runs.get("c4")?.backgroundTaskId).toBe("bg-9");
  });

  test("summarizeToolArgs handles agent_stop target and bg_stop all/id", () => {
    expect(summarizeToolArgs("agent_stop", { target: "worker-1" })).toEqual({ text: "worker-1", mono: true });
    expect(summarizeToolArgs("bg_stop", { all: true })).toEqual({ text: "all", mono: true });
    expect(summarizeToolArgs("bg_stop", { id: "bg-1234" })).toEqual({ text: "bg-1234", mono: true });
  });

  test("handles skills_updated SSE events and adapts reload/compact/archive builtins", () => {
    let state = reduceWireSnapshot(initialSessionState, makeSnapshot({ skills: [] }));
    state = reduceWireEvent(state, makeEvent(11, {
      type: "skills_updated",
      skills: [
        { name: "review", description: "Code review", path: "/skills/review/SKILL.md" },
        { name: "reload", description: "Reload runtime" },
        { name: "compact", description: "Compact history" },
        { name: "archive", description: "Archive session" },
      ],
    }));
    expect(state.skills).toEqual([
      { name: "review", command: "skill:review", description: "Code review" },
      { name: "reload", command: "reload", description: "Reload runtime" },
      { name: "compact", command: "compact", description: "Compact history" },
      { name: "archive", command: "archive", description: "Archive session" },
    ]);
  });
});
