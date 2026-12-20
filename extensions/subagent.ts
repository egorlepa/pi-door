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
  formatSize,
  getAgentDir,
  getMarkdownTheme,
  parseFrontmatter,
  parseSessionEntries,
} from "@earendil-works/pi-coding-agent";
import { Box, Container, Markdown, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import {
  attachLineReader,
  clip,
  errMessage,
  extractMessageText,
  isPathInsideDir,
  readBoundedInt,
  resolveUserPath,
  safeSegment,
  safeUnlink,
  sanitizeDisplayText,
  sanitizeLabel,
  shortRef,
  sliceUtf8Start,
  xmlAttrs,
} from "./lib/utils.ts";

const CONFIG_FILENAME = "subagent.json";
const SUBAGENT_RESULT_TYPE = "subagent-result";
const REGISTRY_ENTRY_TYPE = "subagent-registry";
const WIDGET_KEY = "subagents";
const DATA_STATUS_KEY = "subagents_data";

const MAX_DORMANT_STATUS = 20;
const EXIT_STDIO_GRACE_MS = 100;
const SHUTDOWN_SIGTERM_DELAY_MS = 2000;
const SHUTDOWN_SIGKILL_DELAY_MS = 3000;
const WIDGET_REFRESH_COALESCE_MS = 32;
const MAX_STDERR_BYTES = 16 * 1024;
const COLLAPSED_RESULT_LINES = 10;
const MAX_RPC_LINE_BYTES = 32 * 1024 * 1024;
const RPC_LINE_TOO_LARGE = "Subagent RPC output exceeded the 32 MiB line limit.";

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
const VALID_THINKING_SET = new Set<string>(THINKING_LEVELS);
const BLOCKING_UI_METHODS = new Set(["confirm", "select", "input", "editor"]);

const DEFAULT_CONFIG = {
  maxSubagents: 6,
  maxDepth: 1,
  idleTimeoutMs: 5 * 60 * 1000,
  startupTimeoutMs: 20_000,
  // Subagent reports reach parent verbatim unless maxResultBytes is explicitly configured.
  maxResultBytes: 0,
  defaultModel: undefined as string | undefined,
  modelPolicy: undefined as string | undefined,
  modelAliases: {} as Record<string, string>,
  mcp: true,
  skills: true,
};
type SubagentConfig = typeof DEFAULT_CONFIG;
type IntConfigKey = "maxSubagents" | "maxDepth" | "idleTimeoutMs" | "startupTimeoutMs" | "maxResultBytes";
const INT_CONFIG_BOUNDS: ReadonlyArray<readonly [IntConfigKey, number]> = [
  ["maxSubagents", 1], ["maxDepth", 0], ["idleTimeoutMs", 0], ["startupTimeoutMs", 1000], ["maxResultBytes", 0],
];

interface AgentTemplate {
  name: string; description: string; tools?: string[]; model?: string; thinking?: ThinkingLevel;
  mcp?: boolean; mcpFiles?: string[]; skills?: boolean; projectContext?: boolean;
  systemPrompt: string; filePath: string;
}

interface SubagentSession {
  id: string; ref: string; name: string; type?: string; cwd: string;
  model?: string; thinking?: string; mcp?: boolean; skills?: boolean;
  sessionFile?: string; startedAt: number; activeMs: number;
}
interface RegistryEntry extends SubagentSession { sessionFile: string; turns: number; tokens: number; }
type DormantSubagent = RegistryEntry & { status: "stopped" };
interface PendingRpcRequest { resolve: (data: unknown) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout>; }

interface LiveSubagent extends SubagentSession {
  proc: ChildProcess; status: "starting" | "running" | "idle";
  runStartedAt?: number; runStartedPerf?: number; currentTool?: string;
  usage: { turns: number; input: number; output: number; contextTokens: number };
  turnLastText: string; turnStopReason?: string; turnError?: string; turnRunStarted: boolean;
  stderr: string; stopping: boolean; stopReason?: string; stopPromise?: Promise<void>;
  idleTimer?: ReturnType<typeof setTimeout>; tmpPromptPath?: string; tmpPromptDir?: string;
  pendingRequests: Map<string, PendingRpcRequest>; nextReqId: number;
  closeWaiters: Array<() => void>; closed: boolean;
}

interface SubagentResultDetails {
  ref: string; name: string; type?: string; status: "idle" | "error";
  turns: number; tokens: number; model?: string; text: string; fullOutputPath?: string;
}

type TrustFlag = "--approve" | "--no-approve" | undefined;
type DeliveryMode = "steer" | "followUp";
type PublishDormant = (child: { ref: string; title: string; cwd: string; role?: string }) => void;

const safeRealpath = (p: string): string => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
const getSubagentsDir = (parentFile: string): string =>
  path.resolve(path.dirname(parentFile), `${path.basename(parentFile, ".jsonl")}.subagents`);
const hasSessionFile = (file: string): boolean => { try { return fs.lstatSync(file).isFile(); } catch { return false; } };
const resolveWorkingDirectory = (cwd: string): string | undefined => {
  try { const r = fs.realpathSync(cwd); return fs.statSync(r).isDirectory() ? r : undefined; } catch { return undefined; }
};

function validateRevivalSession(session: RegistryEntry, cwd: string): string {
  const fail = (reason: string) => new Error(`Cannot revive subagent ${session.ref}: ${reason}`);
  if (!hasSessionFile(session.sessionFile)) throw fail("session file is missing or is not a regular file.");
  let entries: ReturnType<typeof parseSessionEntries>;
  try { entries = parseSessionEntries(fs.readFileSync(session.sessionFile, "utf8")); }
  catch { throw fail("session file could not be read."); }

  const header = entries[0];
  if (!header) throw fail("session file is empty or invalid.");
  // Pi prefers the saved cwd over the process cwd for --session.
  if (header.type !== "session" || header.id !== session.id
    || typeof header.cwd !== "string" || !path.isAbsolute(header.cwd)
    || resolveWorkingDirectory(header.cwd) !== cwd) {
    throw fail("session header does not match the recorded id or working directory.");
  }
  if (session.turns > 0 && !entries.some((e) =>
    (e.type === "message" && e.message?.role && e.message.role !== "system")
    || e.type === "custom_message" || e.type === "compaction" || e.type === "branch_summary")) {
    throw fail("session file has no conversation entries despite recorded turns.");
  }
  return header.cwd;
}

function readRegistryEntry(data: unknown, sessionDir: string): RegistryEntry | undefined {
  if (!data || typeof data !== "object") return undefined;
  const e = data as Partial<RegistryEntry>;
  const optStr = (v: unknown) => v === undefined || typeof v === "string";
  const optBool = (v: unknown) => v === undefined || typeof v === "boolean";
  if (typeof e.id !== "string" || !/^[a-zA-Z0-9-]+$/.test(e.id)
    || typeof e.ref !== "string" || typeof e.name !== "string"
    || typeof e.cwd !== "string" || !path.isAbsolute(e.cwd)
    || typeof e.startedAt !== "number" || typeof e.activeMs !== "number"
    || typeof e.turns !== "number" || typeof e.tokens !== "number"
    || !optStr(e.type) || !optStr(e.model) || !optStr(e.thinking)
    || !optBool(e.mcp) || !optBool(e.skills)
    || e.sessionFile !== path.join(sessionDir, `${e.id}.jsonl`)) return undefined;
  return e as RegistryEntry;
}

const beginRun = (c: LiveSubagent) => {
  if (c.runStartedPerf !== undefined) return;
  c.runStartedAt = Date.now();
  c.runStartedPerf = performance.now();
};
const finishRun = (c: LiveSubagent) => {
  if (c.runStartedPerf === undefined) return;
  c.activeMs += performance.now() - c.runStartedPerf;
  c.runStartedAt = c.runStartedPerf = undefined;
};

const formatTokens = (n: number): string =>
  n < 1000 ? String(n) : n < 10_000 ? `${(n / 1000).toFixed(1)}k` : n < 1_000_000 ? `${Math.round(n / 1000)}k` : `${(n / 1_000_000).toFixed(1)}M`;
const formatStderr = (c: LiveSubagent): string =>
  (c.stderr.length > MAX_STDERR_BYTES ? c.stderr.slice(-MAX_STDERR_BYTES) : c.stderr).trim();

const projectSubagent = (c: LiveSubagent | DormantSubagent) => {
  const stopped = c.status === "stopped";
  return {
    id: c.id, ref: c.ref, name: c.name, type: c.type, cwd: c.cwd, model: c.model, thinking: c.thinking, status: c.status,
    currentTool: stopped ? undefined : c.currentTool,
    turns: stopped ? c.turns : c.usage.turns,
    tokens: stopped ? c.tokens : c.usage.contextTokens,
    startedAt: c.startedAt, activeMs: c.activeMs,
    runStartedAt: stopped ? undefined : c.runStartedAt,
  };
};

function loadConfig(): SubagentConfig {
  const configPath = path.join(getAgentDir(), CONFIG_FILENAME);
  if (!fs.existsSync(configPath)) return { ...DEFAULT_CONFIG, modelAliases: {} };
  try {
    const raw = JSON.parse(fs.readFileSync(configPath, "utf8")) as Record<string, unknown>;
    if (!raw || typeof raw !== "object") return { ...DEFAULT_CONFIG, modelAliases: {} };
    const modelAliases: Record<string, string> = {};
    if (raw.modelAliases && typeof raw.modelAliases === "object" && !Array.isArray(raw.modelAliases)) {
      for (const [k, v] of Object.entries(raw.modelAliases as Record<string, unknown>)) {
        if (k.trim() && typeof v === "string" && v.trim()) modelAliases[k.trim()] = v.trim();
      }
    }
    const next: SubagentConfig = { ...DEFAULT_CONFIG, modelAliases };
    for (const [key, min] of INT_CONFIG_BOUNDS) {
      next[key] = readBoundedInt(raw[key], DEFAULT_CONFIG[key], min, Number.MAX_SAFE_INTEGER);
    }
    next.defaultModel = typeof raw.defaultModel === "string" && raw.defaultModel.trim() ? raw.defaultModel.trim() : undefined;
    next.modelPolicy = typeof raw.modelPolicy === "string" && raw.modelPolicy.trim() ? raw.modelPolicy.trim() : undefined;
    next.mcp = typeof raw.mcp === "boolean" ? raw.mcp : DEFAULT_CONFIG.mcp;
    next.skills = typeof raw.skills === "boolean" ? raw.skills : DEFAULT_CONFIG.skills;
    return next;
  } catch { return { ...DEFAULT_CONFIG, modelAliases: {} }; }
}

const parseToolList = (value: unknown): string[] | undefined => {
  const list = (Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [])
    .filter((t): t is string => typeof t === "string").map((t) => t.trim()).filter(Boolean);
  return list.length ? list : undefined;
};
const parseThinking = (value: unknown): ThinkingLevel | undefined =>
  typeof value === "string" && VALID_THINKING_SET.has(value.trim()) ? (value.trim() as ThinkingLevel) : undefined;

function loadTemplatesFromDir(dir: string): AgentTemplate[] {
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
  const result: AgentTemplate[] = [];
  for (const entry of entries) {
    if (!entry.name.endsWith(".md") || (!entry.isFile() && !entry.isSymbolicLink())) continue;
    const filePath = path.join(dir, entry.name);
    let content: string;
    try { content = fs.readFileSync(filePath, "utf8"); } catch { continue; }
    const { frontmatter: fm, body } = parseFrontmatter<Record<string, unknown>>(content);
    if (typeof fm.name !== "string" || typeof fm.description !== "string") continue;
    const name = fm.name.trim();
    const description = fm.description.replace(/\s+/g, " ").trim();
    if (!name || !description) continue;
    result.push({
      name, description, tools: parseToolList(fm.tools),
      model: typeof fm.model === "string" && fm.model.trim() ? fm.model.trim() : undefined,
      thinking: parseThinking(fm.thinking),
      mcp: typeof fm.mcp === "boolean" ? fm.mcp : undefined,
      mcpFiles: parseToolList(fm.mcpFiles),
      skills: typeof fm.skills === "boolean" ? fm.skills : undefined,
      projectContext: typeof fm.projectContext === "boolean" ? fm.projectContext : undefined,
      systemPrompt: body.trim(), filePath,
    });
  }
  return result;
}

function getScopeAgentDirs(cwd: string): string[] {
  const agentDir = getAgentDir();
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(agentDir, "scopes.json"), "utf8")) as {
      scopes?: Array<{ root?: unknown; agents?: unknown }>;
    };
    if (!Array.isArray(parsed?.scopes)) return [];
    const resolvedCwd = safeRealpath(path.resolve(cwd));
    const dirs: string[] = [];
    for (const scope of parsed.scopes) {
      if (!scope || typeof scope.root !== "string" || !scope.root.trim() || !Array.isArray(scope.agents)) continue;
      if (!isPathInsideDir(resolvedCwd, safeRealpath(resolveUserPath(scope.root, agentDir)), true)) continue;
      for (const rawDir of scope.agents) {
        if (typeof rawDir !== "string" || !rawDir.trim()) continue;
        const resolved = resolveUserPath(rawDir, agentDir);
        if (fs.existsSync(resolved)) dirs.push(resolved);
      }
    }
    return dirs;
  } catch { return []; }
}

