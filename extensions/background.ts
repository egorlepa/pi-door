import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  type AgentToolResult,
  type AgentToolUpdateCallback,
  type BashToolDetails,
  createBashToolDefinition,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  type ExtensionAPI,
  type ExtensionContext,
  formatSize,
  getAgentDir,
  getShellConfig,
  SettingsManager,
  type TruncationResult,
  truncateTail,
} from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import {
  clip,
  escapeXmlAttr,
  readBoundedInt,
  readBoundedNumber,
  safeUnlink,
  sliceUtf8Start,
  utf8CompleteLength,
  xmlAttrs,
} from "./lib/utils.ts";

const CONFIG_FILENAME = "background.json";
const STATUS_KEY = "background";
const DATA_STATUS_KEY = "background_data";
const EVENT_MESSAGE_TYPE = "background-task-event";
const STATE_MESSAGE_TYPE = "background-state";

const MAX_TIMEOUT_MS = 2_147_483_647;
const MAX_TIMEOUT_SECONDS = Math.floor(MAX_TIMEOUT_MS / 1000);
const BASH_UPDATE_THROTTLE_MS = 100;
const EXIT_STDIO_GRACE_MS = 150;
const STRUCTURED_OUTPUT_MAX_BYTES = 1024 * 1024;
const MAX_FINISHED_HISTORY = 50;
const SHUTDOWN_CLEANUP_TIMEOUT_MS = 2000;
const MONITOR_STDERR_RING_BYTES = 4096;
const COMPACT_FLUSH_MAX_ATTEMPTS = 500;
const DEFAULT_SYSTEM_HINT = "For live shell streams or polling external state, use `monitor`.";

const DEFAULT_CONFIG = {
  autoBackgroundSeconds: 60,
  backgroundDefaultTimeoutSeconds: 1800,
  startupGraceMs: 1000,
  monitorDefaultTimeoutSeconds: 300,
  monitorMaxTimeoutSeconds: 3600,
  monitorBatchMs: 200,
  monitorMaxEventBytes: 4096,
  monitorFirehoseWindowMs: 30_000,
  monitorFirehoseMaxEvents: 10,
  notificationTailBytes: 2048,
  maxLogBytes: 50 * 1024 * 1024,
  systemHint: undefined as string | false | undefined,
};
type BackgroundConfig = typeof DEFAULT_CONFIG;
type NumericConfigKey = Exclude<keyof BackgroundConfig, "systemHint" | "monitorDefaultTimeoutSeconds">;

const CONFIG_BOUNDS: ReadonlyArray<readonly [NumericConfigKey, number, number, boolean]> = [
  ["autoBackgroundSeconds", 0, MAX_TIMEOUT_SECONDS, false],
  ["backgroundDefaultTimeoutSeconds", 0, MAX_TIMEOUT_SECONDS, false],
  ["startupGraceMs", 0, 10_000, false],
  ["monitorMaxTimeoutSeconds", 10, MAX_TIMEOUT_SECONDS, false],
  ["monitorBatchMs", 50, 10_000, false],
  ["monitorMaxEventBytes", 256, 65_536, true],
  ["monitorFirehoseWindowMs", 1000, 600_000, false],
  ["monitorFirehoseMaxEvents", 1, 1000, true],
  ["notificationTailBytes", 256, 32_768, true],
  ["maxLogBytes", 64 * 1024, 1024 * 1024 * 1024, true],
];

type ShellDetails = BashToolDetails & Record<string, unknown>;
type TaskKind = "bash" | "monitor";
type TaskEndReason = "completed" | "failed" | "timed_out" | "rate_limited" | "stopped" | "error";

interface BackgroundEventDetails {
  id: string; kind: TaskKind; event: "exit" | "stdout" | "ended";
  description?: string; command: string; status?: TaskEndReason; exitCode?: number | null;
  elapsedSeconds: number; logPath: string; logCapped?: boolean; logError?: string;
  preview?: string; summary?: string;
}

interface FinishedTaskRecord {
  id: string; kind: TaskKind; command: string; description?: string; logPath: string;
  status: TaskEndReason; logError?: string; logCapped?: boolean; exitCode: number | null; elapsedSeconds: number;
}

interface MonitorStdoutBuffer { chunks: Buffer[]; bytes: number; truncated: boolean; }
interface ProcessLifecycleState { exited: boolean; exitCode: number | null; stdoutEnded: boolean; stderrEnded: boolean; }

interface LiveTask extends ProcessLifecycleState {
  id: string; kind: TaskKind; command: string; description?: string; cwd: string;
  child: ChildProcess; pid: number; startedAt: number; logPath: string; log: TaskLog;
  timeoutSeconds?: number; deadlineAt?: number;
  timeoutTimer?: ReturnType<typeof setTimeout>;
  batchTimer?: ReturnType<typeof setTimeout>;
  stoppedByUser: boolean; ended: boolean; endReason?: TaskEndReason;
  tailRing: Buffer[]; tailRingBytes: number; tailRingLimit: number;
  monitorBuf: MonitorStdoutBuffer; eventTimestamps: number[];
  stderrRing: Buffer[]; stderrRingBytes: number;
  cleanupListeners?: () => void; finishing?: Promise<void>;
}

const roundTenths = (ms: number): number => Math.round(ms / 100) / 10;
const sanitizeOutput = (str: string): string => str.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\uFFF9-\uFFFB]/g, "");
const oneLineClip = (text: string, maxLen = 80): string => clip(text.replace(/\s+/g, " ").trim(), maxLen);
const formatXmlTag = (tag: string, attrs: ReadonlyArray<readonly [string, string | number | undefined]>, body: string) =>
  `<${tag} ${xmlAttrs(attrs)}>\n${body.replace(/<\/(background-notification|monitor-event|monitor-ended)>/g, "&lt;/$1>")}\n</${tag}>`;

function loadConfig(): BackgroundConfig {
  const configPath = path.join(getAgentDir(), CONFIG_FILENAME);
  if (!fs.existsSync(configPath)) return { ...DEFAULT_CONFIG };
  try {
    const raw = JSON.parse(fs.readFileSync(configPath, "utf8")) as Partial<BackgroundConfig>;
    const next: BackgroundConfig = { ...DEFAULT_CONFIG };
    for (const [key, min, max, isInt] of CONFIG_BOUNDS) {
      next[key] = isInt ? readBoundedInt(raw[key], DEFAULT_CONFIG[key], min, max) : readBoundedNumber(raw[key], DEFAULT_CONFIG[key], min, max);
    }
    next.monitorDefaultTimeoutSeconds = Math.min(
      readBoundedNumber(raw.monitorDefaultTimeoutSeconds, DEFAULT_CONFIG.monitorDefaultTimeoutSeconds, 1, next.monitorMaxTimeoutSeconds),
      next.monitorMaxTimeoutSeconds,
    );
    next.systemHint = raw.systemHint === false || typeof raw.systemHint === "string" ? raw.systemHint : undefined;
    return next;
  } catch { return { ...DEFAULT_CONFIG }; }
}

const resolveSystemHint = (c: BackgroundConfig): string | null =>
  c.systemHint === false ? null : typeof c.systemHint === "string" ? c.systemHint.trim() || null : DEFAULT_SYSTEM_HINT;

const createMonitorBuf = (): MonitorStdoutBuffer => ({ chunks: [], bytes: 0, truncated: false });

function appendMonitorStdout(buf: MonitorStdoutBuffer, chunk: Buffer, maxBytes: number): void {
  if (!chunk.length) return;
  const cap = maxBytes + 1;
  if (buf.bytes >= cap) { buf.truncated = true; return; }
  const rem = cap - buf.bytes;
  if (chunk.length > rem) { buf.chunks.push(chunk.subarray(0, rem)); buf.bytes += rem; buf.truncated = true; }
  else { buf.chunks.push(chunk); buf.bytes += chunk.length; }
}

function drainMonitorStdout(buf: MonitorStdoutBuffer, maxBytes: number, keepIncompleteTail: boolean) {
  const snapshot: MonitorStdoutBuffer = { chunks: buf.chunks, bytes: buf.bytes, truncated: buf.truncated };
  buf.chunks = []; buf.bytes = 0; buf.truncated = false;
  if (!snapshot.chunks.length) return { text: "", truncated: false, snapshot };
  const raw = snapshot.chunks.length === 1 ? snapshot.chunks[0] : Buffer.concat(snapshot.chunks, snapshot.bytes);
  const truncated = snapshot.truncated || raw.length > maxBytes;
  let ready = raw;
  if (!truncated && keepIncompleteTail) {
    const completeLen = utf8CompleteLength(raw);
    if (completeLen < raw.length) {
      const carry = raw.subarray(completeLen);
      buf.chunks = [carry]; buf.bytes = carry.length;
      ready = raw.subarray(0, completeLen);
    }
  }
  if (!ready.length && !truncated) return { text: "", truncated: false, snapshot };
  const text = sanitizeOutput(sliceUtf8Start(ready, maxBytes).replace(/\r\n/g, "\n")).trimEnd();
  return { text, truncated, snapshot: { chunks: [raw], bytes: raw.length, truncated } };
}

