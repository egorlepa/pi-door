import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getAgentDir, parseArgs, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

const DEFAULT_MCP_EXPOSURE = "deferred";

interface DirScope {
  root: string;
  label?: string;
  preset?: boolean;
  skills?: string[];
  agents?: string[];
  mcpFiles?: string[];
  defaultMcpExposure?: string;
}

interface CachedScopes {
  filePath: string;
  mtimeMs: number;
  size: number;
  baseDir: string;
  entries: { scope: DirScope; realRoot: string }[];
  error?: string;
}

function resolveUserPath(p: string, baseDir: string): string {
  const expanded =
    p === "~"
      ? os.homedir()
      : p.startsWith("~/") || (process.platform === "win32" && p.startsWith("~\\"))
        ? path.join(os.homedir(), p.slice(2))
        : p;
  return path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(baseDir, expanded);
}

function isInsideOrEqual(target: string, root: string): boolean {
  const rel = path.relative(root, target);
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function canonicalScopePath(absolutePath: string): string {
  try { return fs.realpathSync(absolutePath); } catch { return absolutePath; }
}

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

let cachedScopes: CachedScopes | undefined;
let lastMatch: { loaded: CachedScopes; cwd: string; scopes: DirScope[] } | undefined;

function loadScopes(): CachedScopes {
  const baseDir = getAgentDir();
  const filePath = path.join(baseDir, "scopes.json");
  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch (err) {
    cachedScopes = lastMatch = undefined;
    const error = (err as NodeJS.ErrnoException).code === "ENOENT" ? undefined : `${filePath}: ${errText(err)}`;
    return { filePath, mtimeMs: -1, size: -1, baseDir, entries: [], error };
  }

  if (cachedScopes && cachedScopes.filePath === filePath && cachedScopes.mtimeMs === stat.mtimeMs && cachedScopes.size === stat.size) {
    return cachedScopes;
  }

  const next: CachedScopes = { filePath, mtimeMs: stat.mtimeMs, size: stat.size, baseDir, entries: [] };
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as { scopes?: DirScope[] };
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.scopes)) {
      next.error = `${filePath}: expected { "scopes": [...] }`;
    } else {
      for (const scope of parsed.scopes) {
        if (scope && typeof scope.root === "string" && scope.root.trim() !== "") {
          next.entries.push({ scope, realRoot: canonicalScopePath(resolveUserPath(scope.root, baseDir)) });
        }
      }
    }
  } catch (err) {
    next.error = `${filePath}: ${errText(err)}`;
  }

  cachedScopes = next;
  lastMatch = undefined;
  return next;
}

function matchingScopes(cwd: string): { scopes: DirScope[]; baseDir: string; error?: string } {
  const loaded = loadScopes();
  if (!lastMatch || lastMatch.loaded !== loaded || lastMatch.cwd !== cwd) {
    const resolvedCwd = canonicalScopePath(path.resolve(cwd));
    const scopes = loaded.entries.filter((e) => isInsideOrEqual(resolvedCwd, e.realRoot)).map((e) => e.scope);
    lastMatch = { loaded, cwd, scopes };
  }
  return { scopes: lastMatch.scopes, baseDir: loaded.baseDir, error: loaded.error };
}

function readMcpServers(filePath: string, baseDir: string): { servers: Record<string, Record<string, unknown>>; error?: string } {
  try {
    const lstat = fs.lstatSync(filePath);
    if (lstat.isSymbolicLink()) {
      const realTarget = fs.realpathSync(filePath);
      const allowed = [canonicalScopePath(path.dirname(filePath)), canonicalScopePath(baseDir)];
      if (!allowed.some((parent) => isInsideOrEqual(realTarget, parent))) {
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
        if (ctx.hasUI) ctx.ui.notify(`dir-scope: failed to register MCP "${name}": ${errText(err)}`, "warning");
      }
    }
  });
}
