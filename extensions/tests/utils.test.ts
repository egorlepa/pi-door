import { describe, expect, test } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import {
  clip,
  escapeXmlAttr,
  expandHome,
  isPathInsideDir,
  readBoundedInt,
  resolveUserPath,
  sliceUtf8Start,
  utf8CompleteLength,
  xmlAttrs,
} from "../lib/utils.ts";

describe("clip", () => {
  test("handles maxLen 0, 1, 2, 3, 5", () => {
    expect(clip("abcdef", 0)).toBe("");
    expect(clip("abcdef", 1)).toBe("a");
    expect(clip("abcdef", 2)).toBe("ab");
    expect(clip("abcdef", 3)).toBe("abc");
    expect(clip("abcdef", 5)).toBe("ab...");
    expect(clip("abc", 3)).toBe("abc");
    expect(clip("abc", 5)).toBe("abc");
    expect(clip("", 0)).toBe("");
  });
});

describe("utf8CompleteLength", () => {
  test("trims only incomplete trailing UTF-8 sequences", () => {
    expect(utf8CompleteLength(Buffer.alloc(0))).toBe(0);
    const ascii = Buffer.from("hello", "utf8");
    expect(utf8CompleteLength(ascii)).toBe(ascii.length);

    const cyr = Buffer.from("привет", "utf8"); // 2-byte chars
    expect(utf8CompleteLength(cyr)).toBe(cyr.length);
    expect(utf8CompleteLength(cyr.subarray(0, cyr.length - 1))).toBe(cyr.length - 2);

    const cjk = Buffer.from("中", "utf8"); // 3-byte char
    expect(utf8CompleteLength(cjk.subarray(0, 1))).toBe(0);
    expect(utf8CompleteLength(cjk.subarray(0, 2))).toBe(0);
    expect(utf8CompleteLength(cjk)).toBe(3);

    const emoji = Buffer.from("a😀", "utf8"); // 1 + 4 bytes
    expect(utf8CompleteLength(emoji.subarray(0, 2))).toBe(1);
    expect(utf8CompleteLength(emoji.subarray(0, 4))).toBe(1);
    expect(utf8CompleteLength(emoji)).toBe(5);
  });
});

describe("sliceUtf8Start", () => {
  test("backs up to valid UTF-8 character boundary", () => {
    const buf = Buffer.from("a😀b", "utf8"); // [0]=a, [1..4]=😀, [5]=b
    expect(sliceUtf8Start(buf, 0)).toBe("");
    expect(sliceUtf8Start(buf, -1)).toBe("");
    expect(sliceUtf8Start(Buffer.alloc(0), 10)).toBe("");
    expect(sliceUtf8Start(buf, 1)).toBe("a");
    expect(sliceUtf8Start(buf, 2)).toBe("a");
    expect(sliceUtf8Start(buf, 4)).toBe("a");
    expect(sliceUtf8Start(buf, 5)).toBe("a😀");
    expect(sliceUtf8Start(buf, 6)).toBe("a😀b");
    expect(sliceUtf8Start(buf, 100)).toBe("a😀b");
  });
});

describe("isPathInsideDir", () => {
  test("distinguishes inside, equal, outside, and prefix siblings", () => {
    expect(isPathInsideDir("/tmp/root/a/b", "/tmp/root")).toBe(true);
    expect(isPathInsideDir("/tmp/root", "/tmp/root")).toBe(false);
    expect(isPathInsideDir("/tmp/root", "/tmp/root", true)).toBe(true);
    expect(isPathInsideDir("/tmp/root-sibling/a", "/tmp/root")).toBe(false);
    expect(isPathInsideDir("/tmp/root/../other", "/tmp/root")).toBe(false);
  });
});

describe("path and xml helpers", () => {
  test("expandHome and resolveUserPath", () => {
    expect(expandHome("~")).toBe(os.homedir());
    expect(expandHome("~/foo")).toBe(path.join(os.homedir(), "foo"));
    expect(expandHome("rel/path")).toBe("rel/path");
    expect(resolveUserPath("~/bar", "/base")).toBe(path.join(os.homedir(), "bar"));
    expect(resolveUserPath("sub/file", "/base")).toBe(path.resolve("/base", "sub/file"));
  });

  test("escapeXmlAttr and xmlAttrs", () => {
    expect(escapeXmlAttr('a&b"c<d>e')).toBe("a&amp;b&quot;c&lt;d&gt;e");
    expect(xmlAttrs([["name", 'a&"b'], ["omit", undefined], ["n", 2]])).toBe('name="a&amp;&quot;b" n="2"');
  });

  test("readBoundedInt rejects non-finite and out-of-range values", () => {
    expect(readBoundedInt(Number.POSITIVE_INFINITY, 15, 1, 100)).toBe(15);
    expect(readBoundedInt(Number.NaN, 15, 1, 100)).toBe(15);
    expect(readBoundedInt(0, 15, 1, 100)).toBe(15);
    expect(readBoundedInt(101, 15, 1, 100)).toBe(15);
    expect(readBoundedInt(42.9, 15, 1, 100)).toBe(42);
  });
});