function sliceUtf8TailBuffer(buf: Buffer, maxBytes: number): Buffer {
  if (maxBytes <= 0 || !buf.length) return Buffer.alloc(0);
  let start = Math.max(0, buf.length - maxBytes);
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) start++;
  return start === 0 ? buf : buf.subarray(start);
}

const concatRing = (ring: Buffer[]): Buffer => !ring.length ? Buffer.alloc(0) : ring.length === 1 ? ring[0] : Buffer.concat(ring);
const sliceUtf8Tail = (buf: Buffer, maxBytes: number): string => {
  const sliced = sliceUtf8TailBuffer(buf, maxBytes);
  return sliced.length ? sliced.toString("utf8") : "";
};

function appendToRing(ring: Buffer[], currentBytes: number, chunk: Buffer, limitBytes: number): number {
  if (!chunk.length || limitBytes <= 0) return currentBytes;
  ring.push(chunk);
  let total = currentBytes + chunk.length;
  while (ring.length) {
    const first = ring[0];
    let skip = Math.min(first.length, Math.max(0, total - limitBytes));
    while (skip < first.length && (first[skip] & 0xc0) === 0x80) skip++;
    total -= skip;
    if (skip < first.length) { if (skip) ring[0] = first.subarray(skip); break; }
    ring.shift();
  }
  return total;
}

const ringToUtf8Tail = (ring: Buffer[], maxBytes: number): string =>
  ring.length ? sanitizeOutput(sliceUtf8Tail(concatRing(ring), maxBytes)) : "";

function formatElapsed(ms: number): string {
  const secs = Math.max(0, ms) / 1000;
  if (secs < 60) return `${secs.toFixed(1)}s`;
  const totalSecs = Math.round(secs);
  const mins = Math.floor(totalSecs / 60);
  const rem = totalSecs % 60;
  return rem === 0 ? `${mins}m` : `${mins}m${rem}s`;
}

const formatTaskTiming = (task: LiveTask, now = Date.now(), nowPerf = performance.now()) => ({
  elapsed: formatElapsed(now - task.startedAt),
  remaining: task.deadlineAt !== undefined ? formatElapsed(Math.max(0, task.deadlineAt - nowPerf)) : undefined,
});

function resolveExitCode(code: number | null, signal: NodeJS.Signals | null): number {
  if (code !== null) return code;
  const sigNum = signal ? os.constants.signals[signal] : undefined;
  return typeof sigNum === "number" ? 128 + sigNum : 1;
}

function killProcessTree(child: ChildProcess, exited = false): boolean {
  const pid = child.pid;
  if (pid === undefined || pid <= 0) return false;
  exited ||= child.exitCode !== null || child.signalCode !== null;
  if (process.platform === "win32") {
    if (exited) return false;
    try {
      spawn(path.join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe"), ["/F", "/T", "/PID", String(pid)],
        { stdio: "ignore", detached: true, windowsHide: true }).once("error", () => {});
    } catch { /* ignore cleanup errors */ }
    return false;
  }
  if (process.platform === "darwin") { try { process.kill(-pid, "SIGSTOP"); } catch { /* best-effort */ } }
  try { process.kill(-pid, "SIGKILL"); return true; }
  catch {
    if (exited) return false;
    try { process.kill(pid, "SIGKILL"); return true; } catch { return false; }
  }
}

function buildShellEnv(ctx?: ExtensionContext): NodeJS.ProcessEnv {
  const binDir = path.join(getAgentDir(), "bin");
  const pathKey = Object.keys(process.env).find((k) => k.toLowerCase() === "path") ?? "PATH";
  const currentPath = process.env[pathKey] ?? "";
  const updatedPath = currentPath.split(path.delimiter).filter(Boolean).includes(binDir)
    ? currentPath : [binDir, currentPath].filter(Boolean).join(path.delimiter);
  const env: NodeJS.ProcessEnv = { ...process.env, [pathKey]: updatedPath };
  for (const k of ["PI_SESSION_ID", "PI_SESSION_FILE", "PI_PROVIDER", "PI_MODEL", "PI_REASONING_LEVEL"]) delete env[k];
  if (ctx) {
    env.PI_SESSION_ID = ctx.sessionManager.getSessionId();
    const sessionFile = ctx.sessionManager.getSessionFile();
    if (sessionFile) env.PI_SESSION_FILE = sessionFile;
    if (ctx.model) { env.PI_PROVIDER = ctx.model.provider; env.PI_MODEL = ctx.model.id; }
    if (ctx.thinkingLevel) env.PI_REASONING_LEVEL = ctx.thinkingLevel;
  }
  return env;
}

class TaskLog {
  bytesWritten = 0; capped = false; error?: Error; backpressured = false;

  private constructor(readonly path: string, readonly stream: fs.WriteStream, private readonly child: ChildProcess, private readonly limit: number) {
    stream.on("error", (err) => { this.error ??= err; this.resume(); });
    stream.on("drain", () => this.resume());
    stream.once("close", () => this.resume());
  }

  static open(makePath: () => string, child: ChildProcess, limit: number): TaskLog {
    for (;;) {
      const filePath = makePath();
      let fd: number;
      try { fd = fs.openSync(filePath, "wx", 0o600); }
      catch (err) { if ((err as NodeJS.ErrnoException).code === "EEXIST") continue; throw err; }
      try { return new TaskLog(filePath, fs.createWriteStream(filePath, { fd }), child, limit); }
      catch (err) { fs.closeSync(fd); safeUnlink(filePath); throw err; }
    }
  }

  private resume(): void {
    if (!this.backpressured) return;
    this.backpressured = false;
    this.child.stdout?.resume();
    this.child.stderr?.resume();
  }

  private write(data: Buffer | string): void {
    if (!this.stream.write(data) && !this.backpressured) {
      this.backpressured = true;
      this.child.stdout?.pause();
      this.child.stderr?.pause();
    }
  }

  append(chunk: Buffer): void {
    if (this.capped || this.error || !chunk.length) return;
    try {
      const allowed = Math.min(chunk.length, this.limit - this.bytesWritten);
      if (allowed) this.write(chunk.subarray(0, allowed));
      this.bytesWritten += allowed;
      if (allowed < chunk.length) {
        this.capped = true;
        this.write(`\n[log size limit (${formatSize(this.limit)}) reached; further output discarded]\n`);
      }
    } catch (err) { this.error ??= err as Error; this.resume(); }
  }

  get details() { return { ...(this.capped ? { logCapped: true } : {}), ...(this.error ? { logError: this.error.message } : {}) }; }
  get note(): string { return this.error ? `\n[Partial log: ${this.error.message}]` : ""; }
  get partial(): boolean { return this.capped || !!this.error; }
  get label(): string { return this.partial ? "partial log" : "full log"; }
}

const closeStream = (stream: fs.WriteStream | undefined): Promise<void> =>
  !stream || stream.closed ? Promise.resolve() : new Promise((resolve) => {
    stream.once("close", resolve);
    if (!stream.destroyed && !stream.writableEnded) stream.end();
  });

function attachProcessLifecycle(
  child: ChildProcess,
  opts: {
    initial?: ProcessLifecycleState;
    onStdout: (chunk: Buffer) => void;
    onStderr: (chunk: Buffer) => void;
    onExit?: (code: number | null, state: ProcessLifecycleState) => void;
    onError: (err: Error) => void;
    onComplete: (state: ProcessLifecycleState) => void;
    isBackpressured: () => boolean;
    isActive: () => boolean;
  },
) {
  const state: ProcessLifecycleState = opts.initial ?? {
    exited: false, exitCode: null, stdoutEnded: child.stdout === null, stderrEnded: child.stderr === null,
  };
  let postExitTimer: ReturnType<typeof setTimeout> | undefined;

  const armGrace = () => {
    if (postExitTimer) clearTimeout(postExitTimer);
    postExitTimer = setTimeout(() => {
      postExitTimer = undefined;
      if (!opts.isActive()) return;
      if (opts.isBackpressured()) armGrace(); else opts.onComplete(state);
    }, EXIT_STDIO_GRACE_MS);
  };
  const maybeComplete = () => { if (state.exited && state.stdoutEnded && state.stderrEnded && opts.isActive()) opts.onComplete(state); };
  const makeData = (cb: (chunk: Buffer) => void) => (chunk: Buffer) => {
    if (!opts.isActive()) return;
    cb(chunk);
    if (state.exited && opts.isActive()) armGrace();
  };
  const onStdoutData = makeData(opts.onStdout);
  const onStderrData = makeData(opts.onStderr);
  const onStdoutEnd = () => { state.stdoutEnded = true; maybeComplete(); };
  const onStderrEnd = () => { state.stderrEnded = true; maybeComplete(); };
  const onExit = (code: number | null) => {
    state.exited = true;
    if (opts.onExit) opts.onExit(code, state); else state.exitCode = code;
    maybeComplete();
    if (opts.isActive()) armGrace();
  };
  const onClose = (code: number | null) => {
    state.exited = true;
    if (state.exitCode === null) state.exitCode = code;
    if (opts.isActive()) opts.onComplete(state);
  };
  const onError = (err: Error) => { if (opts.isActive()) opts.onError(err); };

  child.stdout?.on("data", onStdoutData);
  child.stderr?.on("data", onStderrData);
  child.stdout?.once("end", onStdoutEnd);
  child.stderr?.once("end", onStderrEnd);
  child.once("exit", onExit);
  child.once("close", onClose);
  child.once("error", onError);
  if (state.exited && opts.isActive()) { maybeComplete(); if (opts.isActive()) armGrace(); }

  return {
    state,
    detach: () => {
      if (postExitTimer) { clearTimeout(postExitTimer); postExitTimer = undefined; }
      child.stdout?.removeListener("data", onStdoutData);
      child.stderr?.removeListener("data", onStderrData);
      child.stdout?.removeListener("end", onStdoutEnd);
      child.stderr?.removeListener("end", onStderrEnd);
      child.removeListener("exit", onExit);
      child.removeListener("close", onClose);
      child.removeListener("error", onError);
    },
  };
}

