import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir, parseArgs, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { errMessage, isPathInsideDir, resolveUserPath } from "./lib/utils.ts";

const DEFAULT_MCP_EXPOSURE = "deferred";

interface DirScope {
  root: string;
  skills?: string[];
  agents?: string[];
  mcpFiles?: string[];
  defaultMcpExposure?: string;
}

interface CachedScopes {
  filePath: string;
  mtimeMs: number;
  ctimeMs: number;
  ino: number;
  size: number;
  baseDir: string;
  entries: { scope: DirScope; resolvedRoot: string }[];
  error?: string;
}

function canonicalScopePath(absolutePath: string): string {
  try { return fs.realpathSync(absolutePath); } catch { return absolutePath; }
}

let cachedScopes: CachedScopes | undefined;

export function resetDirScopeCache(): void {
  cachedScopes = undefined;
}

function loadScopes(): CachedScopes {
  const baseDir = getAgentDir();
  const filePath = path.join(baseDir, "scopes.json");
  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch (err) {
    cachedScopes = undefined;
    const error = (err as NodeJS.ErrnoException).code === "ENOENT" ? undefined : `${filePath}: ${errMessage(err)}`;
    return { filePath, mtimeMs: -1, ctimeMs: -1, ino: -1, size: -1, baseDir, entries: [], error };
  }

  if (
    cachedScopes &&
    cachedScopes.filePath === filePath &&
    cachedScopes.mtimeMs === stat.mtimeMs &&
    cachedScopes.ctimeMs === stat.ctimeMs &&
    cachedScopes.ino === stat.ino &&
    cachedScopes.size === stat.size
  ) {
    return cachedScopes;
  }

  const next: CachedScopes = {
    filePath,
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs,
    ino: stat.ino,
    size: stat.size,
    baseDir,
    entries: [],
  };
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as { scopes?: DirScope[] };
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.scopes)) {
      next.error = `${filePath}: expected { "scopes": [...] }`;
    } else {
      for (const scope of parsed.scopes) {
        if (scope && typeof scope.root === "string" && scope.root.trim() !== "") {
          next.entries.push({ scope, resolvedRoot: resolveUserPath(scope.root, baseDir) });
        }
      }
    }
  } catch (err) {
    next.error = `${filePath}: ${errMessage(err)}`;
  }

  cachedScopes = next;
  return next;
}

function matchingScopes(cwd: string): { scopes: DirScope[]; baseDir: string; error?: string } {
  const loaded = loadScopes();
  const resolvedCwd = canonicalScopePath(path.resolve(cwd));
  const scopes = loaded.entries
    .filter((e) => isPathInsideDir(resolvedCwd, canonicalScopePath(e.resolvedRoot), true))
    .map((e) => e.scope);
  return { scopes, baseDir: loaded.baseDir, error: loaded.error };
}

function readMcpServers(filePath: string, baseDir: string): { servers: Record<string, Record<string, unknown>>; error?: string } {
  try {
    const lstat = fs.lstatSync(filePath);
    if (lstat.isSymbolicLink()) {
      const realTarget = fs.realpathSync(filePath);
      const allowed = [canonicalScopePath(path.dirname(filePath)), canonicalScopePath(baseDir)];
      if (!allowed.some((parent) => isPathInsideDir(realTarget, parent, true))) {
        return { servers: {}, error: `${filePath}: refused symlink escaping its configured directory (${realTarget})` };
      }
    } else if (!lstat.isFile()) {
      return { servers: {}, error: `${filePath}: expected a regular file` };
    }
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as { mcpServers?: Record<string, Record<string, unknown>> };
    if (!parsed || typeof parsed !== "object" || !parsed.mcpServers || typeof parsed.mcpServers !== "object" || Array.isArray(parsed.mcpServers)) {
      return { servers: {}, error: `${filePath}: expected { "mcpServers": { ... } }` };
    }
    return { servers: parsed.mcpServers };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { servers: {} };
    const message = err instanceof SyntaxError ? "invalid JSON" : `cannot read MCP file (${code ?? "unknown error"})`;
    return { servers: {}, error: `${filePath}: ${message}` };
  }
}

export default function dirScopeExtension(pi: ExtensionAPI) {
  const { noMcp, noSkills } = parseArgs(process.argv.slice(2));
  const registeredMcp = new Set<string>();

  pi.on("resources_discover", async (event) => {
    if (noSkills) return {};
    const { scopes, baseDir } = matchingScopes(event.cwd);
    const skillPaths: string[] = [];
    for (const scope of scopes) {
      for (const rawPath of Array.isArray(scope.skills) ? scope.skills : []) {
        if (typeof rawPath !== "string" || !rawPath) continue;
        const resolved = resolveUserPath(rawPath, baseDir);
        if (fs.existsSync(resolved)) skillPaths.push(resolved);
      }
    }
    return skillPaths.length > 0 ? { skillPaths } : {};
  });

  pi.on("session_start", async (_event, ctx) => {
    resetDirScopeCache();
    for (const name of registeredMcp) {
      try { pi.unregisterMcpServer(name); } catch { /* ignore if already unregistered */ }
    }
    registeredMcp.clear();
    if (process.env.PI_NO_MCP === "1" || noMcp || process.env.PI_SUBAGENT_MCP_FILES) return;

    const { scopes, baseDir, error } = matchingScopes(ctx.cwd);
    if (error && ctx.hasUI) ctx.ui.notify(`dir-scope: ${error}`, "warning");

    const merged: Record<string, { rawCfg: Record<string, unknown>; defaultExposure: string }> = Object.create(null);
    for (const scope of scopes) {
      const defaultExposure = scope.defaultMcpExposure ?? DEFAULT_MCP_EXPOSURE;
      for (const rawFile of Array.isArray(scope.mcpFiles) ? scope.mcpFiles : []) {
        if (typeof rawFile !== "string" || !rawFile) continue;
        const { servers, error: mcpError } = readMcpServers(resolveUserPath(rawFile, baseDir), baseDir);
        if (mcpError && ctx.hasUI) ctx.ui.notify(`dir-scope: ${mcpError}`, "warning");
        for (const [name, rawCfg] of Object.entries(servers)) merged[name] = { rawCfg, defaultExposure };
      }
    }

    for (const [name, { rawCfg, defaultExposure }] of Object.entries(merged)) {
      if (!rawCfg || typeof rawCfg !== "object" || Array.isArray(rawCfg)) continue;
      const cfg = { ...rawCfg, exposure: rawCfg.exposure ?? defaultExposure };
      try {
        pi.registerMcpServer(name, cfg as Parameters<typeof pi.registerMcpServer>[1]);
        registeredMcp.add(name);
      } catch (err) {
        if (ctx.hasUI) ctx.ui.notify(`dir-scope: failed to register MCP "${name}": ${errMessage(err)}`, "warning");
      }
    }
  });
}
