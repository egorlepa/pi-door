import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clampThinkingLevel } from "../../shared/client";
import { loadDraftModels, supportedThinkingLevels } from "../models";

const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
const tempDirs: string[] = [];

async function makeTempAgentDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "pi-door-models-test-"));
  tempDirs.push(dir);
  process.env.PI_CODING_AGENT_DIR = dir;
  return dir;
}

afterEach(async () => {
  if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

test("clampThinkingLevel picks exact match or nearest supported level", () => {
  expect(clampThinkingLevel(["off", "minimal", "low", "medium", "high"], "medium")).toBe("medium");
  expect(clampThinkingLevel(["off", "low", "high"], "minimal")).toBe("low");
  expect(clampThinkingLevel(["off", "low", "medium"], "xhigh")).toBe("medium");
  expect(clampThinkingLevel(["off"], "high")).toBe("off");
  expect(clampThinkingLevel(["off", "low", "high"], "unknown")).toBe("off");
  expect(clampThinkingLevel([], "high")).toBe("off");
});

test("supportedThinkingLevels respects reasoning flag and thinkingLevelMap", () => {
  expect(supportedThinkingLevels({ reasoning: false })).toEqual(["off"]);
  expect(supportedThinkingLevels({ reasoning: true })).toEqual(["off", "minimal", "low", "medium", "high"]);
  expect(supportedThinkingLevels({
    reasoning: true,
    thinkingLevelMap: { minimal: null, xhigh: "xhigh", max: "max" },
  })).toEqual(["off", "low", "medium", "high", "xhigh", "max"]);
});

test("loadDraftModels filters enabledModels, matches exact provider/id, and clamps thinking levels", async () => {
  const dir = await makeTempAgentDir();
  await writeFile(join(dir, "models.json"), JSON.stringify({
    providers: {
      alpha: {
        models: [
          { id: "shared", name: "Alpha Shared", reasoning: true, thinkingLevelMap: { high: "high", xhigh: "xhigh" } },
          { id: "basic", name: "Alpha Basic", reasoning: false },
          { id: "hidden", name: "Alpha Hidden", reasoning: true },
        ],
      },
      beta: {
        models: [
          { id: "shared", name: "Beta Shared", reasoning: true, thinkingLevelMap: { medium: "medium", high: null } },
        ],
      },
    },
  }));
  await writeFile(join(dir, "settings.json"), JSON.stringify({
    defaultProvider: "alpha",
    defaultModel: "basic",
    defaultThinkingLevel: "high",
    enabledModels: ["alpha/shared", "beta/shared"],
    modelThinkingLevels: {
      "alpha/shared": "xhigh",
      "shared": "low",
      "beta/shared": "high",
    },
  }));

  const catalog = loadDraftModels();
  expect(catalog.defaultModel).toEqual({ provider: "alpha", id: "basic" });
  // Clamped against default model (alpha/basic is non-reasoning -> ["off"]).
  expect(catalog.defaultThinkingLevel).toBe("off");

  const ids = catalog.models.map((m) => `${m.provider}/${m.id}`).sort();
  // defaultModel is kept even when not explicitly listed in enabledModels; hidden is filtered out.
  expect(ids).toEqual(["alpha/basic", "alpha/shared", "beta/shared"]);

  const alphaShared = catalog.models.find((m) => m.provider === "alpha" && m.id === "shared");
  expect(alphaShared?.thinkingLevels).toEqual(["off", "minimal", "low", "medium", "high", "xhigh"]);
  expect(alphaShared?.defaultThinkingLevel).toBe("xhigh");

  const betaShared = catalog.models.find((m) => m.provider === "beta" && m.id === "shared");
  expect(betaShared?.thinkingLevels).toEqual(["off", "minimal", "low", "medium"]);
  // "high" is disabled on beta/shared -> clamped down to "medium".
  expect(betaShared?.defaultThinkingLevel).toBe("medium");

  // Bare "shared" key must NOT apply when no provider-qualified entry exists.
  await writeFile(join(dir, "settings.json"), JSON.stringify({
    defaultProvider: "beta",
    defaultModel: "shared",
    defaultThinkingLevel: "bogus",
    enabledModels: ["beta/shared"],
    modelThinkingLevels: {
      shared: "medium",
    },
  }));
  const updated = loadDraftModels();
  expect(updated.defaultThinkingLevel).toBe("off");
  expect(updated.models.find((m) => m.provider === "beta" && m.id === "shared")?.defaultThinkingLevel).toBeUndefined();
});

test("loadDraftModels recovers cleanly from malformed JSON", async () => {
  const dir = await makeTempAgentDir();
  await writeFile(join(dir, "models.json"), "{ not valid json");
  await writeFile(join(dir, "settings.json"), "[1, 2, 3]");

  const catalog = loadDraftModels();
  expect(catalog.models).toEqual([]);
  expect(catalog.defaultModel).toBeUndefined();
  expect(catalog.defaultThinkingLevel).toBe("off");
});