let cachedShellPathKey: string | undefined;
let cachedShellPathValue: string | undefined;
let hasCachedShellPath = false;
function resolveShellPath(shellPathSetting: string | undefined): string | undefined {
  if (!hasCachedShellPath || shellPathSetting !== cachedShellPathKey) {
    cachedShellPathKey = shellPathSetting;
    cachedShellPathValue = SettingsManager.inMemory({ shellPath: shellPathSetting }).getShellPath();
    hasCachedShellPath = true;
  }
  return cachedShellPathValue;
}

async function spawnShellProcess(
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  settings: ReturnType<ExtensionAPI["getSettings"]>,
): Promise<ChildProcess & { pid: number }> {
  if (settings.shellCommandPrefix) command = `${settings.shellCommandPrefix}\n${command}`;
  const shellConfig = getShellConfig(resolveShellPath(settings.shellPath)) as { shell: string; args: string[]; commandTransport?: string };
  const fromStdin = shellConfig.commandTransport === "stdin";
  const child = spawn(shellConfig.shell, fromStdin ? shellConfig.args : [...shellConfig.args, command], {
    cwd, detached: process.platform !== "win32", env,
    stdio: [fromStdin ? "pipe" : "ignore", "pipe", "pipe"], windowsHide: true,
  });
  if (fromStdin) { child.stdin?.on("error", () => {}); child.stdin?.end(command); }
  await new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("spawn", () => { child.removeListener("error", reject); resolve(); });
  });
  if (!child.pid) throw new Error("Shell spawned without a PID");
  return child as ChildProcess & { pid: number };
}

function resolveTimeoutMs(timeout: number | undefined): number | undefined {
  if (timeout === undefined) return undefined;
  if (!Number.isFinite(timeout) || timeout <= 0) throw new Error("Invalid timeout: must be a positive finite number of seconds");
  const ms = timeout * 1000;
  if (ms > MAX_TIMEOUT_MS) throw new Error(`Invalid timeout: maximum is ${MAX_TIMEOUT_SECONDS} seconds`);
  return ms;
}

/** Keeps small foreground outputs in RAM; lazily spills to a capped temp file past DEFAULT_MAX_BYTES. */
class ForegroundAccumulator {
  private readonly tailLimitBytes = DEFAULT_MAX_BYTES * 2;
  private ramChunks: Buffer[] = [];
  private ramBytes = 0;
  private totalBytes = 0;
  private newlineCount = 0;
  private endsWithNewline = false;
  lastLineBytes = 0;
  log?: TaskLog;

  constructor(private readonly createLog: () => TaskLog) {}

  append(chunk: Buffer): void {
    if (!chunk.length) return;
    this.totalBytes += chunk.length;
    for (let i = 0; i < chunk.length; i++) if (chunk[i] === 0x0a) this.newlineCount++;
    this.endsWithNewline = chunk[chunk.length - 1] === 0x0a;
    const lastNl = chunk.lastIndexOf(0x0a);
    this.lastLineBytes = lastNl === -1 ? this.lastLineBytes + chunk.length : chunk.length - lastNl - 1;
    if (!this.log && this.totalBytes > DEFAULT_MAX_BYTES) this.openFile();
    this.log?.append(chunk);
    this.ramBytes = appendToRing(this.ramChunks, this.ramBytes, chunk, this.tailLimitBytes);
  }

  openFile(createLog = this.createLog): TaskLog {
    if (!this.log) { this.log = createLog(); for (const c of this.ramChunks) this.log.append(c); }
    return this.log;
  }

  getTailBuffer(maxBytes: number): Buffer { return sliceUtf8TailBuffer(concatRing(this.ramChunks), maxBytes); }

  snapshot() {
    const rawTail = sanitizeOutput(sliceUtf8Tail(concatRing(this.ramChunks), this.tailLimitBytes));
    const trunc = truncateTail(rawTail, { maxLines: DEFAULT_MAX_LINES, maxBytes: DEFAULT_MAX_BYTES });
    const totalLines = this.totalBytes === 0 ? 0 : this.endsWithNewline ? this.newlineCount : this.newlineCount + 1;
    const wasTruncated = trunc.truncated || this.totalBytes > DEFAULT_MAX_BYTES;
    if (wasTruncated && !this.log) this.openFile();
    const truncation: TruncationResult = {
      ...trunc, truncated: wasTruncated, truncatedBy: wasTruncated ? (trunc.truncatedBy ?? "bytes") : null,
      totalLines: Math.max(trunc.totalLines, totalLines), totalBytes: this.totalBytes,
    };
    return {
      content: truncation.content, truncation,
      fullOutputPath: wasTruncated && this.log && !this.log.partial ? this.log.path : undefined,
      fullRamText: this.totalBytes <= this.tailLimitBytes ? rawTail : undefined,
    };
  }

  close(): Promise<void> { return closeStream(this.log?.stream); }

  readFullOutput(maxBytes: number, precomputedFull?: string): { content: string; truncated: boolean } {
    if (precomputedFull !== undefined && this.totalBytes <= maxBytes) return { content: precomputedFull, truncated: false };
    const fromRing = () => ({
      content: sanitizeOutput(sliceUtf8Tail(concatRing(this.ramChunks), maxBytes)),
      truncated: !!this.log?.capped || this.totalBytes > Math.min(this.ramBytes, maxBytes),
    });
    if (!this.log || this.log.partial) return fromRing();
    try {
      const stat = fs.statSync(this.log.path);
      if (stat.size <= maxBytes) return { content: sanitizeOutput(fs.readFileSync(this.log.path, "utf8")), truncated: false };
      const fd = fs.openSync(this.log.path, "r");
      try {
        const pos = Math.max(0, stat.size - maxBytes);
        const buf = Buffer.allocUnsafe(stat.size - pos);
        const n = fs.readSync(fd, buf, 0, buf.length, pos);
        return { content: sanitizeOutput(sliceUtf8Tail(buf.subarray(0, n), maxBytes)), truncated: true };
      } finally { fs.closeSync(fd); }
    } catch { return fromRing(); }
  }
}

