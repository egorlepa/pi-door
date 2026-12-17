import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { StringEnum } from "@earendil-works/pi-ai";
import {
  type ExtensionAPI,
  type ExtensionContext,
  SessionManager,
  getAgentDir,
  getMarkdownTheme,
  parseFrontmatter,
  parseSessionEntries,
} from "@earendil-works/pi-coding-agent";
import { Box, Container, Markdown, stripTerminalSequences, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";

const CONFIG_FILENAME = "subagent.json";
const SUBAGENT_RESULT_TYPE = "subagent-result";
const REGISTRY_ENTRY_TYPE = "subagent-registry";
const WIDGET_KEY = "subagents";
const DATA_STATUS_KEY = "subagents_data";

const DEFAULT_MAX_SUBAGENTS = 6;
const MAX_DORMANT_STATUS = 20;
const DEFAULT_MAX_DEPTH = 1;
const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_STARTUP_TIMEOUT_MS = 20_000;
const EXIT_STDIO_GRACE_MS = 100;
const SHUTDOWN_SIGTERM_DELAY_MS = 2000;
const SHUTDOWN_SIGKILL_DELAY_MS = 3000;
const MAX_STDERR_BYTES = 16 * 1024;
const COLLAPSED_RESULT_LINES = 10;
const MAX_RPC_LINE_BYTES = 32 * 1024 * 1024;
const RPC_LINE_TOO_LARGE = "Subagent RPC output exceeded the 32 MiB line limit.";

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
const VALID_THINKING_SET = new Set<string>(THINKING_LEVELS);
const BLOCKING_UI_METHODS = new Set(["confirm", "select", "input", "editor"]);

interface SubagentConfig {
  maxSubagents: number;
  maxDepth: number;
  idleTimeoutMs: number;
  startupTimeoutMs: number;
  maxResultBytes: number;
  modelAliases: Record<string, string>;
  mcp: boolean;
  skills: boolean;
}

interface RawSubagentConfig {
  maxSubagents?: unknown;
  maxDepth?: unknown;
  idleTimeoutMs?: unknown;
  startupTimeoutMs?: unknown;
  maxResultBytes?: unknown;
  modelAliases?: unknown;
  mcp?: unknown;
  skills?: unknown;
}

interface ScopeEntry {
  root?: unknown;
  agents?: unknown;
}

interface ScopesFileShape {
  scopes?: ScopeEntry[];
}

interface TemplateFrontmatter {
  name?: unknown;
  description?: unknown;
  tools?: unknown;
  model?: unknown;
  thinking?: unknown;
  mcp?: unknown;
  mcpFiles?: unknown;
  skills?: unknown;
  projectContext?: unknown;
}

interface AgentTemplate {
  name: string;
  description: string;
  tools?: string[];
  model?: string;
  thinking?: ThinkingLevel;
  mcp?: boolean;
  mcpFiles?: string[];
  skills?: boolean;
  projectContext?: boolean;
  systemPrompt: string;
  filePath: string;
}

interface SubagentUsage {
  turns: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  contextTokens: number;
}

interface PendingRpcRequest {
  resolve: (data: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface SubagentSession {
  id: string;
  ref: string;
  name: string;
  type?: string;
  cwd: string;
  model?: string;
  thinking?: string;
  mcp?: boolean;
  skills?: boolean;
  sessionFile?: string;
  startedAt: number;
  activeMs: number;
}

interface RegistryEntry extends SubagentSession {
  sessionFile: string;
  turns: number;
  tokens: number;
}

type DormantSubagent = RegistryEntry & { status: "stopped" };

interface LiveSubagent extends SubagentSession {
  proc: ChildProcess;
  status: "starting" | "running" | "idle";
  runStartedAt?: number;
  runStartedPerf?: number;
  currentTool?: string;
  usage: SubagentUsage;
  turnLastText: string;
  turnStopReason?: string;
  turnError?: string;
  turnRunStarted: boolean;
  stderr: string;
  stopping: boolean;
  stopReason?: string;
  stopPromise?: Promise<void>;
  idleTimer?: ReturnType<typeof setTimeout>;
  tmpPromptPath?: string;
  tmpPromptDir?: string;
  pendingRequests: Map<string, PendingRpcRequest>;
  nextReqId: number;
  closeWaiters: Array<() => void>;
  closed: boolean;
}

interface SubagentResultDetails {
  ref: string;
  name: string;
  type?: string;
  status: "idle" | "error";
  turns: number;
  tokens: number;
  model?: string;
  text: string;
  fullOutputPath?: string;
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

function safeRealpath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function safeSegment(value: string, fallback: string): string {
  const cleaned = value.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return cleaned.length > 0 ? cleaned : fallback;
}

function sanitizeLabel(value: string): string {
  return stripTerminalSequences(value).replace(/[\r\n\t\x00-\x1f\x7f-\x9f]+/g, " ").trim();
}

function shortRef(sessionId: string): string {
  const alnum = sessionId.replace(/[^a-zA-Z0-9]/g, "");
  if (alnum.length >= 6) return alnum.slice(-6).toLowerCase();
  return safeSegment(sessionId, "000000").slice(-6).toLowerCase();
}

function getSubagentsDir(parentFile: string): string {
  return path.resolve(path.dirname(parentFile), `${path.basename(parentFile, ".jsonl")}.subagents`);
}

function hasSessionFile(sessionFile: string): boolean {
  try {
    return fs.lstatSync(sessionFile).isFile();
  } catch {
    return false;
  }
}

function resolveWorkingDirectory(cwd: string): string | undefined {
  try {
    const resolved = fs.realpathSync(cwd);
    return fs.statSync(resolved).isDirectory() ? resolved : undefined;
  } catch {
    return undefined;
  }
}

function validateRevivalSession(session: RegistryEntry, cwd: string): string {
  const fail = (reason: string) => new Error(`Cannot revive subagent ${session.ref}: ${reason}`);
  if (!hasSessionFile(session.sessionFile)) throw fail("session file is missing or is not a regular file.");

  let entries: ReturnType<typeof parseSessionEntries>;
  try {
    entries = parseSessionEntries(fs.readFileSync(session.sessionFile, "utf8"));
  } catch {
    throw fail("session file could not be read.");
  }

  const header = entries[0];
  if (!header) throw fail("session file is empty or invalid.");
  // Pi prefers the saved cwd over the process cwd for --session.
  if (header.type !== "session" || header.id !== session.id ||
      typeof header.cwd !== "string" || !path.isAbsolute(header.cwd) ||
      resolveWorkingDirectory(header.cwd) !== cwd) {
    throw fail("session header does not match the recorded id or working directory.");
  }
  if (session.turns > 0 && !entries.some((entry) =>
    (entry.type === "message" && entry.message?.role && entry.message.role !== "system") ||
    entry.type === "custom_message" || entry.type === "compaction" || entry.type === "branch_summary"
  )) {
    throw fail("session file has no conversation entries despite recorded turns.");
  }
  return header.cwd;
}

function readRegistryEntry(data: unknown, sessionDir: string): RegistryEntry | undefined {
  if (!data || typeof data !== "object") return undefined;
  const entry = data as Partial<RegistryEntry>;
  if (
    typeof entry.id !== "string" || !/^[a-zA-Z0-9-]+$/.test(entry.id) ||
    typeof entry.ref !== "string" || typeof entry.name !== "string" ||
    typeof entry.cwd !== "string" || !path.isAbsolute(entry.cwd) ||
    typeof entry.startedAt !== "number" || typeof entry.activeMs !== "number" ||
    typeof entry.turns !== "number" || typeof entry.tokens !== "number" ||
    (entry.type !== undefined && typeof entry.type !== "string") ||
    (entry.model !== undefined && typeof entry.model !== "string") ||
    (entry.thinking !== undefined && typeof entry.thinking !== "string") ||
    (entry.mcp !== undefined && typeof entry.mcp !== "boolean") ||
    (entry.skills !== undefined && typeof entry.skills !== "boolean") ||
    entry.sessionFile !== path.join(sessionDir, `${entry.id}.jsonl`)
  ) return undefined;
  return entry as RegistryEntry;
}

function beginRun(child: LiveSubagent): void {
  if (child.runStartedPerf !== undefined) return;
  child.runStartedAt = Date.now();
  child.runStartedPerf = performance.now();
}

function finishRun(child: LiveSubagent): void {
  if (child.runStartedPerf === undefined) return;
  child.activeMs += performance.now() - child.runStartedPerf;
  child.runStartedAt = undefined;
  child.runStartedPerf = undefined;
}

function escapeAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function formatTokens(count: number): string {
  if (count < 1000) return String(count);
  if (count < 10_000) return `${(count / 1000).toFixed(1)}k`;
  if (count < 1_000_000) return `${Math.round(count / 1000)}k`;
  return `${(count / 1_000_000).toFixed(1)}M`;
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

function sliceUtf8Start(buf: Buffer, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (buf.length <= maxBytes) return buf.toString("utf8");
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString("utf8");
}

function loadConfig(): SubagentConfig {
  const defaults: SubagentConfig = {
    maxSubagents: DEFAULT_MAX_SUBAGENTS,
    maxDepth: DEFAULT_MAX_DEPTH,
    idleTimeoutMs: DEFAULT_IDLE_TIMEOUT_MS,
    startupTimeoutMs: DEFAULT_STARTUP_TIMEOUT_MS,
    // Intentional: subagent final reports and inter-agent messages must reach the
    // parent verbatim (output-guard limits apply only to raw tool_result outputs).
    // Only cap when explicitly configured via maxResultBytes in subagent.json.
    maxResultBytes: 0,
    modelAliases: {},
    mcp: true,
    skills: true,
  };

  const configPath = path.join(getAgentDir(), CONFIG_FILENAME);
  if (!fs.existsSync(configPath)) return defaults;

  try {
    const raw = JSON.parse(fs.readFileSync(configPath, "utf8")) as RawSubagentConfig;
    if (!raw || typeof raw !== "object") return defaults;

    const aliases: Record<string, string> = {};
    if (raw.modelAliases && typeof raw.modelAliases === "object" && !Array.isArray(raw.modelAliases)) {
      for (const [k, v] of Object.entries(raw.modelAliases as Record<string, unknown>)) {
        const key = k.trim();
        if (key && typeof v === "string" && v.trim()) {
          aliases[key] = v.trim();
        }
      }
    }

    return {
      maxSubagents:
        typeof raw.maxSubagents === "number" && raw.maxSubagents >= 1
          ? Math.trunc(raw.maxSubagents)
          : defaults.maxSubagents,
      maxDepth:
        typeof raw.maxDepth === "number" && raw.maxDepth >= 0
          ? Math.trunc(raw.maxDepth)
          : defaults.maxDepth,
      idleTimeoutMs:
        typeof raw.idleTimeoutMs === "number" && raw.idleTimeoutMs >= 0
          ? Math.trunc(raw.idleTimeoutMs)
          : defaults.idleTimeoutMs,
      startupTimeoutMs:
        typeof raw.startupTimeoutMs === "number" && raw.startupTimeoutMs >= 1000
          ? Math.trunc(raw.startupTimeoutMs)
          : defaults.startupTimeoutMs,
      maxResultBytes:
        typeof raw.maxResultBytes === "number" && raw.maxResultBytes >= 0
          ? Math.trunc(raw.maxResultBytes)
          : defaults.maxResultBytes,
      modelAliases: aliases,
      mcp: typeof raw.mcp === "boolean" ? raw.mcp : defaults.mcp,
      skills: typeof raw.skills === "boolean" ? raw.skills : defaults.skills,
    };
  } catch {
    return defaults;
  }
}

function parseToolList(value: unknown): string[] | undefined {
  const raw = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
  const tools = raw
    .filter((t): t is string => typeof t === "string")
    .map((t) => t.trim())
    .filter(Boolean);
  return tools.length > 0 ? tools : undefined;
}

function parseThinking(value: unknown): ThinkingLevel | undefined {
  if (typeof value === "string" && VALID_THINKING_SET.has(value.trim())) {
    return value.trim() as ThinkingLevel;
  }
  return undefined;
}

function loadTemplatesFromDir(dir: string): AgentTemplate[] {
  if (!fs.existsSync(dir)) return [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }

  const result: AgentTemplate[] = [];
  for (const entry of entries) {
    if (!entry.name.endsWith(".md")) continue;
    if (!entry.isFile() && !entry.isSymbolicLink()) continue;

    const filePath = path.join(dir, entry.name);
    let content: string;
    try {
      content = fs.readFileSync(filePath, "utf8");
    } catch {
      continue;
    }

    const { frontmatter, body } = parseFrontmatter<TemplateFrontmatter>(content);
    if (typeof frontmatter.name !== "string" || typeof frontmatter.description !== "string") {
      continue;
    }

    const name = frontmatter.name.trim();
    const description = frontmatter.description.replace(/\s+/g, " ").trim();
    if (!name || !description) continue;

    result.push({
      name,
      description,
      tools: parseToolList(frontmatter.tools),
      model: typeof frontmatter.model === "string" && frontmatter.model.trim() ? frontmatter.model.trim() : undefined,
      thinking: parseThinking(frontmatter.thinking),
      mcp: typeof frontmatter.mcp === "boolean" ? frontmatter.mcp : undefined,
      mcpFiles: parseToolList(frontmatter.mcpFiles),
      skills: typeof frontmatter.skills === "boolean" ? frontmatter.skills : undefined,
      projectContext: typeof frontmatter.projectContext === "boolean" ? frontmatter.projectContext : undefined,
      systemPrompt: body.trim(),
      filePath,
    });
  }

  return result;
}

function getScopeAgentDirs(cwd: string): string[] {
  const agentDir = getAgentDir();
  const scopesPath = path.join(agentDir, "scopes.json");
  if (!fs.existsSync(scopesPath)) return [];

  try {
    const parsed = JSON.parse(fs.readFileSync(scopesPath, "utf8")) as ScopesFileShape;
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.scopes)) return [];

    const resolvedCwd = safeRealpath(path.resolve(cwd));
    const dirs: string[] = [];
    for (const scope of parsed.scopes) {
      if (!scope || typeof scope.root !== "string" || !scope.root.trim()) continue;
      if (!Array.isArray(scope.agents)) continue;
      const scopeRoot = safeRealpath(resolveUserPath(scope.root, agentDir));
      if (!isInsideOrEqual(resolvedCwd, scopeRoot)) continue;

      for (const rawDir of scope.agents) {
        if (typeof rawDir !== "string" || !rawDir.trim()) continue;
        const resolved = resolveUserPath(rawDir, agentDir);
        if (fs.existsSync(resolved)) dirs.push(resolved);
      }
    }
    return dirs;
  } catch {
    return [];
  }
}

function readTemplateMcpServers(filePath: string, baseDir: string): {
  servers: Record<string, Record<string, unknown>>;
  error?: string;
} {
  try {
    const lstat = fs.lstatSync(filePath);
    if (lstat.isSymbolicLink()) {
      const realTarget = safeRealpath(filePath);
      const allowedParents = [safeRealpath(path.dirname(filePath)), safeRealpath(baseDir)];
      if (!allowedParents.some((parent) => isInsideOrEqual(realTarget, parent))) {
        return {
          servers: {},
          error: `${filePath}: refused symlink escaping its configured directory (${realTarget})`,
        };
      }
    } else if (!lstat.isFile()) {
      return { servers: {}, error: `${filePath}: expected a regular file` };
    }
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as {
      mcpServers?: Record<string, Record<string, unknown>>;
    };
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

function discoverTemplates(cwd: string): AgentTemplate[] {
  const byName = new Map<string, AgentTemplate>();
  const dirs = [path.join(getAgentDir(), "agents"), ...getScopeAgentDirs(cwd)];
  for (const dir of dirs) {
    for (const tpl of loadTemplatesFromDir(dir)) {
      byName.set(tpl.name, tpl);
    }
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function hasModelThinkingSuffix(modelSpec: string): boolean {
  const lastColon = modelSpec.lastIndexOf(":");
  if (lastColon === -1) return false;
  return VALID_THINKING_SET.has(modelSpec.slice(lastColon + 1).trim());
}

function getChildTrustFlag(
  ctx: ExtensionContext,
  effectiveCwd: string,
): "--approve" | "--no-approve" | undefined {
  if (!ctx.isProjectTrusted()) return "--no-approve";
  try {
    return path.relative(fs.realpathSync(ctx.cwd), fs.realpathSync(effectiveCwd)) === ""
      ? "--approve"
      : undefined;
  } catch {
    return "--no-approve";
  }
}

function isPiCliScript(scriptPath: string): boolean {
  const candidates = [scriptPath, safeRealpath(scriptPath)];
  return candidates.some((p) => {
    const normalized = p.replace(/\\/g, "/").toLowerCase();
    const base = path.posix.basename(normalized);
    if (base === "pi" || base === "pi.js" || base === "pi.mjs" || base === "pi.cjs") {
      return true;
    }
    return normalized.includes("/pi-coding-agent/") && /\/(?:cli|rpc-entry)\.(?:[cm]?js|ts)$/.test(normalized);
  });
}

function getPiInvocation(args: string[]): { command: string; args: string[] } {
  const execName = path.basename(process.execPath).toLowerCase();
  const isGenericRuntime = /^(node|bun)(\.exe)?$/.test(execName) || process.env.ELECTRON_RUN_AS_NODE === "1";

  const currentScript = process.argv[1];
  const isBunVirtualScript = Boolean(currentScript?.startsWith("/$bunfs/"));
  if (
    isGenericRuntime &&
    currentScript &&
    !isBunVirtualScript &&
    fs.existsSync(currentScript) &&
    isPiCliScript(currentScript)
  ) {
    return { command: process.execPath, args: [currentScript, ...args] };
  }

  if (/^pi(\.exe)?$/.test(execName)) {
    return { command: process.execPath, args };
  }

  return { command: "pi", args };
}

function writeTempPrompt(name: string, content: string): { dir: string; filePath: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagent-"));
  if (process.platform !== "win32") {
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // Best-effort
    }
  }
  const filePath = path.join(dir, `${safeSegment(name, "agent")}.md`);
  fs.writeFileSync(filePath, content, { encoding: "utf8", mode: 0o600 });
  return { dir, filePath };
}

function cleanupTempPrompt(filePath?: string, dir?: string): void {
  if (filePath) {
    try {
      fs.unlinkSync(filePath);
    } catch {
      // Ignore
    }
  }
  if (dir) {
    try {
      fs.rmdirSync(dir);
    } catch {
      // Ignore
    }
  }
}

function writeOversizedResult(ref: string, text: string): string {
  const suffix = randomBytes(8).toString("hex");
  const filePath = path.join(os.tmpdir(), `pi-subagent-${safeSegment(ref, "agent")}-${suffix}.txt`);
  const fd = fs.openSync(filePath, "wx", 0o600);
  let written = false;
  try {
    fs.writeFileSync(fd, text, "utf8");
    written = true;
    return filePath;
  } finally {
    fs.closeSync(fd);
    if (!written) cleanupTempPrompt(filePath);
  }
}

function formatToolBrief(toolName: string, args: unknown): string {
  const a = args && typeof args === "object" ? (args as Record<string, unknown>) : {};
  if (toolName === "bash" && typeof a.command === "string") {
    const cmd = sanitizeLabel(a.command);
    return `$ ${cmd.length > 40 ? `${cmd.slice(0, 37)}...` : cmd}`;
  }
  if ((toolName === "read" || toolName === "edit" || toolName === "write") && typeof a.path === "string") {
    const p = sanitizeLabel(a.path).replace(os.homedir(), "~");
    return `${toolName} ${p.length > 36 ? `...${p.slice(-33)}` : p}`;
  }
  return sanitizeLabel(toolName);
}

function extractAssistantText(message: Record<string, unknown>): string {
  const content = message.content;
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (block && typeof block === "object" && (block as { type?: unknown }).type === "text") {
      const text = (block as { text?: unknown }).text;
      if (typeof text === "string" && text.length > 0) parts.push(text);
    }
  }
  return parts.join("\n").trim();
}

function stripThinkingSuffix(pattern: string): string {
  const lastColon = pattern.lastIndexOf(":");
  if (lastColon === -1) return pattern;
  return VALID_THINKING_SET.has(pattern.slice(lastColon + 1).trim())
    ? pattern.slice(0, lastColon)
    : pattern;
}

function globToRegExp(pattern: string): RegExp {
  let re = "^";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        re += ".*";
        i += 1;
      } else {
        re += "[^/]*";
      }
    } else if (ch === "?") {
      re += "[^/]";
    } else {
      re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  re += "$";
  return new RegExp(re, "i");
}

function resolveDisplayModels(ctx: ExtensionContext, pi: ExtensionAPI): string[] {
  const scoped = ctx.scopedModels ?? [];
  if (scoped.length > 0) {
    return scoped.map((entry) => `${entry.model.provider}/${entry.model.id}`);
  }

  const patterns = pi.getSettings().enabledModels;
  if (!Array.isArray(patterns) || patterns.length === 0) return [];

  const available = ctx.modelRegistry.getAvailable();
  const catalog =
    available.length > 0
      ? available
      : ctx.modelRegistry.getAll().filter((m) => ctx.modelRegistry.hasConfiguredAuth(m));
  if (catalog.length === 0) return [];

  const matched = new Set<string>();
  for (const raw of patterns) {
    if (typeof raw !== "string") continue;
    const base = stripThinkingSuffix(raw.trim());
    if (!base) continue;

    if (base.includes("*") || base.includes("?")) {
      const re = globToRegExp(base);
      for (const m of catalog) {
        const fullId = `${m.provider}/${m.id}`;
        if (re.test(fullId) || re.test(m.id)) {
          matched.add(fullId);
        }
      }
      continue;
    }

    const lowered = base.toLowerCase();
    const exact = catalog.filter(
      (m) => `${m.provider}/${m.id}`.toLowerCase() === lowered || m.id.toLowerCase() === lowered,
    );
    const hits =
      exact.length > 0
        ? exact
        : catalog.filter(
            (m) =>
              `${m.provider}/${m.id}`.toLowerCase().includes(lowered) ||
              m.id.toLowerCase().includes(lowered),
          );
    for (const m of hits) {
      matched.add(`${m.provider}/${m.id}`);
    }
  }

  return [...matched];
}

function buildAgentsSection(
  ctx: ExtensionContext,
  pi: ExtensionAPI,
  config: SubagentConfig,
  templates: AgentTemplate[],
): string {
  const lines: string[] = [
    "For parallel independent work, broad noisy exploration, or an unanchored review, use `agent_spawn`.",
  ];

  const modelIds = resolveDisplayModels(ctx, pi);
  if (modelIds.length > 0) {
    lines.push(`Models: ${modelIds.join(", ")}`);
  }

  const aliasEntries = Object.entries(config.modelAliases);
  if (aliasEntries.length > 0) {
    lines.push(`Aliases: ${aliasEntries.map(([k, v]) => `${k}=${v}`).join(", ")}`);
  }

  if (templates.length > 0) {
    lines.push("Templates for `type`:");
    for (const tpl of templates) {
      lines.push(`- ${tpl.name}: ${tpl.description}`);
    }
  }

  return lines.join("\n");
}

function buildSubagentIdentitySection(selfRef: string): string {
  return [
    `You are a background subagent (ref: ${selfRef}).`,
    "Your final response is delivered to your parent automatically when your turn ends.",
  ].join("\n");
}

function formatSubagentResultXml(details: SubagentResultDetails, bodyText: string): string {
  const attrs = [
    `ref="${escapeAttr(details.ref)}"`,
    `name="${escapeAttr(details.name)}"`,
    `status="${details.status}"`,
    `turns="${details.turns}"`,
    `tokens="${formatTokens(details.tokens)}"`,
  ];
  if (details.type) attrs.push(`type="${escapeAttr(details.type)}"`);
  return `<subagent_result ${attrs.join(" ")}>\n${bodyText}\n</subagent_result>`;
}

export default function subagentExtension(pi: ExtensionAPI) {
  const currentDepth = Math.max(0, Number.parseInt(process.env.PI_SUBAGENT_DEPTH ?? "0", 10) || 0);
  const parentSessionIdEnv = process.env.PI_AGENT_BUS_PARENT?.trim() || undefined;

  let config = loadConfig();
  const canSpawn = currentDepth < config.maxDepth;

  const children = new Map<string, LiveSubagent>();
  const startingChildren = new Set<LiveSubagent>();
  const dormant = new Map<string, DormantSubagent>();
  const reviving = new Map<string, Promise<LiveSubagent>>();
  let disposed = false;
  let currentCtx: ExtensionContext | null = null;
  let canonicalSessionCwd: string | undefined;
  let widgetVisible = false;
  let exitHook: (() => void) | null = null;

  let cachedAgentsSectionKey: string | null = null;
  let cachedAgentsSection: string | null = null;
  let cachedSubagentIdentityKey: string | null = null;
  let cachedSubagentIdentity: string | null = null;

  const listDormant = (limit = Infinity): DormantSubagent[] => {
    const records = [...dormant.values()].sort((a, b) => b.startedAt - a.startedAt);
    const available: DormantSubagent[] = [];
    for (const child of records) {
      if (available.length >= limit) break;
      if (hasSessionFile(child.sessionFile) && resolveWorkingDirectory(child.cwd)) available.push(child);
    }
    return available;
  };

  const allSubagents = (dormantEntries: DormantSubagent[]) =>
    [...children.values(), ...dormantEntries].sort((a, b) => a.startedAt - b.startedAt);

  const persistRegistry = (child: LiveSubagent): RegistryEntry | undefined => {
    if (!child.sessionFile) return undefined;
    const entry: RegistryEntry = {
      id: child.id,
      ref: child.ref,
      name: child.name,
      type: child.type,
      cwd: child.cwd,
      model: child.model,
      thinking: child.thinking,
      mcp: child.mcp,
      skills: child.skills,
      sessionFile: child.sessionFile,
      turns: child.usage.turns,
      tokens: child.usage.contextTokens,
      startedAt: child.startedAt,
      activeMs: child.activeMs,
    };
    try {
      pi.appendEntry(REGISTRY_ENTRY_TYPE, entry);
    } catch (err) {
      try {
        currentCtx?.ui.notify(`Could not save subagent ${child.ref}: ${String(err)}`, "warning");
      } catch {
        // The parent UI may already be closed.
      }
    }
    return entry;
  };

  const refreshWidget = () => {
    const ctx = currentCtx;
    if (!ctx) return;
    if (ctx.mode === "rpc") {
      const payload = allSubagents(listDormant(MAX_DORMANT_STATUS)).map((c) => ({
        ref: c.ref,
        name: c.name,
        type: c.type,
        model: c.model,
        thinking: c.thinking,
        status: c.status,
        currentTool: c.status === "stopped" ? undefined : c.currentTool,
        turns: c.status === "stopped" ? c.turns : c.usage.turns,
        tokens: c.status === "stopped" ? c.tokens : c.usage.contextTokens,
        startedAt: c.startedAt,
        activeMs: c.activeMs,
        runStartedAt: c.status === "stopped" ? undefined : c.runStartedAt,
      }));
      ctx.ui.setStatus(DATA_STATUS_KEY, payload.length === 0 ? undefined : JSON.stringify(payload));
    }
    if (!ctx.hasUI || ctx.mode !== "tui") return;
    if (children.size === 0) {
      if (widgetVisible) {
        widgetVisible = false;
        ctx.ui.setWidget(WIDGET_KEY, undefined);
      }
      return;
    }

    const list = [...children.values()].sort((a, b) => a.startedAt - b.startedAt);
    const runningCount = list.filter((c) => c.status !== "idle").length;
    const idleCount = list.length - runningCount;
    const lines = [`[subagents] ${list.length} live (${runningCount} running, ${idleCount} idle)`];

    for (const c of list) {
      const icon = c.status === "idle" ? "o" : "*";
      const meta: string[] = [c.status];
      if (c.currentTool) meta.push(c.currentTool);
      if (c.usage.turns > 0) meta.push(`${c.usage.turns}t`);
      if (c.usage.contextTokens > 0) meta.push(formatTokens(c.usage.contextTokens));
      lines.push(`  ${icon} ${c.ref} ${c.name} (${meta.join(" | ")})`);
    }

    widgetVisible = true;
    ctx.ui.setWidget(WIDGET_KEY, lines);
  };

  const clearIdleTimer = (child: LiveSubagent) => {
    if (child.idleTimer) {
      clearTimeout(child.idleTimer);
      child.idleTimer = undefined;
    }
  };

  const armIdleTimer = (child: LiveSubagent) => {
    clearIdleTimer(child);
    if (config.idleTimeoutMs <= 0 || child.stopping || child.closed) return;
    child.idleTimer = setTimeout(() => {
      if (!child.stopping && !child.closed && child.status === "idle") {
        void stopChild(child, "idle_timeout");
      }
    }, config.idleTimeoutMs);
    child.idleTimer.unref?.();
  };

  const sendRpc = (child: LiveSubagent, command: Record<string, unknown>, timeoutMs: number): Promise<unknown> => {
    if (child.closed || child.stopping || !child.proc.stdin || child.proc.stdin.destroyed) {
      return Promise.reject(new Error(`Subagent ${child.ref} process is not writable.`));
    }

    const id = `req-${++child.nextReqId}`;
    const payload = `${JSON.stringify({ id, ...command })}\n`;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        child.pendingRequests.delete(id);
        reject(new Error(`Timed out waiting for RPC response to ${String(command.type)}.`));
      }, timeoutMs);

      child.pendingRequests.set(id, { resolve, reject, timer });
      try {
        child.proc.stdin!.write(payload, "utf8");
      } catch (err) {
        clearTimeout(timer);
        child.pendingRequests.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  };

  const stopChild = (child: LiveSubagent, reason: string): Promise<void> => {
    if (child.closed) return Promise.resolve();
    if (child.stopPromise) return child.stopPromise;

    child.stopping = true;
    child.stopReason = reason;
    clearIdleTimer(child);

    child.stopPromise = new Promise<void>((resolve) => {
      let sigtermTimer: ReturnType<typeof setTimeout> | undefined;
      let sigkillTimer: ReturnType<typeof setTimeout> | undefined;

      const onClosed = () => {
        if (sigtermTimer) clearTimeout(sigtermTimer);
        if (sigkillTimer) clearTimeout(sigkillTimer);
        resolve();
      };
      child.closeWaiters.push(onClosed);

      try {
        child.proc.stdin?.end();
      } catch {
        // Ignore
      }

      sigtermTimer = setTimeout(() => {
        if (!child.closed) {
          try {
            child.proc.kill("SIGTERM");
          } catch {
            // Ignore
          }
        }
      }, SHUTDOWN_SIGTERM_DELAY_MS);
      sigtermTimer.unref?.();

      sigkillTimer = setTimeout(() => {
        if (!child.closed) {
          try {
            child.proc.kill("SIGKILL");
          } catch {
            // Ignore
          }
        }
      }, SHUTDOWN_SIGTERM_DELAY_MS + SHUTDOWN_SIGKILL_DELAY_MS);
      sigkillTimer.unref?.();
    });
    return child.stopPromise;
  };

  const killAllChildrenSync = () => {
    const all = new Set([...children.values(), ...startingChildren]);
    for (const child of all) {
      child.stopping = true;
      clearIdleTimer(child);
      cleanupTempPrompt(child.tmpPromptPath, child.tmpPromptDir);
      if (!child.closed) {
        try {
          child.proc.kill("SIGTERM");
        } catch {
          // Ignore
        }
      }
    }
    children.clear();
    startingChildren.clear();
  };

  const stopAllChildrenAsync = async (reason: string) => {
    const active = [...new Set([...children.values(), ...startingChildren])];
    if (active.length === 0) return;
    await Promise.all(active.map((child) => stopChild(child, reason)));
    refreshWidget();
  };

  const deliverResultToParent = (child: LiveSubagent, status: "idle" | "error", rawBody: string) => {
    const totalTokens = child.usage.contextTokens || child.usage.input + child.usage.output;
    let bodyText = rawBody.trim() || (status === "error" ? "Subagent failed without output." : "(no output)");
    let fullOutputPath: string | undefined;

    if (config.maxResultBytes > 0) {
      const buf = Buffer.from(bodyText, "utf8");
      if (buf.length > config.maxResultBytes) {
        const previewBytes = Math.min(4096, Math.floor(config.maxResultBytes / 2));
        const head = sliceUtf8Start(buf, previewBytes).trimEnd();
        try {
          fullOutputPath = writeOversizedResult(child.ref, bodyText);
        } catch {
          // Deliver the bounded preview even when the full output cannot be saved.
        }
        bodyText = [
          "<persisted-output>",
          `Subagent output too large (${formatSize(buf.length)}). ${
            fullOutputPath ? `Full output saved to: ${fullOutputPath}` : "Could not save full output."
          }`,
          "",
          `Preview (first ${formatSize(previewBytes)}):`,
          head,
          "...",
          "</persisted-output>",
        ].join("\n");
      }
    }

    const details: SubagentResultDetails = {
      ref: child.ref,
      name: child.name,
      ...(child.type ? { type: child.type } : {}),
      status,
      turns: child.usage.turns,
      tokens: totalTokens,
      ...(child.model ? { model: child.model } : {}),
      text: bodyText,
      ...(fullOutputPath ? { fullOutputPath } : {}),
    };

    try {
      pi.sendMessage<SubagentResultDetails>(
        {
          customType: SUBAGENT_RESULT_TYPE,
          content: formatSubagentResultXml(details, bodyText),
          display: true,
          details,
        },
        {
          triggerTurn: true,
          deliverAs: "steer",
        },
      );
    } catch {
      // Parent session might already be shutting down
    }
  };

  const handleRpcRecord = (child: LiveSubagent, record: Record<string, unknown>) => {
    const type = record.type;

    if (type === "response" && typeof record.id === "string") {
      const pending = child.pendingRequests.get(record.id);
      if (pending) {
        child.pendingRequests.delete(record.id);
        clearTimeout(pending.timer);
        if (record.success === true) {
          pending.resolve(record.data);
        } else {
          const msg = typeof record.error === "string" ? record.error : "RPC command failed";
          pending.reject(new Error(msg));
        }
      }
      return;
    }

    if (type === "extension_ui_request" && typeof record.id === "string" && typeof record.method === "string") {
      if (BLOCKING_UI_METHODS.has(record.method) && child.proc.stdin && !child.proc.stdin.destroyed) {
        try {
          child.proc.stdin.write(
            `${JSON.stringify({ type: "extension_ui_response", id: record.id, cancelled: true })}\n`,
            "utf8",
          );
        } catch {
          // Ignore
        }
      }
      return;
    }

    if (type === "agent_start") {
      clearIdleTimer(child);
      if (!child.turnRunStarted) {
        child.turnLastText = "";
        child.turnError = undefined;
        child.turnStopReason = undefined;
        beginRun(child);
      }
      child.status = "running";
      child.turnRunStarted = true;
      refreshWidget();
      return;
    }

    if (type === "tool_execution_start" && typeof record.toolName === "string") {
      child.currentTool = formatToolBrief(record.toolName, record.args);
      refreshWidget();
      return;
    }

    if (type === "tool_execution_end") {
      child.currentTool = undefined;
      refreshWidget();
      return;
    }

    if (type === "message_end" && record.message && typeof record.message === "object") {
      const msg = record.message as Record<string, unknown>;
      if (msg.role === "assistant") {
        child.usage.turns += 1;
        const usage = msg.usage as Record<string, unknown> | undefined;
        if (usage && typeof usage === "object") {
          if (typeof usage.input === "number") child.usage.input += usage.input;
          if (typeof usage.output === "number") child.usage.output += usage.output;
          if (typeof usage.cacheRead === "number") child.usage.cacheRead += usage.cacheRead;
          if (typeof usage.cacheWrite === "number") child.usage.cacheWrite += usage.cacheWrite;
          if (typeof usage.totalTokens === "number" && usage.totalTokens > 0) {
            child.usage.contextTokens = usage.totalTokens;
          }
          const cost = usage.cost as { total?: unknown } | undefined;
          if (cost && typeof cost.total === "number") child.usage.cost += cost.total;
        }
        if (typeof msg.model === "string" && typeof msg.provider === "string") {
          child.model = `${msg.provider}/${msg.model}`;
        }

        const text = extractAssistantText(msg);
        if (text) child.turnLastText = text;

        if (typeof msg.stopReason === "string") {
          child.turnStopReason = msg.stopReason;
        }
        if (msg.stopReason === "error") {
          child.turnError = typeof msg.errorMessage === "string" ? msg.errorMessage : "Model returned an error";
        } else if (msg.stopReason && msg.stopReason !== "aborted") {
          child.turnError = undefined;
        }
        refreshWidget();
      }
      return;
    }

    if (type === "agent_settled") {
      const wasRunning = child.turnRunStarted;
      finishRun(child);
      child.status = "idle";
      child.currentTool = undefined;
      child.turnRunStarted = false;
      if (wasRunning && children.get(child.id) === child) persistRegistry(child);
      refreshWidget();

      if (child.stopping || !wasRunning) return;

      const aborted = record.aborted === true || child.turnStopReason === "aborted";
      if (child.turnError) {
        const parts = [`Error: ${child.turnError}`];
        if (child.turnLastText) parts.push("", child.turnLastText);
        deliverResultToParent(child, "error", parts.join("\n"));
      } else if (aborted) {
        const parts = ["Subagent run was aborted."];
        if (child.turnLastText) parts.push("", child.turnLastText);
        deliverResultToParent(child, "error", parts.join("\n"));
      } else {
        deliverResultToParent(child, "idle", child.turnLastText);
      }

      armIdleTimer(child);
    }
  };

  const resolveChildByRef = (queryRaw: string): LiveSubagent => {
    const query = queryRaw.trim().replace(/^\[([a-zA-Z0-9-]+)\]$/, "$1");
    if (!query) throw new Error("Provide a non-empty subagent `ref`.");

    const active = [...new Set([...children.values(), ...startingChildren])].filter((c) => c.id);
    const lowered = query.toLowerCase();
    const matches = active.filter((c) => c.ref.toLowerCase() === lowered || c.id === query);
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      throw new Error(`Ambiguous ref "${query}". Use full id: ${matches.map((c) => c.id).join(", ")}`);
    }

    const liveRefs = active.map((c) => `${c.ref} (${c.name})`).join(", ");
    throw new Error(
      liveRefs
        ? `No live subagent matches "${query}". Live subagents: ${liveRefs}`
        : `No live subagent matches "${query}". No subagents are currently running.`,
    );
  };

  const formatSubagentsList = (): string => {
    const list = allSubagents(listDormant());
    if (list.length === 0) return "No subagents spawned by this session.";
    const lines = [`Subagents (${children.size}/${config.maxSubagents} live):`];
    for (const c of list) {
      const parts = [c.ref, c.status, JSON.stringify(c.name), c.cwd];
      if (c.type) parts.push(`type=${c.type}`);
      if (c.model) parts.push(`model=${c.model}`);
      const turns = c.status === "stopped" ? c.turns : c.usage.turns;
      const tokens = c.status === "stopped" ? c.tokens : c.usage.contextTokens;
      if (turns > 0) parts.push(`turns=${turns}`);
      if (tokens > 0) parts.push(`ctx=${formatTokens(tokens)}`);
      if (c.status !== "stopped" && c.currentTool) parts.push(`tool=${JSON.stringify(c.currentTool)}`);
      lines.push(`- ${parts.join(" | ")}`);
    }
    return lines.join("\n");
  };

  const registeredTemplateMcp = new Set<string>();
  const clearTemplateMcp = () => {
    for (const name of registeredTemplateMcp) {
      try {
        pi.unregisterMcpServer(name);
      } catch {
        // ignore if already unregistered
      }
    }
    registeredTemplateMcp.clear();
  };

  pi.on("session_start", async (_event, ctx) => {
    await stopAllChildrenAsync("session_restart");
    clearTemplateMcp();
    if (process.env.PI_NO_MCP !== "1" && process.env.PI_SUBAGENT_MCP_FILES) {
      let mcpFiles: string[] = [];
      try {
        const parsed = JSON.parse(process.env.PI_SUBAGENT_MCP_FILES);
        if (Array.isArray(parsed)) {
          mcpFiles = parsed.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0);
        }
      } catch {
        // ignore malformed env
      }
      const baseDir = getAgentDir();
      for (const rawFile of mcpFiles) {
        const filePath = resolveUserPath(rawFile, baseDir);
        const { servers, error } = readTemplateMcpServers(filePath, baseDir);
        if (error && ctx.hasUI) {
          ctx.ui.notify(`subagent: ${error}`, "warning");
        }
        for (const [name, rawCfg] of Object.entries(servers)) {
          if (!rawCfg || typeof rawCfg !== "object") continue;
          const cfg: Record<string, unknown> = {
            ...rawCfg,
            exposure: rawCfg.exposure ?? "deferred",
          };
          try {
            pi.registerMcpServer(name, cfg as Parameters<typeof pi.registerMcpServer>[1]);
            registeredTemplateMcp.add(name);
          } catch (err) {
            if (ctx.hasUI) {
              ctx.ui.notify(
                `subagent: failed to register MCP "${name}": ${err instanceof Error ? err.message : String(err)}`,
                "warning",
              );
            }
          }
        }
      }
    }
    disposed = false;
    currentCtx = ctx;
    canonicalSessionCwd = resolveWorkingDirectory(ctx.cwd);
    config = loadConfig();
    dormant.clear();
    const parentFile = ctx.sessionManager.getSessionFile();
    if (parentFile) {
      const sessionDir = getSubagentsDir(parentFile);
      for (const entry of ctx.sessionManager.getEntries()) {
        if (entry.type !== "custom" || entry.customType !== REGISTRY_ENTRY_TYPE) continue;
        const record = readRegistryEntry(entry.data, sessionDir);
        if (record) dormant.set(record.id, { ...record, status: "stopped" });
      }
    }
    cachedAgentsSectionKey = null;
    cachedAgentsSection = null;
    cachedSubagentIdentityKey = null;
    cachedSubagentIdentity = null;

    if (!exitHook) {
      exitHook = () => killAllChildrenSync();
      process.once("exit", exitHook);
    }
    refreshWidget();
  });

  pi.on("session_shutdown", async () => {
    disposed = true;
    if (exitHook) {
      process.removeListener("exit", exitHook);
      exitHook = null;
    }
    await stopAllChildrenAsync("parent_shutdown");
    currentCtx = null;
  });

  pi.on("before_agent_start", (event, ctx) => {
    currentCtx = ctx;
    const sessionId = ctx.sessionManager.getSessionId();

    if (process.env.PI_SUBAGENT_NO_PROJECT_CONTEXT === "1") {
      event.systemPromptOptions.contextFiles = [];
    }

    if (parentSessionIdEnv) {
      if (cachedSubagentIdentityKey !== sessionId || cachedSubagentIdentity === null) {
        cachedSubagentIdentityKey = sessionId;
        cachedSubagentIdentity = buildSubagentIdentitySection(shortRef(sessionId));
      }
      event.systemPromptOptions.sections.subagent = cachedSubagentIdentity;
    }

    const activeTools = pi.getActiveTools();
    const canActuallySpawn = canSpawn && (activeTools.includes("agent_spawn") || activeTools.includes("tool_search"));
    if (canActuallySpawn) {
      const key = `${sessionId}\0${ctx.cwd}`;
      if (cachedAgentsSectionKey !== key || cachedAgentsSection === null) {
        cachedAgentsSectionKey = key;
        const templates = discoverTemplates(ctx.cwd);
        cachedAgentsSection = buildAgentsSection(ctx, pi, config, templates);
      }
      event.systemPromptOptions.sections.agents = cachedAgentsSection;
    } else {
      delete event.systemPromptOptions.sections.agents;
    }
  });

  pi.registerMessageRenderer<SubagentResultDetails>(SUBAGENT_RESULT_TYPE, (message, { expanded }, theme) => {
    const d = message.details;
    const body =
      d?.text ??
      (typeof message.content === "string"
        ? message.content
        : message.content.map((c) => (c.type === "text" ? c.text : "")).join("\n"));
    const displayBody = stripTerminalSequences(body).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");

    const statusColor = d?.status === "error" ? "error" : "success";
    const header = d
      ? `${theme.fg("accent", "[subagent]")} ${theme.fg("toolTitle", d.ref)} ${theme.fg("muted", d.name)} ${theme.fg(statusColor, `(${d.status})`)} ${theme.fg("dim", `${d.turns}t ${formatTokens(d.tokens)}`)}`
      : theme.fg("accent", "[subagent]");

    const box = new Box(1, 0, (s) => theme.bg("customMessageBg", s));

    if (expanded) {
      const container = new Container();
      container.addChild(new Text(header, 0, 0));
      container.addChild(new Markdown(displayBody, 0, 0, getMarkdownTheme()));
      box.addChild(container);
      return box;
    }

    const lines = displayBody.split("\n");
    const preview =
      lines.length > COLLAPSED_RESULT_LINES
        ? `${lines.slice(0, COLLAPSED_RESULT_LINES).join("\n")}\n${theme.fg("muted", `... (+${lines.length - COLLAPSED_RESULT_LINES} lines, Ctrl+O to expand)`)}`
        : displayBody;
    box.addChild(new Text(`${header}\n${preview}`, 0, 0));
    return box;
  });

  if (!canSpawn) {
    return;
  }

  pi.registerCommand("subagents", {
    description: "List subagents or stop a live subagent (/subagents [stop <ref|all>])",
    handler: async (args, ctx) => {
      currentCtx = ctx;
      const trimmed = args.trim();
      if (!trimmed || trimmed === "list") {
        ctx.ui.notify(formatSubagentsList(), "info");
        return;
      }

      const parts = trimmed.split(/\s+/);
      if (parts[0] === "stop") {
        const target = parts[1];
        if (!target) {
          ctx.ui.notify("Usage: /subagents stop <ref|all>", "warning");
          return;
        }
        if (target === "all") {
          const count = new Set([...children.values(), ...startingChildren]).size;
          await stopAllChildrenAsync("user_command");
          ctx.ui.notify(count > 0 ? `Stopped ${count} subagent(s).` : "No live subagents to stop.", "info");
          return;
        }
        try {
          const child = resolveChildByRef(target);
          await stopChild(child, "user_command");
          ctx.ui.notify(`Stopped subagent ${child.ref} (${child.name}).`, "info");
        } catch (err) {
          ctx.ui.notify(err instanceof Error ? err.message : String(err), "warning");
        }
        return;
      }

      ctx.ui.notify("Usage: /subagents [list | stop <ref|all>]", "warning");
    },
  });

  const promptChild = async (child: LiveSubagent, message: string, streamingBehavior: "steer" | "followUp") => {
    clearIdleTimer(child);
    try {
      const response = (await sendRpc(
        child,
        { type: "prompt", message, streamingBehavior },
        config.startupTimeoutMs,
      )) as { disposition?: string } | undefined;
      if (child.status === "starting") {
        child.status = response?.disposition === "handled" ? "idle" : "running";
        if (child.status === "running") beginRun(child);
        refreshWidget();
      }
      return response?.disposition;
    } finally {
      if (child.status === "idle") armIdleTimer(child);
    }
  };

  const startChild = async (
    ctx: ExtensionContext,
    session: SubagentSession & { turns?: number; tokens?: number },
    template: AgentTemplate | undefined,
    trustFlag: ReturnType<typeof getChildTrustFlag>,
    prompt: string,
    streamingBehavior: "steer" | "followUp",
    signal?: AbortSignal,
  ): Promise<LiveSubagent> => {
    if (disposed || signal?.aborted) throw new Error("Subagent startup was aborted.");
    if (children.size + startingChildren.size >= config.maxSubagents) {
      const liveSummary = [...children.values()].map((c) => `${c.ref} (${c.status})`).join(", ");
      throw new Error(
        `Max live subagents (${config.maxSubagents}) reached. Stop one via agent_stop first. Live: ${liveSummary}`,
      );
    }

    const useMcp = template?.mcp ?? (template?.mcpFiles?.length ? true : undefined) ?? session.mcp ?? config.mcp;
    const useSkills = template?.skills ?? session.skills ?? config.skills;
    const nextDepth = currentDepth + 1;

    const args: string[] = ["--mode", "rpc", "--name", session.name];
    if (session.model) args.push("--model", session.model);
    if (session.thinking) args.push("--thinking", session.thinking);
    if (template?.tools && template.tools.length > 0) {
      args.push("--tools", template.tools.join(","));
    }
    if (nextDepth >= config.maxDepth) {
      args.push("--exclude-tools", "agent_spawn,agent_stop");
    }
    if (!useMcp) args.push("--no-mcp");
    if (!useSkills) args.push("--no-skills");
    if (trustFlag) args.push(trustFlag);

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PI_AGENT_BUS_PARENT: ctx.sessionManager.getSessionId(),
      PI_AGENT_BUS_ROLE: session.type ?? "subagent",
      PI_SUBAGENT_DEPTH: String(nextDepth),
    };
    if (!useMcp) {
      env.PI_NO_MCP = "1";
    } else {
      delete env.PI_NO_MCP;
    }
    if (useMcp && template?.mcpFiles && template.mcpFiles.length > 0) {
      env.PI_SUBAGENT_MCP_FILES = JSON.stringify(template.mcpFiles);
    } else {
      delete env.PI_SUBAGENT_MCP_FILES;
    }
    if (template?.projectContext === false) {
      env.PI_SUBAGENT_NO_PROJECT_CONTEXT = "1";
    } else {
      delete env.PI_SUBAGENT_NO_PROJECT_CONTEXT;
    }

    let child: LiveSubagent | undefined;
    let createdSessionFile: string | undefined;
    let tmpPrompt: { dir: string; filePath: string } | undefined;
    let registered = false;

    try {
      const parentFile = ctx.sessionManager.getSessionFile();
      if (!session.sessionFile && parentFile) {
        // Pi assigns an ID but writes a new --session path lazily. Seed the header so
        // the filename matches the session ID and early stops can be resumed.
        const header = SessionManager.inMemory(session.cwd).getHeader();
        if (!header) throw new Error("Could not create a subagent session header.");
        const sessionDir = getSubagentsDir(parentFile);
        fs.mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
        const sessionFile = path.join(sessionDir, `${header.id}.jsonl`);
        fs.writeFileSync(sessionFile, `${JSON.stringify(header)}\n`, { flag: "wx", mode: 0o600 });
        createdSessionFile = sessionFile;
        session = { ...session, id: header.id, ref: shortRef(header.id), sessionFile };
      }
      if (session.sessionFile) args.push("--session", session.sessionFile);
      else args.push("--no-session");

      if (template?.systemPrompt) {
        tmpPrompt = writeTempPrompt(template.name, template.systemPrompt);
        args.push("--append-system-prompt", tmpPrompt.filePath);
      }
      const invocation = getPiInvocation(args);
      const proc = spawn(invocation.command, invocation.args, {
        cwd: session.cwd,
        env,
        shell: false,
        stdio: ["pipe", "pipe", "pipe"],
      });

      child = {
        ...session,
        mcp: useMcp,
        skills: useSkills,
        proc,
        status: "starting",
        usage: {
          turns: session.turns ?? 0,
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          cost: 0,
          contextTokens: session.tokens ?? 0,
        },
        turnLastText: "",
        turnRunStarted: false,
        stderr: "",
        stopping: false,
        tmpPromptPath: tmpPrompt?.filePath,
        tmpPromptDir: tmpPrompt?.dir,
        pendingRequests: new Map(),
        nextReqId: 0,
        closeWaiters: [],
        closed: false,
      };

      const activeChild = child;
      startingChildren.add(activeChild);
      let stdoutBuf = "";
      let stdoutLineBytes = 0;
      let stdoutFrameFailed = false;

      const processStdoutLine = (rawLine: string) => {
        const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
        if (!line.trim()) return;
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          return;
        }
        if (parsed && typeof parsed === "object") {
          handleRpcRecord(activeChild, parsed as Record<string, unknown>);
        }
      };

      proc.stdout?.setEncoding("utf8");
      proc.stdout?.on("data", (chunk: string) => {
        if (stdoutFrameFailed) return;

        let start = 0;
        while (start < chunk.length) {
          const nl = chunk.indexOf("\n", start);
          const part = chunk.slice(start, nl === -1 ? chunk.length : nl);
          stdoutLineBytes += Buffer.byteLength(part);

          if (stdoutLineBytes > MAX_RPC_LINE_BYTES) {
            stdoutFrameFailed = true;
            stdoutBuf = "";
            if (!activeChild.stopping) {
              const reportResult = children.get(activeChild.id) === activeChild && activeChild.pendingRequests.size === 0;
              void stopChild(activeChild, "oversized_rpc_frame");
              if (reportResult) deliverResultToParent(activeChild, "error", RPC_LINE_TOO_LARGE);
            }
            return;
          }

          stdoutBuf += part;
          if (nl === -1) return;
          processStdoutLine(stdoutBuf);
          stdoutBuf = "";
          stdoutLineBytes = 0;
          start = nl + 1;
        }
      });

      proc.stderr?.setEncoding("utf8");
      proc.stderr?.on("data", (chunk: string) => {
        activeChild.stderr += chunk;
        if (activeChild.stderr.length > MAX_STDERR_BYTES) {
          activeChild.stderr = activeChild.stderr.slice(-MAX_STDERR_BYTES);
        }
      });

      const rejectPendingRequests = (err: Error) => {
        for (const pending of activeChild.pendingRequests.values()) {
          clearTimeout(pending.timer);
          pending.reject(err);
        }
        activeChild.pendingRequests.clear();
      };

      proc.on("error", rejectPendingRequests);
      proc.stdin?.on("error", rejectPendingRequests);

      let exitStdioTimer: ReturnType<typeof setTimeout> | undefined;
      proc.once("exit", () => {
        exitStdioTimer = setTimeout(() => {
          proc.stdout?.destroy();
          proc.stderr?.destroy();
        }, EXIT_STDIO_GRACE_MS);
        exitStdioTimer.unref?.();
      });

      proc.on("close", (code, termSignal) => {
        if (exitStdioTimer) clearTimeout(exitStdioTimer);
        activeChild.closed = true;
        for (const release of activeChild.closeWaiters.splice(0)) release();

        if (!stdoutFrameFailed && stdoutBuf.trim()) {
          try {
            processStdoutLine(stdoutBuf);
          } catch {
            // A final RPC event may try to update a closed parent UI.
          }
          stdoutBuf = "";
        }

        clearIdleTimer(activeChild);
        cleanupTempPrompt(activeChild.tmpPromptPath, activeChild.tmpPromptDir);

        const exitReason =
          activeChild.stopReason === "oversized_rpc_frame"
            ? RPC_LINE_TOO_LARGE
            : termSignal
              ? `Subagent terminated by signal ${termSignal}`
              : `Subagent exited with code ${code ?? "unknown"}`;

        for (const pending of activeChild.pendingRequests.values()) {
          clearTimeout(pending.timer);
          const stderrHint = activeChild.stderr.trim() ? `\n${activeChild.stderr.trim()}` : "";
          pending.reject(new Error(`${exitReason}${stderrHint}`));
        }
        activeChild.pendingRequests.clear();

        const wasStarting = startingChildren.delete(activeChild);
        if (children.get(activeChild.id) === activeChild) {
          children.delete(activeChild.id);
          finishRun(activeChild);
          const entry = persistRegistry(activeChild);
          if (entry && hasSessionFile(entry.sessionFile)) {
            dormant.set(entry.id, { ...entry, status: "stopped" });
          }
        }
        try {
          refreshWidget();
        } catch {
          // The parent UI may already be closed.
        }

        const unexpectedCrash =
          !activeChild.stopping &&
          !wasStarting &&
          registered &&
          (code !== 0 || termSignal !== null || activeChild.turnRunStarted);

        if (unexpectedCrash) {
          const parts = [exitReason];
          if (activeChild.stderr.trim()) {
            parts.push("", `stderr:\n${activeChild.stderr.trim()}`);
          }
          deliverResultToParent(activeChild, "error", parts.join("\n"));
        }
      });

      const onSpawnAbort = () => {
        void stopChild(activeChild, "spawn_aborted");
      };
      signal?.addEventListener("abort", onSpawnAbort, { once: true });

      try {
        const stateData = (await sendRpc(
          activeChild,
          { type: "get_state" },
          config.startupTimeoutMs,
        )) as {
          sessionId?: unknown;
          sessionFile?: unknown;
          model?: { provider?: unknown; id?: unknown };
          thinkingLevel?: unknown;
        } | undefined;

        if (disposed || activeChild.closed || activeChild.stopping || signal?.aborted) {
          throw new Error("Subagent spawn was aborted.");
        }

        const childSessionId = typeof stateData?.sessionId === "string" ? stateData.sessionId.trim() : "";
        if (!childSessionId) {
          throw new Error("Subagent RPC get_state did not return a sessionId.");
        }

        if (session.sessionFile && (childSessionId !== session.id || stateData?.sessionFile !== session.sessionFile)) {
          throw new Error(`Subagent ${session.ref} opened an unexpected session.`);
        }
        if (!activeChild.id) {
          activeChild.id = childSessionId;
          activeChild.ref = shortRef(childSessionId);
        }
        if (
          stateData?.model &&
          typeof stateData.model.provider === "string" &&
          typeof stateData.model.id === "string"
        ) {
          activeChild.model = `${stateData.model.provider}/${stateData.model.id}`;
        }

        if (typeof stateData?.thinkingLevel === "string") activeChild.thinking = stateData.thinkingLevel;

        startingChildren.delete(activeChild);
        dormant.delete(activeChild.id);
        children.set(activeChild.id, activeChild);
        registered = true;
        persistRegistry(activeChild);
        refreshWidget();
        await promptChild(activeChild, prompt, streamingBehavior);

        if (disposed || activeChild.closed || activeChild.stopping || signal?.aborted) {
          throw new Error("Subagent startup was aborted.");
        }
        return activeChild;
      } finally {
        signal?.removeEventListener("abort", onSpawnAbort);
      }
    } catch (err) {
      if (child) await stopChild(child, "spawn_failed");
      else cleanupTempPrompt(tmpPrompt?.filePath, tmpPrompt?.dir);
      if (!registered && createdSessionFile) cleanupTempPrompt(createdSessionFile);
      throw err;
    } finally {
      if (child) startingChildren.delete(child);
    }
  };

  const reviveChild = (
    ctx: ExtensionContext,
    record: DormantSubagent,
    message: string,
    mode: "steer" | "followUp",
    signal?: AbortSignal,
  ): Promise<LiveSubagent> => {
    const cwd = resolveWorkingDirectory(record.cwd);
    if (!cwd) {
      throw new Error(`Cannot revive subagent ${record.ref}: working directory no longer exists or is not a directory: ${record.cwd}`);
    }
    const headerCwd = validateRevivalSession(record, cwd);
    const template = record.type === undefined ? undefined : discoverTemplates(cwd).find((t) => t.name === record.type);
    if (record.type !== undefined && !template) {
      throw new Error(`Cannot revive subagent ${record.ref}: template "${record.type}" is no longer available.`);
    }

    // Legacy records may contain symlinks. Pi opens the raw path from the
    // header, so only inherit approval when both saved paths are canonical.
    const trustFlag = cwd === record.cwd && cwd === headerCwd &&
      canonicalSessionCwd === resolveWorkingDirectory(ctx.cwd)
      ? getChildTrustFlag(ctx, cwd)
      : "--no-approve";
    config = loadConfig();

    let alreadyLive = false;
    pi.events.emit("pi-door:agent-bus-live-id", { id: record.id, match: () => { alreadyLive = true; } });
    if (alreadyLive) {
      throw new Error(`Cannot revive subagent ${record.ref}: session id:${record.id} already has a live peer.`);
    }
    return startChild(ctx, { ...record, cwd }, template, trustFlag, message, mode, signal);
  };

  const sendToSubagent = async (
    id: string,
    message: string,
    mode: "steer" | "followUp",
    signal?: AbortSignal,
  ) => {
    if (!message.trim()) throw new Error("Subagent message must be non-empty.");
    const ctx = currentCtx;
    if (!ctx || disposed || signal?.aborted) throw new Error("Subagent send was aborted.");

    const pending = reviving.get(id);
    let live = pending ? await pending : children.get(id);
    if (live && (live.stopping || live.closed || live.proc.exitCode !== null || live.proc.signalCode !== null)) {
      await stopChild(live, "agent_send_restart");
      live = undefined;
    }
    // Another send may have started revival while waiting for a process to stop.
    const replacement = reviving.get(id);
    live ??= replacement ? await replacement : children.get(id);
    if (disposed || signal?.aborted) throw new Error("Subagent send was aborted.");
    if (live) {
      const disposition = await promptChild(live, message, mode);
      const delivered = disposition === "queued" ? "queued" : "triggered";
      return {
        content: [{ type: "text" as const, text: `Delivered to ${live.ref} (${delivered}, mode=${mode}).` }],
        details: { to: live.ref, delivered, mode },
      };
    }

    const record = dormant.get(id);
    if (!record) throw new Error(`Subagent ${id} has no resumable session.`);
    const revival = reviveChild(ctx, record, message, mode, signal);
    reviving.set(id, revival);
    try {
      const child = await revival;
      return {
        content: [{ type: "text" as const, text: `Revived subagent ${child.ref} (${child.name}), status=${child.status}.` }],
        details: { to: child.ref, delivered: "triggered", mode, revived: true },
      };
    } finally {
      reviving.delete(id);
    }
  };

  pi.events.on("pi-door:subagent-target", (data) => {
    if (disposed) return;
    const publish = data as (target: {
      id: string;
      ref: string;
      name: string;
      reviving: boolean;
      send: (message: string, mode: "steer" | "followUp", signal?: AbortSignal) => ReturnType<typeof sendToSubagent>;
    }) => void;
    for (const { id, ref, name } of [...children.values(), ...dormant.values()]) {
      publish({
        id, ref, name,
        reviving: reviving.has(id),
        send: (message, mode, signal) => sendToSubagent(id, message, mode, signal),
      });
    }
  });

  pi.events.on("pi-door:subagent-list-dormant", (data) => {
    const publish = data as (child: { ref: string; title: string; cwd: string; role?: string }) => void;
    if (disposed) return;
    for (const child of listDormant()) {
      publish({ ref: child.ref, title: child.name, cwd: child.cwd, role: child.type });
    }
  });

  pi.events.on("pi-door:list-active-work", (data) => {
    if (disposed) return;
    const report = data as (item: { kind: "subagent" | "background"; label: string }) => void;
    for (const child of children.values()) {
      if (child.status === "starting" || child.status === "running") {
        report({ kind: "subagent", label: `${child.name} (${child.ref}, ${child.status})` });
      }
    }
  });

  pi.registerTool({
    name: "agent_spawn",
    label: "agent_spawn",
    description:
      'Spawn a background subagent in an isolated context and return its `ref` immediately. It starts with no parent history - include all required context, paths, and criteria in `prompt`. Each turn\'s final output is pushed as `<subagent_result ref="...">` and the subagent stays `idle` on the agent bus. Continue or steer it via `agent_send` with its `ref`; abort early via `agent_stop`.',
    exposure: "deferred",
    executionMode: "parallel",
    parameters: Type.Object({
      name: Type.String({
        description: "Short task name (3-5 words) shown in status and agent_list",
      }),
      prompt: Type.String({
        description: "Self-contained task prompt with all needed context, paths, and constraints",
      }),
      type: Type.Optional(
        Type.String({
          description: "Template name from <agents>. Omit for a default subagent",
        }),
      ),
      model: Type.Optional(
        Type.String({
          description: "Model or alias from <agents>. Omit to inherit current model",
        }),
      ),
      thinking: Type.Optional(
        StringEnum(THINKING_LEVELS, {
          description: "Thinking level override. Omit to inherit current level",
        }),
      ),
      cwd: Type.Optional(
        Type.String({
          description: "Working directory (absolute, ~/, or relative to current cwd). Omit to inherit current cwd",
        }),
      ),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      currentCtx = ctx;
      config = loadConfig();

      if (signal?.aborted) {
        throw new Error("Subagent spawn was aborted.");
      }

      const cleanName = sanitizeLabel(params.name);
      if (!cleanName) throw new Error("`name` must be non-empty.");
      if (!params.prompt.trim()) throw new Error("`prompt` must be non-empty.");

      const requestedCwd = params.cwd?.trim()
        ? resolveUserPath(params.cwd.trim(), ctx.cwd)
        : path.resolve(ctx.cwd);
      const effectiveCwd = resolveWorkingDirectory(requestedCwd);
      if (!effectiveCwd) {
        throw new Error(`Working directory does not exist or is not a directory: ${requestedCwd}`);
      }

      const templates = discoverTemplates(effectiveCwd);
      let template: AgentTemplate | undefined;
      if (params.type?.trim()) {
        const requestedType = params.type.trim();
        template = templates.find((t) => t.name === requestedType);
        if (!template) {
          const available = templates.map((t) => t.name).join(", ") || "none";
          throw new Error(`Unknown subagent template "${requestedType}". Available templates: ${available}`);
        }
      }

      const rawModelInput = params.model?.trim() || template?.model;
      const aliasedModel = rawModelInput ? (config.modelAliases[rawModelInput] ?? rawModelInput) : undefined;
      const parentModel = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
      const resolvedModel = aliasedModel ?? parentModel;

      const explicitThinking = params.thinking ?? template?.thinking;
      const resolvedThinking =
        explicitThinking ??
        (resolvedModel && hasModelThinkingSuffix(resolvedModel) ? undefined : ctx.thinkingLevel);

      const activeChild = await startChild(ctx, {
        id: "",
        ref: "pending",
        name: cleanName,
        type: template?.name,
        cwd: effectiveCwd,
        model: resolvedModel,
        thinking: resolvedThinking,
        startedAt: Date.now(),
        activeMs: 0,
      }, template, getChildTrustFlag(ctx, effectiveCwd), params.prompt, "steer", signal);

      const metaParts = [
        `ref=${activeChild.ref}`,
        `name=${JSON.stringify(activeChild.name)}`,
        `status=${activeChild.status}`,
      ];
      if (activeChild.type) metaParts.push(`type=${activeChild.type}`);
      if (activeChild.model) metaParts.push(`model=${activeChild.model}`);
      if (activeChild.thinking) metaParts.push(`thinking=${activeChild.thinking}`);
      metaParts.push(`cwd=${activeChild.cwd}`);

      return {
        content: [{ type: "text", text: `Spawned subagent (${metaParts.join(", ")}). Result is pushed as <subagent_result>.` }],
        details: {
          id: activeChild.id,
          ref: activeChild.ref,
          name: activeChild.name,
          type: activeChild.type,
          model: activeChild.model,
          thinking: activeChild.thinking,
          cwd: activeChild.cwd,
          status: activeChild.status,
        },
      };
    },
  });

  pi.registerTool({
    name: "agent_stop",
    label: "agent_stop",
    description: "Stop a live background subagent spawned by this session (or all of them).",
    exposure: "deferred",
    executionMode: "parallel",
    parameters: Type.Object({
      ref: Type.Optional(
        Type.String({
          description: "Subagent ref returned by agent_spawn (omit when all=true)",
        }),
      ),
      all: Type.Optional(
        Type.Boolean({
          description: "Stop all live subagents spawned by this session",
        }),
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      currentCtx = ctx;

      if (params.all) {
        const targets = [...new Set([...children.values(), ...startingChildren])];
        if (targets.length === 0) {
          return {
            content: [{ type: "text", text: "No live subagents to stop." }],
            details: { stopped: [] },
          };
        }
        await stopAllChildrenAsync("agent_stop_all");
        const refs = targets.map((c) => c.ref);
        return {
          content: [{ type: "text", text: `Stopped ${refs.length} subagent(s): ${refs.join(", ")}.` }],
          details: { stopped: refs },
        };
      }

      if (!params.ref?.trim()) {
        throw new Error("Provide `ref` or set `all: true`.");
      }

      const child = resolveChildByRef(params.ref);
      await stopChild(child, "agent_stop");
      return {
        content: [{ type: "text", text: `Stopped subagent ${child.ref} (${child.name}).` }],
        details: { stopped: [child.ref] },
      };
    },
  });
}
