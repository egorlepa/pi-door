import { describe, expect, test } from "bun:test";
import { splitHighlightedLines } from "../highlight";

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
