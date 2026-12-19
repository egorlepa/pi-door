import { describe, expect, test } from "bun:test";
import {
  ancestorDirsBetween, fileRawUrl, formatFileSize, isMarkdownFileName, languageFromFileName,
  parentDirectory, parseFileReference, relativeToRoot,
} from "../files";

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
  });

  test("preserves trailing slash flag for directory links", () => {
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

  test("parentDirectory handles root and nested paths", () => {
    expect(parentDirectory("/work/app/file.ts")).toBe("/work/app");
    expect(parentDirectory("/file.ts")).toBe("/");
    expect(parentDirectory("/")).toBe("/");
  });

  test("languageFromFileName maps extensions and special filenames", () => {
    expect(languageFromFileName("index.tsx")).toBe("typescript");
    expect(languageFromFileName("Makefile")).toBe("makefile");
    expect(languageFromFileName(".env.production")).toBe("ini");
    expect(languageFromFileName("pi-door-web.service")).toBe("ini");
    expect(languageFromFileName("unknown.xyz")).toBeUndefined();
  });

  test("formatFileSize, isMarkdownFileName, fileRawUrl", () => {
    expect(formatFileSize(512)).toBe("512 B");
    expect(formatFileSize(2048)).toBe("2 KB");
    expect(isMarkdownFileName("README.MD")).toBe(true);
    expect(isMarkdownFileName("app.ts")).toBe(false);
    expect(fileRawUrl("/a/b.png", { download: true, mtimeMs: 1234.9 })).toBe("/api/files/raw?path=%2Fa%2Fb.png&download=1&v=1234");
  });
});
