import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FileContentResponse, FileSearchResponse, FileTreeResponse, FileWatchEvent } from "../../shared/files";
import { getActiveWatchedDirCount, MAX_FILE_PREVIEW_BYTES, resolveUserFilePath, subscribeFileWatch } from "../files";
import { startWeb } from "../server";

let rootDir = "";
let stateDir = "";
let server: Awaited<ReturnType<typeof startWeb>>;
let baseUrl = "";

beforeAll(async () => {
  rootDir = mkdtempSync(join(tmpdir(), "pi-door-files-ws-"));
  stateDir = mkdtempSync(join(tmpdir(), "pi-door-files-state-"));

  mkdirSync(join(rootDir, "src", "nested"), { recursive: true });
  mkdirSync(join(rootDir, "node_modules", "pkg"), { recursive: true });
  mkdirSync(join(rootDir, ".git"), { recursive: true });

  writeFileSync(join(rootDir, "README.md"), "# Hello\n\nSee [app.ts](src/app.ts#L2).\n", "utf8");
  writeFileSync(join(rootDir, ".env"), "PORT=3000\n", "utf8");
  writeFileSync(join(rootDir, ".git", "HEAD"), "ref: refs/heads/main\n", "utf8");
  writeFileSync(join(rootDir, "node_modules", "pkg", "index.js"), "module.exports = 1;\n", "utf8");
  writeFileSync(join(rootDir, "src", "app.ts"), "export const a = 1;\nexport const b = 2;\n", "utf8");
  writeFileSync(join(rootDir, "src", "nested", "util.ts"), "export const u = 3;\n", "utf8");
  writeFileSync(join(rootDir, "icon.svg"), '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>\n', "utf8");
  writeFileSync(join(rootDir, "pixel.png"), Buffer.from("89504e470d0a1a0a0000000d49484452", "hex"));
  writeFileSync(join(rootDir, "data.bin"), Buffer.from([0x00, 0x01, 0x02, 0x03, 0x00, 0xff]));

  // Large UTF-8 file (> 512 KB) with multi-byte characters near the boundary
  const line = "Привет мир 0123456789\n";
  const repeats = Math.ceil((MAX_FILE_PREVIEW_BYTES + 4096) / Buffer.byteLength(line));
  writeFileSync(join(rootDir, "large.txt"), line.repeat(repeats), "utf8");

  symlinkSync(join(rootDir, "src"), join(rootDir, "src-link"));
  symlinkSync(join(rootDir, "does-not-exist"), join(rootDir, "broken-link"));

  server = await startWeb({ port: 0, stateDir });
  baseUrl = server.url.origin;
});

afterAll(async () => {
  await server?.close();
  rmSync(rootDir, { recursive: true, force: true });
  rmSync(stateDir, { recursive: true, force: true });
});

