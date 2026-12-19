import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startWeb, type PreparedAsset, type SharedWebAssets } from "../server";

const REPO_ROOT = resolve(import.meta.dir, "../..");

function makeFixtureAssets(version: string, chunkName: string): SharedWebAssets {
  const cssText = `body { --v: "${version}"; }`;
  const jsText = `console.log("${version}");`;
  const chunkText = `export const chunk = "${chunkName}";`;
  const cssAsset: PreparedAsset = {
    body: new TextEncoder().encode(cssText),
    hash: `css-${version}`,
    headers: { "Content-Type": "text/css; charset=utf-8", "Cache-Control": "no-store" },
  };
  const javascriptAsset: PreparedAsset = {
    body: new TextEncoder().encode(jsText),
    hash: `js-${version}`,
    headers: { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-store" },
  };
  const chunkAsset: PreparedAsset = {
    body: new TextEncoder().encode(chunkText),
    immutable: true,
    headers: { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-store" },
  };
  const staticAssets = new Map<string, PreparedAsset>([
    ["/app.css", cssAsset],
    [`/assets/${chunkName}`, chunkAsset],
  ]);
  const templateParts = [
    `<!doctype html><html><head><link rel="stylesheet" href="/app.css?v=${cssAsset.hash}">`,
    `</head><body>`,
    ` src="/browser.js?v=${javascriptAsset.hash}"></script>`,
    ``,
    `</main>`,
    `</main></div></body></html>`,
  ];
  return { javascriptAsset, staticAssets, templateParts };
}

test("reloadAssets swaps bundles atomically, preserves old immutable chunks, and keeps previous assets on build failure", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-door-assets-reload-"));
  let current = makeFixtureAssets("v1", "chunk-old.js");
  let failNext = false;

  const service = await startWeb({
    stateDir: dir,
    port: 0,
    buildAssets: async () => {
      if (failNext) throw new Error("Simulated build failure");
      return current;
    },
  });

  try {
    expect(await (await fetch(new URL("/app.css", service.url))).text()).toContain(`--v: "v1"`);
    expect(await (await fetch(new URL("/assets/chunk-old.js", service.url))).text()).toContain("chunk-old.js");
    expect(await (await fetch(service.url)).text()).toContain(`/app.css?v=css-v1`);

    // Failed reload keeps v1 intact.
    failNext = true;
    await expect(service.reloadAssets()).rejects.toThrow("Simulated build failure");
    expect(await (await fetch(new URL("/app.css", service.url))).text()).toContain(`--v: "v1"`);
    expect(await (await fetch(service.url)).text()).toContain(`/app.css?v=css-v1`);

    // Successful reload swaps to v2 while retaining chunk-old.js for open tabs.
    failNext = false;
    current = makeFixtureAssets("v2", "chunk-new.js");
    await service.reloadAssets();

    expect(await (await fetch(new URL("/app.css", service.url))).text()).toContain(`--v: "v2"`);
    expect(await (await fetch(new URL("/browser.js", service.url))).text()).toContain(`"v2"`);
    expect(await (await fetch(service.url)).text()).toContain(`/app.css?v=css-v2`);
    expect(await (await fetch(service.url)).text()).toContain(`/browser.js?v=js-v2`);
    expect(await (await fetch(new URL("/assets/chunk-new.js", service.url))).text()).toContain("chunk-new.js");
    expect(await (await fetch(new URL("/assets/chunk-old.js", service.url))).text()).toContain("chunk-old.js");
  } finally {
    await service.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("reloadAssets coalesces concurrent calls and finishes with the latest build", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-door-assets-coalesce-"));
  let version = "v1";
  let buildCount = 0;
  let releaseFirstBuild: (() => void) | undefined;
  let firstBuildStarted: (() => void) | undefined;
  const firstStartedPromise = new Promise<void>((resolve) => { firstBuildStarted = resolve; });

  const service = await startWeb({
    stateDir: dir,
    port: 0,
    buildAssets: async () => {
      buildCount++;
      if (buildCount === 2) {
        firstBuildStarted?.();
        await new Promise<void>((resolve) => { releaseFirstBuild = resolve; });
      }
      return makeFixtureAssets(version, `chunk-${version}.js`);
    },
  });

  try {
    version = "v2";
    const first = service.reloadAssets();
    await firstStartedPromise;

    version = "v3";
    const second = service.reloadAssets();
    const third = service.reloadAssets();
    releaseFirstBuild?.();

    await Promise.all([first, second, third]);
    expect(buildCount).toBe(3);
    expect(await (await fetch(new URL("/app.css", service.url))).text()).toContain(`--v: "v3"`);
  } finally {
    await service.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("web/server.ts handles SIGHUP by reloading assets without exiting", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-door-assets-sighup-"));
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") });
  const port = String(probe.port);
  await probe.stop(true);
  const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("PI_DOOR_WEB_")));
  const proc = Bun.spawn([process.execPath, join(REPO_ROOT, "web/server.ts")], {
    cwd: REPO_ROOT,
    env: {
      ...cleanEnv,
      PI_DOOR_WEB_STATE_DIR: dir,
      PI_DOOR_WEB_PORT: port,
    },
    stdout: "pipe",
    stderr: "pipe",
  });

  const decoder = new TextDecoder();
  let stdout = "";
  const reader = proc.stdout.getReader();
  const waitForOutput = async (pattern: RegExp, timeoutMs = 15_000): Promise<RegExpMatchArray> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const match = stdout.match(pattern);
      if (match) return match;
      const chunk = await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`Timed out waiting for ${pattern}; stdout=${stdout}`)), Math.max(50, deadline - Date.now()))),
      ]);
      if (chunk.done) throw new Error(`Server exited early; stdout=${stdout}`);
      stdout += decoder.decode(chunk.value, { stream: true });
    }
    throw new Error(`Timed out waiting for ${pattern}; stdout=${stdout}`);
  };

  try {
    const listenMatch = await waitForOutput(/Pi Door Web is listening at (http:\/\/[^\s]+)/);
    const baseUrl = listenMatch[1]!;

    const before = await fetch(new URL("/app.css", baseUrl));
    expect(before.status).toBe(200);
    expect(before.headers.get("content-type")).toContain("text/css");
    expect((await before.text()).trim().length).toBeGreaterThan(0);

    process.kill(proc.pid, "SIGHUP");
    await waitForOutput(/Pi Door Web reloaded static assets\./);

    const after = await fetch(new URL("/app.css", baseUrl));
    expect(after.status).toBe(200);
    expect(after.headers.get("content-type")).toContain("text/css");
    expect((await after.text()).trim().length).toBeGreaterThan(0);
    expect(proc.exitCode).toBeNull();
  } finally {
    proc.kill("SIGTERM");
    await proc.exited;
    await reader.cancel().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
});