export default function backgroundExtension(pi: ExtensionAPI) {
  let config = loadConfig();
  let configLoadedForStartup = true;
  let cachedSystemHint: string | null | undefined;
  let currentSessionId = `s-${randomBytes(4).toString("hex")}`;
  let latestCtx: ExtensionContext | undefined;
  let tempRoot: string | undefined;
  let compacting = false;
  let waitingForCompactRelease = false;
  let compactFlushTimer: ReturnType<typeof setTimeout> | undefined;
  const bufferedEvents: { content: string; details: BackgroundEventDetails }[] = [];
  const foregroundLogs: string[] = [];
  const activeTasks = new Map<string, LiveTask>();
  const finishedHistory: FinishedTaskRecord[] = [];
  const ownedChildren = new Set<ChildProcess>();
  let shutdownController = new AbortController();
  const pendingShellRuns = new Set<Promise<unknown>>();

  const clearCompactFlushTimer = () => {
    waitingForCompactRelease = false;
    if (compactFlushTimer) { clearTimeout(compactFlushTimer); compactFlushTimer = undefined; }
  };

  const runShellTool = async <T>(signal: AbortSignal | undefined, run: (s: AbortSignal) => Promise<T>): Promise<T> => {
    const combined = signal ? AbortSignal.any([signal, shutdownController.signal]) : shutdownController.signal;
    const pending = run(combined);
    pendingShellRuns.add(pending);
    try { return await pending; } finally { pendingShellRuns.delete(pending); }
  };

  const baseBash = createBashToolDefinition(process.cwd());
  const allocateId = (kind: TaskKind) => `${kind === "monitor" ? "mon" : "bg"}_${randomBytes(8).toString("hex")}`;
  const keepForegroundLog = (log: TaskLog | undefined) => {
    if (!log) return;
    foregroundLogs.push(log.path);
    if (foregroundLogs.length > MAX_FINISHED_HISTORY) safeUnlink(foregroundLogs.shift()!);
  };
  const makeTaskLogPath = (id: string): string => {
    tempRoot ??= fs.mkdtempSync(path.join(os.tmpdir(), "pi-bg-"));
    const session = currentSessionId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64) || "session";
    const dir = path.join(tempRoot, session);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return path.join(dir, `${id}-${randomBytes(3).toString("hex")}.log`);
  };
  const onProcessExit = () => { for (const child of ownedChildren) killProcessTree(child); ownedChildren.clear(); };
  process.on("exit", onProcessExit);

  const updateStatus = (ctx?: ExtensionContext) => {
    const target = ctx ?? latestCtx;
    if (!target?.hasUI) return;
    if (target.mode === "rpc") {
      const payload = [...activeTasks.values()].map(({ id, startedAt }) => ({ id, startedAt }));
      target.ui.setStatus(DATA_STATUS_KEY, payload.length ? JSON.stringify(payload) : undefined);
      return;
    }
    if (!activeTasks.size) { target.ui.setStatus(STATUS_KEY, undefined); return; }
    let bg = 0; let mon = 0;
    for (const t of activeTasks.values()) if (t.kind === "monitor") mon++; else bg++;
    const parts = [...(bg ? [`${bg} bg`] : []), ...(mon ? [`${mon} mon`] : [])];
    target.ui.setStatus(STATUS_KEY, `bg: ${parts.join(", ")}`);
  };

  const createLiveTask = (
    p: Pick<LiveTask, "id" | "kind" | "command" | "description" | "cwd" | "child" | "pid" | "startedAt" | "log" | "timeoutSeconds" | "deadlineAt">
      & Partial<Pick<LiveTask, "tailRing" | "tailRingBytes" | "tailRingLimit" | "monitorBuf" | "stderrRing" | "stderrRingBytes">>
      & { state: ProcessLifecycleState },
  ): LiveTask => ({
    id: p.id, kind: p.kind, command: p.command, description: p.description, cwd: p.cwd,
    child: p.child, pid: p.pid, startedAt: p.startedAt, logPath: p.log.path, log: p.log,
    timeoutSeconds: p.timeoutSeconds, deadlineAt: p.deadlineAt,
    stoppedByUser: false, ended: false,
    tailRing: p.tailRing ?? [], tailRingBytes: p.tailRingBytes ?? 0,
    tailRingLimit: p.tailRingLimit ?? Math.max(config.notificationTailBytes * 2, 8192),
    monitorBuf: p.monitorBuf ?? createMonitorBuf(), eventTimestamps: [],
    stderrRing: p.stderrRing ?? [], stderrRingBytes: p.stderrRingBytes ?? 0,
    ...p.state,
  });

  const recordFinished = (task: LiveTask, status: TaskEndReason, exitCode: number | null) => {
    finishedHistory.push({
      id: task.id, kind: task.kind, command: task.command, description: task.description,
      logPath: task.logPath, status, ...task.log.details, exitCode, elapsedSeconds: roundTenths(Date.now() - task.startedAt),
    });
    if (finishedHistory.length > MAX_FINISHED_HISTORY) safeUnlink(finishedHistory.shift()!.logPath);
  };

  const sendBackgroundEvent = (content: string, details: BackgroundEventDetails) => {
    if (compacting) { bufferedEvents.push({ content, details }); return; }
    try {
      pi.sendMessage<BackgroundEventDetails>(
        { customType: EVENT_MESSAGE_TYPE, content, display: true, details },
        { triggerTurn: true, deliverAs: "followUp" },
      );
    } catch { /* session may be closing */ }
  };

  const flushBufferedEvents = () => {
    compacting = false;
    for (const { content, details } of bufferedEvents.splice(0)) sendBackgroundEvent(content, details);
  };

  const formatMonitorBlock = (text: string, truncated: boolean, log: TaskLog) =>
    truncated ? `${text}\n[truncated; ${log.label}: ${log.path}]` : text;

  const baseEventDetails = (task: LiveTask, event: BackgroundEventDetails["event"], elapsedMs: number) => ({
    id: task.id, kind: task.kind, event, description: task.description, command: task.command,
    elapsedSeconds: roundTenths(elapsedMs), logPath: task.logPath, ...task.log.details,
  });

  const finishTask = async (task: LiveTask, forcedReason?: TaskEndReason) => {
    task.ended = true;
    if (task.timeoutTimer) { clearTimeout(task.timeoutTimer); task.timeoutTimer = undefined; }
    if (task.batchTimer) { clearTimeout(task.batchTimer); task.batchTimer = undefined; }
    task.cleanupListeners?.();
    ownedChildren.delete(task.child);
    task.child.stdout?.destroy();
    task.child.stderr?.destroy();
    await closeStream(task.log.stream);
    activeTasks.delete(task.id);
    updateStatus();

    const elapsedMs = Date.now() - task.startedAt;
    const exitCode = task.exitCode !== null || task.child.signalCode ? resolveExitCode(task.exitCode, task.child.signalCode) : null;
    if (task.stoppedByUser) { recordFinished(task, "stopped", exitCode); return; }

    const reason: TaskEndReason = forcedReason ?? task.endReason ?? (exitCode === 0 ? "completed" : "failed");
    recordFinished(task, reason, exitCode);

    if (task.kind === "bash") {
      const tail = ringToUtf8Tail(task.tailRing, config.notificationTailBytes).trimEnd();
      const bodyParts = [`command: ${oneLineClip(task.command, 160)}`];
      if (reason === "timed_out" && task.timeoutSeconds !== undefined) bodyParts.push(`Timed out after ${task.timeoutSeconds}s.`);
      if (tail) bodyParts.push(`output_tail:\n${tail}`);
      const xml = formatXmlTag("background-notification", [
        ["id", task.id], ["description", task.description], ["status", reason],
        ["exit_code", exitCode ?? undefined], ["elapsed", formatElapsed(elapsedMs)], ["log", task.logPath],
      ], bodyParts.join("\n") + task.log.note);
      sendBackgroundEvent(xml, { ...baseEventDetails(task, "exit", elapsedMs), status: reason, exitCode, preview: tail });
      return;
    }

    // Merge unflushed stdout into the final notification so one-shot monitors emit one turn.
    const finalStdout = drainMonitorStdout(task.monitorBuf, config.monitorMaxEventBytes, false);
    const stderrTail = ringToUtf8Tail(task.stderrRing, config.notificationTailBytes).trimEnd();
    const bodyParts: string[] = [];
    if (reason === "timed_out") bodyParts.push(`Timed out after ${task.timeoutSeconds}s; re-arm with \`monitor\` if needed.`);
    else if (reason === "rate_limited") {
      bodyParts.push(`Auto-stopped: >${config.monitorFirehoseMaxEvents} events in ${Math.round(config.monitorFirehoseWindowMs / 1000)}s. Filter stdout (e.g. \`grep --line-buffered\`) before re-arming.`);
    }
    if (finalStdout.text || finalStdout.truncated) bodyParts.push(`stdout:\n${formatMonitorBlock(finalStdout.text, finalStdout.truncated, task.log)}`);
    if (stderrTail && (reason === "failed" || reason === "error")) bodyParts.push(`stderr_tail:\n${stderrTail}`);
    if (!bodyParts.length) bodyParts.push("(no output)");

    const xml = formatXmlTag("monitor-ended", [
      ["id", task.id], ["description", task.description], ["reason", reason],
      ["exit_code", exitCode !== null && reason !== "timed_out" && reason !== "rate_limited" ? exitCode : undefined],
      ["elapsed", formatElapsed(elapsedMs)], ["log", task.logPath],
    ], bodyParts.join("\n") + task.log.note);
    sendBackgroundEvent(xml, {
      ...baseEventDetails(task, "ended", elapsedMs), status: reason, exitCode,
      preview: finalStdout.text || stderrTail || undefined, summary: bodyParts[0],
    });
  };

  const finalizeTask = (task: LiveTask, reason?: TaskEndReason) => (task.finishing ??= finishTask(task, reason));

  const flushMonitorBatch = (task: LiveTask) => {
    task.batchTimer = undefined;
    if (task.ended || task.stoppedByUser) return;
    const { text, truncated, snapshot } = drainMonitorStdout(task.monitorBuf, config.monitorMaxEventBytes, true);
    if (!text && !truncated) return;

    const now = Date.now();
    const cutoff = now - config.monitorFirehoseWindowMs;
    task.eventTimestamps = task.eventTimestamps.filter((ts) => ts >= cutoff);
    if (task.eventTimestamps.length >= config.monitorFirehoseMaxEvents) {
      task.monitorBuf = snapshot;
      task.endReason = "rate_limited";
      killProcessTree(task.child, task.exited);
      finalizeTask(task, "rate_limited");
      return;
    }

    task.eventTimestamps.push(now);
    const elapsedMs = now - task.startedAt;
    const xml = formatXmlTag("monitor-event", [
      ["id", task.id], ["description", task.description], ["elapsed", formatElapsed(elapsedMs)], ["log", task.logPath],
    ], formatMonitorBlock(text, truncated, task.log) + task.log.note);
    sendBackgroundEvent(xml, { ...baseEventDetails(task, "stdout", elapsedMs), preview: text });
  };

  const ensureBgStopActive = () => {
    const active = pi.getActiveTools();
    if (!active.includes("bg_stop") && pi.getAllTools().some((t) => t.name === "bg_stop")) {
      pi.setActiveTools([...active, "bg_stop"]);
    }
  };

  const buildActiveTasksMessage = () => {
    if (!activeTasks.size) return undefined;
    const now = Date.now(); const nowPerf = performance.now();
    const rows = [...activeTasks.values()].map((t) => {
      const { elapsed, remaining } = formatTaskTiming(t, now, nowPerf);
      const label = t.kind === "monitor" && t.description
        ? `desc="${escapeXmlAttr(oneLineClip(t.description))}"`
        : `cmd="${escapeXmlAttr(oneLineClip(t.command))}"`;
      return `- ${t.id} [${t.kind}] elapsed=${elapsed}${remaining !== undefined ? ` remaining=${remaining}` : ""} log=${t.logPath} ${label}`;
    });
    return {
      customType: STATE_MESSAGE_TYPE,
      content: [
        "<active-background-tasks>",
        "Still running from earlier in this session (will wake this session on exit; stop via `bg_stop` if no longer needed):",
        ...rows,
        "</active-background-tasks>",
      ].join("\n"),
      display: false as const,
      details: { count: activeTasks.size, ids: [...activeTasks.keys()] },
    };
  };

  const attachLiveTask = (task: LiveTask) => {
    activeTasks.set(task.id, task);
    updateStatus();
    const onChunk = (chunk: Buffer, isStderr: boolean) => {
      task.log.append(chunk);
      if (task.kind === "bash") {
        task.tailRingBytes = appendToRing(task.tailRing, task.tailRingBytes, chunk, task.tailRingLimit);
      } else if (isStderr) {
        task.stderrRingBytes = appendToRing(task.stderrRing, task.stderrRingBytes, chunk, MONITOR_STDERR_RING_BYTES);
      } else {
        appendMonitorStdout(task.monitorBuf, chunk, config.monitorMaxEventBytes);
        if (!task.batchTimer && task.monitorBuf.bytes > 0) {
          task.batchTimer = setTimeout(() => flushMonitorBatch(task), config.monitorBatchMs);
        }
      }
    };
    const lifecycle = attachProcessLifecycle(task.child, {
      initial: task, isActive: () => !task.ended, isBackpressured: () => task.log.backpressured,
      onStdout: (c) => onChunk(c, false), onStderr: (c) => onChunk(c, true),
      onComplete: () => { void finalizeTask(task); },
      onError: () => { task.endReason = "error"; void finalizeTask(task, "error"); },
    });
    task.cleanupListeners = lifecycle.detach;

    if (!task.ended) ensureBgStopActive();
    if (task.timeoutSeconds !== undefined && !task.ended) {
      const remainingMs = Math.max(0, task.deadlineAt === undefined ? task.timeoutSeconds * 1000 : task.deadlineAt - performance.now());
      task.timeoutTimer = setTimeout(() => {
        if (task.ended) return;
        task.endReason = "timed_out";
        killProcessTree(task.child, task.exited);
        void finalizeTask(task, "timed_out");
      }, remainingMs);
    }
  };

  const stopTask = async (id: string): Promise<{ ok: boolean; message: string; details?: Record<string, unknown> }> => {
    const task = activeTasks.get(id);
    if (task?.finishing) await task.finishing;
    if (task && !task.ended) {
      const elapsedSeconds = roundTenths(Date.now() - task.startedAt);
      task.stoppedByUser = true;
      const signalled = killProcessTree(task.child, task.exited);
      await finalizeTask(task, "stopped");
      return {
        ok: true,
        message: `Stopped ${task.id} (${task.kind}, ${formatElapsed(elapsedSeconds * 1000)}). Log: ${task.logPath}${signalled ? "" : " Process tree termination unconfirmed."}${task.log.note}`,
        details: { id: task.id, kind: task.kind, stopped: true, elapsedSeconds, logPath: task.logPath, ...task.log.details },
      };
    }
    for (let i = finishedHistory.length - 1; i >= 0; i--) {
      const finished = finishedHistory[i];
      if (finished.id !== id) continue;
      return {
        ok: true,
        message: `${finished.id} already finished (status=${finished.status}${finished.exitCode !== null ? `, exit_code=${finished.exitCode}` : ""}, log=${finished.logPath}).${finished.logError ? `\n[Partial log: ${finished.logError}]` : ""}`,
        details: {
          id: finished.id, alreadyFinished: true, status: finished.status, logPath: finished.logPath,
          ...(finished.logCapped ? { logCapped: true } : {}), ...(finished.logError ? { logError: finished.logError } : {}),
        },
      };
    }
    const runningIds = [...activeTasks.keys()];
    return { ok: false, message: `Unknown task "${id}".${runningIds.length ? ` Active: ${runningIds.join(", ")}.` : " No active tasks."}` };
  };

  const stopAllTasks = async (): Promise<number> => {
    const results = await Promise.all([...activeTasks.values()].map((t) => stopTask(t.id)));
    return results.filter((r) => r.details?.stopped === true).length;
  };

  const prepareShell = async (cwd: string, signal: AbortSignal | undefined, ctx: ExtensionContext, command: string, missingSuffix = "") => {
    if (signal?.aborted) throw new Error("Command aborted");
    if (!fs.existsSync(cwd)) throw new Error(`Working directory does not exist: ${cwd}${missingSuffix}`);
    const child = await spawnShellProcess(command, cwd, buildShellEnv(ctx), pi.getSettings());
    ownedChildren.add(child);
    return child;
  };

  const bindAbort = (signal: AbortSignal | undefined, onAbort: () => void): boolean => {
    if (!signal) return false;
    if (signal.aborted) { onAbort(); return true; }
    signal.addEventListener("abort", onAbort, { once: true });
    return false;
  };

  const buildPromotedResult = (
    task: LiveTask,
    header: string[],
    outputLabel: string,
    outputText: string,
    extraDetails: Record<string, unknown>,
    structuredContent?: AgentToolResult<ShellDetails>["structuredContent"],
  ): AgentToolResult<ShellDetails> => {
    const lines = [
      ...header, `id: ${task.id}`, ...(task.description ? [`description: ${task.description}`] : []),
      ...(task.timeoutSeconds !== undefined ? [`timeout: ${task.timeoutSeconds}s${extraDetails.remainingText ? ` (remaining ${extraDetails.remainingText})` : ""}`] : []),
      `log: ${task.logPath}`,
    ];
    if (outputText) lines.push("", outputLabel, outputText);
    const { remainingText: _r, ...detailsRest } = extraDetails;
    return {
      content: [{ type: "text", text: lines.join("\n") + task.log.note }],
      details: { id: task.id, kind: task.kind, pid: task.pid, logPath: task.logPath, ...(task.timeoutSeconds !== undefined ? { timeoutSeconds: task.timeoutSeconds } : {}), description: task.description, ...detailsRest, ...task.log.details },
      ...(structuredContent ? { structuredContent } : {}),
    };
  };

  const startImmediateBackground = async (options: {
    kind: TaskKind; command: string; description?: string; cwd: string;
    timeoutSeconds?: number; signal?: AbortSignal; ctx: ExtensionContext;
  }) => {
    const { kind, command, description, cwd, timeoutSeconds, signal, ctx } = options;
    const id = allocateId(kind);
    const startedAt = Date.now(); const startedPerf = performance.now();
    const deadlineAt = timeoutSeconds === undefined ? undefined : startedPerf + timeoutSeconds * 1000;
    const child = await prepareShell(cwd, signal, ctx, command);
    let log: TaskLog;
    try { log = TaskLog.open(() => makeTaskLogPath(id), child, config.maxLogBytes); }
    catch (err) { ownedChildren.delete(child); killProcessTree(child); child.stdout?.destroy(); child.stderr?.destroy(); throw err; }
    const logPath = log.path;
    const initialMonitorBuf = createMonitorBuf();
    const initialCombined: Buffer[] = []; let initialCombinedBytes = 0;
    const initialStderr: Buffer[] = []; let initialStderrBytes = 0;
    let initialOutputBytes = 0;

    return await new Promise<AgentToolResult<ShellDetails>>((resolve, reject) => {
      let settled = false;
      let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
      let graceTimer: ReturnType<typeof setTimeout> | undefined;
      let lifecycle: ReturnType<typeof attachProcessLifecycle>;

      const cleanupStartup = () => {
        if (deadlineTimer) clearTimeout(deadlineTimer);
        if (graceTimer) clearTimeout(graceTimer);
        lifecycle.detach();
        signal?.removeEventListener("abort", onAbort);
      };
      const failStartup = (err: Error) => {
        if (settled) return;
        settled = true; cleanupStartup(); ownedChildren.delete(child);
        killProcessTree(child, lifecycle.state.exited);
        child.stdout?.destroy(); child.stderr?.destroy();
        void closeStream(log.stream).then(() => { safeUnlink(logPath); reject(err); });
      };
      const onAbort = () => failStartup(new Error("Command aborted"));
      const onTimeout = () => failStartup(new Error(`Command timed out after ${timeoutSeconds} seconds`));

      const finishEarlyExit = async () => {
        if (settled) return;
        if (deadlineAt !== undefined && performance.now() >= deadlineAt) { onTimeout(); return; }
        settled = true; cleanupStartup(); ownedChildren.delete(child);
        child.stdout?.destroy(); child.stderr?.destroy();
        await closeStream(log.stream);
        if (initialOutputBytes) keepForegroundLog(log); else safeUnlink(logPath);

        const code = resolveExitCode(lifecycle.state.exitCode, child.signalCode);
        const combinedText = ringToUtf8Tail(initialCombined, DEFAULT_MAX_BYTES).trimEnd();
        const truncated = initialOutputBytes > initialCombinedBytes;
        const details: ShellDetails = {
          id, kind, exitCode: code, earlyExit: true,
          ...(initialOutputBytes ? { logPath } : {}),
          ...(initialOutputBytes && !log.partial ? { fullOutputPath: logPath } : {}),
          ...log.details,
        };
        const structuredContent = {
          output: combinedText, truncated,
          ...(truncated && !log.partial ? { full_output_path: logPath } : {}),
          exit_code: code, wall_time_seconds: roundTenths(Date.now() - startedAt),
        };
        const text = code !== 0
          ? (combinedText ? `${combinedText}\n\nCommand exited with code ${code}` : `Command exited with code ${code}`)
          : (combinedText || "(no output)");
        resolve({ content: [{ type: "text", text: text + log.note }], details, structuredContent, ...(code !== 0 ? { isError: true } : {}) });
      };

      const promoteToLive = () => {
        if (settled) return;
        if (deadlineAt !== undefined && performance.now() >= deadlineAt) { onTimeout(); return; }
        const initialMonitor = kind === "monitor" ? drainMonitorStdout(initialMonitorBuf, config.monitorMaxEventBytes, true) : undefined;
        const task = createLiveTask({
          id, kind, command, description, cwd, child, pid: child.pid, startedAt, log, timeoutSeconds, deadlineAt,
          tailRing: kind === "bash" ? initialCombined : [], tailRingBytes: kind === "bash" ? initialCombinedBytes : 0,
          monitorBuf: initialMonitorBuf, stderrRing: kind === "monitor" ? initialStderr : [], stderrRingBytes: kind === "monitor" ? initialStderrBytes : 0,
          state: lifecycle.state,
        });
        settled = true; cleanupStartup(); attachLiveTask(task);
        if (kind === "monitor") {
          const text = initialMonitor?.text ?? "";
          const block = text || initialMonitor?.truncated ? formatMonitorBlock(text, !!initialMonitor?.truncated, log) : "";
          resolve(buildPromotedResult(task, ["Monitor started (stop via `bg_stop`)."], "Initial stdout:", block, { backgrounded: true }));
          return;
        }
        const initialText = ringToUtf8Tail(initialCombined, config.notificationTailBytes).trimEnd();
        resolve(buildPromotedResult(
          task, ["Started in background (will wake this session on exit; stop via `bg_stop`)."], "Initial output:", initialText,
          { backgrounded: true }, { backgrounded: true, id, pid: child.pid, log_path: logPath },
        ));
      };

      const onData = (chunk: Buffer, isStderr: boolean) => {
        log.append(chunk);
        initialOutputBytes += chunk.length;
        initialCombinedBytes = appendToRing(initialCombined, initialCombinedBytes, chunk, DEFAULT_MAX_BYTES);
        if (kind === "monitor") {
          if (isStderr) initialStderrBytes = appendToRing(initialStderr, initialStderrBytes, chunk, MONITOR_STDERR_RING_BYTES);
          else appendMonitorStdout(initialMonitorBuf, chunk, config.monitorMaxEventBytes);
        }
      };
      lifecycle = attachProcessLifecycle(child, {
        isActive: () => !settled, isBackpressured: () => log.backpressured,
        onStdout: (c) => onData(c, false), onStderr: (c) => onData(c, true),
        onComplete: () => { void finishEarlyExit(); }, onError: failStartup,
      });

      if (bindAbort(signal, onAbort)) return;
      if (deadlineAt !== undefined) deadlineTimer = setTimeout(onTimeout, Math.max(0, deadlineAt - performance.now()));
      if (config.startupGraceMs === 0) promoteToLive();
      else graceTimer = setTimeout(promoteToLive, Math.max(0, startedPerf + config.startupGraceMs - performance.now()));
    });
  };

  const runForegroundBash = async (options: {
    command: string; description?: string; cwd: string; timeoutSeconds?: number;
    signal?: AbortSignal; onUpdate?: AgentToolUpdateCallback<ShellDetails | undefined>; ctx: ExtensionContext;
  }) => {
    const { command, description, cwd, timeoutSeconds, signal, onUpdate, ctx } = options;
    const timeoutMs = resolveTimeoutMs(timeoutSeconds);
    const startedAt = Date.now(); const startedPerf = performance.now();
    const child = await prepareShell(cwd, signal, ctx, command, "\nCannot execute bash commands.");
    const accumulator = new ForegroundAccumulator(() => TaskLog.open(() => makeTaskLogPath("bash"), child, config.maxLogBytes));

    const formatOutput = (snap: ReturnType<ForegroundAccumulator["snapshot"]>, emptyText = "(no output)") => {
      const tr = snap.truncation;
      let text = snap.content || emptyText;
      let details: ShellDetails | undefined;
      if (tr.truncated) {
        const log = accumulator.log!;
        const label = log.partial ? "Partial log" : "Full output";
        details = { truncation: tr, logPath: log.path, ...log.details, ...(!log.partial ? { fullOutputPath: log.path } : {}) };
        const startLine = Math.max(1, tr.totalLines - tr.outputLines + 1);
        const note = tr.lastLinePartial
          ? `Showing last ${formatSize(tr.outputBytes)} of line ${tr.totalLines} (line is ${formatSize(accumulator.lastLineBytes)})`
          : tr.truncatedBy === "lines"
            ? `Showing lines ${startLine}-${tr.totalLines} of ${tr.totalLines}`
            : `Showing lines ${startLine}-${tr.totalLines} of ${tr.totalLines} (${formatSize(DEFAULT_MAX_BYTES)} limit)`;
        text += `\n\n[${note}. ${label}: ${log.path}]`;
      }
      return { text: text + (accumulator.log?.note ?? ""), details };
    };
    const appendStatus = (text: string, status: string) => `${text ? `${text}\n\n` : ""}${status}`;
    const allowAutoBg = timeoutMs === undefined && config.autoBackgroundSeconds > 0 && ctx.mode !== "print" && ctx.mode !== "json";

    return await new Promise<AgentToolResult<ShellDetails | undefined>>((resolve, reject) => {
      let settled = false; let shellExitedAfterMs: number | undefined;
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      let autoBgTimer: ReturnType<typeof setTimeout> | undefined;
      let updateTimer: ReturnType<typeof setTimeout> | undefined;
      let updateDirty = false; let lastUpdateAt = 0;
      let lifecycle: ReturnType<typeof attachProcessLifecycle>;

      const emitUpdate = () => {
        if (!onUpdate || !updateDirty) return;
        updateDirty = false; lastUpdateAt = Date.now();
        try {
          const snap = accumulator.snapshot();
          onUpdate({
            content: [{ type: "text", text: snap.content || "" }],
            details: { truncation: snap.truncation.truncated ? snap.truncation : undefined, fullOutputPath: snap.fullOutputPath, ...accumulator.log?.details },
          });
        } catch (err) { void finish(undefined, err); }
      };
      const scheduleUpdate = () => {
        if (!onUpdate) return;
        updateDirty = true;
        const delay = BASH_UPDATE_THROTTLE_MS - (Date.now() - lastUpdateAt);
        if (delay <= 0) { if (updateTimer) { clearTimeout(updateTimer); updateTimer = undefined; } emitUpdate(); return; }
        updateTimer ??= setTimeout(() => { updateTimer = undefined; emitUpdate(); }, delay);
      };
      const onAbort = () => void finish("Command aborted");
      const cleanup = () => {
        if (updateTimer) clearTimeout(updateTimer);
        if (killTimer) clearTimeout(killTimer);
        if (autoBgTimer) clearTimeout(autoBgTimer);
        lifecycle.detach();
        signal?.removeEventListener("abort", onAbort);
      };

      const finish = async (status?: string, failure?: unknown) => {
        if (settled) return;
        settled = true; cleanup(); ownedChildren.delete(child);
        if (status || failure) killProcessTree(child, lifecycle.state.exited);
        child.stdout?.destroy(); child.stderr?.destroy();
        try {
          if (failure) throw failure;
          const snap = accumulator.snapshot();
          await accumulator.close();
          const { text, details } = formatOutput(snap, status ? "" : "(no output)");
          keepForegroundLog(accumulator.log);
          if (status) { reject(new Error(appendStatus(text, status))); return; }
          const code = resolveExitCode(lifecycle.state.exitCode, child.signalCode);
          const full = accumulator.readFullOutput(STRUCTURED_OUTPUT_MAX_BYTES, snap.fullRamText);
          resolve({
            content: [{ type: "text", text: code ? appendStatus(text, `Command exited with code ${code}`) : text }],
            details,
            structuredContent: {
              output: full.content, truncated: full.truncated,
              ...(full.truncated && accumulator.log && !accumulator.log.partial ? { full_output_path: accumulator.log.path } : {}),
              exit_code: code, wall_time_seconds: roundTenths(performance.now() - startedPerf),
            },
            ...(code ? { isError: true } : {}),
          });
        } catch (err) {
          if (!status && !failure) killProcessTree(child, lifecycle.state.exited);
          await accumulator.close();
          if (accumulator.log) safeUnlink(accumulator.log.path);
          reject(err);
        }
      };

      const promoteAutoBg = () => {
        if (settled) return;
        let id: string; let log: TaskLog;
        try {
          id = allocateId("bash");
          log = accumulator.openFile(() => TaskLog.open(() => makeTaskLogPath(id), child, config.maxLogBytes));
        } catch (err) { void finish(undefined, err); return; }
        const tailRingLimit = Math.max(config.notificationTailBytes * 2, 8192);
        const tailBuf = accumulator.getTailBuffer(tailRingLimit);
        const tailRing = tailBuf.length ? [tailBuf] : [];
        const defaultCap = config.backgroundDefaultTimeoutSeconds > 0 ? config.backgroundDefaultTimeoutSeconds : undefined;
        const nowPerf = performance.now();
        const remainingMs = defaultCap === undefined ? undefined : Math.max(1000, startedPerf + defaultCap * 1000 - nowPerf);
        const task = createLiveTask({
          id, kind: "bash", command, description, cwd, child, pid: child.pid, startedAt, log,
          timeoutSeconds: defaultCap, deadlineAt: remainingMs === undefined ? undefined : nowPerf + remainingMs,
          tailRing, tailRingBytes: tailBuf.length, tailRingLimit, state: lifecycle.state,
        });
        settled = true; cleanup(); attachLiveTask(task);
        const preview = ringToUtf8Tail(tailRing, config.notificationTailBytes).trimEnd();
        resolve(buildPromotedResult(
          task,
          [
            `Still running after ${config.autoBackgroundSeconds}s; moved to background and will wake this session on exit.`,
            `Decide now: if hung or no longer needed, call \`bg_stop({ id: "${id}" })\` (do not \`kill\` directly); otherwise continue or end your turn to wait.`,
          ],
          "Recent output:", preview,
          { autoBackgrounded: true, ...(remainingMs !== undefined ? { remainingText: formatElapsed(remainingMs) } : {}) },
          { backgrounded: true, id, pid: child.pid, log_path: log.path, auto_backgrounded: true },
        ));
      };

      const onData = (chunk: Buffer) => {
        try { accumulator.append(chunk); scheduleUpdate(); } catch (err) { void finish(undefined, err); }
      };
      lifecycle = attachProcessLifecycle(child, {
        isActive: () => !settled, isBackpressured: () => !!accumulator.log?.backpressured,
        onStdout: onData, onStderr: onData,
        onExit: (code, state) => { state.exitCode = resolveExitCode(code, child.signalCode); shellExitedAfterMs = performance.now() - startedPerf; },
        onComplete: () => { void finish(); }, onError: (err) => { void finish(undefined, err); },
      });

      if (bindAbort(signal, onAbort)) return;
      if (timeoutMs !== undefined) {
        killTimer = setTimeout(() => {
          const suffix = shellExitedAfterMs !== undefined
            ? `. The shell exited with code ${lifecycle.state.exitCode} after ${roundTenths(shellExitedAfterMs)} seconds, but background processes it started kept writing output until the timeout.`
            : "";
          void finish(`Command timed out after ${timeoutSeconds} seconds${suffix}`);
        }, Math.max(0, startedPerf + timeoutMs - performance.now()));
      } else if (allowAutoBg) {
        autoBgTimer = setTimeout(promoteAutoBg, config.autoBackgroundSeconds * 1000);
      }
      try { onUpdate?.({ content: [], details: undefined }); } catch (err) { void finish(undefined, err); }
    });
  };

  pi.on("session_start", (_event, ctx) => {
    if (shutdownController.signal.aborted) {
      shutdownController = new AbortController();
      if (!process.listeners("exit").includes(onProcessExit)) process.on("exit", onProcessExit);
    }
    clearCompactFlushTimer();
    compacting = false;
    if (configLoadedForStartup) configLoadedForStartup = false; else config = loadConfig();
    cachedSystemHint = undefined;
    latestCtx = ctx;
    currentSessionId = ctx.sessionManager.getSessionId() || currentSessionId;
    updateStatus(ctx);
  });

  pi.on("before_agent_start", (event, ctx) => {
    latestCtx = ctx;
    cachedSystemHint = cachedSystemHint === undefined ? resolveSystemHint(config) : cachedSystemHint;
    const active = pi.getActiveTools();
    if (cachedSystemHint && (active.includes("monitor") || active.includes("tool_search"))) {
      event.systemPromptOptions.sections.background = cachedSystemHint;
    } else delete event.systemPromptOptions.sections.background;
    if (event.messageType === "user") {
      const message = buildActiveTasksMessage();
      if (message) return { message };
    }
  });

  pi.on("session_before_compact", () => { clearCompactFlushTimer(); compacting = true; });
  const endCompaction = (event: { reason: string }, ctx: ExtensionContext, attempts = 0) => {
    // Manual session_compact fires before pi releases compaction state; wait until follow-ups can start/queue.
    if (event.reason === "manual" && !ctx.isIdle() && !ctx.signal && attempts < COMPACT_FLUSH_MAX_ATTEMPTS) {
      waitingForCompactRelease = true;
      compactFlushTimer = setTimeout(() => endCompaction(event, ctx, attempts + 1), 10);
      compactFlushTimer.unref?.();
      return;
    }
    clearCompactFlushTimer();
    flushBufferedEvents();
  };
  pi.on("session_compact_failed", (event, ctx) => endCompaction(event, ctx));
  pi.on("agent_settled", () => { if (!waitingForCompactRelease) return; clearCompactFlushTimer(); flushBufferedEvents(); });
  // Overflow recovery calls agent.continue() directly; non-triggering state keeps persisted history consistent.
  pi.on("session_compact", (event, ctx) => {
    endCompaction(event, ctx);
    const message = buildActiveTasksMessage();
    if (message) { try { pi.sendMessage(message, { triggerTurn: false }); } catch { /* closing */ } }
  });

  pi.events.on("pi-door:list-active-work", (data) => {
    const report = data as (item: { kind: "subagent" | "background"; label: string }) => void;
    for (const t of activeTasks.values()) {
      if (!t.ended) report({ kind: "background", label: `${t.kind} ${t.id}: ${t.description || t.command.slice(0, 80)}` });
    }
  });

  pi.on("session_shutdown", async () => {
    const closingController = shutdownController;
    clearCompactFlushTimer(); compacting = true; bufferedEvents.length = 0;
    const tasks = [...activeTasks.values()];
    for (const t of tasks) { t.stoppedByUser = true; if (!t.ended) killProcessTree(t.child, t.exited); }
    closingController.abort();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled([...tasks.map((t) => finalizeTask(t, "stopped")), ...pendingShellRuns]),
        new Promise<void>((r) => { timer = setTimeout(r, SHUTDOWN_CLEANUP_TIMEOUT_MS); }),
      ]);
    } finally { clearTimeout(timer); }
    if (shutdownController === closingController) { bufferedEvents.length = 0; process.removeListener("exit", onProcessExit); }
  });

  pi.registerMessageRenderer<BackgroundEventDetails>(EVENT_MESSAGE_TYPE, (message, { expanded }, theme) => {
    const d = message.details;
    if (!d) return new Text(typeof message.content === "string" ? message.content : "", 0, 0);
    const tag = d.kind === "monitor" ? "monitor" : "bg";
    const title = d.description || oneLineClip(d.command, 60);
    const color = d.status === "completed" ? "success" : d.status === "timed_out" ? "warning" : "error";
    const badge = d.event === "stdout"
      ? theme.fg("accent", `[${tag}:${d.id}]`)
      : theme.fg(color, `[${tag}:${d.id} ${d.status ?? "ended"}${d.exitCode != null ? ` code=${d.exitCode}` : ""}]`);
    const lines = [`${badge} ${title} ${theme.fg("muted", `(${d.elapsedSeconds}s)`)}`];
    if (expanded) {
      lines.push(theme.fg("muted", `log: ${d.logPath}`));
      if (d.preview) lines.push(theme.fg("toolOutput", d.preview));
    } else if (d.preview) {
      const pLines = d.preview.split("\n");
      lines.push(theme.fg("toolOutput", pLines.slice(-3).join("\n")));
      if (pLines.length > 3) lines.push(theme.fg("muted", `... (${pLines.length - 3} more lines; log: ${d.logPath})`));
    }
    if (d.logError) lines.push(theme.fg("warning", `Partial log: ${d.logError}`));
    const box = new Box(1, 0, (t) => theme.bg("customMessageBg", t));
    box.addChild(new Text(lines.join("\n"), 0, 0));
    return box;
  });

  pi.registerCommand("bg", {
    description: "List or stop active background commands and monitors (/bg [stop <id|all>])",
    handler: async (args, ctx) => {
      latestCtx = ctx;
      const trimmed = args.trim();
      if (trimmed.startsWith("stop")) {
        const target = trimmed.slice(4).trim();
        if (!target) { ctx.ui.notify("Usage: /bg stop <id|all>", "warning"); return; }
        if (target === "all") {
          const count = await stopAllTasks();
          ctx.ui.notify(count > 0 ? `Stopped ${count} background task(s).` : "No background tasks were stopped.", "info");
          return;
        }
        const res = await stopTask(target);
        ctx.ui.notify(res.message, res.ok ? "info" : "warning");
        return;
      }
      const now = Date.now(); const nowPerf = performance.now();
      const lines = activeTasks.size === 0 ? ["No active background tasks."] : [`Active (${activeTasks.size}):`];
      for (const t of activeTasks.values()) {
        const { elapsed, remaining } = formatTaskTiming(t, now, nowPerf);
        lines.push(`- ${t.id} [${t.kind}] pid=${t.pid} ${elapsed}${remaining !== undefined ? ` rem=${remaining}` : ""} - ${t.description || oneLineClip(t.command, 60)}`, `  log: ${t.logPath}`);
      }
      if (finishedHistory.length > 0) {
        lines.push("", "Recent:", ...finishedHistory.slice(-5).reverse().map((i) =>
          `- ${i.id} [${i.kind}] ${i.status}${i.exitCode !== null ? ` code=${i.exitCode}` : ""} (${i.elapsedSeconds}s) - ${i.description || oneLineClip(i.command, 50)}`));
      }
      ctx.ui.notify(lines.join("\n"), "info");
    },
  });

  const bgDescParts = [
    ...(config.autoBackgroundSeconds > 0 ? [`Commands without \`timeout\` auto-background after ${config.autoBackgroundSeconds}s`] : []),
    ...(config.backgroundDefaultTimeoutSeconds > 0 ? [`background tasks default to a ${config.backgroundDefaultTimeoutSeconds}s cap (pass \`timeout\` for longer jobs)`] : []),
  ];
  const bgDescSentence = bgDescParts.length ? ` ${bgDescParts.join("; ").replace(/^[a-z]/, (c) => c.toUpperCase())}.` : "";

  pi.registerTool({
    name: "bash",
    label: "bash",
    description: `Run a bash command in cwd. Returns combined stdout/stderr; large output is truncated with a temp file path.${bgDescSentence}`,
    promptSnippet: baseBash.promptSnippet,
    promptGuidelines: baseBash.promptGuidelines,
    parameters: Type.Object({
      command: Type.String({ description: "Shell command" }),
      description: Type.Optional(Type.String({ description: "Clear, concise description of what this command does in active voice" })),
      timeout: Type.Optional(Type.Number({ description: "Hard kill timeout in seconds (disables auto-background in foreground; overrides default cap in background)" })),
      run_in_background: Type.Optional(Type.Boolean({ description: "Run in background; logs to file and notifies on exit" })),
    }),
    outputSchema: Type.Union([
      Type.Object({
        output: Type.String(), truncated: Type.Boolean(), full_output_path: Type.Optional(Type.String()),
        exit_code: Type.Number(), wall_time_seconds: Type.Number(),
      }),
      Type.Object({
        backgrounded: Type.Literal(true), id: Type.String(), pid: Type.Number(), log_path: Type.String(),
        auto_backgrounded: Type.Optional(Type.Boolean()),
      }),
    ]),
    renderCall(args, theme, context) {
      const rendered = baseBash.renderCall
        ? baseBash.renderCall(args as Parameters<NonNullable<typeof baseBash.renderCall>>[0], theme, context)
        : new Text(`$ ${String((args as { command?: unknown })?.command ?? "")}`, 0, 0);
      if ((args as { run_in_background?: unknown })?.run_in_background && rendered instanceof Text) {
        const current = (rendered as unknown as { text?: string }).text;
        if (typeof current === "string" && !current.includes("(background)")) rendered.setText(`${current}${theme.fg("muted", " (background)")}`);
      }
      return rendered;
    },
    renderResult: baseBash.renderResult,
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      latestCtx = ctx;
      currentSessionId = ctx.sessionManager.getSessionId() || currentSessionId;
      const cwd = ctx.cwd || process.cwd();
      const description = params.description?.trim() || undefined;
      if (params.run_in_background) {
        const timeoutSeconds = params.timeout ?? (config.backgroundDefaultTimeoutSeconds > 0 ? config.backgroundDefaultTimeoutSeconds : undefined);
        if (timeoutSeconds !== undefined) resolveTimeoutMs(timeoutSeconds);
        return runShellTool(signal, (runSignal) => startImmediateBackground({ kind: "bash", command: params.command, description, cwd, timeoutSeconds, signal: runSignal, ctx }));
      }
      return runShellTool(signal, (runSignal) => runForegroundBash({ command: params.command, description, cwd, timeoutSeconds: params.timeout, signal: runSignal, onUpdate, ctx }));
    },
  });

  pi.registerTool({
    name: "monitor",
    label: "monitor",
    description:
      "Background command pushing batched stdout bursts as notifications. Only stdout triggers events (redirect `2>&1` if needed); stderr logs to file and surfaces on failure. Filter streams line-buffered (`grep --line-buffered`, `jq --unbuffered`) or pace with `sleep`; excessive rate auto-stops. Ends at `timeout` (re-arm if needed) or `bg_stop`.",
    exposure: "deferred",
    executionMode: "parallel",
    parameters: Type.Object({
      command: Type.String({ description: "Shell command (stdout emits events)" }),
      description: Type.String({ description: "Short label for notifications (e.g. 'deploy.log errors', 'migration check')" }),
      timeout: Type.Optional(Type.Number({ description: `Lifetime in seconds (default ${config.monitorDefaultTimeoutSeconds}, max ${config.monitorMaxTimeoutSeconds})` })),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      latestCtx = ctx;
      currentSessionId = ctx.sessionManager.getSessionId() || currentSessionId;
      const command = params.command.trim(); const description = params.description.trim();
      if (!command) throw new Error("monitor requires a non-empty command.");
      if (!description) throw new Error("monitor requires a non-empty description.");
      const timeoutSeconds = params.timeout ?? config.monitorDefaultTimeoutSeconds;
      resolveTimeoutMs(timeoutSeconds);
      if (timeoutSeconds > config.monitorMaxTimeoutSeconds) {
        throw new Error(`monitor timeout exceeds max (${config.monitorMaxTimeoutSeconds}s); re-arm on timeout if longer watching is needed.`);
      }
      return runShellTool(signal, (runSignal) => startImmediateBackground({ kind: "monitor", command, description, cwd: ctx.cwd || process.cwd(), timeoutSeconds, signal: runSignal, ctx }));
    },
  });

  pi.registerTool({
    name: "bg_stop",
    label: "bg_stop",
    description: "Stop a background bash task or monitor by ID (kills its process group).",
    exposure: "deferred",
    executionMode: "parallel",
    parameters: Type.Object({ id: Type.String({ description: "Task ID returned on start" }) }),
    async execute(_toolCallId, params) {
      const id = params.id.trim();
      if (!id) throw new Error("bg_stop requires a non-empty task id.");
      const res = await stopTask(id);
      return { content: [{ type: "text", text: res.message }], details: res.ok ? res.details : undefined, ...(res.ok ? {} : { isError: true }) };
    },
  });
}
