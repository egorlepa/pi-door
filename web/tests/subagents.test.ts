import { expect, test } from "bun:test";
import { appendFile, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionSummary, WebBootstrapData } from "../../shared/client";
import type { ServerEvent } from "../../shared/protocol";
import { getSessionDirForCwd, getSubagentsDirForSessionFile } from "../sessions";
import { startWeb } from "../server";
import { createMockModelServer, post, withAgentEnv, writeAgentConfig } from "./rpc-harness";

async function connectUrl(url: URL) {
  const response = await fetch(url);
  expect(response.status).toBe(200);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  return {
    async until(match: (message: ServerEvent) => boolean, timeoutMs = 6_000): Promise<ServerEvent> {
      const timeout = setTimeout(() => void reader.cancel(), timeoutMs);
      try {
        for (;;) {
          const end = buffer.indexOf("\n\n");
          if (end >= 0) {
            const frame = buffer.slice(0, end);
            buffer = buffer.slice(end + 2);
            if (!frame.startsWith("data: ")) continue;
            const message = JSON.parse(frame.slice(6)) as ServerEvent;
            if (match(message)) return message;
            continue;
          }
          const next = await reader.read();
          if (next.done) throw new Error("SSE stream ended before expected event.");
          buffer += decoder.decode(next.value, { stream: true });
        }
      } finally {
        clearTimeout(timeout);
      }
    },
    close: () => reader.cancel(),
  };
}

function extractBootstrap(html: string): WebBootstrapData {
  const match = /<script id="pi-bootstrap" type="application\/json">([\s\S]*?)<\/script>/.exec(html);
  expect(match).not.toBeNull();
  return JSON.parse(match![1]!.replace(/\\u003c/g, "<")) as WebBootstrapData;
}