function readTemplateMcpServers(filePath: string, baseDir: string): {
  servers: Record<string, Record<string, unknown>>; error?: string;
} {
  try {
    const lstat = fs.lstatSync(filePath);
    if (lstat.isSymbolicLink()) {
      const realTarget = safeRealpath(filePath);
      if (![safeRealpath(path.dirname(filePath)), safeRealpath(baseDir)].some((p) => isPathInsideDir(realTarget, p, true))) {
        return { servers: {}, error: `${filePath}: refused symlink escaping its configured directory (${realTarget})` };
      }
    } else if (!lstat.isFile()) {
      return { servers: {}, error: `${filePath}: expected a regular file` };
    }
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as { mcpServers?: Record<string, Record<string, unknown>> };
    if (!parsed?.mcpServers || typeof parsed.mcpServers !== "object" || Array.isArray(parsed.mcpServers)) {
      return { servers: {}, error: `${filePath}: expected { "mcpServers": { ... } }` };
    }
    return { servers: parsed.mcpServers };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { servers: {} };
    return { servers: {}, error: `${filePath}: ${err instanceof SyntaxError ? "invalid JSON" : `cannot read MCP file (${code ?? "unknown error"})`}` };
  }
}

function discoverTemplates(cwd: string): AgentTemplate[] {
  const byName = new Map<string, AgentTemplate>();
  for (const dir of [path.join(getAgentDir(), "agents"), ...getScopeAgentDirs(cwd)]) {
    for (const tpl of loadTemplatesFromDir(dir)) byName.set(tpl.name, tpl);
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function splitModelThinkingSuffix(spec: string): { base: string; hasSuffix: boolean } {
  const i = spec.lastIndexOf(":");
  return i !== -1 && VALID_THINKING_SET.has(spec.slice(i + 1).trim())
    ? { base: spec.slice(0, i), hasSuffix: true } : { base: spec, hasSuffix: false };
}

function getChildTrustFlag(ctx: ExtensionContext, effectiveCwd: string): TrustFlag {
  if (!ctx.isProjectTrusted()) return "--no-approve";
  try { return path.relative(fs.realpathSync(ctx.cwd), fs.realpathSync(effectiveCwd)) === "" ? "--approve" : undefined; }
  catch { return "--no-approve"; }
}

const isPiCliScript = (scriptPath: string): boolean => [scriptPath, safeRealpath(scriptPath)].some((p) => {
  const n = p.replace(/\\/g, "/").toLowerCase();
  const base = path.posix.basename(n);
  return base === "pi" || base === "pi.js" || base === "pi.mjs" || base === "pi.cjs"
    || (n.includes("/pi-coding-agent/") && /\/(?:cli|rpc-entry)\.(?:[cm]?js|ts)$/.test(n));
});

function getPiInvocation(args: string[]): { command: string; args: string[] } {
  const execName = path.basename(process.execPath).toLowerCase();
  const script = process.argv[1];
  const isGeneric = /^(node|bun)(\.exe)?$/.test(execName) || process.env.ELECTRON_RUN_AS_NODE === "1";
  if (isGeneric && script && !script.startsWith("/$bunfs/") && fs.existsSync(script) && isPiCliScript(script)) {
    return { command: process.execPath, args: [script, ...args] };
  }
  return { command: /^pi(\.exe)?$/.test(execName) ? process.execPath : "pi", args };
}

function writeTempPrompt(name: string, content: string): { dir: string; filePath: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagent-"));
  if (process.platform !== "win32") { try { fs.chmodSync(dir, 0o700); } catch { /* best-effort */ } }
  const filePath = path.join(dir, `${safeSegment(name, "agent")}.md`);
  fs.writeFileSync(filePath, content, { encoding: "utf8", mode: 0o600 });
  return { dir, filePath };
}

function cleanupTempPrompt(filePath?: string, dir?: string): void {
  if (filePath) safeUnlink(filePath);
  if (dir) { try { fs.rmdirSync(dir); } catch { /* ignore */ } }
}

function writeOversizedResult(ref: string, text: string): string {
  const filePath = path.join(os.tmpdir(), `pi-subagent-${safeSegment(ref, "agent")}-${randomBytes(8).toString("hex")}.txt`);
  const fd = fs.openSync(filePath, "wx", 0o600);
  let written = false;
  try { fs.writeFileSync(fd, text, "utf8"); written = true; return filePath; }
  finally { fs.closeSync(fd); if (!written) safeUnlink(filePath); }
}

function formatToolBrief(toolName: string, args: unknown): string {
  const a = args && typeof args === "object" ? (args as Record<string, unknown>) : {};
  if (toolName === "bash" && typeof a.command === "string") return `$ ${clip(sanitizeLabel(a.command), 40)}`;
  if ((toolName === "read" || toolName === "edit" || toolName === "write") && typeof a.path === "string") {
    const p = sanitizeLabel(a.path).replace(os.homedir(), "~");
    return `${toolName} ${p.length > 36 ? `...${p.slice(-33)}` : p}`;
  }
  return sanitizeLabel(toolName);
}

const extractAssistantText = (msg: Record<string, unknown>): string =>
  typeof msg.content === "string" ? msg.content.trim()
    : Array.isArray(msg.content) ? extractMessageText(msg.content as ReadonlyArray<{ type: string; text?: string }>).trim() : "";

function globToRegExp(pattern: string): RegExp {
  let re = "^";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "*") { if (pattern[i + 1] === "*") { re += ".*"; i++; } else re += "[^/]*"; }
    else re += ch === "?" ? "[^/]" : ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`${re}$`, "i");
}

