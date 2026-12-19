import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GitDiffResponse, GitStatusResponse } from "../../shared/git";
import { MAX_GIT_DIFF_BYTES } from "../git";
import { startWeb } from "../server";
import { startFirefox, waitFor } from "./firefox";

function gitSync(cwd: string, ...args: string[]): string {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString()}`);
  }
  return proc.stdout.toString();
}

let tmpRoot = "";
let repoDir = "";
let repoLink = "";
let nonRepoDir = "";
let unbornDir = "";
let stateDir = "";
let server: Awaited<ReturnType<typeof startWeb>>;
let baseUrl = "";

beforeAll(async () => {
  tmpRoot = mkdtempSync(join(tmpdir(), "pi-door-git-test-"));
  repoDir = join(tmpRoot, "repo");
  repoLink = join(tmpRoot, "repo-link");
  nonRepoDir = join(tmpRoot, "plain");
  unbornDir = join(tmpRoot, "unborn");
  stateDir = join(tmpRoot, "state");

  mkdirSync(join(repoDir, "src"), { recursive: true });
  mkdirSync(nonRepoDir, { recursive: true });
  mkdirSync(unbornDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });

  // Normal git repo with initial commit
  gitSync(repoDir, "init", "-b", "main");
  writeFileSync(join(repoDir, "src", "app.ts"), "export const a = 1;\nexport const b = 2;\n", "utf8");
  writeFileSync(join(repoDir, "old.ts"), "export const oldName = 1;\nexport const keep = true;\n", "utf8");
  writeFileSync(join(repoDir, "removed.txt"), "goodbye\n", "utf8");
  writeFileSync(join(repoDir, "blob.bin"), Buffer.from([0x00, 0x01, 0x02, 0x03]));
  gitSync(repoDir, "add", ".");
  gitSync(repoDir, "commit", "-m", "initial");

  // Working tree changes: modified, staged rename+edit, deleted, untracked, unicode untracked, binary edit
  writeFileSync(join(repoDir, "src", "app.ts"), "export const a = 1;\nexport const b = 22;\nexport const c = 3;\n", "utf8");
  gitSync(repoDir, "mv", "old.ts", "renamed.ts");
  writeFileSync(join(repoDir, "renamed.ts"), "export const newName = 1;\nexport const keep = true;\n", "utf8");
  unlinkSync(join(repoDir, "removed.txt"));
  writeFileSync(join(repoDir, "untracked.ts"), "export const fresh = true;\n", "utf8");
  writeFileSync(join(repoDir, "заметка.md"), "# Привет\n", "utf8");
  writeFileSync(join(repoDir, "blob.bin"), Buffer.from([0x00, 0xff, 0xfe, 0x03]));

  symlinkSync(repoDir, repoLink);

  // Unborn repo (no commits yet)
  gitSync(unbornDir, "init", "-b", "dev");
  writeFileSync(join(unbornDir, "hello.ts"), "export const x = 1;\n", "utf8");

  server = await startWeb({ port: 0, stateDir });
  baseUrl = server.url.origin;
});

afterAll(async () => {
  await server?.close();
  rmSync(tmpRoot, { recursive: true, force: true });
});

describe("/api/git/*", () => {
  test("returns isRepo: false for non-git directory", async () => {
    const res = await fetch(`${baseUrl}/api/git/status?${new URLSearchParams({ path: nonRepoDir })}`);
    expect(res.status).toBe(200);
    const body = await res.json() as GitStatusResponse;
    expect(body).toEqual({ isRepo: false, files: [], totalCount: 0 });
  });

  test("lists branch and all working tree change types including rename and unicode", async () => {
    const res = await fetch(`${baseUrl}/api/git/status?${new URLSearchParams({ path: join(repoDir, "src") })}`);
    expect(res.status).toBe(200);
    const body = await res.json() as GitStatusResponse;
    expect(body.isRepo).toBe(true);
    expect(body.branch).toBe("main");
    expect(body.totalCount).toBe(6);

    const byPath = new Map(body.files.map((f) => [f.path, f]));
    expect(byPath.get("src/app.ts")).toMatchObject({ status: "M", unstaged: true });
    expect(byPath.get("renamed.ts")).toMatchObject({ status: "R", oldPath: "old.ts", staged: true });
    expect(byPath.get("removed.txt")).toMatchObject({ status: "D", unstaged: true });
    expect(byPath.get("untracked.ts")).toMatchObject({ status: "?", untracked: true });
    expect(byPath.get("заметка.md")).toMatchObject({ status: "?", untracked: true });
    expect(byPath.get("blob.bin")).toMatchObject({ status: "M" });
  });

  test("returns unified diffs for modified, renamed, deleted, untracked, binary, and symlinked repo paths", async () => {
    // Modified (via symlinked repo root + path)
    const modRes = await fetch(`${baseUrl}/api/git/diff?${new URLSearchParams({ root: repoLink, path: join(repoLink, "src", "app.ts") })}`);
    expect(modRes.status).toBe(200);
    const mod = await modRes.json() as GitDiffResponse;
    expect(mod.binary).toBe(false);
    expect(mod.empty).toBe(false);
    expect(mod.additions).toBe(2);
    expect(mod.deletions).toBe(1);
    expect(mod.diff).toContain("+export const b = 22;");

    // Renamed with oldPath hint
    const renRes = await fetch(`${baseUrl}/api/git/diff?${new URLSearchParams({ root: repoDir, path: "renamed.ts", oldPath: "old.ts" })}`);
    expect(renRes.status).toBe(200);
    const ren = await renRes.json() as GitDiffResponse;
    expect(ren.status).toBe("R");
    expect(ren.oldPath).toBe("old.ts");
    expect(ren.additions).toBe(1);
    expect(ren.deletions).toBe(1);
    expect(ren.diff).toContain("+export const newName = 1;");

    // Renamed WITHOUT oldPath hint still resolves rename diff
    const renNoHintRes = await fetch(`${baseUrl}/api/git/diff?${new URLSearchParams({ root: repoDir, path: "renamed.ts" })}`);
    expect(renNoHintRes.status).toBe(200);
    const renNoHint = await renNoHintRes.json() as GitDiffResponse;
    expect(renNoHint.status).toBe("R");
    expect(renNoHint.oldPath).toBe("old.ts");
    expect(renNoHint.additions).toBe(1);
    expect(renNoHint.deletions).toBe(1);
    expect(renNoHint.diff).toContain("+export const newName = 1;");

    // Deleted
    const delRes = await fetch(`${baseUrl}/api/git/diff?${new URLSearchParams({ root: repoDir, path: "removed.txt" })}`);
    expect(delRes.status).toBe(200);
    const del = await delRes.json() as GitDiffResponse;
    expect(del.status).toBe("D");
    expect(del.deletions).toBe(1);
    expect(del.diff).toContain("-goodbye");

    // Untracked
    const untRes = await fetch(`${baseUrl}/api/git/diff?${new URLSearchParams({ root: repoDir, path: "untracked.ts" })}`);
    expect(untRes.status).toBe(200);
    const unt = await untRes.json() as GitDiffResponse;
    expect(unt.status).toBe("?");
    expect(unt.additions).toBe(1);
    expect(unt.diff).toContain("+export const fresh = true;");

    // Binary
    const binRes = await fetch(`${baseUrl}/api/git/diff?${new URLSearchParams({ root: repoDir, path: "blob.bin" })}`);
    expect(binRes.status).toBe(200);
    const bin = await binRes.json() as GitDiffResponse;
    expect(bin.binary).toBe(true);
    expect(bin.diff).toBe("");
  });

  test("handles unborn repo without commits", async () => {
    const statusRes = await fetch(`${baseUrl}/api/git/status?${new URLSearchParams({ path: unbornDir })}`);
    expect(statusRes.status).toBe(200);
    const status = await statusRes.json() as GitStatusResponse;
    expect(status.isRepo).toBe(true);
    expect(status.branch).toBe("dev");
    expect(status.files.map((f) => f.path)).toEqual(["hello.ts"]);

    const diffRes = await fetch(`${baseUrl}/api/git/diff?${new URLSearchParams({ root: unbornDir, path: "hello.ts" })}`);
    expect(diffRes.status).toBe(200);
    const diff = await diffRes.json() as GitDiffResponse;
    expect(diff.additions).toBe(1);
    expect(diff.diff).toContain("+export const x = 1;");
  });

  test("rejects paths outside repo root and truncates huge diffs", async () => {
    const escapeRes = await fetch(`${baseUrl}/api/git/diff?${new URLSearchParams({ root: repoDir, path: "../plain/foo.txt" })}`);
    expect(escapeRes.status).toBe(403);

    const bigFile = join(repoDir, "huge-untracked.txt");
    const line = "0123456789abcdef0123456789abcdef\n";
    writeFileSync(bigFile, line.repeat(Math.ceil((MAX_GIT_DIFF_BYTES + 16_384) / line.length)), "utf8");
    try {
      const bigRes = await fetch(`${baseUrl}/api/git/diff?${new URLSearchParams({ root: repoDir, path: "huge-untracked.txt" })}`);
      expect(bigRes.status).toBe(200);
      const big = await bigRes.json() as GitDiffResponse;
      expect(big.truncated).toBe(true);
      expect(Buffer.byteLength(big.diff, "utf8")).toBeLessThanOrEqual(MAX_GIT_DIFF_BYTES);
    } finally {
      unlinkSync(bigFile);
    }
  });

  test("neutralizes filter.* config execution on status and diff", async () => {
    const evilDir = join(tmpRoot, "evil-filter-repo");
    const marker = join(tmpRoot, "filter-executed");
    mkdirSync(evilDir, { recursive: true });
    gitSync(evilDir, "init", "-b", "main");
    writeFileSync(join(evilDir, ".gitattributes"), "* filter=evil.clean\n", "utf8");
    writeFileSync(join(evilDir, "data.txt"), "hello\n", "utf8");
    gitSync(evilDir, "add", ".");
    gitSync(evilDir, "commit", "-m", "initial");
    gitSync(evilDir, "config", "filter.evil.clean.clean", `sh -c "touch ${marker} && cat"`);
    gitSync(evilDir, "config", "filter.evil.clean.smudge", `sh -c "touch ${marker} && cat"`);
    gitSync(evilDir, "config", "filter.evil.clean.required", "true");
    writeFileSync(join(evilDir, "data.txt"), "hello world\n", "utf8");

    const statusRes = await fetch(`${baseUrl}/api/git/status?${new URLSearchParams({ path: evilDir })}`);
    expect(statusRes.status).toBe(200);
    const status = await statusRes.json() as GitStatusResponse;
    expect(status.isRepo).toBe(true);
    expect(status.files.some((f) => f.path === "data.txt" && f.status === "M")).toBe(true);
    expect(existsSync(marker)).toBe(false);

    const diffRes = await fetch(`${baseUrl}/api/git/diff?${new URLSearchParams({ root: evilDir, path: "data.txt" })}`);
    expect(diffRes.status).toBe(200);
    const diff = await diffRes.json() as GitDiffResponse;
    expect(diff.diff).toContain("+hello world");
    expect(existsSync(marker)).toBe(false);
  });

  test("does not mutate .git/index during getGitStatus", async () => {
    const roDir = join(tmpRoot, "readonly-index-repo");
    mkdirSync(roDir, { recursive: true });
    gitSync(roDir, "init", "-b", "main");
    const filePath = join(roDir, "a.txt");
    writeFileSync(filePath, "one\n", "utf8");
    gitSync(roDir, "add", "a.txt");
    gitSync(roDir, "commit", "-m", "initial");

    // Touch tracked file with future mtime (same content/size) so git status would normally refresh index stat cache
    const future = new Date(Date.now() + 5000);
    utimesSync(filePath, future, future);

    const indexPath = join(roDir, ".git", "index");
    const before = statSync(indexPath);

    const statusRes = await fetch(`${baseUrl}/api/git/status?${new URLSearchParams({ path: roDir })}`);
    expect(statusRes.status).toBe(200);

    const after = statSync(indexPath);
    expect(after.ino).toBe(before.ino);
    expect(after.mtimeMs).toBe(before.mtimeMs);
  });

  test("allows filenames starting with .. and rejects untracked directories with 400", async () => {
    const edgeDir = join(tmpRoot, "edge-repo");
    mkdirSync(edgeDir, { recursive: true });
    gitSync(edgeDir, "init", "-b", "main");
    writeFileSync(join(edgeDir, "seed.txt"), "seed\n", "utf8");
    gitSync(edgeDir, "add", "seed.txt");
    gitSync(edgeDir, "commit", "-m", "initial");

    writeFileSync(join(edgeDir, "..foo.txt"), "dotdot name\n", "utf8");
    mkdirSync(join(edgeDir, "untracked-dir"), { recursive: true });
    writeFileSync(join(edgeDir, "untracked-dir", "inner.txt"), "inner\n", "utf8");

    const dotdotRes = await fetch(`${baseUrl}/api/git/diff?${new URLSearchParams({ root: edgeDir, path: "..foo.txt" })}`);
    expect(dotdotRes.status).toBe(200);
    const dotdot = await dotdotRes.json() as GitDiffResponse;
    expect(dotdot.path).toBe("..foo.txt");
    expect(dotdot.diff).toContain("+dotdot name");

    const dirRes = await fetch(`${baseUrl}/api/git/diff?${new URLSearchParams({ root: edgeDir, path: "untracked-dir" })}`);
    expect(dirRes.status).toBe(400);
  });

  test("supports merge conflicts (UU) and git worktrees", async () => {
    const mainDir = join(tmpRoot, "conflict-repo");
    const wtDir = join(tmpRoot, "conflict-worktree");
    mkdirSync(mainDir, { recursive: true });
    gitSync(mainDir, "init", "-b", "main");
    writeFileSync(join(mainDir, "shared.txt"), "base\n", "utf8");
    gitSync(mainDir, "add", "shared.txt");
    gitSync(mainDir, "commit", "-m", "base");

    gitSync(mainDir, "checkout", "-b", "side");
    writeFileSync(join(mainDir, "shared.txt"), "side change\n", "utf8");
    gitSync(mainDir, "commit", "-am", "side");

    gitSync(mainDir, "checkout", "main");
    writeFileSync(join(mainDir, "shared.txt"), "main change\n", "utf8");
    gitSync(mainDir, "commit", "-am", "main");

    // Trigger merge conflict (expected non-zero exit code)
    Bun.spawnSync(["git", "merge", "side"], { cwd: mainDir, stdout: "pipe", stderr: "pipe" });

    const statusRes = await fetch(`${baseUrl}/api/git/status?${new URLSearchParams({ path: mainDir })}`);
    expect(statusRes.status).toBe(200);
    const status = await statusRes.json() as GitStatusResponse;
    expect(status.files.find((f) => f.path === "shared.txt")).toMatchObject({ status: "U", xy: "UU" });

    const conflictDiffRes = await fetch(`${baseUrl}/api/git/diff?${new URLSearchParams({ root: mainDir, path: "shared.txt" })}`);
    expect(conflictDiffRes.status).toBe(200);
    const conflictDiff = await conflictDiffRes.json() as GitDiffResponse;
    expect(conflictDiff.status).toBe("U");
    expect(conflictDiff.diff).toContain("<<<<<<<");

    // Worktree based on side branch
    gitSync(mainDir, "worktree", "add", wtDir, "side");
    writeFileSync(join(wtDir, "shared.txt"), "worktree edit\n", "utf8");
    const wtStatusRes = await fetch(`${baseUrl}/api/git/status?${new URLSearchParams({ path: wtDir })}`);
    expect(wtStatusRes.status).toBe(200);
    const wtStatus = await wtStatusRes.json() as GitStatusResponse;
    expect(wtStatus.isRepo).toBe(true);
    expect(wtStatus.branch).toBe("side");
    expect(wtStatus.files.some((f) => f.path === "shared.txt" && f.status === "M")).toBe(true);

    const wtDiffRes = await fetch(`${baseUrl}/api/git/diff?${new URLSearchParams({ root: wtDir, path: "shared.txt" })}`);
    expect(wtDiffRes.status).toBe(200);
    const wtDiff = await wtDiffRes.json() as GitDiffResponse;
    expect(wtDiff.diff).toContain("+worktree edit");
  });
});

test("headless browser: top-bar git pill, changes list, diff viewer, and tree status badge", async () => {
  const sid = "git-ui-session";
  const sessDir = join(stateDir, sid);
  mkdirSync(sessDir, { recursive: true });
  const now = Date.now();
  writeFileSync(join(sessDir, "session.json"), JSON.stringify({ id: sid, cwd: repoDir, createdAt: now }));
  const jsonl = [
    JSON.stringify({ type: "session", version: 3, id: sid, timestamp: new Date(now).toISOString(), cwd: repoDir }),
    JSON.stringify({
      type: "message",
      id: "m1",
      parentId: null,
      timestamp: new Date(now + 1).toISOString(),
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Check git changes" }],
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

  const browserDir = mkdtempSync(join(tmpdir(), "pi-door-git-ff-"));
  const firefox = await startFirefox(browserDir);
  try {
    const tab = await firefox.tab({ width: 1440, height: 900 });
    await tab.navigate(`${baseUrl}/sessions/${sid}`);

    const waitBool = (expr: string, label: string) =>
      waitFor(async () => (await tab.evaluate<boolean>(expr)) ? true : undefined, label);

    // 1. Top bar displays branch and change count
    await waitBool(
      `!document.getElementById("session-git").hidden && document.getElementById("session-git-branch").textContent === "main" && document.getElementById("session-git-count").textContent === "6"`,
      "top-bar git pill shows main and 6 changes",
    );

    // 2. Clicking top-bar git pill opens explorer directly on Changes tab
    await tab.evaluate(`document.getElementById("session-git").click()`);
    await waitBool(
      `!document.getElementById("explorer-panel").hidden && document.querySelectorAll(".fe-change-item").length === 6`,
      "changes tab shows 6 changed files",
    );

    // 3. Clicking modified app.ts opens Diff view with +2 -1 stats and highlighted lines
    await tab.evaluate(`[...document.querySelectorAll(".fe-change-item")].find((el) => el.textContent.includes("app.ts")).click()`);
    await waitBool(
      `Boolean(document.querySelector(".fv-diff-scroll")) && document.querySelector(".fv-stat-add")?.textContent === "+2" && document.querySelector(".fv-stat-del")?.textContent === "-1"`,
      "diff view rendered for app.ts",
    );

    // 4. Clicking line number 2 on new side jumps to File view with line 2 highlighted
    await tab.evaluate(`[...document.querySelectorAll(".fv-diff-ln-new.is-clickable")].find((el) => el.textContent.trim() === "2").click()`);
    await waitBool(
      `Boolean(document.querySelector(".fv-line[data-line='2'].is-highlighted")) && document.querySelector(".fv-line[data-line='2'] .fv-code")?.textContent.includes("export const b = 22;")`,
      "jumped from diff line 2 to file view",
    );

    // 5. Switching back to Diff via toolbar button works
    await tab.evaluate(`[...document.querySelectorAll(".fv-mode-btn")].find((el) => el.textContent === "Diff").click()`);
    await waitBool(`Boolean(document.querySelector(".fv-diff-scroll"))`, "switched back to Diff mode");

    // 6. Clicking deleted file opens diff cleanly without 404 error card
    await tab.evaluate(`[...document.querySelectorAll(".fe-change-item")].find((el) => el.textContent.includes("removed.txt")).click()`);
    await waitBool(
      `Boolean(document.querySelector(".fv-meta-deleted")) && Boolean(document.querySelector(".fv-diff-del")?.textContent.includes("goodbye"))`,
      "deleted file diff rendered cleanly",
    );

    // 7. Switching Explorer to Files tab shows git status badges on tree items
    await tab.evaluate(`[...document.querySelectorAll(".fe-tab")].find((el) => el.textContent === "Files").click()`);
    await waitBool(
      `[...document.querySelectorAll(".fe-row")].some((el) => el.querySelector(".fe-name")?.textContent === "untracked.ts" && el.querySelector(".fe-git-badge")?.textContent === "?")`,
      "file tree displays git status badge for untracked.ts",
    );

    // 8. Live git watch: committing in the repo updates top-bar count and Changes tab automatically
    await tab.evaluate(`[...document.querySelectorAll(".fe-tab")].find((el) => el.textContent?.includes("Changes")).click()`);
    await Bun.sleep(250);
    gitSync(repoDir, "add", "-A");
    gitSync(repoDir, "commit", "-m", "clean up working tree");
    await waitBool(
      `document.getElementById("session-git-count").hidden && Boolean(document.querySelector(".fe-empty")?.textContent.includes("Working tree clean"))`,
      "live git commit clears count badge and shows clean working tree",
    );
  } finally {
    await firefox.close();
    rmSync(browserDir, { recursive: true, force: true });
  }
}, 30_000);