test("saved and archived sessions expose subagents in catalog and serve read-only SSR/snapshot without spawning pi", async () => {
  const temp = await mkdtemp(join(tmpdir(), "pi-door-subagents-cold-"));
  const config = join(temp, "agent");
  const project = join(temp, "repo");
  const stateDir = join(temp, "state");
  try {
    await mkdir(project, { recursive: true });
    await withAgentEnv(config, async () => {
      const sessionDir = getSessionDirForCwd(project);
      await mkdir(sessionDir, { recursive: true });

      const parentId = "parent-cold-1";
      const parentFile = join(sessionDir, `2026-12-20T10-00-00-000Z_${parentId}.jsonl`);
      const subDir = getSubagentsDirForSessionFile(parentFile);
      await mkdir(subDir, { recursive: true });

      const subId = "sub-child-1";
      const subFile = join(subDir, `${subId}.jsonl`);
      const missingSubId = "sub-missing-2";
      const missingSubFile = join(subDir, `${missingSubId}.jsonl`);
      const unregisteredId = "sub-unregistered-3";
      const unregisteredFile = join(subDir, `${unregisteredId}.jsonl`);
      const symlinkSubId = "sub-symlink-4";
      const symlinkSubFile = join(subDir, `${symlinkSubId}.jsonl`);
      const outsideFile = join(temp, "secret.jsonl");

      await writeFile(outsideFile, `${JSON.stringify({ type: "session", id: symlinkSubId, cwd: project, timestamp: "2026-12-20T10:00:00.000Z" })}\n`);
      await symlink(outsideFile, symlinkSubFile);

      const subLines = [
        { type: "session", id: subId, cwd: project, timestamp: "2026-12-20T10:01:00.000Z" },
        { type: "message", id: "m1", parentId: null, timestamp: "2026-12-20T10:01:01.000Z", message: { role: "user", content: "Inspect auth bug", timestamp: 1001 } },
        { type: "message", id: "m2", parentId: "m1", timestamp: "2026-12-20T10:01:05.000Z", message: { role: "assistant", content: [{ type: "text", text: "Found race condition." }], model: "fixture", provider: "fixture", timestamp: 1005 } },
      ];
      await writeFile(subFile, `${subLines.map((l) => JSON.stringify(l)).join("\n")}\n`);
      await writeFile(unregisteredFile, `${JSON.stringify({ type: "session", id: unregisteredId, cwd: project, timestamp: "2026-12-20T10:01:00.000Z" })}\n`);

      const parentLines = [
        { type: "session", id: parentId, cwd: project, timestamp: "2026-12-20T10:00:00.000Z" },
        { type: "custom", customType: "pi-door:lifecycle", id: "l1", parentId: null, timestamp: "2026-12-20T10:00:01.000Z", data: { state: "active", by: "user", at: 1000 } },
        { type: "session_info", id: "i1", parentId: "l1", timestamp: "2026-12-20T10:00:02.000Z", name: "Auth investigation" },
        {
          type: "custom", customType: "subagent-registry", id: "r1", parentId: "i1", timestamp: "2026-12-20T10:01:00.000Z",
          data: { id: subId, ref: "subchi", name: "auth-fixer", type: "fixer", cwd: project, model: "fixture/fixture", sessionFile: subFile, turns: 0, tokens: 0, startedAt: 1000, activeMs: 0 },
        },
        {
          type: "custom", customType: "subagent-registry", id: "r2", parentId: "r1", timestamp: "2026-12-20T10:01:10.000Z",
          data: { id: subId, ref: "subchi", name: "auth-fixer", type: "fixer", cwd: project, model: "fixture/fixture", sessionFile: subFile, turns: 1, tokens: 420, startedAt: 1000, activeMs: 4000 },
        },
        {
          type: "custom", customType: "subagent-registry", id: "r3", parentId: "r2", timestamp: "2026-12-20T10:01:11.000Z",
          data: { id: missingSubId, ref: "submis", name: "gone", cwd: project, sessionFile: missingSubFile, turns: 1, tokens: 10, startedAt: 1001, activeMs: 100 },
        },
        {
          type: "custom", customType: "subagent-registry", id: "r4", parentId: "r3", timestamp: "2026-12-20T10:01:12.000Z",
          data: { id: symlinkSubId, ref: "subsym", name: "symlinked", cwd: project, sessionFile: symlinkSubFile, turns: 1, tokens: 10, startedAt: 1002, activeMs: 100 },
        },
      ];
      await writeFile(parentFile, `${parentLines.map((l) => JSON.stringify(l)).join("\n")}\n`);

      // Nonexistent piPath proves opening read-only subagent views never spawns pi.
      const app = await startWeb({ stateDir, port: 0, piPath: "/nonexistent/pi-binary" });
      try {
        const listRes = await fetch(new URL("/api/sessions", app.url));
        expect(listRes.status).toBe(200);
        const { sessions } = (await listRes.json()) as { sessions: SessionSummary[] };
        const parent = sessions.find((s) => s.id === parentId);
        expect(parent).toBeDefined();
        expect(parent?.subagents).toHaveLength(1);
        expect(parent?.subagents?.[0]).toMatchObject({
          id: subId,
          ref: "subchi",
          name: "auth-fixer",
          type: "fixer",
          status: "stopped",
          turns: 1,
          tokens: 420,
          activeMs: 4000,
        });

        // SSR page route bootstraps read-only transcript
        const pageRes = await fetch(new URL(`/sessions/${parentId}/subagents/${subId}`, app.url));
        expect(pageRes.status).toBe(200);
        const bootstrap = extractBootstrap(await pageRes.text());
        const initEvent = bootstrap.sessionEvents?.find((e) => e.type === "init");
        expect(initEvent && initEvent.type === "init").toBe(true);
        if (initEvent?.type === "init") {
          expect(initEvent.subagent).toMatchObject({ parentId, parentTitle: "Auth investigation", id: subId, ref: "subchi", name: "auth-fixer", status: "stopped" });
          expect(initEvent.messages).toHaveLength(2);
        }

        // Snapshot endpoint works; write/unregistered/symlink/unknown are rejected
        const snapRes = await fetch(new URL(`/api/sessions/${parentId}/subagents/${subId}/snapshot`, app.url));
        expect(snapRes.status).toBe(200);
        const snapBody = (await snapRes.json()) as { events: ServerEvent[] };
        expect(snapBody.events.some((e) => e.type === "init" && e.messages.length === 2)).toBe(true);

        expect((await post(app.url, `/api/sessions/${parentId}/subagents/${subId}/events`, {})).status).toBe(405);
        expect((await post(app.url, `/api/sessions/${parentId}/subagents/${subId}/action`, { type: "abort" })).status).toBe(404);
        expect((await fetch(new URL(`/api/sessions/${parentId}/subagents/${unregisteredId}/snapshot`, app.url))).status).toBe(404);
        expect((await fetch(new URL(`/api/sessions/${parentId}/subagents/${symlinkSubId}/snapshot`, app.url))).status).toBe(404);
        expect((await fetch(new URL(`/api/sessions/${parentId}/subagents/does-not-exist/snapshot`, app.url))).status).toBe(404);
        expect((await fetch(new URL(`/sessions/${parentId}/subagents/does-not-exist`, app.url))).status).toBe(404);
      } finally {
        await app.close();
      }
    });
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test("live parent subagent streams live status updates and JSONL transcript appends over read-only SSE", async () => {
  const temp = await mkdtemp(join(tmpdir(), "pi-door-subagents-live-"));
  const config = join(temp, "agent");
  const project = join(temp, "repo");
  const stateDir = join(temp, "state");
  const extFile = join(temp, "subagent-fixture.ts");
  const model = createMockModelServer({ turns: [{ text: "Ready." }] });
  try {
    await mkdir(project, { recursive: true });
    await writeFile(extFile, [
      'import * as fs from "node:fs";',
      'import * as path from "node:path";',
      'export default function(pi) {',
      '  pi.registerCommand("set-sub", {',
      '    description: "Emit subagents_data and ensure child jsonl",',
      '    async handler(args, ctx) {',
      '      const [status, tool, turnsStr] = args.trim().split("|");',
      '      const parentFile = ctx.sessionManager.getSessionFile();',
      '      const subId = "live-sub-1";',
      '      const subDir = path.resolve(path.dirname(parentFile), `${path.basename(parentFile, ".jsonl")}.subagents`);',
      '      fs.mkdirSync(subDir, { recursive: true });',
      '      const subFile = path.join(subDir, `${subId}.jsonl`);',
      '      if (!fs.existsSync(subFile)) {',
      '        fs.writeFileSync(subFile, JSON.stringify({ type: "session", id: subId, cwd: ctx.cwd, timestamp: "2026-12-20T10:00:00.000Z" }) + "\\n");',
      '      }',
      '      const payload = [{ id: subId, ref: "livesu", name: "live-worker", cwd: ctx.cwd, status, currentTool: tool || undefined, turns: Number(turnsStr || 0), tokens: 100, startedAt: 1000, activeMs: 0, runStartedAt: status === "running" ? 2000 : undefined }];',
      '      ctx.ui.setStatus("subagents_data", JSON.stringify(payload));',
      '    },',
      '  });',
      '  pi.registerCommand("stop-sub", {',
      '    description: "Transition all subagents to stopped",',
      '    async handler(_args, ctx) {',
      '      ctx.ui.setStatus("subagents_data", JSON.stringify([',
      '        { id: "sub-running-e2e", ref: "run111", name: "leak-hunter", cwd: ctx.cwd, model: "fixture/fixture", status: "stopped", turns: 1, tokens: 320, startedAt: 2000, activeMs: 2000 },',
      '        { id: "sub-stopped-e2e", ref: "stp222", name: "old-audit", cwd: ctx.cwd, model: "fixture/fixture", status: "stopped", turns: 2, tokens: 640, startedAt: 1000, activeMs: 2500 },',
      '      ]));',
      '    },',
      '  });',
      '}',
    ].join("\n"));

    await writeAgentConfig(config, {
      baseUrl: model.server.url.href,
      settings: { enableInstallTelemetry: false, packages: [], extensions: [extFile] },
    });

    await withAgentEnv(config, async () => {
      const app = await startWeb({ stateDir, port: 0, idleTimeoutMs: 0 });
      try {
        const createRes = await post(app.url, "/api/sessions", { cwd: project, prompt: "Hello" });
        expect(createRes.status).toBe(201);
        const created = (await createRes.json()) as SessionSummary;
        expect(created.sessionFile).toBeTruthy();

        const setRunning = await post(app.url, `/api/sessions/${created.id}/action`, {
          type: "send", message: "/set-sub running|bash: test|0", clientId: "sub-run-1",
        });
        expect(setRunning.status).toBe(200);

        const listRes = await fetch(new URL("/api/sessions", app.url));
        const { sessions } = (await listRes.json()) as { sessions: SessionSummary[] };
        const parent = sessions.find((s) => s.id === created.id);
        expect(parent?.subagents?.[0]).toMatchObject({ id: "live-sub-1", name: "live-worker", status: "running" });

        const subStream = await connectUrl(new URL(`/api/sessions/${created.id}/subagents/live-sub-1/events`, app.url));
        try {
          const init = await subStream.until((m) => m.type === "init");
          expect(init.type === "init" && init.subagent?.status).toBe("running");
          expect(init.type === "init" && init.subagent?.currentTool).toBe("bash: test");

          // Append a new message line to the subagent JSONL -> watcher pushes messages_replaced
          const subFile = join(getSubagentsDirForSessionFile(created.sessionFile!), "live-sub-1.jsonl");
          await appendFile(subFile, `${JSON.stringify({
            type: "message", id: "u1", parentId: null, timestamp: "2026-12-20T10:00:05.000Z",
            message: { role: "user", content: "Run tests", timestamp: 2005 },
          })}\n`);

          const replaced = await subStream.until((m) => m.type === "messages_replaced" && m.messages.length === 1);
          expect(replaced.type === "messages_replaced" && replaced.messages[0]?.role).toBe("user");

          // Transition subagent to idle -> pushes subagent_view_update
          const setIdle = await post(app.url, `/api/sessions/${created.id}/action`, {
            type: "send", message: "/set-sub idle||1", clientId: "sub-idle-1",
          });
          expect(setIdle.status).toBe(200);

          const updated = await subStream.until((m) => m.type === "subagent_view_update" && m.subagent.status === "idle");
          expect(updated.type === "subagent_view_update" && updated.subagent.turns).toBe(1);
        } finally {
          await subStream.close();
        }
      } finally {
        await app.close();
      }
    });
  } finally {
    model.server.stop(true);
    await rm(temp, { recursive: true, force: true });
  }
});

import { startFirefox, waitFor } from "./firefox";

test("Firefox E2E: Inbox 2-level tree, auto-expand, read-only transcript, warm parent draft, and direct URL reload", async () => {
  const temp = await mkdtemp(join(tmpdir(), "pi-door-subagents-e2e-"));
  const config = join(temp, "agent");
  const project = join(temp, "repo");
  const stateDir = join(temp, "state");
  const extFile = join(temp, "subagent-e2e-ext.ts");
  const model = createMockModelServer({ turns: [{ text: "Parent reply." }] });
  let app: Awaited<ReturnType<typeof startWeb>> | undefined;
  let browser: Awaited<ReturnType<typeof startFirefox>> | undefined;
  try {
    await mkdir(project, { recursive: true });
    await writeFile(extFile, [
      'import * as fs from "node:fs";',
      'import * as path from "node:path";',
      'export default function(pi) {',
      '  pi.registerCommand("seed-sub", {',
      '    description: "Seed a live running subagent and a stopped subagent",',
      '    async handler(_args, ctx) {',
      '      const parentFile = ctx.sessionManager.getSessionFile();',
      '      const subDir = path.resolve(path.dirname(parentFile), `${path.basename(parentFile, ".jsonl")}.subagents`);',
      '      fs.mkdirSync(subDir, { recursive: true });',
      '      const writeSub = (id, text) => {',
      '        const f = path.join(subDir, `${id}.jsonl`);',
      '        const lines = [',
      '          { type: "session", id, cwd: ctx.cwd, timestamp: "2026-12-20T10:00:00.000Z" },',
      '          { type: "message", id: "u1", parentId: null, timestamp: "2026-12-20T10:00:01.000Z", message: { role: "user", content: `Prompt for ${id}`, timestamp: 1001 } },',
      '          { type: "message", id: "a1", parentId: "u1", timestamp: "2026-12-20T10:00:02.000Z", message: { role: "assistant", content: [{ type: "text", text }], model: "fixture", provider: "fixture", timestamp: 1002 } },',
      '        ];',
      '        fs.writeFileSync(f, lines.map((l) => JSON.stringify(l)).join("\\n") + "\\n");',
      '      };',
      '      writeSub("sub-running-e2e", "Investigating memory leak.");',
      '      writeSub("sub-stopped-e2e", "Historical audit complete.");',
      '      ctx.ui.setStatus("subagents_data", JSON.stringify([',
      '        { id: "sub-running-e2e", ref: "run111", name: "leak-hunter", cwd: ctx.cwd, model: "fixture/fixture", status: "running", currentTool: "bash: rg leak", turns: 1, tokens: 320, startedAt: 2000, activeMs: 1000, runStartedAt: 3000 },',
      '        { id: "sub-stopped-e2e", ref: "stp222", name: "old-audit", cwd: ctx.cwd, model: "fixture/fixture", status: "stopped", turns: 2, tokens: 640, startedAt: 1000, activeMs: 2500 },',
      '      ]));',
      '    },',
      '  });',
      '}',
    ].join("\n"));

    await writeAgentConfig(config, {
      baseUrl: model.server.url.href,
      settings: { enableInstallTelemetry: false, packages: [], extensions: [extFile] },
    });

    await withAgentEnv(config, async () => {
      // Seed a second cold parent with only a stopped subagent to verify collapsed-by-default behavior.
      const sessionDir = getSessionDirForCwd(project);
      await mkdir(sessionDir, { recursive: true });
      const coldParentId = "cold-parent-e2e";
      const coldParentFile = join(sessionDir, `2026-12-20T09-00-00-000Z_${coldParentId}.jsonl`);
      const coldSubDir = getSubagentsDirForSessionFile(coldParentFile);
      await mkdir(coldSubDir, { recursive: true });
      const coldSubId = "cold-sub-e2e";
      const coldSubFile = join(coldSubDir, `${coldSubId}.jsonl`);
      await writeFile(coldSubFile, [
        { type: "session", id: coldSubId, cwd: project, timestamp: "2026-12-20T09:01:00.000Z" },
        { type: "message", id: "m1", parentId: null, timestamp: "2026-12-20T09:01:01.000Z", message: { role: "user", content: "Cold subagent task", timestamp: 901 } },
        { type: "message", id: "m2", parentId: "m1", timestamp: "2026-12-20T09:01:02.000Z", message: { role: "assistant", content: [{ type: "text", text: "Cold subagent answer." }], timestamp: 902 } },
      ].map((l) => JSON.stringify(l)).join("\n") + "\n");
      await writeFile(coldParentFile, [
        { type: "session", id: coldParentId, cwd: project, timestamp: "2026-12-20T09:00:00.000Z" },
        { type: "custom", customType: "pi-door:lifecycle", id: "l1", parentId: null, timestamp: "2026-12-20T09:00:01.000Z", data: { state: "active", by: "user", at: 900 } },
        { type: "session_info", id: "i1", parentId: "l1", timestamp: "2026-12-20T09:00:02.000Z", name: "Cold parent" },
        { type: "custom", customType: "subagent-registry", id: "r1", parentId: "i1", timestamp: "2026-12-20T09:01:05.000Z", data: { id: coldSubId, ref: "cld333", name: "cold-worker", cwd: project, sessionFile: coldSubFile, turns: 1, tokens: 120, startedAt: 901, activeMs: 800 } },
      ].map((l) => JSON.stringify(l)).join("\n") + "\n");

      app = await startWeb({ stateDir, port: 0, idleTimeoutMs: 0 });
      browser = await startFirefox(temp);

      const liveParent = (await (await post(app.url, "api/sessions", { cwd: project, prompt: "Live parent" })).json()) as SessionSummary;
      await waitFor(async () => {
        const cat = (await (await fetch(new URL("api/sessions", app!.url))).json()) as { sessions: SessionSummary[] };
        return cat.sessions.find((s) => s.id === liveParent.id)?.attention === "done" ? true : undefined;
      }, "live parent initial reply settled");

      expect((await post(app.url, `api/sessions/${liveParent.id}/action`, {
        type: "send", message: "/seed-sub", clientId: "seed-1",
      })).status).toBe(200);

      const tab = await browser.tab({ width: 1280, height: 820 });
      await tab.navigate(new URL(`/sessions/${liveParent.id}`, app.url));

      // 1. Live parent auto-expands (has running child); cold parent stays collapsed (only stopped child).
      await waitFor(
        () => tab.evaluate<boolean>(`
          document.querySelectorAll('button.session-subagent-row[data-parent-session-id="${liveParent.id}"]').length === 2
          && document.querySelectorAll('button.session-subagent-row[data-parent-session-id="${coldParentId}"]').length === 0
          && document.querySelector('button.session-list-row[data-session-id="${coldParentId}"]')?.closest('.session-list-head')?.querySelector('.session-list-expand-btn')?.getAttribute('aria-expanded') === 'false'
        `).then((ok) => ok || undefined),
        "live parent auto-expanded and cold parent collapsed by default",
      );

      // Rail geometry: no extra gutter, shared right meta column, chevron under the status dot on line 2.
      const geom = JSON.parse(await tab.evaluate<string>(`(() => {
        const liveRow = document.querySelector('button.session-list-row[data-session-id="${liveParent.id}"]');
        const coldRow = document.querySelector('button.session-list-row[data-session-id="${coldParentId}"]');
        const subRow = document.querySelector('button.session-subagent-row[data-subagent-id="sub-running-e2e"]');
        const liveHead = liveRow.closest(".session-list-head");
        const expandBtn = liveHead.querySelector(".session-list-expand-btn");
        const archiveBtn = liveHead.querySelector(".session-list-archive-btn");
        archiveBtn.style.display = "inline-flex";
        const rect = (el) => el.getBoundingClientRect();
        const dot = rect(liveRow.querySelector(".session-list-dot"));
        const r = {
          liveRight: Math.round(rect(liveRow).right),
          coldRight: Math.round(rect(coldRow).right),
          liveWidth: Math.round(rect(liveRow).width),
          coldWidth: Math.round(rect(coldRow).width),
          liveTitleLeft: Math.round(rect(liveRow.querySelector(".session-list-title")).left),
          coldTitleLeft: Math.round(rect(coldRow.querySelector(".session-list-title")).left),
          liveTitleBottom: Math.round(rect(liveRow.querySelector(".session-list-title")).bottom),
          liveMetaRight: Math.round(rect(liveRow.querySelector(".session-list-meta")).right),
          coldMetaRight: Math.round(rect(coldRow.querySelector(".session-list-meta")).right),
          subMetaRight: Math.round(rect(subRow.querySelector(".session-list-meta")).right),
          subDotLeft: Math.round(rect(subRow.querySelector(".session-list-dot")).left),
          dotCenter: dot.left + dot.width / 2,
          dotBottom: Math.round(dot.bottom),
          expandCenter: rect(expandBtn).left + rect(expandBtn).width / 2,
          expandTop: Math.round(rect(expandBtn).top),
          expandBottom: Math.round(rect(expandBtn).bottom),
          expandRight: Math.round(rect(expandBtn).right),
          liveBottom: Math.round(rect(liveRow).bottom),
          archiveLeft: Math.round(rect(archiveBtn).left),
          archiveTop: Math.round(rect(archiveBtn).top),
          archiveBottom: Math.round(rect(archiveBtn).bottom),
        };
        archiveBtn.style.display = "";
        return JSON.stringify(r);
      })()`)) as Record<string, number>;
      expect(geom.liveWidth).toBe(geom.coldWidth);
      expect(geom.liveRight).toBe(geom.coldRight);
      expect(geom.liveTitleLeft).toBe(geom.coldTitleLeft);
      expect(geom.liveMetaRight).toBe(geom.coldMetaRight);
      expect(geom.subMetaRight).toBe(geom.coldMetaRight);
      expect(Math.abs(geom.subDotLeft - geom.liveTitleLeft)).toBeLessThanOrEqual(1);
      expect(Math.abs(geom.expandCenter - geom.dotCenter)).toBeLessThanOrEqual(1);
      expect(geom.expandTop).toBeGreaterThanOrEqual(geom.dotBottom);
      expect(geom.expandBottom).toBeLessThanOrEqual(geom.liveBottom);
      expect(geom.expandRight).toBeLessThanOrEqual(geom.liveTitleLeft);
      expect(geom.expandRight).toBeLessThan(geom.archiveLeft);
      expect(geom.archiveBottom).toBeLessThanOrEqual(geom.liveTitleBottom + 4);

      // Type an unsent draft in live parent and mark SPA sentinel.
      await tab.evaluate(`(() => {
        window.__spaAlive = true;
        const el = document.querySelector("#app textarea.prompt-input");
        el.value = "draft kept warm";
        el.dispatchEvent(new Event("input", { bubbles: true }));
      })()`);

      // 2. Click running subagent row in Inbox -> SPA navigates to read-only view.
      await tab.evaluate(`document.querySelector('button.session-subagent-row[data-subagent-id="sub-running-e2e"]').click()`);
      await waitFor(
        () => tab.evaluate<boolean>(`
          location.pathname === "/sessions/${liveParent.id}/subagents/sub-running-e2e"
          && document.getElementById("app").textContent.includes("Investigating memory leak.")
          && document.querySelector("#app .subagent-readonly-card") !== null
          && document.querySelector("#app textarea.prompt-input") === null
          && document.querySelector('button.session-subagent-row[data-subagent-id="sub-running-e2e"]')?.getAttribute("aria-current") === "page"
        `).then((ok) => ok || undefined),
        "subagent read-only view rendered via SPA",
      );
      expect(await tab.evaluate<boolean>(`window.__spaAlive === true`)).toBe(true);
      expect(await tab.evaluate<string>(`document.getElementById("session-title").textContent`)).toBe("leak-hunter");
      expect(await tab.evaluate<boolean>(`document.querySelector('#chat-cache .chat-view[data-session-id="${liveParent.id}"]') !== null`)).toBe(true);

      // 3. Click "Parent session" button -> returns to parent with draft preserved.
      await tab.evaluate(`document.querySelector("#app .subagent-parent-btn").click()`);
      await waitFor(
        () => tab.evaluate<boolean>(`
          location.pathname === "/sessions/${liveParent.id}"
          && document.querySelector("#app textarea.prompt-input")?.value === "draft kept warm"
        `).then((ok) => ok || undefined),
        "returned to parent session with warm draft preserved",
      );
      expect(await tab.evaluate<boolean>(`window.__spaAlive === true`)).toBe(true);

      // 3b. Even after manually toggling the chevron while live, stopping all subagents auto-collapses live without page refresh.
      await tab.evaluate(`(() => {
        const btn = document.querySelector('button.session-list-row[data-session-id="${liveParent.id}"]').closest(".session-list-head").querySelector(".session-list-expand-btn");
        btn.click();
        btn.click();
      })()`);
      expect((await post(app.url, `api/sessions/${liveParent.id}/action`, {
        type: "send", message: "/stop-sub", clientId: "stop-1",
      })).status).toBe(200);
      await waitFor(
        () => tab.evaluate<boolean>(`
          document.querySelectorAll('button.session-subagent-row[data-parent-session-id="${liveParent.id}"]').length === 0
          && document.querySelector('button.session-list-row[data-session-id="${liveParent.id}"]')?.closest(".session-list-head")?.querySelector(".session-list-expand-btn")?.getAttribute("aria-expanded") === "false"
        `).then((ok) => ok || undefined),
        "live parent auto-collapsed without refresh once all subagents stopped",
      );
      expect(await tab.evaluate<boolean>(`window.__spaAlive === true`)).toBe(true);

      // 4. Direct URL navigation to cold parent's stopped subagent auto-expands cold parent and renders read-only transcript.
      await tab.navigate(new URL(`/sessions/${coldParentId}/subagents/${coldSubId}`, app.url));
      await waitFor(
        () => tab.evaluate<boolean>(`
          document.getElementById("app").textContent.includes("Cold subagent answer.")
          && document.querySelector("#app .subagent-readonly-card") !== null
          && document.querySelector('button.session-subagent-row[data-subagent-id="${coldSubId}"]')?.getAttribute("aria-current") === "page"
        `).then((ok) => ok || undefined),
        "direct URL to cold subagent auto-expanded parent and rendered transcript",
      );
    });
  } finally {
    await browser?.close();
    await app?.close();
    model.server.stop(true);
    await rm(temp, { recursive: true, force: true });
  }
}, 30_000);

test("Firefox E2E: 20 subagents in batches of 5 fold stopped history, keep rail geometry, and fit mobile width", async () => {
  const temp = await mkdtemp(join(tmpdir(), "pi-door-subagents-20-"));
  const config = join(temp, "agent");
  const project = join(temp, "repo");
  const stateDir = join(temp, "state");
  const extFile = join(temp, "subagent-20-ext.ts");
  const model = createMockModelServer({ turns: [{ text: "Parent reply." }] });
  let app: Awaited<ReturnType<typeof startWeb>> | undefined;
  let browser: Awaited<ReturnType<typeof startFirefox>> | undefined;
  try {
    await mkdir(project, { recursive: true });
    // w00..w14 are three finished batches; w15..w19 is the current batch whose status comes from args.
    await writeFile(extFile, [
      'import * as fs from "node:fs";',
      'import * as path from "node:path";',
      'export default function(pi) {',
      '  pi.registerCommand("seed20", {',
      '    description: "Seed 20 subagents: 15 stopped + 5 in the given status",',
      '    async handler(args, ctx) {',
      '      const status = args.trim() || "running";',
      '      const parentFile = ctx.sessionManager.getSessionFile();',
      '      const subDir = path.resolve(path.dirname(parentFile), `${path.basename(parentFile, ".jsonl")}.subagents`);',
      '      fs.mkdirSync(subDir, { recursive: true });',
      '      const items = [];',
      '      for (let i = 0; i < 20; i++) {',
      '        const id = `w${String(i).padStart(2, "0")}`;',
      '        const file = path.join(subDir, `${id}.jsonl`);',
      '        if (!fs.existsSync(file)) {',
      '          fs.writeFileSync(file, [',
      '            { type: "session", id, cwd: ctx.cwd, timestamp: "2026-12-20T10:00:00.000Z" },',
      '            { type: "message", id: "u1", parentId: null, timestamp: "2026-12-20T10:00:01.000Z", message: { role: "user", content: `Task ${id}`, timestamp: 1001 } },',
      '            { type: "message", id: "a1", parentId: "u1", timestamp: "2026-12-20T10:00:02.000Z", message: { role: "assistant", content: [{ type: "text", text: `Answer from ${id}.` }], model: "fixture", provider: "fixture", timestamp: 1002 } },',
      '          ].map((l) => JSON.stringify(l)).join("\\n") + "\\n");',
      '        }',
      '        items.push({ id, ref: `ref${i}`, name: `worker-${id}`, cwd: ctx.cwd, model: "fixture/fixture", status: i >= 15 ? status : "stopped", turns: 1, tokens: 100, startedAt: 1000 + i * 10, activeMs: 500 });',
      '      }',
      '      ctx.ui.setStatus("subagents_data", JSON.stringify(items));',
      '    },',
      '  });',
      '}',
    ].join("\n"));

    await writeAgentConfig(config, {
      baseUrl: model.server.url.href,
      settings: { enableInstallTelemetry: false, packages: [], extensions: [extFile] },
    });

    await withAgentEnv(config, async () => {
      // Cold sessions without subagents: one active (geometry reference), one archived (0px archive gutter).
      const sessionDir = getSessionDirForCwd(project);
      await mkdir(sessionDir, { recursive: true });
      const writeCold = async (id: string, name: string, state: "active" | "archived") => {
        await writeFile(join(sessionDir, `2026-12-20T08-00-00-000Z_${id}.jsonl`), [
          { type: "session", id, cwd: project, timestamp: "2026-12-20T08:00:00.000Z" },
          { type: "custom", customType: "pi-door:lifecycle", id: "l1", parentId: null, timestamp: "2026-12-20T08:00:01.000Z", data: { state, by: "user", at: 800 } },
          { type: "session_info", id: "i1", parentId: "l1", timestamp: "2026-12-20T08:00:02.000Z", name },
        ].map((l) => JSON.stringify(l)).join("\n") + "\n");
      };
      await writeCold("plain-cold-20", "Plain cold session", "active");
      await writeCold("archived-cold-20", "Archived cold session", "archived");

      app = await startWeb({ stateDir, port: 0, idleTimeoutMs: 0 });
      browser = await startFirefox(temp);

      const parent = (await (await post(app.url, "api/sessions", { cwd: project, prompt: "Batch parent" })).json()) as SessionSummary;
      await waitFor(async () => {
        const cat = (await (await fetch(new URL("api/sessions", app!.url))).json()) as { sessions: SessionSummary[] };
        return cat.sessions.find((s) => s.id === parent.id)?.attention === "done" ? true : undefined;
      }, "batch parent initial reply settled");
      const seed = async (status: string, clientId: string) => {
        expect((await post(app!.url, `api/sessions/${parent.id}/action`, { type: "send", message: `/seed20 ${status}`, clientId })).status).toBe(200);
      };
      await seed("running", "seed20-run");

      const tab = await browser.tab({ width: 1280, height: 900 });
      await tab.navigate(new URL(`/sessions/${parent.id}`, app.url));

      const subIds = `[...document.querySelectorAll('button.session-subagent-row[data-parent-session-id="${parent.id}"]')].map((el) => el.dataset.subagentId)`;
      const head = `document.querySelector('button.session-list-row[data-session-id="${parent.id}"]').closest(".session-list-item")`;
      const state = async () => JSON.parse(await tab.evaluate<string>(`JSON.stringify({
        ids: ${subIds},
        fold: ${head}.querySelector(".session-subagent-fold")?.textContent ?? null,
        expanded: ${head}.querySelector(".session-list-expand-btn").getAttribute("aria-expanded"),
        agents: ${head}.querySelector(".session-list-agents")?.textContent ?? null,
      })`)) as { ids: string[]; fold: string | null; expanded: string; agents: string | null };
      const until = (label: string, check: (s: Awaited<ReturnType<typeof state>>) => boolean) =>
        waitFor(async () => { const s = await state(); return check(s) ? s : undefined; }, label);
      const live = ["w15", "w16", "w17", "w18", "w19"];
      const stoppedNewestFirst = Array.from({ length: 15 }, (_, i) => `w${String(14 - i).padStart(2, "0")}`);

      // 1. Live batch + 15 stopped: only the live batch in launch order, history behind one fold.
      await until("live batch shown with stopped folded", (s) =>
        s.expanded === "true" && s.ids.join() === live.join() && s.fold === "Show 15 stopped" && s.agents === null);

      // 2. Revealing history keeps the live batch on top and lists stopped newest first.
      await tab.evaluate(`${head}.querySelector(".session-subagent-fold").click()`);
      await until("stopped history revealed", (s) => s.ids.join() === [...live, ...stoppedNewestFirst].join() && s.fold === "Hide 15 stopped");
      await tab.evaluate(`${head}.querySelector(".session-subagent-fold").click()`);
      await until("stopped history folded again", (s) => s.ids.length === 5 && s.fold === "Show 15 stopped");

      // 3. 0px archive gutter: an archive list without trees keeps the plain row inset.
      const archiveInset = await tab.evaluate<number>(`(() => {
        document.querySelector(".session-archive-fold").open = true;
        const row = document.querySelector('button.session-list-row[data-session-id="archived-cold-20"]');
        return Math.round(row.querySelector(".session-list-title").getBoundingClientRect().left - row.getBoundingClientRect().left);
      })()`);
      expect(archiveInset).toBe(10);

      // 4. Batch finishes: tree auto-collapses; manual expand shows the newest 5 and folds the 15 older.
      await seed("stopped", "seed20-stop");
      await until("tree auto-collapsed after batch stopped", (s) => s.expanded === "false" && s.ids.length === 0 && s.agents === "20 agents");
      await tab.evaluate(`${head}.querySelector(".session-list-expand-btn").click()`);
      await until("newest five stopped with older fold", (s) =>
        s.ids.join() === ["w19", "w18", "w17", "w16", "w15"].join() && s.fold === "Show 15 older");

      // 5. Direct link to an old subagent force-reveals the tail without a fold control.
      await tab.navigate(new URL(`/sessions/${parent.id}/subagents/w02`, app.url));
      await waitFor(
        () => tab.evaluate<boolean>(`
          document.getElementById("app").textContent.includes("Answer from w02.")
          && document.querySelector('button.session-subagent-row[data-subagent-id="w02"]')?.getAttribute("aria-current") === "page"
        `).then((ok) => ok || undefined),
        "direct link to old subagent rendered",
      );
      const linked = await state();
      expect(linked.ids).toHaveLength(20);
      expect(linked.fold).toBeNull();

      // 6. Mobile width: no horizontal overflow, meta column shared by sessions and subagents.
      const mobile = await browser.tab({ width: 390, height: 760 });
      await mobile.navigate(new URL("/", app.url));
      await waitFor(
        () => mobile.evaluate<boolean>(`document.querySelector('button.session-list-row[data-session-id="${parent.id}"]') !== null`).then((ok) => ok || undefined),
        "mobile inbox rendered",
      );
      await mobile.evaluate(`document.querySelector('button.session-list-row[data-session-id="${parent.id}"]').closest(".session-list-head").querySelector(".session-list-expand-btn").click()`);
      const m = JSON.parse(await mobile.evaluate<string>(`(() => {
        const list = document.getElementById("project-sessions");
        const row = document.querySelector('button.session-list-row[data-session-id="${parent.id}"]');
        const plain = document.querySelector('button.session-list-row[data-session-id="plain-cold-20"]');
        const subs = [...document.querySelectorAll('button.session-subagent-row[data-parent-session-id="${parent.id}"]')];
        const right = (el) => Math.round(el.getBoundingClientRect().right);
        return JSON.stringify({
          overflow: list.scrollWidth - list.clientWidth,
          subCount: subs.length,
          parentMeta: right(row.querySelector(".session-list-meta")),
          plainMeta: right(plain.querySelector(".session-list-meta")),
          subMeta: [...new Set(subs.map((el) => right(el.querySelector(".session-list-meta"))))],
          titleLeft: Math.round(row.querySelector(".session-list-title").getBoundingClientRect().left),
          plainTitleLeft: Math.round(plain.querySelector(".session-list-title").getBoundingClientRect().left),
        });
      })()`)) as { overflow: number; subCount: number; parentMeta: number; plainMeta: number; subMeta: number[]; titleLeft: number; plainTitleLeft: number };
      expect(m.overflow).toBe(0);
      expect(m.subCount).toBe(5);
      expect(m.parentMeta).toBe(m.plainMeta);
      expect(m.subMeta).toEqual([m.parentMeta]);
      expect(m.titleLeft).toBe(m.plainTitleLeft);
    });
  } finally {
    await browser?.close();
    await app?.close();
    model.server.stop(true);
    await rm(temp, { recursive: true, force: true });
  }
}, 40_000);
