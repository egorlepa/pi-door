import * as fs from "node:fs";
import * as path from "node:path";
import { clampThinkingLevel, type DraftModelOption, type DraftModelsResponse } from "../shared/client";
import { filterModelsByPatterns, getAgentDir } from "./sessions";

const EXTENDED_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

interface FileStamp {
  filePath: string;
  exists: boolean;
  ino: number;
  mtimeMs: number;
  size: number;
}

interface CachedModels {
  modelsStamp: FileStamp;
  settingsStamp: FileStamp;
  response: DraftModelsResponse;
}

let cache: CachedModels | undefined;

function statFile(filePath: string): FileStamp {
  try {
    const st = fs.statSync(filePath);
    if (st.isFile()) return { filePath, exists: true, ino: st.ino, mtimeMs: st.mtimeMs, size: st.size };
  } catch {
    // Missing file is fine.
  }
  return { filePath, exists: false, ino: 0, mtimeMs: 0, size: 0 };
}

function sameStamp(a: FileStamp, b: FileStamp): boolean {
  return a.filePath === b.filePath && a.exists === b.exists && a.ino === b.ino && a.mtimeMs === b.mtimeMs && a.size === b.size;
}

function readJsonObject(filePath: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch (err) {
    console.warn(`Ignoring malformed ${filePath}: ${err instanceof Error ? err.message : String(err)}`);
  }
  return undefined;
}

export function supportedThinkingLevels(raw: Record<string, unknown>): string[] {
  if (raw.reasoning !== true) return ["off"];
  const map = raw.thinkingLevelMap && typeof raw.thinkingLevelMap === "object" && !Array.isArray(raw.thinkingLevelMap)
    ? (raw.thinkingLevelMap as Record<string, unknown>)
    : undefined;
  return EXTENDED_THINKING_LEVELS.filter((level) => {
    const mapped = map?.[level];
    if (mapped === null) return false;
    if (level === "xhigh" || level === "max") return mapped !== undefined;
    return true;
  });
}

function perModelThinkingLevel(
  settings: Record<string, unknown> | undefined,
  provider: string,
  id: string,
): string | undefined {
  const table = settings?.modelThinkingLevels;
  if (!table || typeof table !== "object" || Array.isArray(table)) return undefined;
  const record = table as Record<string, unknown>;
  const full = record[`${provider}/${id}`];
  if (typeof full === "string" && full.trim()) return full.trim();
  return undefined;
}

export function loadDraftModels(): DraftModelsResponse {
  const agentDir = getAgentDir();
  const modelsStamp = statFile(path.join(agentDir, "models.json"));
  const settingsStamp = statFile(path.join(agentDir, "settings.json"));

  if (cache && sameStamp(cache.modelsStamp, modelsStamp) && sameStamp(cache.settingsStamp, settingsStamp)) {
    return cache.response;
  }

  const settings = settingsStamp.exists ? readJsonObject(settingsStamp.filePath) : undefined;
  const modelsDoc = modelsStamp.exists ? readJsonObject(modelsStamp.filePath) : undefined;

  const defaultProvider = typeof settings?.defaultProvider === "string" && settings.defaultProvider.trim()
    ? settings.defaultProvider.trim()
    : undefined;
  const defaultModelId = typeof settings?.defaultModel === "string" && settings.defaultModel.trim()
    ? settings.defaultModel.trim()
    : undefined;
  const rawDefaultThinkingLevel = typeof settings?.defaultThinkingLevel === "string" && settings.defaultThinkingLevel.trim()
    ? settings.defaultThinkingLevel.trim()
    : "off";
  const enabledModels = Array.isArray(settings?.enabledModels)
    ? settings.enabledModels.filter((p): p is string => typeof p === "string" && p.trim().length > 0)
    : [];

  const all: DraftModelOption[] = [];
  const providers = modelsDoc?.providers;
  if (providers && typeof providers === "object" && !Array.isArray(providers)) {
    for (const [provider, cfg] of Object.entries(providers as Record<string, unknown>)) {
      if (!provider || !cfg || typeof cfg !== "object" || Array.isArray(cfg)) continue;
      const list = (cfg as { models?: unknown }).models;
      if (!Array.isArray(list)) continue;
      for (const entry of list) {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
        const raw = entry as Record<string, unknown>;
        const id = typeof raw.id === "string" ? raw.id.trim() : "";
        if (!id) continue;
        const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : id;
        const reasoning = raw.reasoning === true;
        const contextWindow = typeof raw.contextWindow === "number" && Number.isFinite(raw.contextWindow)
          ? raw.contextWindow
          : undefined;
        const maxTokens = typeof raw.maxTokens === "number" && Number.isFinite(raw.maxTokens)
          ? raw.maxTokens
          : undefined;
        const thinkingLevels = supportedThinkingLevels(raw);
        const rawPerModel = perModelThinkingLevel(settings, provider, id);
        const perModel = rawPerModel ? clampThinkingLevel(thinkingLevels, rawPerModel) : undefined;
        all.push({
          provider,
          id,
          name,
          reasoning,
          ...(contextWindow !== undefined ? { contextWindow } : {}),
          ...(maxTokens !== undefined ? { maxTokens } : {}),
          thinkingLevels,
          ...(perModel ? { defaultThinkingLevel: perModel } : {}),
        });
      }
    }
  }

  const defaultModel = defaultProvider && defaultModelId
    ? { provider: defaultProvider, id: defaultModelId }
    : undefined;
  const filtered = filterModelsByPatterns(all, enabledModels.length > 0 ? enabledModels : null, defaultModel);
  const defaultOption = defaultModel
    ? filtered.find((m) => m.provider === defaultModel.provider && m.id === defaultModel.id)
    : undefined;
  const defaultThinkingLevel = clampThinkingLevel(
    defaultOption ? defaultOption.thinkingLevels : EXTENDED_THINKING_LEVELS,
    rawDefaultThinkingLevel,
  );

  const response: DraftModelsResponse = {
    models: filtered,
    ...(defaultModel ? { defaultModel } : {}),
    defaultThinkingLevel,
  };
  cache = { modelsStamp, settingsStamp, response };
  return response;
}
