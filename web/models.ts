import * as path from "node:path";
import { clampThinkingLevel, type DraftModelOption, type DraftModelsResponse } from "../shared/client";
import { extractEnabledModelPatterns, getAgentDir, readCachedJsonObject, sameStamp, type FileStamp } from "./fs-utils";
import { filterModelsByPatterns } from "./sessions";

const EXTENDED_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

interface CachedModels {
  modelsStamp: FileStamp;
  settingsStamp: FileStamp;
  response: DraftModelsResponse;
}

let cache: CachedModels | undefined;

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
  const full = (table as Record<string, unknown>)[`${provider}/${id}`];
  return typeof full === "string" && full.trim() ? full.trim() : undefined;
}

function trimmedString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export function loadDraftModels(): DraftModelsResponse {
  const agentDir = getAgentDir();
  const modelsEntry = readCachedJsonObject(path.join(agentDir, "models.json"));
  const settingsEntry = readCachedJsonObject(path.join(agentDir, "settings.json"));

  if (cache && sameStamp(cache.modelsStamp, modelsEntry.stamp) && sameStamp(cache.settingsStamp, settingsEntry.stamp)) {
    return cache.response;
  }

  const settings = settingsEntry.data;
  const modelsDoc = modelsEntry.data;
  const defaultProvider = trimmedString(settings?.defaultProvider);
  const defaultModelId = trimmedString(settings?.defaultModel);
  const rawDefaultThinkingLevel = trimmedString(settings?.defaultThinkingLevel) ?? "off";
  const enabledModels = extractEnabledModelPatterns(settings);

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
        const id = trimmedString(raw.id);
        if (!id) continue;
        const name = trimmedString(raw.name) ?? id;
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
  const filtered = filterModelsByPatterns(all, enabledModels, defaultModel);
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
  cache = { modelsStamp: modelsEntry.stamp, settingsStamp: settingsEntry.stamp, response };
  return response;
}
