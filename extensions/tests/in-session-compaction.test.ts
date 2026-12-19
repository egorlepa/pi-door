import { describe, expect, test } from "bun:test";
import { getCurrentTools, type Message, type Tool, type Usage } from "@earendil-works/pi-ai";
import inSessionCompactionExtension, {
  buildCompactionPrompt,
  extractSummary,
} from "../in-session-compaction.ts";
import { createMockPi, withTempAgentDir } from "./helpers.ts";

const COMPACTION_MARKER =
  "Your task is to create a detailed summary of the conversation so far, paying close attention to the user's explicit requests and your previous actions.";

const zeroUsage: Usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, totalFromProvider: true },
};

const makeUsage = (input: number, output: number, cacheRead = 0, costTotal = 0): Usage => ({
  input,
  output,
  cacheRead,
  cacheWrite: 0,
  totalTokens: input + output + cacheRead,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: costTotal, totalFromProvider: true },
});

const makeTool = (name: string): Tool => ({
  name,
  description: `${name} tool`,
  parameters: { type: "object", properties: {} } as Tool["parameters"],
});

const makeResponse = (overrides: Record<string, any> = {}) => ({
  role: "assistant",
  stopReason: "stop",
  content: [{ type: "text", text: "<analysis>ok</analysis>\n<summary>## Goal\nDone.</summary>" }],
  usage: zeroUsage,
  timestamp: 100,
  ...overrides,
});

const msgEntry = (id: string, parentId: string | null, message: Message, timestamp = 1) => ({
  type: "message",
  id,
  parentId,
  timestamp: new Date(timestamp).toISOString(),
  message,
});

const compactionEntry = (
  id: string,
  parentId: string | null,
  readFiles: string[],
  modifiedFiles: string[],
) => ({
  type: "compaction",
  id,
  parentId,
  timestamp: new Date(1).toISOString(),
  summary: "prior checkpoint",
  firstKeptEntryId: id,
  tokensBefore: 1000,
  details: { readFiles, modifiedFiles },
});

const makeBaseEntries = (includeHidden = true) => [
  msgEntry("e1", null, {
    role: "system",
    content: "Base system prompt",
    toolsAdded: includeHidden ? [makeTool("bash"), makeTool("hidden_tool")] : [makeTool("bash")],
    toolsRemoved: includeHidden
      ? [{ name: "old_visible" }, { name: "hidden_tool" }]
      : [{ name: "old_visible" }],
    timestamp: 1,
  }),
  msgEntry("e2", "e1", {
    role: "user",
    content: [{ type: "text", text: "Fix the cache bug." }],
    timestamp: 2,
  }),
  msgEntry("e3", "e2", {
    role: "assistant",
    content: [{ type: "text", text: "Inspecting files." }],
    api: "openai-responses",
    provider: "p",
    model: "m",
    usage: zeroUsage,
    stopReason: "stop",
    timestamp: 3,
  } as Message),
];

const makeEvent = (overrides: Record<string, any> = {}) => ({
  type: "session_before_compact",
  preparation: {
    firstKeptEntryId: "e2",
    tokensBefore: 4200,
    fileOps: {
      read: new Set<string>(),
      edited: new Set<string>(),
      written: new Set<string>(),
    },
    ...(overrides.preparation ?? {}),
  },
  branchEntries: overrides.branchEntries ?? makeBaseEntries(),
  customInstructions: overrides.customInstructions,
  reason: overrides.reason ?? "threshold",
  willRetry: overrides.willRetry ?? false,
  signal: overrides.signal ?? new AbortController().signal,
});

const makeCtx = (
  streamSimple: (model: any, input: any, opts: any) => { result: () => Promise<any> },
  overrides: Record<string, any> = {},
) => {
  const { modelRegistry, ...rest } = overrides;
  return {
    model: { provider: "p", id: "m", api: "openai-responses", reasoning: true },
    thinkingLevel: "medium",
    sessionManager: { getSessionId: () => "sess-123" },
    modelRegistry: {
      hasConfiguredAuth: () => true,
      streamSimple,
      ...modelRegistry,
    },
    ...rest,
  };
};

