import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ScopePreset, ScopesResponse } from "../shared/client";
import { expandHome, getAgentDir, isFsRoot, lruSet, readCachedJsonObject, sameStamp, type FileStamp } from "./fs-utils";

interface RawScope {
  root?: unknown;
  label?: unknown;
  preset?: unknown;
}

interface CachedScopes {
  stamp: FileStamp;
  catalog: ScopesResponse;
}

const CANONICAL_CACHE_TTL_MS = 5_000;

let cache: CachedScopes | undefined;
const canonicalCache = new Map<string, { value: string; expiresAt: number }>();

function canonicalPath(value: string, useMemo = false): string {
  const resolved = path.resolve(value);
  const now = Date.now();
  if (useMemo) {
    const hit = canonicalCache.get(resolved);
    if (hit !== undefined) {
      if (hit.expiresAt > now) return hit.value;
      canonicalCache.delete(resolved);
    }
  }
  let result: string;
  try {
    result = fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
  if (useMemo) {
    lruSet(canonicalCache, resolved, { value: result, expiresAt: now + CANONICAL_CACHE_TTL_MS }, 512);
  }
  return result;
}

function isPathInsideOrEqual(target: string, root: string): boolean {
  const rel = path.relative(root, target);
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function defaultLabelFor(canonical: string, home: string): string {
  if (canonical === home) return "General";
  return path.basename(canonical) || canonical;
}

function buildCatalog(agentDir: string, rawFile: Record<string, unknown> | undefined): ScopesResponse {
  const home = canonicalPath(os.homedir());
  const byPath = new Map<string, { preset: ScopePreset; explicitPreset?: boolean }>();

  const rawScopes = Array.isArray(rawFile?.scopes) ? (rawFile.scopes as RawScope[]) : [];
  for (const raw of rawScopes) {
    if (!raw || typeof raw !== "object" || typeof raw.root !== "string" || !raw.root.trim()) continue;
    const expanded = expandHome(raw.root.trim());
    const resolved = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(agentDir, expanded);
    const canonical = canonicalPath(resolved);
    const explicitPreset = typeof raw.preset === "boolean" ? raw.preset : undefined;
    if (isFsRoot(canonical) && explicitPreset !== true) continue;

    const explicitLabel = typeof raw.label === "string" && raw.label.trim() ? raw.label.trim() : undefined;
    const prev = byPath.get(canonical);
    byPath.set(canonical, {
      preset: {
        id: canonical,
        path: canonical,
        label: explicitLabel ?? prev?.preset.label ?? defaultLabelFor(canonical, home),
        ...(canonical === home ? { isGeneral: true } : {}),
      },
      explicitPreset: explicitPreset ?? prev?.explicitPreset,
    });
  }

  const homeEntry = byPath.get(home);
  const generalPreset: ScopePreset = homeEntry
    ? { ...homeEntry.preset, isGeneral: true }
    : { id: home, path: home, label: "General", isGeneral: true };

  const scopes: ScopePreset[] = [generalPreset];
  const presets: ScopePreset[] = homeEntry?.explicitPreset !== false ? [generalPreset] : [];

  for (const [canonical, { preset, explicitPreset }] of byPath) {
    if (canonical === home) continue;
    scopes.push(preset);
    if (explicitPreset !== false) presets.push(preset);
  }

  return { home, presets, scopes };
}

export function loadScopesCatalog(): ScopesResponse {
  const agentDir = getAgentDir();
  const entry = readCachedJsonObject(path.join(agentDir, "scopes.json"));
  if (cache && sameStamp(cache.stamp, entry.stamp)) return cache.catalog;
  canonicalCache.clear();
  const catalog = buildCatalog(agentDir, entry.data);
  cache = { stamp: entry.stamp, catalog };
  return catalog;
}

export function resolveSessionScope(
  cwd: string,
  catalog: ScopesResponse,
): { scopeRoot: string; scopeLabel: string } {
  const canonicalCwd = canonicalPath(cwd, true);
  if (canonicalCwd === catalog.home) {
    const general = catalog.scopes.find((scope) => scope.path === catalog.home);
    return { scopeRoot: catalog.home, scopeLabel: general?.label ?? "General" };
  }

  let best: ScopePreset | undefined;
  for (const scope of catalog.scopes) {
    if (scope.path === catalog.home) continue;
    if (!isPathInsideOrEqual(canonicalCwd, scope.path)) continue;
    if (!best || scope.path.length > best.path.length) best = scope;
  }
  if (best) return { scopeRoot: best.path, scopeLabel: best.label };

  return {
    scopeRoot: canonicalCwd,
    scopeLabel: path.basename(canonicalCwd) || canonicalCwd,
  };
}