describe("/api/files/*", () => {
  test("lists directory with dirs first, symlink handling, and hidden toggle", async () => {
    const res = await fetch(`${baseUrl}/api/files/tree?${new URLSearchParams({ path: rootDir })}`);
    expect(res.status).toBe(200);
    const body = await res.json() as FileTreeResponse;
    const names = body.entries.map((e) => e.name);
    expect(names).not.toContain(".env");
    expect(names).not.toContain(".git");
    expect(names.indexOf("src")).toBeLessThan(names.indexOf("README.md"));
    const symDir = body.entries.find((e) => e.name === "src-link");
    expect(symDir).toMatchObject({ kind: "dir", isSymlink: true });
    const broken = body.entries.find((e) => e.name === "broken-link");
    expect(broken).toMatchObject({ kind: "file", isSymlink: true, broken: true });

    const withHidden = await fetch(`${baseUrl}/api/files/tree?${new URLSearchParams({ path: rootDir, hidden: "1" })}`);
    const hiddenBody = await withHidden.json() as FileTreeResponse;
    expect(hiddenBody.entries.map((e) => e.name)).toContain(".env");
    expect(hiddenBody.entries.map((e) => e.name)).toContain(".git");
  });

  test("returns 404 for missing tree path and 400 for file path", async () => {
    const missing = await fetch(`${baseUrl}/api/files/tree?${new URLSearchParams({ path: join(rootDir, "nope") })}`);
    expect(missing.status).toBe(404);
    const notDir = await fetch(`${baseUrl}/api/files/tree?${new URLSearchParams({ path: join(rootDir, "README.md") })}`);
    expect(notDir.status).toBe(400);
  });

  test("searches workspace files skipping node_modules and .git", async () => {
    const res = await fetch(`${baseUrl}/api/files/search?${new URLSearchParams({ root: rootDir, q: "util" })}`);
    expect(res.status).toBe(200);
    const body = await res.json() as FileSearchResponse;
    expect(body.results.map((r) => r.relativePath)).toEqual(["src/nested/util.ts"]);

    const skipped = await fetch(`${baseUrl}/api/files/search?${new URLSearchParams({ root: rootDir, q: "index.js" })}`);
    const skippedBody = await skipped.json() as FileSearchResponse;
    expect(skippedBody.results).toEqual([]);
  });

  test("reads text, relative path with base, directory, svg, raster image, binary, and large truncated UTF-8", async () => {
    const relRes = await fetch(`${baseUrl}/api/files/content?${new URLSearchParams({ path: "src/app.ts", base: rootDir })}`);
    expect(relRes.status).toBe(200);
    const relBody = await relRes.json() as FileContentResponse;
    expect(relBody).toMatchObject({ kind: "text", name: "app.ts", truncated: false, lineCount: 3 });

    const dirRes = await fetch(`${baseUrl}/api/files/content?${new URLSearchParams({ path: "src", base: rootDir })}`);
    expect(await dirRes.json()).toMatchObject({ kind: "dir", name: "src" });

    const svgRes = await fetch(`${baseUrl}/api/files/content?${new URLSearchParams({ path: join(rootDir, "icon.svg") })}`);
    expect(await svgRes.json()).toMatchObject({ kind: "svg", mimeType: "image/svg+xml" });

    const imgRes = await fetch(`${baseUrl}/api/files/content?${new URLSearchParams({ path: join(rootDir, "pixel.png") })}`);
    expect(await imgRes.json()).toMatchObject({ kind: "image", mimeType: "image/png" });

    const binRes = await fetch(`${baseUrl}/api/files/content?${new URLSearchParams({ path: join(rootDir, "data.bin") })}`);
    expect(await binRes.json()).toMatchObject({ kind: "binary", mimeType: "application/octet-stream" });

    const largeRes = await fetch(`${baseUrl}/api/files/content?${new URLSearchParams({ path: join(rootDir, "large.txt") })}`);
    const largeBody = await largeRes.json() as FileContentResponse;
    expect(largeBody.kind).toBe("text");
    if (largeBody.kind === "text") {
      expect(largeBody.truncated).toBe(true);
      expect(largeBody.maxBytes).toBe(MAX_FILE_PREVIEW_BYTES);
      expect(largeBody.content.endsWith("\uFFFD")).toBe(false);
    }
  });

  test("serves raw files with sandbox CSP, attachment disposition, and cross-origin protection", async () => {
    const imgRes = await fetch(`${baseUrl}/api/files/raw?${new URLSearchParams({ path: join(rootDir, "pixel.png") })}`);
    expect(imgRes.status).toBe(200);
    expect(imgRes.headers.get("content-type")).toBe("image/png");
    expect(imgRes.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(imgRes.headers.get("content-disposition")).toBeNull();

    const dlRes = await fetch(`${baseUrl}/api/files/raw?${new URLSearchParams({ path: join(rootDir, "README.md") })}`);
    expect(dlRes.status).toBe(200);
    expect(dlRes.headers.get("content-disposition")).toContain("attachment");
    expect(await dlRes.text()).toContain("# Hello");

    const svgRawRes = await fetch(`${baseUrl}/api/files/raw?${new URLSearchParams({ path: join(rootDir, "icon.svg") })}`);
    expect(svgRawRes.status).toBe(200);
    expect(svgRawRes.headers.get("content-type")).toBe("image/svg+xml");
    expect(svgRawRes.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(svgRawRes.headers.get("x-content-type-options")).toBe("nosniff");

    const crossOrigin = await fetch(`${baseUrl}/api/files/tree?${new URLSearchParams({ path: rootDir })}`, {
      headers: { Origin: "https://evil.example" },
    });
    expect(crossOrigin.status).toBe(403);
  });

  test("sanitizes non-ASCII Content-Disposition fallback while preserving UTF-8 filename*", async () => {
    const unicodeName = "заметка;1.txt";
    const unicodePath = join(rootDir, unicodeName);
    writeFileSync(unicodePath, "hello unicode\n", "utf8");
    try {
      const res = await fetch(`${baseUrl}/api/files/raw?${new URLSearchParams({ path: unicodePath, download: "1" })}`);
      expect(res.status).toBe(200);
      const disp = res.headers.get("content-disposition") ?? "";
      const fallbackMatch = /filename="([^"]+)"/.exec(disp);
      expect(fallbackMatch).not.toBeNull();
      expect(fallbackMatch![1]).toMatch(/^[\x20-\x7e]+$/);
      expect(fallbackMatch![1]).not.toContain(";");
      expect(disp).toContain(`filename*=UTF-8''${encodeURIComponent(unicodeName)}`);
    } finally {
      unlinkSync(unicodePath);
    }
  });

  test("searchWorkspaceFiles returns logical paths for symlinked workspace root", async () => {
    const wsLink = join(stateDir, "ws-link");
    symlinkSync(rootDir, wsLink);
    try {
      const [treeRes, searchRes] = await Promise.all([
        fetch(`${baseUrl}/api/files/tree?${new URLSearchParams({ path: wsLink })}`),
        fetch(`${baseUrl}/api/files/search?${new URLSearchParams({ root: wsLink, q: "README.md" })}`),
      ]);
      expect(treeRes.status).toBe(200);
      expect(searchRes.status).toBe(200);
      const tree = await treeRes.json() as FileTreeResponse;
      const search = await searchRes.json() as FileSearchResponse;
      const treeReadme = tree.entries.find((e) => e.name === "README.md");
      expect(search.root).toBe(wsLink);
      expect(treeReadme).toBeDefined();
      expect(search.results[0]?.path).toBe(treeReadme!.path);
    } finally {
      unlinkSync(wsLink);
    }
  });

  test("blocks reading pi credential files on content and raw endpoints", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "pi-door-cred-agent-"));
    const authPath = join(agentDir, "auth.json");
    const authLink = join(rootDir, "auth-symlink.json");
    writeFileSync(authPath, JSON.stringify({ secret: "nope" }), "utf8");
    symlinkSync(authPath, authLink);
    const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    try {
      for (const target of [authPath, authLink]) {
        const contentRes = await fetch(`${baseUrl}/api/files/content?${new URLSearchParams({ path: target })}`);
        expect(contentRes.status).toBe(403);
        const rawRes = await fetch(`${baseUrl}/api/files/raw?${new URLSearchParams({ path: target })}`);
        expect(rawRes.status).toBe(403);
      }
    } finally {
      if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
      unlinkSync(authLink);
      rmSync(agentDir, { recursive: true, force: true });
    }
  });

  test("preserves leading and trailing spaces in resolveUserFilePath", () => {
    expect(resolveUserFilePath("  leading.txt", rootDir)).toBe(join(rootDir, "  leading.txt"));
    expect(resolveUserFilePath("trailing.txt ", rootDir)).toBe(join(rootDir, "trailing.txt "));
    expect(resolveUserFilePath("/tmp/spaced dir /file.txt ")).toBe("/tmp/spaced dir /file.txt ");
  });

  test("subscribeFileWatch detects change and rename, deduplicates shared dirs, and cleans up", async () => {
    const watchDir = mkdtempSync(join(tmpdir(), "pi-door-watch-test-"));
    const watchFile = join(watchDir, "target.txt");
    const renamedFile = join(watchDir, "renamed.txt");
    writeFileSync(watchFile, "v1\n", "utf8");

    const eventsA: FileWatchEvent[] = [];
    const eventsB: FileWatchEvent[] = [];
    const baseCount = getActiveWatchedDirCount();

    const unsubA = subscribeFileWatch([watchDir], [watchFile], (ev) => { eventsA.push(ev); });
    const unsubB = subscribeFileWatch([watchDir], [watchFile], (ev) => { eventsB.push(ev); });
    try {
      expect(getActiveWatchedDirCount()).toBe(baseCount + 1);

      writeFileSync(watchFile, "v2\n", "utf8");
      await waitFor(async () => (eventsA.some((e) => e.files?.includes(watchFile)) && eventsB.some((e) => e.files?.includes(watchFile))) ? true : undefined, "watch change event");

      renameSync(watchFile, renamedFile);
      await waitFor(async () => (eventsA.some((e) => e.dirs?.includes(watchDir)) && eventsB.some((e) => e.dirs?.includes(watchDir))) ? true : undefined, "watch rename event");

      unsubA();
      expect(getActiveWatchedDirCount()).toBe(baseCount + 1);
      unsubB();
      expect(getActiveWatchedDirCount()).toBe(baseCount);
    } finally {
      unsubA();
      unsubB();
      rmSync(watchDir, { recursive: true, force: true });
    }
  });
});