describe("in-session-compaction", () => {
  test("preserves prefix verbatim, strips hidden tool declarations, and appends marker prompt", async () => {
    await withTempAgentDir("pi-compaction-prefix-", async () => {
      const mock = createMockPi();
      const calls: Array<{ input: any; opts: any }> = [];

      mock.pi.events.on("pi-door:hidden-declarations", (hide: (name: string) => void) => {
        hide("hidden_tool");
        hide("");
      });
      inSessionCompactionExtension(mock.pi);

      const entries = makeBaseEntries(true);
      const result = await mock.emit(
        "session_before_compact",
        makeEvent({ branchEntries: entries, customInstructions: "Keep DB schema." }),
        makeCtx((_model, input, opts) => {
          calls.push({ input, opts });
          return { result: async () => makeResponse({ usage: makeUsage(100, 40, 20, 0.2) }) };
        }),
      );

      expect(calls).toHaveLength(1);
      const { messages } = calls[0].input;
      expect(messages).toHaveLength(4);

      // Prior non-system messages are forwarded verbatim without rewriting.
      expect(messages[1]).toEqual(entries[1].message);
      expect(messages[2]).toEqual(entries[2].message);

      // Hidden declarations are stripped from both toolsAdded and toolsRemoved.
      expect(messages[0].role).toBe("system");
      expect(messages[0].toolsAdded.map((t: Tool) => t.name)).toEqual(["bash"]);
      expect(messages[0].toolsRemoved.map((t: { name: string }) => t.name)).toEqual(["old_visible"]);
      expect(getCurrentTools(messages).map((t) => t.name)).toEqual(["bash"]);

      // Appended compaction prompt starts with the exact agy-bridge marker.
      const last = messages[3];
      expect(last.role).toBe("user");
      expect(last.content[0].text.startsWith(COMPACTION_MARKER)).toBe(true);
      expect(last.content[0].text).toContain("Additional Instructions:\nKeep DB schema.");

      expect(calls[0].opts.sessionId).toBe("sess-123");
      expect(calls[0].opts.reasoning).toBe("medium");
      expect(calls[0].opts.toolChoice).toBeUndefined();

      expect(result.compaction).toMatchObject({
        summary: "## Goal\nDone.",
        firstKeptEntryId: "e2",
        tokensBefore: 4200,
        usage: makeUsage(100, 40, 20, 0.2),
        details: { readFiles: [], modifiedFiles: [] },
      });
    });
  });

  test("retries tool-call response with toolChoice none while keeping sessionId, prefix, tools, and summed usage", async () => {
    await withTempAgentDir("pi-compaction-retry-", async () => {
      const mock = createMockPi();
      const calls: Array<{ input: any; opts: any }> = [];
      inSessionCompactionExtension(mock.pi);

      let attempt = 0;
      const result = await mock.emit(
        "session_before_compact",
        makeEvent({ branchEntries: makeBaseEntries(false) }),
        makeCtx((_model, input, opts) => {
          calls.push({ input, opts });
          attempt++;
          if (attempt === 1) {
            return {
              result: async () =>
                makeResponse({
                  stopReason: "toolUse",
                  content: [{ type: "toolCall", id: "tc1", name: "bash", arguments: { command: "ls" } }],
                  usage: makeUsage(50, 10, 100, 0.1),
                }),
            };
          }
          return {
            result: async () =>
              makeResponse({
                content: [{ type: "text", text: "<analysis>checked</analysis><summary>Clean text.</summary>" }],
                usage: makeUsage(60, 25, 110, 0.15),
              }),
          };
        }),
      );

      expect(calls).toHaveLength(2);
      expect(calls[0].opts.toolChoice).toBeUndefined();
      expect(calls[1].opts.toolChoice).toBe("none");
      expect(calls[1].opts.sessionId).toBe("sess-123");
      expect(calls[0].opts.sessionId).toBe("sess-123");

      // Prefix and active tool declarations stay identical across the retry.
      expect(calls[1].input.messages.slice(0, 3)).toEqual(calls[0].input.messages.slice(0, 3));
      expect(calls[1].input.messages[3].content).toEqual(calls[0].input.messages[3].content);
      expect(getCurrentTools(calls[1].input.messages).map((t) => t.name)).toEqual(["bash"]);

      expect(result.compaction.summary).toBe("Clean text.");
      expect(result.compaction.usage).toEqual(makeUsage(110, 35, 210, 0.25));
    });
  });

  test("extracts summary cleanly across nested/backticked analysis tags and rejects malformed summary blocks", () => {
    const valid = [
      "<analysis>",
      "Mention `<analysis>` and `</analysis>` literally in prose.",
      "<analysis>nested note</analysis>",
      "</analysis>",
      "<summary>",
      "## Goal",
      "Preserve literal `<analysis>` inside summary.",
      "</summary>",
    ].join("\n");
    expect(extractSummary(valid, true)).toBe("## Goal\nPreserve literal `<analysis>` inside summary.");

    // Rejects multiple summary blocks, unclosed tags, stray close tag, and missing required tag.
    expect(extractSummary("<summary>a</summary>\n<summary>b</summary>", true)).toBeNull();
    expect(extractSummary("<summary>unclosed", true)).toBeNull();
    expect(extractSummary("stray </summary>", true)).toBeNull();
    expect(extractSummary("<analysis>only analysis</analysis>", true)).toBeNull();
    expect(extractSummary("<analysis>unclosed<summary>ok</summary>", true)).toBeNull();
    expect(extractSummary("plain text without tags", true)).toBeNull();
    expect(extractSummary("<analysis>scratch</analysis>\nplain checkpoint", false)).toBe("plain checkpoint");

    // buildCompactionPrompt deduplicates a leading marker and tracks summary tag expectation.
    const deduped = buildCompactionPrompt(`${COMPACTION_MARKER}\n\n<summary>\nbody\n</summary>`);
    expect(deduped.expectsSummaryTag).toBe(true);
    expect(deduped.prompt.split(COMPACTION_MARKER)).toHaveLength(2);
    expect(buildCompactionPrompt("Plain template only").expectsSummaryTag).toBe(false);
  });

  test("merges file ops from the latest prior compaction only and promotes modified files out of readFiles", async () => {
    await withTempAgentDir("pi-compaction-fileops-", async () => {
      const mock = createMockPi();
      inSessionCompactionExtension(mock.pi);

      const branchEntries = [
        compactionEntry("c1", null, ["older-read.ts"], ["older-mod.ts"]),
        compactionEntry("c2", "c1", ["prev-read.ts", "edited-now.ts"], ["prev-mod.ts"]),
        msgEntry("e2", "c2", { role: "user", content: [{ type: "text", text: "Continue." }], timestamp: 2 }),
      ];
      const event = makeEvent({
        branchEntries,
        preparation: {
          firstKeptEntryId: "e2",
          tokensBefore: 2500,
          fileOps: {
            read: new Set(["cur-read.ts", "prev-mod.ts"]),
            edited: new Set(["edited-now.ts"]),
            written: new Set(["new-written.ts"]),
          },
        },
      });

      const result = await mock.emit(
        "session_before_compact",
        event,
        makeCtx(() => ({
          result: async () => makeResponse({ content: [{ type: "text", text: "<summary>State saved.</summary>" }] }),
        })),
      );

      expect(result.compaction.details).toEqual({
        readFiles: ["cur-read.ts", "prev-read.ts"],
        modifiedFiles: ["edited-now.ts", "new-written.ts", "prev-mod.ts"],
      });
      expect(result.compaction.summary).toBe(
        [
          "State saved.",
          "",
          "<read-files>",
          "cur-read.ts",
          "prev-read.ts",
          "</read-files>",
          "",
          "<modified-files>",
          "edited-now.ts",
          "new-written.ts",
          "prev-mod.ts",
          "</modified-files>",
        ].join("\n"),
      );
    });
  });

  test("falls back to undefined on unavailable model, auth, errors, empty summary, or throws; cancels on abort", async () => {
    await withTempAgentDir("pi-compaction-fallback-", async () => {
      const mock = createMockPi();
      inSessionCompactionExtension(mock.pi);

      let streamCalls = 0;
      const neverStream = () => {
        streamCalls++;
        return { result: async () => makeResponse() };
      };

      // Guard skips before invoking streamSimple.
      expect(await mock.emit("session_before_compact", makeEvent(), makeCtx(neverStream, { model: undefined }))).toBeUndefined();
      expect(
        await mock.emit(
          "session_before_compact",
          makeEvent(),
          makeCtx(neverStream, { model: { provider: "p", id: "v", api: "pi-virtual", reasoning: false } }),
        ),
      ).toBeUndefined();
      expect(
        await mock.emit(
          "session_before_compact",
          makeEvent(),
          makeCtx(neverStream, { modelRegistry: { hasConfiguredAuth: () => false } }),
        ),
      ).toBeUndefined();
      expect(streamCalls).toBe(0);

      // Non-retryable error, length truncation, and thrown exception fall back safely.
      expect(
        await mock.emit(
          "session_before_compact",
          makeEvent(),
          makeCtx(() => ({ result: async () => makeResponse({ stopReason: "error", errorMessage: "bad request", content: [] }) })),
        ),
      ).toBeUndefined();
      expect(
        await mock.emit(
          "session_before_compact",
          makeEvent(),
          makeCtx(() => ({ result: async () => makeResponse({ stopReason: "length" }) })),
        ),
      ).toBeUndefined();
      expect(
        await mock.emit(
          "session_before_compact",
          makeEvent(),
          makeCtx(() => {
            throw new Error("transport boom");
          }),
        ),
      ).toBeUndefined();

      // Missing <summary> retries once with the retry note, then falls back to undefined.
      const retryCalls: Array<{ input: any; opts: any }> = [];
      const missingRes = await mock.emit(
        "session_before_compact",
        makeEvent(),
        makeCtx((_model, input, opts) => {
          retryCalls.push({ input, opts });
          return { result: async () => makeResponse({ content: [{ type: "text", text: "   " }] }) };
        }),
      );
      expect(missingRes).toBeUndefined();
      expect(retryCalls).toHaveLength(2);
      expect(retryCalls[1].opts.sessionId).toBe("sess-123");
      expect(retryCalls[1].input.messages.slice(0, 3)).toEqual(retryCalls[0].input.messages.slice(0, 3));
      expect(retryCalls[1].input.messages[3].content[0].text).toContain("inside <summary></summary> tags");

      // Pre-aborted signal and aborted response return { cancel: true }.
      const ac = new AbortController();
      ac.abort();
      expect(await mock.emit("session_before_compact", makeEvent({ signal: ac.signal }), makeCtx(neverStream))).toEqual({
        cancel: true,
      });
      expect(
        await mock.emit(
          "session_before_compact",
          makeEvent(),
          makeCtx(() => ({ result: async () => makeResponse({ stopReason: "aborted", content: [] }) })),
        ),
      ).toEqual({ cancel: true });
    });
  });
});