function resolveDisplayModels(ctx: ExtensionContext, pi: ExtensionAPI): string[] {
  if (ctx.scopedModels?.length) return ctx.scopedModels.map((e) => `${e.model.provider}/${e.model.id}`);
  const patterns = pi.getSettings().enabledModels;
  if (!Array.isArray(patterns) || !patterns.length) return [];
  const available = ctx.modelRegistry.getAvailable();
  const catalog = available.length ? available : ctx.modelRegistry.getAll().filter((m) => ctx.modelRegistry.hasConfiguredAuth(m));
  if (!catalog.length) return [];

  const matched = new Set<string>();
  for (const raw of patterns) {
    if (typeof raw !== "string") continue;
    const base = splitModelThinkingSuffix(raw.trim()).base;
    if (!base) continue;
    if (base.includes("*") || base.includes("?")) {
      const re = globToRegExp(base);
      for (const m of catalog) {
        const full = `${m.provider}/${m.id}`;
        if (re.test(full) || re.test(m.id)) matched.add(full);
      }
      continue;
    }
    const q = base.toLowerCase();
    const exact = catalog.filter((m) => `${m.provider}/${m.id}`.toLowerCase() === q || m.id.toLowerCase() === q);
    const hits = exact.length ? exact : catalog.filter((m) => `${m.provider}/${m.id}`.toLowerCase().includes(q) || m.id.toLowerCase().includes(q));
    for (const m of hits) matched.add(`${m.provider}/${m.id}`);
  }
  return [...matched];
}

function buildAgentsSection(ctx: ExtensionContext, pi: ExtensionAPI, config: SubagentConfig, templates: AgentTemplate[]): string {
  const lines = [
    "Delegate via `agent_spawn` for parallel independent tracks, broad/noisy exploration, or unanchored review.",
    "Reuse an existing subagent via `agent_send` for follow-up work on the same area; spawn fresh for unrelated work or independent review.",
  ];
  if (config.defaultModel) lines.push(`Default model: ${config.modelAliases[config.defaultModel] ?? config.defaultModel}`);
  const modelIds = resolveDisplayModels(ctx, pi);
  if (modelIds.length) lines.push(`Models: ${modelIds.join(", ")}`);
  const aliases = Object.entries(config.modelAliases);
  if (aliases.length) lines.push(`Aliases: ${aliases.map(([k, v]) => `${k}=${v}`).join(", ")}`);
  if (config.modelPolicy) lines.push(config.modelPolicy);
  if (templates.length) lines.push("Templates for `type`:", ...templates.map((t) => `- ${t.name}: ${t.description}`));
  return lines.join("\n");
}

const buildSubagentIdentitySection = (selfRef: string): string =>
  `You are a background subagent (ref: ${selfRef}).\nYour final response is delivered to your parent automatically when your turn ends.`;

const formatSubagentResultXml = (d: SubagentResultDetails, body: string): string =>
  `<subagent_result ${xmlAttrs([["ref", d.ref], ["name", d.name], ["status", d.status], ["turns", d.turns], ["tokens", formatTokens(d.tokens)], ["type", d.type]])}>\n${body}\n</subagent_result>`;

function buildChildLaunchSpec(
  ctx: ExtensionContext,
  session: SubagentSession,
  template: AgentTemplate | undefined,
  trustFlag: TrustFlag,
  useMcp: boolean,
  useSkills: boolean,
  nextDepth: number,
  maxDepth: number,
): { args: string[]; env: NodeJS.ProcessEnv } {
  const args = [
    "--mode", "rpc", "--name", session.name,
    ...(session.model ? ["--model", session.model] : []),
    ...(session.thinking ? ["--thinking", session.thinking] : []),
    ...(template?.tools?.length ? ["--tools", template.tools.join(",")] : []),
    ...(nextDepth >= maxDepth ? ["--exclude-tools", "agent_spawn,agent_stop"] : []),
    ...(!useMcp ? ["--no-mcp"] : []),
    ...(!useSkills ? ["--no-skills"] : []),
    ...(trustFlag ? [trustFlag] : []),
  ];
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PI_AGENT_BUS_PARENT: ctx.sessionManager.getSessionId(),
    PI_AGENT_BUS_ROLE: session.type ?? "subagent",
    PI_SUBAGENT_DEPTH: String(nextDepth),
  };
  if (!useMcp) env.PI_NO_MCP = "1"; else delete env.PI_NO_MCP;
  if (useMcp && template?.mcpFiles?.length) env.PI_SUBAGENT_MCP_FILES = JSON.stringify(template.mcpFiles);
  else delete env.PI_SUBAGENT_MCP_FILES;
  if (template?.projectContext === false) env.PI_SUBAGENT_NO_PROJECT_CONTEXT = "1";
  else delete env.PI_SUBAGENT_NO_PROJECT_CONTEXT;
  return { args, env };
}

