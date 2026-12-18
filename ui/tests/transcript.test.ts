import { expect, test } from "bun:test";
import type { AssistantBlock } from "../../shared/protocol";
import { groupAssistantBlocks, renderMarkdown } from "../transcript";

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
  expect(rendered.html).toContain('role="button" tabindex="0" class="file-link"');
  expect(rendered.html).toContain('title="ui/transcript.tsx#L10"');
  expect(rendered.html).toContain('role="link" tabindex="0" class="external-link"');
  expect(rendered.html).toContain('title="API docs\nhttps://example.com/docs"');
  expect(rendered.html).not.toContain("javascript:");
  expect([...rendered.fileLinks.values()]).toEqual(["ui/transcript.tsx#L10"]);
  expect([...rendered.externalLinks.values()]).toEqual(["https://example.com/docs"]);
});
