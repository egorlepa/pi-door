import { expect, test } from "bun:test";
import type { AssistantBlock } from "../src/protocol";
import { groupAssistantBlocks } from "../src/webview/transcript";

test("groupAssistantBlocks merges adjacent thinking blocks while preserving interleaved blocks", () => {
  const content: AssistantBlock[] = [
    { type: "thinking", thinking: "**Step 1**" },
    { type: "thinking", thinking: "**Step 2**\n\n**Step 3**" },
    { type: "text", text: "Working on it" },
    { type: "thinking", thinking: "**Step 4**" },
    { type: "toolCall", id: "tc-1", name: "bash", arguments: { command: "ls" } },
  ];

  expect(groupAssistantBlocks(content)).toEqual([
    {
      index: 0,
      block: {
        type: "thinking",
        thinking: "**Step 1**\n\n**Step 2**\n\n**Step 3**",
        startedAt: undefined,
        durationMs: undefined,
        streaming: false,
      },
    },
    { index: 2, block: { type: "text", text: "Working on it" } },
    {
      index: 3,
      block: {
        type: "thinking",
        thinking: "**Step 4**",
        startedAt: undefined,
        durationMs: undefined,
        streaming: false,
      },
    },
    { index: 4, block: { type: "toolCall", id: "tc-1", name: "bash", arguments: { command: "ls" } } },
  ]);
});

test("groupAssistantBlocks sums durations, keeps earliest startedAt, and tracks live streaming", () => {
  const content: AssistantBlock[] = [
    { type: "thinking", thinking: "Chunk 1", startedAt: 1000, durationMs: 2200, streaming: false },
    { type: "thinking", thinking: "Chunk 2", startedAt: 3300, streaming: true },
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
  ]);

  const finished: AssistantBlock[] = [
    { type: "thinking", thinking: "Chunk 1", startedAt: 1000, durationMs: 2200, streaming: false },
    { type: "thinking", thinking: "Chunk 2", startedAt: 3300, durationMs: 1800, streaming: false },
  ];

  expect(groupAssistantBlocks(finished)).toEqual([
    {
      index: 0,
      block: {
        type: "thinking",
        thinking: "Chunk 1\n\nChunk 2",
        startedAt: 1000,
        durationMs: 4000,
        streaming: false,
      },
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
