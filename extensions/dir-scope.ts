import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getAgentDir, parseArgs, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

const DEFAULT_MCP_EXPOSURE = "deferred";

interface DirScope {
  /** Directory prefix where this user-owned scope applies (root and all descendants). */
  root: string;
  /** Optional human-readable label for UI badges and scope presets. */
  label?: string;
  /** Optional flag to include or hide this scope from quick-create presets in web UI. */
  preset?: boolean;
  /** User-owned skill directories to attach when cwd is inside root. */
  skills?: string[];
  /** User-owned subagent template directories to attach when cwd is inside root. */
  agents?: string[];
  /** User-owned MCP config files (mcpServers format) to attach when cwd is inside root. */
  mcpFiles?: string[];
  /** Optional default exposure override for MCP servers loaded by this scope. */
  defaultMcpExposure?: string;
}

interface ScopesFileShape {
  scopes?: DirScope[];
}

interface McpFileShape {
  mcpServers?: Record<string, Record<string, unknown>>;
}

function expandHome(p: string): string {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/") || (process.platform === "win32" && p.startsWith("~\\"))) {
    return path.join(os.homedir(), p.slice(2));
  }
  return p;
}

function resolveUserPath(p: string, baseDir: string): string {
  const expanded = expandHome(p);
  return path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(baseDir, expanded);
}

function isInsideOrEqual(target: string, root: string): boolean {
  const rel = path.relative(root, target);
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function loadScopes(): { scopes: DirScope[]; baseDir: string; error?: string } {
  const agentDir = getAgentDir();
  const filePath = path.join(agentDir, "scopes.json");
  if (!fs.existsSync(filePath)) {
    return { scopes: [], baseDir: agentDir };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as ScopesFileShape;
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.scopes)) {
      return { scopes: [], baseDir: agentDir, error: `${filePath}: expected { "scopes": [...] }` };
    }
    return { scopes: parsed.scopes, baseDir: agentDir };
  } catch (err) {
    return {
      scopes: [],
      baseDir: agentDir,
      error: `${filePath}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

function canonicalScopePath(absolutePath: string): string {
  try {
    return fs.realpathSync(absolutePath);
  } catch {
    return absolutePath;
  }
}

function matchingScopes(cwd: string): { scopes: DirScope[]; baseDir: string; error?: string } {
  const loaded = loadScopes();
  const resolvedCwd = canonicalScopePath(path.resolve(cwd));
  const matched = loaded.scopes.filter((scope) => {
    if (!scope || typeof scope.root !== "string" || scope.root.trim() === "") return false;
    return isInsideOrEqual(resolvedCwd, canonicalScopePath(resolveUserPath(scope.root, loaded.baseDir)));
  });
  return { scopes: matched, baseDir: loaded.baseDir, error: loaded.error };
}

function readMcpServers(filePath: string, baseDir: string): {
  servers: Record<string, Record<string, unknown>>;
  error?: string;
} {
  try {
    const lstat = fs.lstatSync(filePath);
    if (lstat.isSymbolicLink()) {
      const realTarget = fs.realpathSync(filePath);
      const allowedParents = [canonicalScopePath(path.dirname(filePath)), canonicalScopePath(baseDir)];
      if (!allowedParents.some((parent) => isInsideOrEqual(realTarget, parent))) {
        return {
          servers: {},
          error: `${filePath}: refused symlink escaping its configured directory (${realTarget})`,
        };
      }
    } else if (!lstat.isFile()) {
      return { servers: {}, error: `${filePath}: expected a regular file` };
    }
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as McpFileShape;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      !parsed.mcpServers ||
      typeof parsed.mcpServers !== "object" ||
      Array.isArray(parsed.mcpServers)
    ) {
      return { servers: {}, error: `${filePath}: expected { "mcpServers": { ... } }` };
    }
    return { servers: parsed.mcpServers };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { servers: {} };
    const message = err instanceof SyntaxError
      ? "invalid JSON"
      : `cannot read MCP file (${code ?? "unknown error"})`;
    return { servers: {}, error: `${filePath}: ${message}` };
  }
}

export default function dirScopeExtension(pi: ExtensionAPI) {
  const { noMcp, noSkills } = parseArgs(process.argv.slice(2));
  const registeredMcp = new Set<string>();

  const clearRegisteredMcp = () => {
    for (const name of registeredMcp) {
      try {
        pi.unregisterMcpServer(name);
      } catch {
        // ignore if already unregistered
      }
    }
    registeredMcp.clear();
  };

  pi.on("resources_discover", async (event) => {
    if (noSkills) return {};
    const { scopes, baseDir } = matchingScopes(event.cwd);
    const skillPaths: string[] = [];
    for (const scope of scopes) {
      for (const rawPath of Array.isArray(scope.skills) ? scope.skills : []) {
        if (typeof rawPath !== "string" || rawPath.length === 0) continue;
        const resolved = resolveUserPath(rawPath, baseDir);
        if (fs.existsSync(resolved)) skillPaths.push(resolved);
      }
    }
    return skillPaths.length > 0 ? { skillPaths } : {};
  });

  pi.on("session_start", async (_event, ctx) => {
    clearRegisteredMcp();

    if (process.env.PI_NO_MCP === "1" || noMcp || process.env.PI_SUBAGENT_MCP_FILES) {
      return;
    }

    const { scopes, baseDir, error } = matchingScopes(ctx.cwd);
    if (error && ctx.hasUI) {
      ctx.ui.notify(`dir-scope: ${error}`, "warning");
    }

    const merged: Record<string, { rawCfg: Record<string, unknown>; defaultExposure: string }> = Object.create(null);
    for (const scope of scopes) {
      const defaultExposure = scope.defaultMcpExposure ?? DEFAULT_MCP_EXPOSURE;
      for (const rawFile of Array.isArray(scope.mcpFiles) ? scope.mcpFiles : []) {
        if (typeof rawFile !== "string" || rawFile.length === 0) continue;
        const filePath = resolveUserPath(rawFile, baseDir);
        const { servers, error: mcpError } = readMcpServers(filePath, baseDir);
        if (mcpError && ctx.hasUI) {
          ctx.ui.notify(`dir-scope: ${mcpError}`, "warning");
        }
        for (const [name, rawCfg] of Object.entries(servers)) {
          merged[name] = { rawCfg, defaultExposure };
        }
      }
    }

    for (const [name, { rawCfg, defaultExposure }] of Object.entries(merged)) {
      if (!rawCfg || typeof rawCfg !== "object") continue;
      const cfg: Record<string, unknown> = {
        ...rawCfg,
        exposure: rawCfg.exposure ?? defaultExposure,
      };
      try {
        pi.registerMcpServer(name, cfg as Parameters<typeof pi.registerMcpServer>[1]);
        registeredMcp.add(name);
      } catch (err) {
        if (ctx.hasUI) {
          ctx.ui.notify(
            `dir-scope: failed to register MCP "${name}": ${err instanceof Error ? err.message : String(err)}`,
            "warning",
          );
        }
      }
    }
  });
}
