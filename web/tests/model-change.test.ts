import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentMessage, PiModel } from "../../shared/protocol";
import { enrichSessionMessages } from "../sessions";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function writeSessionJsonl(entries: Record<string, unknown>[]): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "pi-door-model-change-"));
  tempDirs.push(dir);
  const file = join(dir, "session.jsonl");
  await writeFile(file, entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
  return file;
}

const MODELS: PiModel[] = [
  { provider: "acme", id: "vendor/model-alpha", name: "Model Alpha" },
  { provider: "acme", id: "vendor/model-beta", name: "Model Beta" },
  { provider: "acme", id: "vendor/model-gamma", name: "Model Gamma" },
];

test("enrichSessionMessages places mid-session and trailing model_change entries accurately", async () => {
  const user1: AgentMessage = { role: "user", content: "first", timestamp: 1000 };
  const asst1: AgentMessage = {
    role: "assistant",
    provider: "acme",
    model: "vendor/model-alpha",
    content: [{ type: "text", text: "from alpha" }],
    timestamp: 1001,
  };
  const user2: AgentMessage = { role: "user", content: "second", timestamp: 2000 };
  const asst2: AgentMessage = {
    role: "assistant",
    provider: "acme",
    model: "vendor/model-beta",
    content: [{ type: "text", text: "from beta" }],
    timestamp: 2001,
  };

  const file = await writeSessionJsonl([
    { type: "session", version: 3, id: "s1", timestamp: "2026-12-17T10:00:00.000Z", cwd: "/tmp" },
    { type: "model_change", id: "e1", parentId: null, timestamp: "2026-12-17T10:00:00.100Z", provider: "acme", modelId: "vendor/model-alpha" },
    { type: "message", id: "e2", parentId: "e1", timestamp: "2026-12-17T10:00:01.000Z", message: user1 },
    { type: "message", id: "e3", parentId: "e2", timestamp: "2026-12-17T10:00:01.001Z", message: asst1 },
    { type: "model_change", id: "e4", parentId: "e3", timestamp: "2026-12-17T10:00:01.500Z", provider: "acme", modelId: "vendor/model-beta" },
    { type: "message", id: "e5", parentId: "e4", timestamp: "2026-12-17T10:00:02.000Z", message: user2 },
    { type: "message", id: "e6", parentId: "e5", timestamp: "2026-12-17T10:00:02.001Z", message: asst2 },
    // Trailing consecutive switches: only the final switch to Model Gamma remains.
    { type: "model_change", id: "e7", parentId: "e6", timestamp: "2026-12-17T10:00:03.000Z", provider: "acme", modelId: "vendor/model-alpha" },
    { type: "model_change", id: "e8", parentId: "e7", timestamp: "2026-12-17T10:00:04.000Z", provider: "acme", modelId: "vendor/model-gamma" },
  ]);

  const enriched = await enrichSessionMessages(file, [user1, asst1, user2, asst2], {
    models: MODELS,
    currentModel: MODELS[2],
  });

  expect(enriched.map((m) => m.role)).toEqual(["user", "assistant", "modelChange", "user", "assistant", "modelChange"]);
  expect(enriched[2]).toMatchObject({ role: "modelChange", modelId: "vendor/model-beta", modelName: "Model Beta" });
  expect(enriched[5]).toMatchObject({ role: "modelChange", modelId: "vendor/model-gamma", modelName: "Model Gamma" });
});

test("enrichSessionMessages handles compacted sessions and pre-compaction model context", async () => {
  const compactionIso = "2026-12-17T10:05:00.000Z";
  const compactionMsg: AgentMessage = {
    role: "compactionSummary",
    summary: "Earlier summary",
    tokensBefore: 50000,
    timestamp: Date.parse(compactionIso),
  };
  const keptUser: AgentMessage = { role: "user", content: "kept", timestamp: 3000 };
  const keptAsst: AgentMessage = {
    role: "assistant",
    provider: "acme",
    model: "vendor/model-alpha",
    content: [{ type: "text", text: "kept reply" }],
    timestamp: 3001,
  };
  const afterUser: AgentMessage = { role: "user", content: "after", timestamp: 4000 };
  const afterAsst: AgentMessage = {
    role: "assistant",
    provider: "acme",
    model: "vendor/model-beta",
    content: [{ type: "text", text: "beta reply" }],
    timestamp: 4001,
  };

  const file = await writeSessionJsonl([
    { type: "session", version: 3, id: "s2", timestamp: "2026-12-17T10:00:00.000Z", cwd: "/tmp" },
    { type: "model_change", id: "e1", parentId: null, timestamp: "2026-12-17T10:00:00.100Z", provider: "acme", modelId: "vendor/model-alpha" },
    { type: "message", id: "e2", parentId: "e1", timestamp: "2026-12-17T10:01:00.000Z", message: { role: "user", content: "old", timestamp: 1000 } },
    { type: "message", id: "e3", parentId: "e2", timestamp: "2026-12-17T10:01:01.000Z", message: { role: "assistant", provider: "acme", model: "vendor/model-alpha", content: [{ type: "text", text: "old reply" }], timestamp: 1001 } },
    { type: "message", id: "e4", parentId: "e3", timestamp: "2026-12-17T10:03:00.000Z", message: keptUser },
    { type: "message", id: "e5", parentId: "e4", timestamp: "2026-12-17T10:03:01.000Z", message: keptAsst },
    { type: "compaction", id: "e6", parentId: "e5", timestamp: compactionIso, summary: "Earlier summary", firstKeptEntryId: "e4", tokensBefore: 50000 },
    { type: "model_change", id: "e7", parentId: "e6", timestamp: "2026-12-17T10:06:00.000Z", provider: "acme", modelId: "vendor/model-beta" },
    { type: "message", id: "e8", parentId: "e7", timestamp: "2026-12-17T10:06:01.000Z", message: afterUser },
    { type: "message", id: "e9", parentId: "e8", timestamp: "2026-12-17T10:06:02.000Z", message: afterAsst },
  ]);

  const enriched = await enrichSessionMessages(
    file,
    [compactionMsg, keptUser, keptAsst, afterUser, afterAsst],
    { models: MODELS, currentModel: MODELS[1] },
  );

  expect(enriched.map((m) => m.role)).toEqual(["compactionSummary", "user", "assistant", "compactionPoint", "modelChange", "user", "assistant"]);
  expect(enriched[3]).toMatchObject({ role: "compactionPoint", tokensBefore: 50000, timestamp: Date.parse(compactionIso) });
  expect(enriched[4]).toMatchObject({ role: "modelChange", modelId: "vendor/model-beta", modelName: "Model Beta" });
});

