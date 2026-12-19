import { describe, expect, spyOn, test } from "bun:test";
import hljs from "highlight.js/lib/core";
import { highlightCached, splitHighlightedLines } from "../highlight";

describe("splitHighlightedLines", () => {
  test("splits plain single and multi-line HTML cleanly", () => {
    expect(splitHighlightedLines("const a = 1;")).toEqual(["const a = 1;"]);
    expect(splitHighlightedLines("a\n\nb")).toEqual(["a", "", "b"]);
  });

  test("balances open span tags across line breaks including nested spans", () => {
    const html = '<span class="hljs-comment">/* line 1\n<span class="hljs-doctag">@param</span> x\nline 3 */</span>\nconst y = 2;';
    expect(splitHighlightedLines(html)).toEqual([
      '<span class="hljs-comment">/* line 1</span>',
      '<span class="hljs-comment"><span class="hljs-doctag">@param</span> x</span>',
      '<span class="hljs-comment">line 3 */</span>',
      "const y = 2;",
    ]);
  });
});

describe("highlightCached", () => {
  test("evicts oldest entries when total cached characters exceed 4M cap", () => {
    const spy = spyOn(hljs, "highlight").mockImplementation((code) => ({ value: code }) as ReturnType<typeof hljs.highlight>);
    try {
      const a = "a".repeat(1_100_000);
      const b = "b".repeat(1_100_000);
      const c = "c".repeat(1_100_000);
      const huge = "x".repeat(4_100_000);

      // Each cached entry counts key.length + value.length (~2.2M chars).
      expect(highlightCached(a, "plaintext")).toBe(a);
      expect(spy).toHaveBeenCalledTimes(1);

      // Cache hit for a
      expect(highlightCached(a, "plaintext")).toBe(a);
      expect(spy).toHaveBeenCalledTimes(1);

      // Adding b pushes total past 4M (~4.4M), so a must be evicted.
      expect(highlightCached(b, "plaintext")).toBe(b);
      expect(spy).toHaveBeenCalledTimes(2);

      // b stays cached.
      expect(highlightCached(b, "plaintext")).toBe(b);
      expect(spy).toHaveBeenCalledTimes(2);

      // a was evicted and is recomputed.
      expect(highlightCached(a, "plaintext")).toBe(a);
      expect(spy).toHaveBeenCalledTimes(3);

      // Adding c evicts b.
      expect(highlightCached(c, "plaintext")).toBe(c);
      expect(spy).toHaveBeenCalledTimes(4);

      // Single entry exceeding cap is returned without being cached.
      expect(highlightCached(huge, "plaintext")).toBe(huge);
      expect(highlightCached(huge, "plaintext")).toBe(huge);
      expect(spy).toHaveBeenCalledTimes(6);
    } finally {
      spy.mockRestore();
    }
  });
});
