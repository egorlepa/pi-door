import { describe, expect, spyOn, test } from "bun:test";
import hljs from "highlight.js/lib/core";
import { highlightCached, splitHighlightedLines } from "../highlight";

describe("splitHighlightedLines", () => {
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
  test("evicts least-recently-used entries when total cached characters exceed 4M cap", () => {
    const spy = spyOn(hljs, "highlight").mockImplementation((code) => ({ value: code }) as ReturnType<typeof hljs.highlight>);
    try {
      const a = "a".repeat(900_000);
      const b = "b".repeat(900_000);
      const c = "c".repeat(900_000);
      const huge = "x".repeat(3_000_000);

      // Each cached entry counts key.length + value.length (~1.8M chars), so two fit under 4M.
      expect(highlightCached(a, "plaintext")).toBe(a);
      expect(highlightCached(b, "plaintext")).toBe(b);
      expect(spy).toHaveBeenCalledTimes(2);

      // Touch a so b becomes least-recently-used.
      expect(highlightCached(a, "plaintext")).toBe(a);
      expect(spy).toHaveBeenCalledTimes(2);

      // Adding c pushes total past 4M (~5.4M), so b (LRU) must be evicted while a stays cached.
      expect(highlightCached(c, "plaintext")).toBe(c);
      expect(spy).toHaveBeenCalledTimes(3);

      expect(highlightCached(a, "plaintext")).toBe(a);
      expect(spy).toHaveBeenCalledTimes(3);

      // b was evicted and is recomputed (evicting c).
      expect(highlightCached(b, "plaintext")).toBe(b);
      expect(spy).toHaveBeenCalledTimes(4);

      // Single entry exceeding cap (~6M > 4M) is returned without being cached.
      expect(highlightCached(huge, "plaintext")).toBe(huge);
      expect(highlightCached(huge, "plaintext")).toBe(huge);
      expect(spy).toHaveBeenCalledTimes(6);
    } finally {
      spy.mockRestore();
    }
  });
});