export default function subagentExtension(pi: ExtensionAPI) {
  const currentDepth = Math.max(0, Number.parseInt(process.env.PI_SUBAGENT_DEPTH ?? "0", 10) || 0);
  const parentSessionIdEnv = process.env.PI_AGENT_BUS_PARENT?.trim() || undefined;
  let config = loadConfig();
  let configLoadedForStartup = true;
  const canSpawn = currentDepth < config.maxDepth;

  const children = new Map<string, LiveSubagent>();
  const startingChildren = new Set<LiveSubagent>();
  const dormant = new Map<string, DormantSubagent>();
  let dormantCache: DormantSubagent[] | null = null;
  const reviving = new Map<string, Promise<LiveSubagent>>();
  const registeredTemplateMcp = new Set<string>();
  let disposed = false;
  let currentCtx: ExtensionContext | null = null;
  let canonicalSessionCwd: string | undefined;
  let widgetVisible = false;
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  let exitHook: (() => void) | null = null;
  let cachedAgentsSectionKey: string | null = null;
  let cachedAgentsSection: string | null = null;
  let cachedSubagentIdentityKey: string | null = null;
  let cachedSubagentIdentity: string | null = null;

  const invalidateDormantCache = () => { dormantCache = null; };
  const getValidatedDormant = (limit = Infinity, refresh = false): DormantSubagent[] => {
    if (refresh || dormantCache === null) {
      const available: DormantSubagent[] = [];
      for (const c of [...dormant.values()].sort((a, b) => b.startedAt - a.startedAt)) {
        if (!hasSessionFile(c.sessionFile)) continue;
        if (resolveWorkingDirectory(c.cwd)) available.push(c);
      }
      dormantCache = available;
    }
    return dormantCache.slice(0, limit);
  };
  const allSubagents = (list: DormantSubagent[]) => [...children.values(), ...list].sort((a, b) => a.startedAt - b.startedAt);
  const activeList = () => [...new Set([...children.values(), ...startingChildren])];

  const persistRegistry = (c: LiveSubagent): RegistryEntry | undefined => {
    if (!c.sessionFile) return undefined;
    const entry: RegistryEntry = {
      id: c.id, ref: c.ref, name: c.name, type: c.type, cwd: c.cwd, model: c.model, thinking: c.thinking,
      mcp: c.mcp, skills: c.skills, sessionFile: c.sessionFile, turns: c.usage.turns,
      tokens: c.usage.contextTokens, startedAt: c.startedAt, activeMs: c.activeMs,
    };
    try { pi.appendEntry(REGISTRY_ENTRY_TYPE, entry); }
    catch (err) { try { currentCtx?.ui.notify(`Could not save subagent ${c.ref}: ${String(err)}`, "warning"); } catch { /* closed */ } }
    return entry;
  };

  const clearRefreshTimer = () => { if (refreshTimer) { clearTimeout(refreshTimer); refreshTimer = undefined; } };
  const refreshWidgetNow = () => {
    clearRefreshTimer();
    const ctx = currentCtx;
    if (!ctx) return;
    if (ctx.mode === "rpc") {
      const payload = allSubagents(getValidatedDormant(MAX_DORMANT_STATUS)).map(projectSubagent);
      ctx.ui.setStatus(DATA_STATUS_KEY, payload.length ? JSON.stringify(payload) : undefined);
    }
    if (!ctx.hasUI || ctx.mode !== "tui") return;
    if (!children.size) {
      if (widgetVisible) { widgetVisible = false; ctx.ui.setWidget(WIDGET_KEY, undefined); }
      return;
    }
    const list = [...children.values()].sort((a, b) => a.startedAt - b.startedAt);
    const running = list.filter((c) => c.status !== "idle").length;
    const lines = [
      `[subagents] ${list.length} live (${running} running, ${list.length - running} idle)`,
      ...list.map((c) => {
        const meta = [c.status, ...(c.currentTool ? [c.currentTool] : []), ...(c.usage.turns > 0 ? [`${c.usage.turns}t`] : []), ...(c.usage.contextTokens > 0 ? [formatTokens(c.usage.contextTokens)] : [])];
        return `  ${c.status === "idle" ? "o" : "*"} ${c.ref} ${c.name} (${meta.join(" | ")})`;
      }),
    ];
    widgetVisible = true;
    ctx.ui.setWidget(WIDGET_KEY, lines);
  };
  const refreshWidget = () => {
    if (refreshTimer || !currentCtx) return;
    refreshTimer = setTimeout(() => { refreshTimer = undefined; try { refreshWidgetNow(); } catch { /* closed */ } }, WIDGET_REFRESH_COALESCE_MS);
    refreshTimer.unref?.();
  };

  const clearIdleTimer = (c: LiveSubagent) => { if (c.idleTimer) { clearTimeout(c.idleTimer); c.idleTimer = undefined; } };
  const armIdleTimer = (c: LiveSubagent) => {
    clearIdleTimer(c);
    if (config.idleTimeoutMs <= 0 || c.stopping || c.closed) return;
    c.idleTimer = setTimeout(() => { if (!c.stopping && !c.closed && c.status === "idle") void stopChild(c, "idle_timeout"); }, config.idleTimeoutMs);
    c.idleTimer.unref?.();
  };

  const sendRpc = (c: LiveSubagent, command: Record<string, unknown>, timeoutMs: number): Promise<unknown> => {
    if (c.closed || c.stopping || !c.proc.stdin || c.proc.stdin.destroyed) {
      return Promise.reject(new Error(`Subagent ${c.ref} process is not writable.`));
    }
    const id = `req-${++c.nextReqId}`;
    const payload = `${JSON.stringify({ id, ...command })}\n`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        c.pendingRequests.delete(id);
        reject(new Error(`Timed out waiting for RPC response to ${String(command.type)}.`));
      }, timeoutMs);
      c.pendingRequests.set(id, { resolve, reject, timer });
      try { c.proc.stdin!.write(payload, "utf8"); }
      catch (err) { clearTimeout(timer); c.pendingRequests.delete(id); reject(err instanceof Error ? err : new Error(String(err))); }
    });
  };

  const stopChild = (c: LiveSubagent, reason: string): Promise<void> => {
    if (c.closed) return Promise.resolve();
    if (c.stopPromise) return c.stopPromise;
    c.stopping = true;
    c.stopReason = reason;
    clearIdleTimer(c);
    c.stopPromise = new Promise<void>((resolve) => {
      const killLater = (sig: NodeJS.Signals, delay: number) => {
        const t = setTimeout(() => { if (!c.closed) { try { c.proc.kill(sig); } catch { /* ignore */ } } }, delay);
        t.unref?.();
        return t;
      };
      const term = killLater("SIGTERM", SHUTDOWN_SIGTERM_DELAY_MS);
      const kill = killLater("SIGKILL", SHUTDOWN_SIGTERM_DELAY_MS + SHUTDOWN_SIGKILL_DELAY_MS);
      c.closeWaiters.push(() => { clearTimeout(term); clearTimeout(kill); resolve(); });
      try { c.proc.stdin?.end(); } catch { /* ignore */ }
    });
    return c.stopPromise;
  };

  const killAllChildrenSync = () => {
    for (const c of activeList()) {
      c.stopping = true;
      clearIdleTimer(c);
      cleanupTempPrompt(c.tmpPromptPath, c.tmpPromptDir);
      if (!c.closed) { try { c.proc.kill("SIGTERM"); } catch { /* ignore */ } }
    }
    children.clear();
    startingChildren.clear();
  };

  const stopAllChildrenAsync = async (reason: string) => {
    const active = activeList();
    if (!active.length) return;
    await Promise.all(active.map((c) => stopChild(c, reason)));
    refreshWidgetNow();
  };

  const deliverResultToParent = (c: LiveSubagent, status: "idle" | "error", rawBody: string) => {
    const tokens = c.usage.contextTokens || c.usage.input + c.usage.output;
    let text = rawBody.trim() || (status === "error" ? "Subagent failed without output." : "(no output)");
    let fullOutputPath: string | undefined;
    if (config.maxResultBytes > 0) {
      const buf = Buffer.from(text, "utf8");
      if (buf.length > config.maxResultBytes) {
        const previewBytes = Math.min(4096, Math.floor(config.maxResultBytes / 2));
        try { fullOutputPath = writeOversizedResult(c.ref, text); } catch { /* still deliver preview */ }
        text = [
          "<persisted-output>",
          `Subagent output too large (${formatSize(buf.length)}). ${fullOutputPath ? `Full output saved to: ${fullOutputPath}` : "Could not save full output."}`,
          "", `Preview (first ${formatSize(previewBytes)}):`, sliceUtf8Start(buf, previewBytes).trimEnd(), "...", "</persisted-output>",
        ].join("\n");
      }
    }
    const details: SubagentResultDetails = {
      ref: c.ref, name: c.name, ...(c.type ? { type: c.type } : {}), status, turns: c.usage.turns, tokens,
      ...(c.model ? { model: c.model } : {}), text, ...(fullOutputPath ? { fullOutputPath } : {}),
    };
    try {
      pi.sendMessage<SubagentResultDetails>(
        { customType: SUBAGENT_RESULT_TYPE, content: formatSubagentResultXml(details, text), display: true, details },
        { triggerTurn: true, deliverAs: "steer" },
      );
    } catch { /* parent may be closing */ }
  };

  const handleRpcRecord = (c: LiveSubagent, rec: Record<string, unknown>) => {
    switch (rec.type) {
      case "response": {
        if (typeof rec.id !== "string") return;
        const p = c.pendingRequests.get(rec.id);
        if (!p) return;
        c.pendingRequests.delete(rec.id);
        clearTimeout(p.timer);
        if (rec.success === true) p.resolve(rec.data);
        else p.reject(new Error(typeof rec.error === "string" ? rec.error : "RPC command failed"));
        return;
      }
      case "extension_ui_request":
        if (typeof rec.id === "string" && typeof rec.method === "string" && BLOCKING_UI_METHODS.has(rec.method) && c.proc.stdin && !c.proc.stdin.destroyed) {
          try { c.proc.stdin.write(`${JSON.stringify({ type: "extension_ui_response", id: rec.id, cancelled: true })}\n`, "utf8"); } catch { /* ignore */ }
        }
        return;
      case "agent_start":
        clearIdleTimer(c);
        if (!c.turnRunStarted) { c.turnLastText = ""; c.turnError = c.turnStopReason = undefined; beginRun(c); }
        c.status = "running";
        c.turnRunStarted = true;
        refreshWidget();
        return;
      case "tool_execution_start":
        if (typeof rec.toolName === "string") { c.currentTool = formatToolBrief(rec.toolName, rec.args); refreshWidget(); }
        return;
      case "tool_execution_end":
        c.currentTool = undefined;
        refreshWidget();
        return;
      case "message_end": {
        const msg = rec.message && typeof rec.message === "object" ? (rec.message as Record<string, unknown>) : undefined;
        if (!msg || msg.role !== "assistant") return;
        c.usage.turns += 1;
        const u = msg.usage && typeof msg.usage === "object" ? (msg.usage as Record<string, unknown>) : undefined;
        if (u) {
          if (typeof u.input === "number") c.usage.input += u.input;
          if (typeof u.output === "number") c.usage.output += u.output;
          if (typeof u.totalTokens === "number" && u.totalTokens > 0) c.usage.contextTokens = u.totalTokens;
        }
        if (typeof msg.model === "string" && typeof msg.provider === "string") c.model = `${msg.provider}/${msg.model}`;
        const text = extractAssistantText(msg);
        if (text) c.turnLastText = text;
        if (typeof msg.stopReason === "string") c.turnStopReason = msg.stopReason;
        if (msg.stopReason === "error") c.turnError = typeof msg.errorMessage === "string" ? msg.errorMessage : "Model returned an error";
        else if (msg.stopReason && msg.stopReason !== "aborted") c.turnError = undefined;
        refreshWidget();
        return;
      }
      case "agent_settled": {
        const wasRunning = c.turnRunStarted;
        finishRun(c);
        c.status = "idle";
        c.currentTool = undefined;
        c.turnRunStarted = false;
        if (wasRunning && children.get(c.id) === c) persistRegistry(c);
        refreshWidgetNow();
        if (c.stopping || !wasRunning) return;
        const aborted = rec.aborted === true || c.turnStopReason === "aborted";
        if (c.turnError) deliverResultToParent(c, "error", [`Error: ${c.turnError}`, ...(c.turnLastText ? ["", c.turnLastText] : [])].join("\n"));
        else if (aborted) deliverResultToParent(c, "error", ["Subagent run was aborted.", ...(c.turnLastText ? ["", c.turnLastText] : [])].join("\n"));
        else deliverResultToParent(c, "idle", c.turnLastText);
        armIdleTimer(c);
      }
    }
  };

  const resolveChildByRef = (queryRaw: string): LiveSubagent => {
    const query = queryRaw.trim().replace(/^\[([a-zA-Z0-9-]+)\]$/, "$1");
    if (!query) throw new Error("Provide a non-empty subagent `ref`.");
    const active = activeList().filter((c) => c.id);
    const q = query.toLowerCase();
    const matches = active.filter((c) => c.ref.toLowerCase() === q || c.id === query);
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) throw new Error(`Ambiguous ref "${query}". Use full id: ${matches.map((c) => c.id).join(", ")}`);
    const liveRefs = active.map((c) => `${c.ref} (${c.name})`).join(", ");
    throw new Error(liveRefs ? `No live subagent matches "${query}". Live subagents: ${liveRefs}` : `No live subagent matches "${query}". No subagents are currently running.`);
  };

  const formatSubagentsList = (): string => {
    const list = allSubagents(getValidatedDormant(Infinity, true));
    if (!list.length) return "No subagents spawned by this session.";
    return [
      `Subagents (${children.size}/${config.maxSubagents} live):`,
      ...list.map((c) => {
        const p = projectSubagent(c);
        return `- ${[
          p.ref, p.status, JSON.stringify(p.name), c.cwd,
          ...(p.type ? [`type=${p.type}`] : []), ...(p.model ? [`model=${p.model}`] : []),
          ...(p.turns > 0 ? [`turns=${p.turns}`] : []), ...(p.tokens > 0 ? [`ctx=${formatTokens(p.tokens)}`] : []),
          ...(p.currentTool ? [`tool=${JSON.stringify(p.currentTool)}`] : []),
        ].join(" | ")}`;
      }),
    ].join("\n");
  };

  const clearTemplateMcp = () => {
    for (const name of registeredTemplateMcp) { try { pi.unregisterMcpServer(name); } catch { /* ignore */ } }
    registeredTemplateMcp.clear();
  };

  const attachChildStreams = (c: LiveSubagent, proc: ChildProcess, isRegistered: () => boolean) => {
    let stdoutFrameFailed = false;
    const stdout = attachLineReader(proc.stdout, {
      maxBytes: MAX_RPC_LINE_BYTES,
      onLine: (rawLine) => {
        if (!rawLine.trim()) return;
        try {
          const parsed = JSON.parse(rawLine) as unknown;
          if (parsed && typeof parsed === "object") handleRpcRecord(c, parsed as Record<string, unknown>);
        } catch { /* ignore non-JSON */ }
      },
      onOverflow: () => {
        stdoutFrameFailed = true;
        if (c.stopping) return;
        const report = children.get(c.id) === c && c.pendingRequests.size === 0;
        void stopChild(c, "oversized_rpc_frame");
        if (report) deliverResultToParent(c, "error", RPC_LINE_TOO_LARGE);
      },
    });
    proc.stderr?.setEncoding("utf8");
    proc.stderr?.on("data", (chunk: string) => {
      c.stderr += chunk;
      if (c.stderr.length > MAX_STDERR_BYTES * 2) c.stderr = c.stderr.slice(-MAX_STDERR_BYTES);
    });
    const rejectPending = (err: Error) => {
      for (const p of c.pendingRequests.values()) { clearTimeout(p.timer); p.reject(err); }
      c.pendingRequests.clear();
    };
    proc.on("error", rejectPending);
    proc.stdin?.on("error", rejectPending);

    let exitStdioTimer: ReturnType<typeof setTimeout> | undefined;
    proc.once("exit", () => {
      exitStdioTimer = setTimeout(() => { proc.stdout?.destroy(); proc.stderr?.destroy(); }, EXIT_STDIO_GRACE_MS);
      exitStdioTimer.unref?.();
    });
    proc.on("close", (code, termSignal) => {
      if (exitStdioTimer) clearTimeout(exitStdioTimer);
      stdout.detach();
      c.closed = true;
      for (const release of c.closeWaiters.splice(0)) release();
      if (!stdoutFrameFailed) { try { stdout.reader.flush(); } catch { /* closing */ } }
      stdout.reader.stop();
      clearIdleTimer(c);
      cleanupTempPrompt(c.tmpPromptPath, c.tmpPromptDir);

      const exitReason = c.stopReason === "oversized_rpc_frame" ? RPC_LINE_TOO_LARGE
        : termSignal ? `Subagent terminated by signal ${termSignal}` : `Subagent exited with code ${code ?? "unknown"}`;
      const stderrText = formatStderr(c);
      if (c.pendingRequests.size) rejectPending(new Error(`${exitReason}${stderrText ? `\n${stderrText}` : ""}`));

      const wasStarting = startingChildren.delete(c);
      if (children.get(c.id) === c) {
        children.delete(c.id);
        finishRun(c);
        const entry = persistRegistry(c);
        if (entry && hasSessionFile(entry.sessionFile)) dormant.set(entry.id, { ...entry, status: "stopped" });
        invalidateDormantCache();
      }
      try { refreshWidgetNow(); } catch { /* closing */ }
      if (!c.stopping && !wasStarting && isRegistered() && (code !== 0 || termSignal !== null || c.turnRunStarted)) {
        deliverResultToParent(c, "error", [exitReason, ...(stderrText ? ["", `stderr:\n${stderrText}`] : [])].join("\n"));
      }
    });
  };

  pi.on("session_start", async (_event, ctx) => {
    await stopAllChildrenAsync("session_restart");
    clearTemplateMcp();
    clearRefreshTimer();
    if (process.env.PI_NO_MCP !== "1" && process.env.PI_SUBAGENT_MCP_FILES) {
      let mcpFiles: string[] = [];
      try {
        const parsed = JSON.parse(process.env.PI_SUBAGENT_MCP_FILES);
        if (Array.isArray(parsed)) mcpFiles = parsed.filter((e): e is string => typeof e === "string" && !!e.trim());
      } catch { /* ignore malformed env */ }
      const baseDir = getAgentDir();
      for (const rawFile of mcpFiles) {
        const { servers, error } = readTemplateMcpServers(resolveUserPath(rawFile, baseDir), baseDir);
        if (error && ctx.hasUI) ctx.ui.notify(`subagent: ${error}`, "warning");
        for (const [name, rawCfg] of Object.entries(servers)) {
          if (!rawCfg || typeof rawCfg !== "object") continue;
          try {
            pi.registerMcpServer(name, { ...rawCfg, exposure: rawCfg.exposure ?? "deferred" } as Parameters<typeof pi.registerMcpServer>[1]);
            registeredTemplateMcp.add(name);
          } catch (err) {
            if (ctx.hasUI) ctx.ui.notify(`subagent: failed to register MCP "${name}": ${errMessage(err)}`, "warning");
          }
        }
      }
    }
    disposed = false;
    currentCtx = ctx;
    canonicalSessionCwd = resolveWorkingDirectory(ctx.cwd);
    if (configLoadedForStartup) configLoadedForStartup = false; else config = loadConfig();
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
    invalidateDormantCache();
    cachedAgentsSectionKey = cachedAgentsSection = cachedSubagentIdentityKey = cachedSubagentIdentity = null;
    if (!exitHook) { exitHook = () => killAllChildrenSync(); process.once("exit", exitHook); }
    refreshWidgetNow();
  });

  pi.on("session_shutdown", async () => {
    disposed = true;
    clearRefreshTimer();
    clearTemplateMcp();
    if (exitHook) { process.removeListener("exit", exitHook); exitHook = null; }
    await stopAllChildrenAsync("parent_shutdown");
    currentCtx = null;
  });

  pi.on("before_agent_start", (event, ctx) => {
    currentCtx = ctx;
    const sessionId = ctx.sessionManager.getSessionId();
    if (process.env.PI_SUBAGENT_NO_PROJECT_CONTEXT === "1") event.systemPromptOptions.contextFiles = [];
    if (parentSessionIdEnv) {
      if (cachedSubagentIdentityKey !== sessionId || cachedSubagentIdentity === null) {
        cachedSubagentIdentityKey = sessionId;
        cachedSubagentIdentity = buildSubagentIdentitySection(shortRef(sessionId));
      }
      event.systemPromptOptions.sections.subagent = cachedSubagentIdentity;
    }
    const active = pi.getActiveTools();
    if (canSpawn && (active.includes("agent_spawn") || active.includes("tool_search"))) {
      const key = `${sessionId}\0${ctx.cwd}`;
      if (cachedAgentsSectionKey !== key || cachedAgentsSection === null) {
        cachedAgentsSectionKey = key;
        cachedAgentsSection = buildAgentsSection(ctx, pi, config, discoverTemplates(ctx.cwd));
      }
      event.systemPromptOptions.sections.agents = cachedAgentsSection;
    } else delete event.systemPromptOptions.sections.agents;
  });

  pi.registerMessageRenderer<SubagentResultDetails>(SUBAGENT_RESULT_TYPE, (message, { expanded }, theme) => {
    const d = message.details;
    const displayBody = sanitizeDisplayText(d?.text ?? extractMessageText(message.content));
    const header = d
      ? `${theme.fg("accent", "[subagent]")} ${theme.fg("toolTitle", d.ref)} ${theme.fg("muted", d.name)} ${theme.fg(d.status === "error" ? "error" : "success", `(${d.status})`)} ${theme.fg("dim", `${d.turns}t ${formatTokens(d.tokens)}`)}`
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
    const preview = lines.length > COLLAPSED_RESULT_LINES
      ? `${lines.slice(0, COLLAPSED_RESULT_LINES).join("\n")}\n${theme.fg("muted", `... (+${lines.length - COLLAPSED_RESULT_LINES} lines, Ctrl+O to expand)`)}`
      : displayBody;
    box.addChild(new Text(`${header}\n${preview}`, 0, 0));
    return box;
  });

  if (!canSpawn) return;

  pi.registerCommand("subagents", {
    description: "List subagents or stop a live subagent (/subagents [stop <ref|all>])",
    handler: async (args, ctx) => {
      currentCtx = ctx;
      const trimmed = args.trim();
      if (!trimmed || trimmed === "list") { ctx.ui.notify(formatSubagentsList(), "info"); return; }
      const [cmd, target] = trimmed.split(/\s+/);
      if (cmd !== "stop") { ctx.ui.notify("Usage: /subagents [list | stop <ref|all>]", "warning"); return; }
      if (!target) { ctx.ui.notify("Usage: /subagents stop <ref|all>", "warning"); return; }
      if (target === "all") {
        const count = activeList().length;
        await stopAllChildrenAsync("user_command");
        ctx.ui.notify(count > 0 ? `Stopped ${count} subagent(s).` : "No live subagents to stop.", "info");
        return;
      }
      try {
        const c = resolveChildByRef(target);
        await stopChild(c, "user_command");
        ctx.ui.notify(`Stopped subagent ${c.ref} (${c.name}).`, "info");
      } catch (err) { ctx.ui.notify(errMessage(err), "warning"); }
    },
  });

  const promptChild = async (c: LiveSubagent, message: string, streamingBehavior: DeliveryMode) => {
    clearIdleTimer(c);
    try {
      const res = (await sendRpc(c, { type: "prompt", message, streamingBehavior }, config.startupTimeoutMs)) as { disposition?: string } | undefined;
      if (c.status === "starting") {
        c.status = res?.disposition === "handled" ? "idle" : "running";
        if (c.status === "running") beginRun(c);
        refreshWidget();
      }
      return res?.disposition;
    } finally { if (c.status === "idle") armIdleTimer(c); }
  };

  const startChild = async (
    ctx: ExtensionContext,
    session: SubagentSession & { turns?: number; tokens?: number },
    template: AgentTemplate | undefined,
    trustFlag: TrustFlag,
    prompt: string,
    streamingBehavior: DeliveryMode,
    signal?: AbortSignal,
  ): Promise<LiveSubagent> => {
    if (disposed || signal?.aborted) throw new Error("Subagent startup was aborted.");
    if (children.size + startingChildren.size >= config.maxSubagents) {
      throw new Error(`Max live subagents (${config.maxSubagents}) reached. Stop one via agent_stop first. Live: ${[...children.values()].map((c) => `${c.ref} (${c.status})`).join(", ")}`);
    }
    const useMcp = template?.mcp ?? (template?.mcpFiles?.length ? true : undefined) ?? session.mcp ?? config.mcp;
    const useSkills = template?.skills ?? session.skills ?? config.skills;
    const { args, env } = buildChildLaunchSpec(ctx, session, template, trustFlag, useMcp, useSkills, currentDepth + 1, config.maxDepth);

    let child: LiveSubagent | undefined;
    let createdSessionFile: string | undefined;
    let tmpPrompt: { dir: string; filePath: string } | undefined;
    let registered = false;
    try {
      const parentFile = ctx.sessionManager.getSessionFile();
      if (!session.sessionFile && parentFile) {
        // Seed header so filename matches session ID and early stops remain resumable.
        const header = SessionManager.inMemory(session.cwd).getHeader();
        if (!header) throw new Error("Could not create a subagent session header.");
        const sessionDir = getSubagentsDir(parentFile);
        fs.mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
        createdSessionFile = path.join(sessionDir, `${header.id}.jsonl`);
        fs.writeFileSync(createdSessionFile, `${JSON.stringify(header)}\n`, { flag: "wx", mode: 0o600 });
        session = { ...session, id: header.id, ref: shortRef(header.id), sessionFile: createdSessionFile };
      }
      args.push(...(session.sessionFile ? ["--session", session.sessionFile] : ["--no-session"]));
      if (template?.systemPrompt) {
        tmpPrompt = writeTempPrompt(template.name, template.systemPrompt);
        args.push("--append-system-prompt", tmpPrompt.filePath);
      }
      const inv = getPiInvocation(args);
      const proc = spawn(inv.command, inv.args, { cwd: session.cwd, env, shell: false, stdio: ["pipe", "pipe", "pipe"] });
      const activeChild: LiveSubagent = {
        ...session, mcp: useMcp, skills: useSkills, proc, status: "starting",
        usage: { turns: session.turns ?? 0, input: 0, output: 0, contextTokens: session.tokens ?? 0 },
        turnLastText: "", turnRunStarted: false, stderr: "", stopping: false,
        tmpPromptPath: tmpPrompt?.filePath, tmpPromptDir: tmpPrompt?.dir,
        pendingRequests: new Map(), nextReqId: 0, closeWaiters: [], closed: false,
      };
      child = activeChild;
      startingChildren.add(activeChild);
      attachChildStreams(activeChild, proc, () => registered);

      const onSpawnAbort = () => { void stopChild(activeChild, "spawn_aborted"); };
      signal?.addEventListener("abort", onSpawnAbort, { once: true });
      try {
        const state = (await sendRpc(activeChild, { type: "get_state" }, config.startupTimeoutMs)) as {
          sessionId?: unknown; sessionFile?: unknown; model?: { provider?: unknown; id?: unknown }; thinkingLevel?: unknown;
        } | undefined;
        if (disposed || activeChild.closed || activeChild.stopping || signal?.aborted) throw new Error("Subagent spawn was aborted.");
        const childSessionId = typeof state?.sessionId === "string" ? state.sessionId.trim() : "";
        if (!childSessionId) throw new Error("Subagent RPC get_state did not return a sessionId.");
        if (session.sessionFile && (childSessionId !== session.id || state?.sessionFile !== session.sessionFile)) {
          throw new Error(`Subagent ${session.ref} opened an unexpected session.`);
        }
        if (!activeChild.id) { activeChild.id = childSessionId; activeChild.ref = shortRef(childSessionId); }
        if (state?.model && typeof state.model.provider === "string" && typeof state.model.id === "string") {
          activeChild.model = `${state.model.provider}/${state.model.id}`;
        }
        if (typeof state?.thinkingLevel === "string") activeChild.thinking = state.thinkingLevel;

        startingChildren.delete(activeChild);
        dormant.delete(activeChild.id);
        invalidateDormantCache();
        children.set(activeChild.id, activeChild);
        registered = true;
        persistRegistry(activeChild);
        refreshWidgetNow();
        await promptChild(activeChild, prompt, streamingBehavior);
        if (disposed || activeChild.closed || activeChild.stopping || signal?.aborted) throw new Error("Subagent startup was aborted.");
        return activeChild;
      } finally { signal?.removeEventListener("abort", onSpawnAbort); }
    } catch (err) {
      if (child) await stopChild(child, "spawn_failed");
      else cleanupTempPrompt(tmpPrompt?.filePath, tmpPrompt?.dir);
      if (!registered && createdSessionFile) safeUnlink(createdSessionFile);
      throw err;
    } finally { if (child) startingChildren.delete(child); }
  };

  const reviveChild = (ctx: ExtensionContext, record: DormantSubagent, message: string, mode: DeliveryMode, signal?: AbortSignal) => {
    const cwd = resolveWorkingDirectory(record.cwd);
    if (!cwd) throw new Error(`Cannot revive subagent ${record.ref}: working directory no longer exists or is not a directory: ${record.cwd}`);
    const headerCwd = validateRevivalSession(record, cwd);
    const template = record.type === undefined ? undefined : discoverTemplates(cwd).find((t) => t.name === record.type);
    if (record.type !== undefined && !template) throw new Error(`Cannot revive subagent ${record.ref}: template "${record.type}" is no longer available.`);
    // Only inherit approval when saved paths are canonical.
    const trustFlag = cwd === record.cwd && cwd === headerCwd && canonicalSessionCwd === resolveWorkingDirectory(ctx.cwd)
      ? getChildTrustFlag(ctx, cwd) : "--no-approve";
    config = loadConfig();
    let alreadyLive = false;
    pi.events.emit("pi-door:agent-bus-live-id", { id: record.id, match: () => { alreadyLive = true; } });
    if (alreadyLive) throw new Error(`Cannot revive subagent ${record.ref}: session id:${record.id} already has a live peer.`);
    return startChild(ctx, { ...record, cwd }, template, trustFlag, message, mode, signal);
  };

  const sendToSubagent = async (id: string, message: string, mode: DeliveryMode, signal?: AbortSignal) => {
    if (!message.trim()) throw new Error("Subagent message must be non-empty.");
    const ctx = currentCtx;
    if (!ctx || disposed || signal?.aborted) throw new Error("Subagent send was aborted.");
    const pending = reviving.get(id);
    let live = pending ? await pending : children.get(id);
    if (live && (live.stopping || live.closed || live.proc.exitCode !== null || live.proc.signalCode !== null)) {
      await stopChild(live, "agent_send_restart");
      live = undefined;
    }
    const replacement = reviving.get(id);
    live ??= replacement ? await replacement : children.get(id);
    if (disposed || signal?.aborted) throw new Error("Subagent send was aborted.");
    if (live) {
      const delivered = (await promptChild(live, message, mode)) === "queued" ? "queued" : "triggered";
      return {
        content: [{ type: "text" as const, text: `Delivered to ${live.ref} (${delivered}, mode=${mode}).` }],
        details: { to: live.ref, delivered, mode },
      };
    }
    const record = dormant.get(id);
    if (!record) throw new Error(`Subagent ${id} has no resumable session.`);
    let revival: Promise<LiveSubagent>;
    try { revival = reviveChild(ctx, record, message, mode, signal); }
    catch (err) { invalidateDormantCache(); throw err; }
    reviving.set(id, revival);
    try {
      const child = await revival;
      return {
        content: [{ type: "text" as const, text: `Revived subagent ${child.ref} (${child.name}), status=${child.status}.` }],
        details: { to: child.ref, delivered: "triggered", mode, revived: true },
      };
    } catch (err) { invalidateDormantCache(); throw err; }
    finally { reviving.delete(id); }
  };

  pi.events.on("pi-door:subagent-target", (data) => {
    if (disposed) return;
    const publish = data as (target: {
      id: string; ref: string; name: string; reviving: boolean;
      send: (message: string, mode: DeliveryMode, signal?: AbortSignal) => ReturnType<typeof sendToSubagent>;
    }) => void;
    for (const { id, ref, name } of [...children.values(), ...dormant.values()]) {
      publish({ id, ref, name, reviving: reviving.has(id), send: (msg, mode, sig) => sendToSubagent(id, msg, mode, sig) });
    }
  });

  pi.events.on("pi-door:subagent-list-dormant", (data) => {
    if (disposed) return;
    const payload = typeof data === "function"
      ? { publish: data as PublishDormant, limit: Infinity, onOverflow: undefined }
      : (data as { publish: PublishDormant; limit?: number; onOverflow?: (count: number) => void });
    const list = getValidatedDormant(Infinity, true);
    const emitCount = Math.min(list.length, payload.limit ?? Infinity);
    for (let i = 0; i < emitCount; i++) {
      const c = list[i];
      payload.publish({ ref: c.ref, title: c.name, cwd: c.cwd, role: c.type });
    }
    if (list.length > emitCount) payload.onOverflow?.(list.length - emitCount);
  });

  pi.events.on("pi-door:list-active-work", (data) => {
    if (disposed) return;
    const report = data as (item: { kind: "subagent" | "background"; label: string }) => void;
    for (const c of children.values()) {
      if (c.status === "starting" || c.status === "running") report({ kind: "subagent", label: `${c.name} (${c.ref}, ${c.status})` });
    }
  });

  pi.registerTool({
    name: "agent_spawn",
    label: "agent_spawn",
    description:
      'Spawn a background subagent in an isolated context and return its `ref` immediately. It starts with no parent history - include all required context, paths, and criteria in `prompt`. Each turn\'s final output is pushed as `<subagent_result ref="...">` and the subagent stays `idle` on the agent bus. Continue or steer it via `agent_send` with its `ref`; abort early via `agent_stop`.',
    exposure: "direct",
    executionMode: "parallel",
    parameters: Type.Object({
      name: Type.String({ description: "Short task name (3-5 words) shown in status and agent_list" }),
      prompt: Type.String({ description: "Self-contained task prompt with all needed context, paths, and constraints" }),
      type: Type.Optional(Type.String({ description: "Template name from <agents>. Omit for a default subagent" })),
      model: Type.Optional(Type.String({ description: "Model or alias from <agents>. Omit for default subagent model" })),
      thinking: Type.Optional(StringEnum(THINKING_LEVELS, { description: "Thinking level override. Omit to inherit current level" })),
      cwd: Type.Optional(Type.String({ description: "Working directory (absolute, ~/, or relative to current cwd). Omit to inherit current cwd" })),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      currentCtx = ctx;
      config = loadConfig();
      if (signal?.aborted) throw new Error("Subagent spawn was aborted.");
      const cleanName = sanitizeLabel(params.name);
      if (!cleanName) throw new Error("`name` must be non-empty.");
      if (!params.prompt.trim()) throw new Error("`prompt` must be non-empty.");

      const requestedCwd = params.cwd?.trim() ? resolveUserPath(params.cwd.trim(), ctx.cwd) : path.resolve(ctx.cwd);
      const effectiveCwd = resolveWorkingDirectory(requestedCwd);
      if (!effectiveCwd) throw new Error(`Working directory does not exist or is not a directory: ${requestedCwd}`);

      const templates = discoverTemplates(effectiveCwd);
      let template: AgentTemplate | undefined;
      if (params.type?.trim()) {
        const req = params.type.trim();
        template = templates.find((t) => t.name === req);
        if (!template) throw new Error(`Unknown subagent template "${req}". Available templates: ${templates.map((t) => t.name).join(", ") || "none"}`);
      }

      const rawModel = params.model?.trim() || template?.model || config.defaultModel;
      const model = (rawModel ? (config.modelAliases[rawModel] ?? rawModel) : undefined)
        ?? (ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined);
      const explicitThinking = (typeof params.thinking === "string" ? params.thinking : undefined) ?? template?.thinking;
      const thinking: string | undefined = explicitThinking
        ?? (model && splitModelThinkingSuffix(model).hasSuffix ? undefined : ctx.thinkingLevel);

      const c = await startChild(ctx, {
        id: "", ref: "pending", name: cleanName, type: template?.name,
        cwd: effectiveCwd, model, thinking, startedAt: Date.now(), activeMs: 0,
      }, template, getChildTrustFlag(ctx, effectiveCwd), params.prompt, "steer", signal);

      const meta = [
        `ref=${c.ref}`, `name=${JSON.stringify(c.name)}`, `status=${c.status}`,
        ...(c.type ? [`type=${c.type}`] : []), ...(c.model ? [`model=${c.model}`] : []),
        ...(c.thinking ? [`thinking=${c.thinking}`] : []), `cwd=${c.cwd}`,
      ];
      return {
        content: [{ type: "text", text: `Spawned subagent (${meta.join(", ")}). Result is pushed as <subagent_result>.` }],
        details: { id: c.id, ref: c.ref, name: c.name, type: c.type, model: c.model, thinking: c.thinking, cwd: c.cwd, status: c.status },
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
      ref: Type.Optional(Type.String({ description: "Subagent ref returned by agent_spawn (omit when all=true)" })),
      all: Type.Optional(Type.Boolean({ description: "Stop all live subagents spawned by this session" })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      currentCtx = ctx;
      if (params.all) {
        const targets = activeList();
        if (!targets.length) return { content: [{ type: "text", text: "No live subagents to stop." }], details: { stopped: [] } };
        await stopAllChildrenAsync("agent_stop_all");
        const refs = targets.map((c) => c.ref);
        return { content: [{ type: "text", text: `Stopped ${refs.length} subagent(s): ${refs.join(", ")}.` }], details: { stopped: refs } };
      }
      if (!params.ref?.trim()) throw new Error("Provide `ref` or set `all: true`.");
      const c = resolveChildByRef(params.ref);
      await stopChild(c, "agent_stop");
      return { content: [{ type: "text", text: `Stopped subagent ${c.ref} (${c.name}).` }], details: { stopped: [c.ref] } };
    },
  });
}
