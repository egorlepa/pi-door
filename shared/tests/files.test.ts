import { describe, expect, test } from "bun:test";
import { fileRawUrl, ancestorDirsBetween, parseFileReference, relativeToRoot } from "../files";

describe("parseFileReference", () => {
  test("parses file:// URLs with line ranges and percent encoding", () => {
    expect(parseFileReference("file:///home/user/my%20repo/app.ts#L42-L51")).toEqual({
      path: "/home/user/my repo/app.ts",
      lineStart: 42,
      lineEnd: 51,
    });
    expect(parseFileReference("file:///tmp/log.txt#L7")).toEqual({
      path: "/tmp/log.txt",
      lineStart: 7,
    });
  });

  test("parses workspace-relative paths with hash and colon line suffixes", () => {
    expect(parseFileReference("src/filename.ts#L10-L20")).toEqual({
      path: "src/filename.ts",
      lineStart: 10,
      lineEnd: 20,
    });
    expect(parseFileReference("src/filename.ts:42")).toEqual({
      path: "src/filename.ts",
      lineStart: 42,
    });
    expect(parseFileReference("src/filename.ts:42:8")).toEqual({
      path: "src/filename.ts",
      lineStart: 42,
      column: 8,
    });
    expect(parseFileReference("src/filename.ts:51-42")).toEqual({
      path: "src/filename.ts",
      lineStart: 42,
      lineEnd: 51,
    });
    expect(parseFileReference("src/utils/")).toEqual({
      path: "src/utils",
      trailingSlash: true,
    });
  });

  test("rejects control chars and remote file:// hosts", () => {
    expect(parseFileReference("")).toBeUndefined();
    expect(parseFileReference("a\0b")).toBeUndefined();
    expect(parseFileReference("file://evil.example/etc/passwd")).toBeUndefined();
  });
});

describe("path & formatting helpers", () => {
  test("relativeToRoot avoids sibling prefix collision", () => {
    expect(relativeToRoot("/work/app/src/a.ts", "/work/app")).toBe("src/a.ts");
    expect(relativeToRoot("/work/app", "/work/app")).toBe("");
    expect(relativeToRoot("/work/app2/src/a.ts", "/work/app")).toBeUndefined();
  });

  test("ancestorDirsBetween returns directories from root to parent or target dir", () => {
    expect(ancestorDirsBetween("/work/app/src/ui/a.ts", "/work/app", false)).toEqual([
      "/work/app",
      "/work/app/src",
      "/work/app/src/ui",
    ]);
    expect(ancestorDirsBetween("/work/app/src/ui", "/work/app", true)).toEqual([
      "/work/app",
      "/work/app/src",
      "/work/app/src/ui",
    ]);
    expect(ancestorDirsBetween("/other/file.ts", "/work/app")).toEqual([]);
  });
});

test("fileRawUrl appends node query param when provided", () => {
  expect(fileRawUrl("/srv/img.png", { mtimeMs: 1234.9 })).toBe("/api/files/raw?path=%2Fsrv%2Fimg.png&v=1234");
  expect(fileRawUrl("/srv/img.png", { download: true, nodeId: "node-b" })).toBe("/api/files/raw?path=%2Fsrv%2Fimg.png&download=1&node=node-b");
});
