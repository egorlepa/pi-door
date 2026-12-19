import { expect, mock, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentMessage, AssistantBlock } from "../../shared/protocol";
import { startFirefox } from "../../web/tests/firefox";
import {
  buildCompactionSummaryLinks,
  classifyMarkdownLink,
  DOMPURIFY_CONFIG,
  groupAssistantBlocks,
  NATIVE_SANITIZER_CONFIG,
  renderMarkdown,
  safeSetHTML,
} from "../transcript";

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
        hasSvg: Boolean(copyBtn?.querySelector("svg.code-copy-icon-copy")),
        hasRect: Boolean(copyBtn?.querySelector("svg.code-copy-icon-copy rect")),
        hasPath: Boolean(copyBtn?.querySelector("svg.code-copy-icon-copy path")),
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
      hasRect: boolean;
      hasPath: boolean;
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
    expect(result.hasRect).toBe(true);
    expect(result.hasPath).toBe(true);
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

test("buildCompactionSummaryLinks assigns unique ids and maps each compactionPoint to its nearest preceding summary", () => {
  const messages: AgentMessage[] = [
    { role: "compactionPoint", tokensBefore: 500, timestamp: 0 },
    { role: "compactionSummary", summary: "first", tokensBefore: 1000, timestamp: 1 },
    { role: "compactionPoint", tokensBefore: 1000, timestamp: 2 },
    { role: "compactionSummary", summary: "second", tokensBefore: 2000, timestamp: 3 },
    { role: "compactionPoint", tokensBefore: 2000, timestamp: 4 },
  ];
  const { summaryIds, pointTargets } = buildCompactionSummaryLinks(messages, "pi-compaction-summary-test");
  expect(summaryIds.get(1)).toBe("pi-compaction-summary-test-1");
  expect(summaryIds.get(3)).toBe("pi-compaction-summary-test-3");
  expect(summaryIds.get(1)).not.toBe(summaryIds.get(3));

  expect(pointTargets.get(0)).toBeUndefined();
  expect(pointTargets.get(2)).toBe("pi-compaction-summary-test-1");
  expect(pointTargets.get(4)).toBe("pi-compaction-summary-test-3");
});

test("safeSetHTML uses native el.setHTML with NATIVE_SANITIZER_CONFIG when available", () => {
  let received: { html: string; options?: { sanitizer?: unknown } } | undefined;
  const el = {
    isConnected: true,
    setHTML(html: string, options?: { sanitizer?: unknown }) {
      received = { html, options };
    },
  } as unknown as HTMLElement;

  safeSetHTML(el, "<p>hello</p>");
  expect(received).toEqual({
    html: "<p>hello</p>",
    options: { sanitizer: NATIVE_SANITIZER_CONFIG },
  });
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