import { startFirefox, waitFor } from "./firefox";

test("headless browser: file links, explorer tree, search, markdown preview, and viewer tabs", async () => {
  const sid = "files-e2e-session";
  const sessDir = join(stateDir, sid);
  mkdirSync(sessDir, { recursive: true });
  const now = Date.now();
  writeFileSync(join(sessDir, "session.json"), JSON.stringify({ id: sid, cwd: rootDir, createdAt: now }));
  const jsonl = [
    JSON.stringify({ type: "session", version: 3, id: sid, timestamp: new Date(now).toISOString(), cwd: rootDir }),
    JSON.stringify({
      type: "message",
      id: "m1",
      parentId: null,
      timestamp: new Date(now + 1).toISOString(),
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Check [app.ts:2](src/app.ts#L2) and [nested/](src/nested/)." }],
        api: "openai-completions",
        provider: "fixture",
        model: "fixture",
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "stop",
        timestamp: now + 1,
      },
    }),
    JSON.stringify({
      type: "custom",
      customType: "pi-door:lifecycle",
      id: "lc1",
      parentId: "m1",
      timestamp: new Date(now + 2).toISOString(),
      data: { lifecycle: "archived" },
    }),
  ].join("\n") + "\n";
  writeFileSync(join(sessDir, `2026-12-19T12-00-00-000Z_${sid}.jsonl`), jsonl, "utf8");

  const browserDir = mkdtempSync(join(tmpdir(), "pi-door-files-ff-"));
  const firefox = await startFirefox(browserDir);
  try {
    const tab = await firefox.tab({ width: 1440, height: 900 });
    await tab.navigate(`${baseUrl}/sessions/${sid}`);

    const waitBool = (expr: string, label: string) =>
      waitFor(async () => (await tab.evaluate<boolean>(expr)) ? true : undefined, label);

    // Wait for transcript file links to render
    await waitBool(`document.querySelectorAll("a.file-link").length >= 2`, "transcript file links");

    // 1. Clicking a file link with #L2 opens the file viewer and highlights line 2
    await tab.evaluate(`document.querySelectorAll("a.file-link")[0].click()`);
    await waitBool(`Boolean(document.querySelector(".fv-line[data-line='2'].is-highlighted"))`, "app.ts line 2 highlighted in viewer");
    const line2Text = await tab.evaluate<string>(`document.querySelector(".fv-line[data-line='2'] .fv-code").textContent`);
    expect(line2Text).toContain("export const b = 2;");

    // 2. Clicking a directory link in chat opens Explorer without shifting or shrinking Inbox
    const inboxBefore = await tab.evaluate<string>(`JSON.stringify((() => { const r = document.getElementById("project-panel").getBoundingClientRect(); return { left: Math.round(r.left), width: Math.round(r.width) }; })())`);
    await tab.evaluate(`document.querySelectorAll("a.file-link")[1].click()`);
    await waitBool(
      `!document.getElementById("explorer-panel").hidden && [...document.querySelectorAll(".fe-row .fe-name")].some((el) => el.textContent === "nested")`,
      "explorer opened with nested dir revealed",
    );
    const inboxAfter = await tab.evaluate<string>(`JSON.stringify((() => { const r = document.getElementById("project-panel").getBoundingClientRect(); return { left: Math.round(r.left), width: Math.round(r.width) }; })())`);
    expect(inboxAfter).toBe(inboxBefore);
    const explorerWidth = await tab.evaluate<number>(`Math.round(document.getElementById("explorer-panel").getBoundingClientRect().width)`);
    expect(explorerWidth).toBe(JSON.parse(inboxAfter).width);

    // 3. Clicking README.md in Explorer opens a second tab in Markdown Preview mode
    await tab.evaluate(`[...document.querySelectorAll(".fe-row")].find((el) => el.querySelector(".fe-name")?.textContent === "README.md").click()`);
    await waitBool(
      `document.querySelectorAll(".fv-tab-item").length === 2 && Boolean(document.querySelector(".fv-markdown-inner h1"))`,
      "README.md preview rendered in second tab",
    );

    // 4. Switching README.md to Raw shows code lines
    await tab.evaluate(`[...document.querySelectorAll(".fv-mode-btn")].find((el) => el.textContent === "Raw").click()`);
    await waitBool(`Boolean(document.querySelector(".fv-code-lines"))`, "README.md raw mode rendered");

    // 5. Searching in Explorer finds nested util.ts and opens a 3rd tab
    await tab.evaluate(`(() => {
      const input = document.querySelector(".fe-search-input");
      input.value = "util";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    await waitBool(
      `[...document.querySelectorAll(".fe-search-item")].some((el) => el.textContent.includes("util.ts"))`,
      "search result util.ts",
    );
    await tab.evaluate(`document.querySelector(".fe-search-item").click()`);
    await waitBool(
      `document.querySelectorAll(".fv-tab-item").length === 3 && Boolean(document.querySelector(".fv-code-lines")?.textContent.includes("export const u = 3;"))`,
      "util.ts opened in 3rd tab",
    );

    // 5b. Live FS watch: editing open file and creating/deleting file in watched dir updates UI automatically
    // Switch back to app.ts tab first
    await tab.evaluate(`[...document.querySelectorAll(".fv-tab-btn")].find((el) => el.textContent.includes("app.ts")).click()`);
    await waitBool(`Boolean(document.querySelector(".fv-code-lines")?.textContent.includes("export const b = 2;"))`, "switched back to app.ts");
    // Clear search so Explorer shows live tree
    await tab.evaluate(`document.querySelector(".fe-search-clear")?.click()`);
    await waitBool(`[...document.querySelectorAll(".fe-row .fe-name")].some((el) => el.textContent === "README.md")`, "tree restored");
    // Wait briefly for debounced watch stream to subscribe
    await Bun.sleep(250);

    // Modify open app.ts on disk -> viewer updates live
    writeFileSync(join(rootDir, "src", "app.ts"), "export const a = 1;\nexport const b = 222;\n", "utf8");
    await waitBool(`Boolean(document.querySelector(".fv-code-lines")?.textContent.includes("export const b = 222;"))`, "live edit reflected in file viewer");

    // Create and then delete a file in rootDir -> explorer updates live
    const liveFile = join(rootDir, "live-created.ts");
    writeFileSync(liveFile, "export const live = true;\n", "utf8");
    await waitBool(`[...document.querySelectorAll(".fe-row .fe-name")].some((el) => el.textContent === "live-created.ts")`, "live created file appeared in explorer");

    unlinkSync(liveFile);
    await waitBool(`![...document.querySelectorAll(".fe-row .fe-name")].some((el) => el.textContent === "live-created.ts")`, "live deleted file removed from explorer");

    // 5c. Reloading the page (F5) restores explorer open state and open file tabs from sessionStorage
    await tab.navigate(`${baseUrl}/sessions/${sid}`);
    await waitBool(
      `!document.getElementById("explorer-panel").hidden && document.querySelectorAll(".fv-tab-item").length === 3 && Boolean(document.querySelector(".fv-code-lines")?.textContent.includes("export const b = 222;"))`,
      "explorer and 3 open tabs restored after page reload",
    );

    // 6. Closing viewer hides #file-viewer-panel cleanly
    await tab.evaluate(`document.querySelector(".fv-window-actions button[aria-label='Close file viewer']").click()`);
    await waitBool(`document.getElementById("file-viewer-panel").hidden`, "file viewer hidden after close");
  } finally {
    await firefox.close();
    rmSync(browserDir, { recursive: true, force: true });
  }
}, 30_000);
