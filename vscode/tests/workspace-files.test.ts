import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { rankWorkspaceFiles, searchWorkspaceFiles } from "../src/workspace-files";

test("ranks basename prefix, path prefix, basename substring, path substring, then fuzzy matches", () => {
  expect(rankWorkspaceFiles([
    "other/s-u-m.ts", "other/sum/helper.ts", "other/resume.ts", "sum/helper.ts", "pkg/Summary.ts", "other/file.ts",
  ], "SuM")).toEqual([
    "pkg/Summary.ts", "sum/helper.ts", "other/resume.ts", "other/sum/helper.ts", "other/s-u-m.ts",
  ]);
});

test("sorts ties deterministically and limits empty searches to twenty results", () => {
  const files = Array.from({ length: 25 }, (_, index) => `file-${String(index).padStart(2, "0")}.ts`);
  expect(rankWorkspaceFiles([...files].reverse(), "")).toEqual(files.slice(0, 20));
});

test("lists workspace-relative files, respects Git ignores, and retains spaces", async () => {
  const root = await mkdtemp(join(import.meta.dir, "workspace-"));
  const nested = join(root, "nested");
  try {
    execFileSync("git", ["init", "--quiet", root]);
    for (const file of ["outside.ts", "nested/notes/my file.ts", "nested/node_modules/pkg/index.ts", "nested/dist/out.ts", "nested/deleted.ts", "nested/ignored.ts"]) {
      const target = join(root, file);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, "");
    }
    execFileSync("git", ["-C", root, "add", "nested/deleted.ts", "nested/dist/out.ts"]);
    await rm(join(nested, "deleted.ts"));
    await writeFile(join(root, ".gitignore"), "ignored.ts\n");
    expect(await searchWorkspaceFiles(nested, "")).toEqual(["notes/my file.ts"]);
    expect(await searchWorkspaceFiles(nested, "my file")).toEqual(["notes/my file.ts"]);
    expect(await searchWorkspaceFiles(root, "")).toEqual([".gitignore", "nested/notes/my file.ts", "outside.ts"]);
    await writeFile(join(nested, "cached.ts"), "");
    expect(await searchWorkspaceFiles(nested, "cached")).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("falls back to a bounded walk if Git cannot index the workspace", async () => {
  const root = await mkdtemp(join(import.meta.dir, "workspace-"));
  try {
    for (const file of [".git/private", "node_modules/pkg.js", ".next/cache.js", "notes/a file.ts"]) {
      const target = join(root, file);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, "");
    }
    // A broken index forces Git to exit even when the fixture is inside the parent repository.
    execFileSync("git", ["init", "--quiet", root]);
    await writeFile(join(root, ".git", "index"), "invalid index");
    expect(await searchWorkspaceFiles(root, "")).toEqual(["notes/a file.ts"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
