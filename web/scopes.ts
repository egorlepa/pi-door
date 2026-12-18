import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ScopePreset, ScopesResponse } from "../shared/client";
import { getAgentDir } from "./sessions";

interface RawScope {
  root?: unknown;
  label?: unknown;
  preset?: unknown;
  skills?: unknown;
  agents?: unknown;
  mcpFiles?: unknown;
}

interface RawScopesFile {
  scopes?: unknown;
}

interface CachedScopes {
  filePath: string;
  exists: boolean;
  mtimeMs: number;
  size: number;
  catalog: ScopesResponse;
}

let cache: CachedScopes | undefined;
const canonicalCache = new Map<string, string>();

function expandHome(value: string): string {
  if (value === "~") return os.homedir();
  if (value.startsWith("~/") || (process.platform === "win32" && value.startsWith("~\\"))) {
    return path.join(os.homedir(), value.slice(2));
  }
  return value;
}

function canonicalPath(value: string, useMemo = false): string {
  const resolved = path.resolve(value);
  if (useMemo) {
    const hit = canonicalCache.get(resolved);
    if (hit !== undefined) return hit;
  }
  let result: string;
  try {
    result = fs.realpathSync(resolved);
  } catch {
    result = resolved;
  }
  if (useMemo) {
    if (canonicalCache.size >= 512) {
      const oldest = canonicalCache.keys().next().value;
      if (oldest !== undefined) canonicalCache.delete(oldest);
    }
    canonicalCache.set(resolved, result);
  }
  return result;
}

function isFilesystemRoot(p: string): boolean {
  return path.parse(p).root === p;
}

export function isPathInsideOrEqual(target: string, root: string): boolean {
  const rel = path.relative(root, target);
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function hasItems(value: unknown): boolean {
  return Array.isArray(value) && value.some((item) => typeof item === "string" && item.trim().length > 0);
}

function defaultLabelFor(canonical: string, home: string): string {
  if (canonical === home) return "General";
  const base = path.basename(canonical);
  return base || canonical;
}

function buildCatalog(agentDir: string, rawFile: RawScopesFile | undefined): ScopesResponse {
  const home = canonicalPath(os.homedir());
  const byPath = new Map<string, { preset: ScopePreset; explicitPreset?: boolean }>();

  const rawScopes = Array.isArray(rawFile?.scopes) ? (rawFile.scopes as RawScope[]) : [];
  for (const raw of rawScopes) {
    if (!raw || typeof raw !== "object" || typeof raw.root !== "string" || !raw.root.trim()) continue;
    const expanded = expandHome(raw.root.trim());
    const resolved = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(agentDir, expanded);
    const canonical = canonicalPath(resolved);
    const explicitPreset = typeof raw.preset === "boolean" ? raw.preset : undefined;
    if (isFilesystemRoot(canonical) && explicitPreset !== true) continue;

    const explicitLabel = typeof raw.label === "string" && raw.label.trim() ? raw.label.trim() : undefined;
    const prev = byPath.get(canonical);
    const next: ScopePreset = {
      id: canonical,
      path: canonical,
      label: explicitLabel ?? prev?.preset.label ?? defaultLabelFor(canonical, home),
      ...(canonical === home ? { isGeneral: true } : {}),
      ...(hasItems(raw.skills) || prev?.preset.hasSkills ? { hasSkills: true } : {}),
      ...(hasItems(raw.mcpFiles) || prev?.preset.hasMcp ? { hasMcp: true } : {}),
      ...(hasItems(raw.agents) || prev?.preset.hasAgents ? { hasAgents: true } : {}),
    };
    byPath.set(canonical, {
      preset: next,
      explicitPreset: explicitPreset ?? prev?.explicitPreset,
    });
  }

  const homeEntry = byPath.get(home);
  const generalPreset: ScopePreset = homeEntry
    ? { ...homeEntry.preset, isGeneral: true }
    : { id: home, path: home, label: "General", isGeneral: true };

  const scopes: ScopePreset[] = [];
  const presets: ScopePreset[] = [];

  if (homeEntry?.explicitPreset !== false) {
    presets.push(generalPreset);
  }
  scopes.push(generalPreset);

  for (const [canonical, { preset, explicitPreset }] of byPath) {
    if (canonical === home) continue;
    scopes.push(preset);
    if (explicitPreset !== false) presets.push(preset);
  }

  return { home, presets, scopes };
}

export function loadScopesCatalog(): ScopesResponse {
  const agentDir = getAgentDir();
  const filePath = path.join(agentDir, "scopes.json");
  let exists = false;
  let mtimeMs = 0;
  let size = 0;
  try {
    const stat = fs.statSync(filePath);
    if (stat.isFile()) {
      exists = true;
      mtimeMs = stat.mtimeMs;
      size = stat.size;
    }
  } catch {
    // Missing scopes.json is normal; General preset still applies.
  }

  if (cache && cache.filePath === filePath && cache.exists === exists && cache.mtimeMs === mtimeMs && cache.size === size) {
    return cache.catalog;
  }

  let parsed: RawScopesFile | undefined;
  if (exists) {
    try {
      const value: unknown = JSON.parse(fs.readFileSync(filePath, "utf8"));
      if (value && typeof value === "object" && !Array.isArray(value)) {
        parsed = value as RawScopesFile;
      }
    } catch (err) {
      console.warn(`Ignoring malformed ${filePath}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const catalog = buildCatalog(agentDir, parsed);
  cache = { filePath, exists, mtimeMs, size, catalog };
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
    if (!best || scope.path.length > best.path.length) {
      best = scope;
    }
  }
  if (best) {
    return { scopeRoot: best.path, scopeLabel: best.label };
  }

  return {
    scopeRoot: canonicalCwd,
    scopeLabel: path.basename(canonicalCwd) || canonicalCwd,
  };
}