test("enrichSessionMessages places compactionPoint at bottom right after compaction and omits it when nothing was kept", async () => {
  const compactionIso = "2026-12-17T10:05:00.000Z";
  const compactionMsg: AgentMessage = {
    role: "compactionSummary",
    summary: "Summary",
    tokensBefore: 142000,
    timestamp: Date.parse(compactionIso),
  };
  const keptUser: AgentMessage = { role: "user", content: "kept", timestamp: 3000 };
  const keptAsst: AgentMessage = {
    role: "assistant",
    provider: "acme",
    model: "vendor/model-alpha",
    content: [{ type: "text", text: "kept reply" }],
    timestamp: 3001,
  };

  // Kept messages, no post-compaction messages yet, plus a pre-compaction model switch.
  const fileWithKept = await writeSessionJsonl([
    { type: "session", version: 3, id: "s3", timestamp: "2026-12-17T10:00:00.000Z", cwd: "/tmp" },
    { type: "model_change", id: "e1", parentId: null, timestamp: "2026-12-17T10:00:00.100Z", provider: "acme", modelId: "vendor/model-alpha" },
    { type: "message", id: "e2", parentId: "e1", timestamp: "2026-12-17T10:01:00.000Z", message: { role: "user", content: "old", timestamp: 1000 } },
    { type: "message", id: "e3", parentId: "e2", timestamp: "2026-12-17T10:03:00.000Z", message: keptUser },
    { type: "message", id: "e4", parentId: "e3", timestamp: "2026-12-17T10:03:01.000Z", message: keptAsst },
    { type: "model_change", id: "e5", parentId: "e4", timestamp: "2026-12-17T10:04:00.000Z", provider: "acme", modelId: "vendor/model-beta" },
    { type: "compaction", id: "e6", parentId: "e5", timestamp: compactionIso, summary: "Summary", firstKeptEntryId: "e3", tokensBefore: 142000 },
  ]);

  const enrichedWithKept = await enrichSessionMessages(
    fileWithKept,
    [compactionMsg, keptUser, keptAsst],
    { models: MODELS, currentModel: MODELS[1] },
  );
  expect(enrichedWithKept.map((m) => m.role)).toEqual(["compactionSummary", "user", "assistant", "modelChange", "compactionPoint"]);
  expect(enrichedWithKept[3]).toMatchObject({ role: "modelChange", modelName: "Model Beta" });
  expect(enrichedWithKept[4]).toMatchObject({ role: "compactionPoint", tokensBefore: 142000 });

  // No kept visible messages: compactionSummary already sits at the compaction point.
  const fileNoKept = await writeSessionJsonl([
    { type: "session", version: 3, id: "s4", timestamp: "2026-12-17T10:00:00.000Z", cwd: "/tmp" },
    { type: "message", id: "e1", parentId: null, timestamp: "2026-12-17T10:01:00.000Z", message: { role: "user", content: "old", timestamp: 1000 } },
    { type: "compaction", id: "e2", parentId: "e1", timestamp: compactionIso, summary: "Summary", firstKeptEntryId: "e2", tokensBefore: 142000 },
  ]);
  const enrichedNoKept = await enrichSessionMessages(
    fileNoKept,
    [compactionMsg],
    { models: MODELS, currentModel: MODELS[0] },
  );
  expect(enrichedNoKept.map((m) => m.role)).toEqual(["compactionSummary"]);
});

test("enrichSessionMessages falls back cleanly when sessionFile is missing", async () => {
  const messages: AgentMessage[] = [
    { role: "user", content: "q1", timestamp: 1 },
    { role: "assistant", provider: "acme", model: "vendor/model-alpha", content: [{ type: "text", text: "a1" }], timestamp: 2 },
    { role: "user", content: "q2", timestamp: 3 },
    { role: "assistant", provider: "acme", model: "vendor/model-beta", content: [{ type: "text", text: "a2" }], timestamp: 4 },
  ];

  const enriched = await enrichSessionMessages(undefined, messages, {
    models: MODELS,
    currentModel: MODELS[2],
  });

  expect(enriched.map((m) => m.role)).toEqual(["user", "assistant", "user", "modelChange", "assistant", "modelChange"]);
  expect(enriched[3]).toMatchObject({ role: "modelChange", modelName: "Model Beta" });
  expect(enriched[5]).toMatchObject({ role: "modelChange", modelName: "Model Gamma" });
});
