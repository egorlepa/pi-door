import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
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

const DEFAULT_SYSTEM_HINT =
  "For live shell streams or polling external state, use `monitor`.";

interface BackgroundConfig {
  autoBackgroundSeconds: number;
  backgroundDefaultTimeoutSeconds: number;
  startupGraceMs: number;
  monitorDefaultTimeoutSeconds: number;
  monitorMaxTimeoutSeconds: number;
  monitorBatchMs: number;
  monitorMaxEventBytes: number;
  monitorFirehoseWindowMs: number;
  monitorFirehoseMaxEvents: number;
  notificationTailBytes: number;
  maxLogBytes: number;
  systemHint?: string | false;
}

const DEFAULT_CONFIG: BackgroundConfig = {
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
};

type ShellDetails = BashToolDetails & Record<string, unknown>;

type TaskKind = "bash" | "monitor";
type TaskEndReason = "completed" | "failed" | "timed_out" | "rate_limited" | "stopped" | "error";

interface BackgroundEventDetails {
  id: string;
  kind: TaskKind;
  event: "exit" | "stdout" | "ended";
  description?: string;
  command: string;
  status?: TaskEndReason;
  exitCode?: number | null;
  elapsedSeconds: number;
  logPath: string;
  logCapped?: boolean;
  logError?: string;
  preview?: string;
  summary?: string;
}

interface FinishedTaskRecord {
  id: string;
  kind: TaskKind;
  command: string;
  description?: string;
  logPath: string;
  status: TaskEndReason;
  logError?: string;
  logCapped?: boolean;
  exitCode: number | null;
  elapsedSeconds: number;
  finishedAt: number;
}

interface LiveTask {
  id: string;
  kind: TaskKind;
  command: string;
  description?: string;
  cwd: string;
  child: ChildProcess;
  pid: number;
  startedAt: number;
  logPath: string;
  log: TaskLog;
  timeoutSeconds?: number;
  deadlineAt?: number; // performance.now() timebase
  timeoutTimer?: ReturnType<typeof setTimeout>;
  stoppedByUser: boolean;
  ended: boolean;
  endReason?: TaskEndReason;
  // Rolling combined output tail for bash exit notifications
  tailRing: Buffer[];
  tailRingBytes: number;
  tailRingLimit: number;
  // Monitor-specific state
  stdoutDecoder?: StringDecoder;
  pendingStdoutBuf: Buffer[];
  pendingStdoutBytes: number;
  pendingStdoutTruncated: boolean;
  batchTimer?: ReturnType<typeof setTimeout>;
  eventTimestamps: number[];
  stderrRing: Buffer[];
  stderrRingBytes: number;
  // Live exit synchronization
  exited: boolean;
  exitCode: number | null;
  stdoutEnded: boolean;
  stderrEnded: boolean;
  postExitTimer?: ReturnType<typeof setTimeout>;
  cleanupListeners?: () => void;
  finishing?: Promise<void>;
}

function readBoundedNumber(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  if (value < min || value > max) return fallback;
  return value;
}

function readBoundedInteger(value: unknown, fallback: number, min: number, max: number): number {
  return Math.floor(readBoundedNumber(value, fallback, min, max));
}

function loadConfig(): BackgroundConfig {
  const configPath = path.join(getAgentDir(), CONFIG_FILENAME);
  if (!fs.existsSync(configPath)) return { ...DEFAULT_CONFIG };
  try {
    const raw = JSON.parse(fs.readFileSync(configPath, "utf8")) as Partial<BackgroundConfig>;
    const monitorMaxTimeoutSeconds = readBoundedNumber(
      raw.monitorMaxTimeoutSeconds,
      DEFAULT_CONFIG.monitorMaxTimeoutSeconds,
      10,
      MAX_TIMEOUT_SECONDS,
    );
    const monitorDefaultTimeoutSeconds = Math.min(
      readBoundedNumber(
        raw.monitorDefaultTimeoutSeconds,
        DEFAULT_CONFIG.monitorDefaultTimeoutSeconds,
        1,
        monitorMaxTimeoutSeconds,
      ),
      monitorMaxTimeoutSeconds,
    );
    return {
      autoBackgroundSeconds: readBoundedNumber(
        raw.autoBackgroundSeconds,
        DEFAULT_CONFIG.autoBackgroundSeconds,
        0,
        MAX_TIMEOUT_SECONDS,
      ),
      backgroundDefaultTimeoutSeconds: readBoundedNumber(
        raw.backgroundDefaultTimeoutSeconds,
        DEFAULT_CONFIG.backgroundDefaultTimeoutSeconds,
        0,
        MAX_TIMEOUT_SECONDS,
      ),
      startupGraceMs: readBoundedNumber(raw.startupGraceMs, DEFAULT_CONFIG.startupGraceMs, 0, 10_000),
      monitorDefaultTimeoutSeconds,
      monitorMaxTimeoutSeconds,
      monitorBatchMs: readBoundedNumber(raw.monitorBatchMs, DEFAULT_CONFIG.monitorBatchMs, 50, 10_000),
      monitorMaxEventBytes: readBoundedInteger(
        raw.monitorMaxEventBytes,
        DEFAULT_CONFIG.monitorMaxEventBytes,
        256,
        65_536,
      ),
      monitorFirehoseWindowMs: readBoundedNumber(
        raw.monitorFirehoseWindowMs,
        DEFAULT_CONFIG.monitorFirehoseWindowMs,
        1000,
        600_000,
      ),
      monitorFirehoseMaxEvents: readBoundedInteger(
        raw.monitorFirehoseMaxEvents, DEFAULT_CONFIG.monitorFirehoseMaxEvents, 1, 1000,
      ),
      notificationTailBytes: readBoundedInteger(
        raw.notificationTailBytes,
        DEFAULT_CONFIG.notificationTailBytes,
        256,
        32_768,
      ),
      maxLogBytes: readBoundedInteger(
        raw.maxLogBytes,
        DEFAULT_CONFIG.maxLogBytes,
        64 * 1024,
        1024 * 1024 * 1024,
      ),
      systemHint:
        raw.systemHint === false || typeof raw.systemHint === "string"
          ? raw.systemHint
          : undefined,
    };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

function resolveSystemHint(config: BackgroundConfig): string | null {
  if (config.systemHint === false) return null;
  if (typeof config.systemHint === "string") {
    const trimmed = config.systemHint.trim();
    return trimmed || null;
  }
  return DEFAULT_SYSTEM_HINT;
}

function sanitizeOutput(str: string): string {
  return str.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\uFFF9-\uFFFB]/g, "");
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeNotificationBody(text: string): string {
  return text.replace(/<\/(background-notification|monitor-event|monitor-ended)>/g, "&lt;/$1>");
}

function sliceUtf8Head(buf: Buffer, maxBytes: number): string {
  if (maxBytes <= 0 || buf.length === 0) return "";
  if (buf.length <= maxBytes) return buf.toString("utf8");
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString("utf8");
}

function sliceUtf8Tail(buf: Buffer, maxBytes: number): string {
  if (maxBytes <= 0 || buf.length === 0) return "";
  let start = Math.max(0, buf.length - maxBytes);
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) start++;
  return buf.subarray(start).toString("utf8");
}

function appendToRing(ring: Buffer[], currentBytes: number, chunk: Buffer, limitBytes: number): number {
  if (chunk.length === 0 || limitBytes <= 0) return currentBytes;
  ring.push(chunk);
  let total = currentBytes + chunk.length;
  while (ring.length) {
    const first = ring[0];
    let skip = Math.min(first.length, Math.max(0, total - limitBytes));
    while (skip < first.length && (first[skip] & 0xc0) === 0x80) skip++;
    total -= skip;
    if (skip < first.length) {
      if (skip) ring[0] = first.subarray(skip);
      break;
    }
    ring.shift();
  }
  return total;
}

function ringToUtf8Tail(ring: Buffer[], maxBytes: number): string {
  if (ring.length === 0) return "";
  const combined = ring.length === 1 ? ring[0] : Buffer.concat(ring);
  return sanitizeOutput(sliceUtf8Tail(combined, maxBytes));
}

function formatElapsed(ms: number): string {
  const secs = Math.max(0, ms) / 1000;
  if (secs < 60) return `${secs.toFixed(1)}s`;
  const totalSecs = Math.round(secs);
  const mins = Math.floor(totalSecs / 60);
  const rem = totalSecs % 60;
  return rem === 0 ? `${mins}m` : `${mins}m${rem}s`;
}

function truncateSingleLine(text: string, maxLen = 80): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  if (oneLine.length <= maxLen) return oneLine;
  return `${oneLine.slice(0, maxLen - 3)}...`;
}

function resolveExitCode(code: number | null, signal: NodeJS.Signals | null): number {
  if (code !== null) return code;
  if (signal) {
    const sigNum = os.constants.signals[signal];
    if (typeof sigNum === "number") return 128 + sigNum;
  }
  return 1;
}

function killProcessTree(child: ChildProcess, exited = false): boolean {
  const pid = child.pid;
  if (pid === undefined || pid <= 0) return false;
  exited ||= child.exitCode !== null || child.signalCode !== null;
  if (process.platform === "win32") {
    if (exited) return false;
    try {
      const killer = spawn(
        path.join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe"),
        ["/F", "/T", "/PID", String(pid)],
        { stdio: "ignore", detached: true, windowsHide: true },
      );
      killer.once("error", () => {});
    } catch {
      // Ignore cleanup errors
    }
    return false;
  }

  if (process.platform === "darwin") {
    try {
      process.kill(-pid, "SIGSTOP");
    } catch {
      // Best-effort freeze before SIGKILL
    }
  }
  try {
    process.kill(-pid, "SIGKILL");
    return true;
  } catch {
    if (exited) return false;
    try {
      process.kill(pid, "SIGKILL");
      return true;
    } catch {
      return false;
    }
  }
}

function buildShellEnv(ctx?: ExtensionContext): NodeJS.ProcessEnv {
  const binDir = path.join(getAgentDir(), "bin");
  const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === "path") ?? "PATH";
  const currentPath = process.env[pathKey] ?? "";
  const pathEntries = currentPath.split(path.delimiter).filter(Boolean);
  const updatedPath = pathEntries.includes(binDir)
    ? currentPath
    : [binDir, currentPath].filter(Boolean).join(path.delimiter);

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    [pathKey]: updatedPath,
  };
  delete env.PI_SESSION_ID;
  delete env.PI_SESSION_FILE;
  delete env.PI_PROVIDER;
  delete env.PI_MODEL;
  delete env.PI_REASONING_LEVEL;

  if (ctx) {
    env.PI_SESSION_ID = ctx.sessionManager.getSessionId();
    const sessionFile = ctx.sessionManager.getSessionFile();
    if (sessionFile) env.PI_SESSION_FILE = sessionFile;
    if (ctx.model) {
      env.PI_PROVIDER = ctx.model.provider;
      env.PI_MODEL = ctx.model.id;
    }
    if (ctx.thinkingLevel) {
      env.PI_REASONING_LEVEL = ctx.thinkingLevel;
    }
  }
  return env;
}

function removeLog(filePath: string): void {
  try {
    fs.unlinkSync(filePath);
  } catch {
    // Best effort if a reader already removed the file or Windows still holds it.
  }
}

class TaskLog {
  bytesWritten = 0;
  capped = false;
  error?: Error;
  backpressured = false;

  private constructor(
    readonly path: string,
    readonly stream: fs.WriteStream,
    private readonly child: ChildProcess,
    private readonly limit: number,
  ) {
    stream.on("error", (error) => {
      this.error ??= error;
      this.resume();
    });
    stream.on("drain", () => this.resume());
    stream.once("close", () => this.resume());
  }

  static open(makePath: () => string, child: ChildProcess, limit: number): TaskLog {
    for (;;) {
      const filePath = makePath();
      let fd: number;
      try {
        fd = fs.openSync(filePath, "wx", 0o600);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
        throw error;
      }
      try {
        return new TaskLog(filePath, fs.createWriteStream(filePath, { fd }), child, limit);
      } catch (error) {
        fs.closeSync(fd);
        removeLog(filePath);
        throw error;
      }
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
    } catch (error) {
      this.error ??= error as Error;
      this.resume();
    }
  }

  get details() {
    return {
      ...(this.capped ? { logCapped: true } : {}),
      ...(this.error ? { logError: this.error.message } : {}),
    };
  }

  get note(): string {
    return this.error ? `\n[Partial log: ${this.error.message}]` : "";
  }

  get partial(): boolean {
    return this.capped || !!this.error;
  }

  get label(): string {
    return this.partial ? "partial log" : "full log";
  }
}

function closeStream(stream: fs.WriteStream | undefined): Promise<void> {
  if (!stream || stream.closed) return Promise.resolve();
  return new Promise<void>((resolve) => {
    stream.once("close", resolve);
    if (!stream.destroyed && !stream.writableEnded) stream.end();
  });
}

async function spawnShellProcess(
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  settings: ReturnType<ExtensionAPI["getSettings"]>,
): Promise<ChildProcess & { pid: number }> {
  if (settings.shellCommandPrefix) command = `${settings.shellCommandPrefix}\n${command}`;
  const shellPath = SettingsManager.inMemory({ shellPath: settings.shellPath }).getShellPath();
  const shellConfig = getShellConfig(shellPath) as {
    shell: string;
    args: string[];
    commandTransport?: string;
  };
  const commandFromStdin = shellConfig.commandTransport === "stdin";
  const child = spawn(
    shellConfig.shell,
    commandFromStdin ? shellConfig.args : [...shellConfig.args, command],
    {
      cwd,
      detached: process.platform !== "win32",
      env,
      stdio: [commandFromStdin ? "pipe" : "ignore", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  if (commandFromStdin) {
    child.stdin?.on("error", () => {});
    child.stdin?.end(command);
  }
  await new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("spawn", () => {
      child.removeListener("error", reject);
      resolve();
    });
  });
  if (!child.pid) throw new Error("Shell spawned without a PID");
  return child as ChildProcess & { pid: number };
}

function resolveTimeoutMs(timeout: number | undefined): number | undefined {
  if (timeout === undefined) return undefined;
  if (!Number.isFinite(timeout) || timeout <= 0) {
    throw new Error("Invalid timeout: must be a positive finite number of seconds");
  }
  const ms = timeout * 1000;
  if (ms > MAX_TIMEOUT_MS) {
    throw new Error(`Invalid timeout: maximum is ${MAX_TIMEOUT_SECONDS} seconds`);
  }
  return ms;
}

function countNewlines(buf: Buffer): number {
  let count = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0x0a) count++;
  }
  return count;
}

/**
 * Rolling foreground output accumulator that keeps small outputs in RAM,
 * lazily spills to a capped temp file past DEFAULT_MAX_BYTES (or >2000 lines),
 * and can hand off its open stream when promoted to a background task.
 */
class ForegroundAccumulator {
  private readonly tailLimitBytes = DEFAULT_MAX_BYTES * 2;
  private ramChunks: Buffer[] = [];
  private ramBytes = 0;
  private totalBytes = 0;
  private newlineCount = 0;
  private endsWithNewline = false;
  private lastLineBytes = 0;
  log?: TaskLog;

  constructor(private readonly createLog: () => TaskLog) {}

  append(chunk: Buffer): void {
    if (chunk.length === 0) return;
    this.totalBytes += chunk.length;
    this.newlineCount += countNewlines(chunk);
    this.endsWithNewline = chunk[chunk.length - 1] === 0x0a;
    const lastNl = chunk.lastIndexOf(0x0a);
    this.lastLineBytes = lastNl === -1 ? this.lastLineBytes + chunk.length : chunk.length - lastNl - 1;

    if (!this.log && this.totalBytes > DEFAULT_MAX_BYTES) {
      this.openFile();
    }

    this.log?.append(chunk);

    this.ramBytes = appendToRing(this.ramChunks, this.ramBytes, chunk, this.tailLimitBytes);
  }

  openFile(createLog = this.createLog): TaskLog {
    if (!this.log) {
      this.log = createLog();
      for (const chunk of this.ramChunks) this.log.append(chunk);
    }
    return this.log;
  }

  getLastLineBytes(): number {
    return this.lastLineBytes;
  }

  getTailText(maxBytes: number): string {
    return ringToUtf8Tail(this.ramChunks, maxBytes);
  }

  snapshot(): {
    content: string;
    truncation: TruncationResult;
    fullOutputPath?: string;
  } {
    const rawTail = sanitizeOutput(
      sliceUtf8Tail(
        this.ramChunks.length === 1 ? this.ramChunks[0] : Buffer.concat(this.ramChunks),
        this.tailLimitBytes,
      ),
    );
    const trunc = truncateTail(rawTail, {
      maxLines: DEFAULT_MAX_LINES,
      maxBytes: DEFAULT_MAX_BYTES,
    });
    const totalLines =
      this.totalBytes === 0 ? 0 : this.endsWithNewline ? this.newlineCount : this.newlineCount + 1;
    const wasTruncated = trunc.truncated || this.totalBytes > DEFAULT_MAX_BYTES;
    if (wasTruncated && !this.log) {
      this.openFile();
    }
    const merged: TruncationResult = {
      ...trunc,
      truncated: wasTruncated,
      truncatedBy: wasTruncated ? (trunc.truncatedBy ?? "bytes") : null,
      totalLines: Math.max(trunc.totalLines, totalLines),
      totalBytes: this.totalBytes,
    };
    return {
      content: merged.content,
      truncation: merged,
      fullOutputPath: wasTruncated && this.log && !this.log.partial ? this.log.path : undefined,
    };
  }

  async close(): Promise<void> {
    await closeStream(this.log?.stream);
  }

  readFullOutput(maxBytes: number): { content: string; truncated: boolean } {
    const fromRing = () => ({
      content: this.getTailText(maxBytes),
      truncated: !!this.log?.capped || this.totalBytes > Math.min(this.ramBytes, maxBytes),
    });
    if (!this.log || this.log.capped || this.log.error) return fromRing();
    try {
      const stat = fs.statSync(this.log.path);
      if (stat.size <= maxBytes) {
        return { content: sanitizeOutput(fs.readFileSync(this.log.path, "utf8")), truncated: false };
      }
      const fd = fs.openSync(this.log.path, "r");
      try {
        const pos = Math.max(0, stat.size - maxBytes);
        const buf = Buffer.allocUnsafe(stat.size - pos);
        const n = fs.readSync(fd, buf, 0, buf.length, pos);
        return {
          content: sanitizeOutput(sliceUtf8Tail(buf.subarray(0, n), maxBytes)),
          truncated: true,
        };
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return fromRing();
    }
  }
}

export default function backgroundExtension(pi: ExtensionAPI) {
  let config = loadConfig();
  let cachedSystemHint: string | null | undefined;
  let currentSessionId = `s-${randomBytes(4).toString("hex")}`;
  let latestCtx: ExtensionContext | undefined;
  let tempRoot: string | undefined;
  let compacting = false;
  let compactFlushTimer: ReturnType<typeof setTimeout> | undefined;
  const bufferedEvents: { content: string; details: BackgroundEventDetails }[] = [];
  const usedIds = new Set<string>();
  const foregroundLogs: string[] = [];

  const activeTasks = new Map<string, LiveTask>();
  const finishedHistory: FinishedTaskRecord[] = [];
  const ownedChildren = new Set<ChildProcess>();
  let shutdownController = new AbortController();
  const pendingShellRuns = new Set<Promise<unknown>>();

  const runShellTool = async <T>(
    signal: AbortSignal | undefined,
    run: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> => {
    const combinedSignal = signal
      ? AbortSignal.any([signal, shutdownController.signal])
      : shutdownController.signal;
    const pending = run(combinedSignal);
    pendingShellRuns.add(pending);
    try {
      return await pending;
    } finally {
      pendingShellRuns.delete(pending);
    }
  };

  const baseBash = createBashToolDefinition(process.cwd());

  const allocateId = (kind: TaskKind): string => {
    let id: string;
    do {
      id = `${kind === "monitor" ? "mon" : "bg"}_${randomBytes(6).toString("hex")}`;
    } while (usedIds.has(id));
    usedIds.add(id);
    return id;
  };

  const keepForegroundLog = (log: TaskLog | undefined) => {
    if (!log) return;
    foregroundLogs.push(log.path);
    if (foregroundLogs.length > MAX_FINISHED_HISTORY) removeLog(foregroundLogs.shift()!);
  };

  const makeTaskLogPath = (id: string): string => {
    tempRoot ??= fs.mkdtempSync(path.join(os.tmpdir(), "pi-bg-"));
    const session = currentSessionId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64) || "session";
    const dir = path.join(tempRoot, session);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const nonce = randomBytes(3).toString("hex");
    return path.join(dir, `${id}-${nonce}.log`);
  };

  const onProcessExit = () => {
    for (const child of ownedChildren) {
      killProcessTree(child);
    }
    ownedChildren.clear();
  };
  process.on("exit", onProcessExit);

  const updateStatus = (ctx?: ExtensionContext) => {
    const target = ctx ?? latestCtx;
    if (!target?.hasUI) return;
    if (target.mode === "rpc") {
      const payload = [...activeTasks.values()].map(({ id, startedAt }) => ({ id, startedAt }));
      target.ui.setStatus(DATA_STATUS_KEY, payload.length === 0 ? undefined : JSON.stringify(payload));
      return;
    }
    if (activeTasks.size === 0) {
      target.ui.setStatus(STATUS_KEY, undefined);
      return;
    }
    let bashCount = 0;
    let monCount = 0;
    for (const task of activeTasks.values()) {
      if (task.kind === "monitor") monCount++;
      else bashCount++;
    }
    const parts: string[] = [];
    if (bashCount > 0) parts.push(`${bashCount} bg`);
    if (monCount > 0) parts.push(`${monCount} mon`);
    target.ui.setStatus(STATUS_KEY, `bg: ${parts.join(", ")}`);
  };

  const recordFinished = (task: LiveTask, status: TaskEndReason, exitCode: number | null) => {
    finishedHistory.push({
      id: task.id,
      kind: task.kind,
      command: task.command,
      description: task.description,
      logPath: task.logPath,
      status,
      ...task.log.details,
      exitCode,
      elapsedSeconds: Math.round((Date.now() - task.startedAt) / 100) / 10,
      finishedAt: Date.now(),
    });
    if (finishedHistory.length > MAX_FINISHED_HISTORY) {
      removeLog(finishedHistory.shift()!.logPath);
    }
  };

  const sendBackgroundEvent = (content: string, details: BackgroundEventDetails) => {
    if (compacting) {
      bufferedEvents.push({ content, details });
      return;
    }
    try {
      pi.sendMessage<BackgroundEventDetails>(
        {
          customType: EVENT_MESSAGE_TYPE,
          content,
          display: true,
          details,
        },
        {
          triggerTurn: true,
          deliverAs: "followUp",
        },
      );
    } catch {
      // Session may already be shutting down
    }
  };

  const flushBufferedEvents = () => {
    compacting = false;
    for (const { content, details } of bufferedEvents.splice(0)) sendBackgroundEvent(content, details);
  };

  const clearTaskTimers = (task: LiveTask) => {
    if (task.timeoutTimer) {
      clearTimeout(task.timeoutTimer);
      task.timeoutTimer = undefined;
    }
    if (task.batchTimer) {
      clearTimeout(task.batchTimer);
      task.batchTimer = undefined;
    }
    if (task.postExitTimer) {
      clearTimeout(task.postExitTimer);
      task.postExitTimer = undefined;
    }
  };

  const appendMonitorStdoutBuf = (task: LiveTask, chunk: Buffer) => {
    const cap = config.monitorMaxEventBytes + 1;
    if (task.pendingStdoutBytes >= cap) {
      task.pendingStdoutTruncated = true;
      return;
    }
    const remaining = cap - task.pendingStdoutBytes;
    if (chunk.length > remaining) {
      task.pendingStdoutBuf.push(chunk.subarray(0, remaining));
      task.pendingStdoutBytes += remaining;
      task.pendingStdoutTruncated = true;
    } else {
      task.pendingStdoutBuf.push(chunk);
      task.pendingStdoutBytes += chunk.length;
    }
  };

  const drainPendingMonitorStdout = (task: LiveTask): { text: string; truncated: boolean } => {
    if (task.stdoutDecoder) {
      const trailing = task.stdoutDecoder.end();
      if (trailing) {
        appendMonitorStdoutBuf(task, Buffer.from(trailing, "utf8"));
      }
      task.stdoutDecoder = undefined;
    }
    if (task.pendingStdoutBuf.length === 0) {
      task.pendingStdoutBytes = 0;
      task.pendingStdoutTruncated = false;
      return { text: "", truncated: false };
    }
    const combined =
      task.pendingStdoutBuf.length === 1 ? task.pendingStdoutBuf[0] : Buffer.concat(task.pendingStdoutBuf);
    const truncated = task.pendingStdoutTruncated || combined.length > config.monitorMaxEventBytes;
    const text = sanitizeOutput(
      sliceUtf8Head(combined, config.monitorMaxEventBytes).replace(/\r\n/g, "\n"),
    ).trimEnd();
    task.pendingStdoutBuf = [];
    task.pendingStdoutBytes = 0;
    task.pendingStdoutTruncated = false;
    return { text, truncated };
  };

  const finishTask = async (task: LiveTask, forcedReason?: TaskEndReason) => {
    task.ended = true;

    clearTaskTimers(task);
    task.cleanupListeners?.();
    ownedChildren.delete(task.child);
    task.child.stdout?.destroy();
    task.child.stderr?.destroy();
    await closeStream(task.log.stream);
    activeTasks.delete(task.id);
    updateStatus();

    const elapsedMs = Date.now() - task.startedAt;
    const elapsedSeconds = Math.round(elapsedMs / 100) / 10;
    const exitCode =
      task.exitCode !== null || task.child.signalCode
        ? resolveExitCode(task.exitCode, task.child.signalCode)
        : null;

    if (task.stoppedByUser) {
      recordFinished(task, "stopped", exitCode);
      return;
    }

    const reason: TaskEndReason =
      forcedReason ??
      task.endReason ??
      (exitCode === 0 ? "completed" : "failed");

    recordFinished(task, reason, exitCode);

    if (task.kind === "bash") {
      const tail = ringToUtf8Tail(task.tailRing, config.notificationTailBytes).trimEnd();
      const attrs = [
        `id="${escapeXmlAttr(task.id)}"`,
        ...(task.description ? [`description="${escapeXmlAttr(task.description)}"`] : []),
        `status="${reason}"`,
        ...(exitCode !== null ? [`exit_code="${exitCode}"`] : []),
        `elapsed="${formatElapsed(elapsedMs)}"`,
        `log="${escapeXmlAttr(task.logPath)}"`,
      ].join(" ");
      const bodyParts = [`command: ${truncateSingleLine(task.command, 160)}`];
      if (reason === "timed_out" && task.timeoutSeconds !== undefined) {
        bodyParts.push(`Timed out after ${task.timeoutSeconds}s.`);
      }
      if (tail) {
        bodyParts.push(`output_tail:\n${tail}`);
      }
      const xml = `<background-notification ${attrs}>\n${escapeNotificationBody(bodyParts.join("\n") + task.log.note)}\n</background-notification>`;
      sendBackgroundEvent(xml, {
        id: task.id,
        kind: "bash",
        event: "exit",
        description: task.description,
        command: task.command,
        status: reason,
        exitCode,
        elapsedSeconds,
        logPath: task.logPath,
        ...task.log.details,
        preview: tail,
      });
      return;
    }

    // Merge unflushed stdout into the final notification so one-shot monitors emit one turn.
    const finalStdout = drainPendingMonitorStdout(task);
    const stderrTail = ringToUtf8Tail(task.stderrRing, config.notificationTailBytes).trimEnd();
    const descAttr = task.description ? ` description="${escapeXmlAttr(task.description)}"` : "";
    const exitAttr =
      exitCode !== null && reason !== "timed_out" && reason !== "rate_limited"
        ? ` exit_code="${exitCode}"`
        : "";
    const attrs = `id="${escapeXmlAttr(task.id)}"${descAttr} reason="${reason}"${exitAttr} elapsed="${formatElapsed(elapsedMs)}" log="${escapeXmlAttr(task.logPath)}"`;

    const bodyParts: string[] = [];
    if (reason === "timed_out") {
      bodyParts.push(`Timed out after ${task.timeoutSeconds}s; re-arm with \`monitor\` if needed.`);
    } else if (reason === "rate_limited") {
      bodyParts.push(
        `Auto-stopped: >${config.monitorFirehoseMaxEvents} events in ${Math.round(config.monitorFirehoseWindowMs / 1000)}s. Filter stdout (e.g. \`grep --line-buffered\`) before re-arming.`,
      );
    }
    if (finalStdout.text || finalStdout.truncated) {
      const stdoutBlock = finalStdout.truncated
        ? `${finalStdout.text}\n[truncated; ${task.log.label}: ${task.logPath}]`
        : finalStdout.text;
      bodyParts.push(`stdout:\n${stdoutBlock}`);
    }
    if (stderrTail && (reason === "failed" || reason === "error")) {
      bodyParts.push(`stderr_tail:\n${stderrTail}`);
    }
    if (bodyParts.length === 0) {
      bodyParts.push("(no output)");
    }

    const xml = `<monitor-ended ${attrs}>\n${escapeNotificationBody(bodyParts.join("\n") + task.log.note)}\n</monitor-ended>`;
    sendBackgroundEvent(xml, {
      id: task.id,
      kind: "monitor",
      event: "ended",
      description: task.description,
      command: task.command,
      status: reason,
      exitCode,
      elapsedSeconds,
      logPath: task.logPath,
      ...task.log.details,
      preview: finalStdout.text || stderrTail || undefined,
      summary: bodyParts[0],
    });
  };

  const finalizeTask = (task: LiveTask, reason?: TaskEndReason) =>
    task.finishing ??= finishTask(task, reason);

  const flushMonitorBatch = (task: LiveTask) => {
    task.batchTimer = undefined;
    if (task.ended || task.stoppedByUser) return;

    const combined =
      task.pendingStdoutBuf.length === 1 ? task.pendingStdoutBuf[0] : Buffer.concat(task.pendingStdoutBuf);
    const truncated = task.pendingStdoutTruncated || combined.length > config.monitorMaxEventBytes;
    const text = sanitizeOutput(
      sliceUtf8Head(combined, config.monitorMaxEventBytes).replace(/\r\n/g, "\n"),
    ).trimEnd();
    task.pendingStdoutBuf = [];
    task.pendingStdoutBytes = 0;
    task.pendingStdoutTruncated = false;
    if (!text && !truncated) return;

    const now = Date.now();
    const cutoff = now - config.monitorFirehoseWindowMs;
    task.eventTimestamps = task.eventTimestamps.filter((ts) => ts >= cutoff);

    if (task.eventTimestamps.length >= config.monitorFirehoseMaxEvents) {
      task.pendingStdoutBuf = [combined];
      task.pendingStdoutBytes = combined.length;
      task.pendingStdoutTruncated = truncated;
      task.endReason = "rate_limited";
      killProcessTree(task.child, task.exited);
      finalizeTask(task, "rate_limited");
      return;
    }

    task.eventTimestamps.push(now);
    const elapsedMs = now - task.startedAt;
    const descAttr = task.description ? ` description="${escapeXmlAttr(task.description)}"` : "";
    const attrs = `id="${escapeXmlAttr(task.id)}"${descAttr} elapsed="${formatElapsed(elapsedMs)}" log="${escapeXmlAttr(task.logPath)}"`;
    const body = truncated ? `${text}\n[truncated; ${task.log.label}: ${task.logPath}]` : text;
    const xml = `<monitor-event ${attrs}>\n${escapeNotificationBody(body + task.log.note)}\n</monitor-event>`;

    sendBackgroundEvent(xml, {
      id: task.id,
      kind: "monitor",
      event: "stdout",
      description: task.description,
      command: task.command,
      elapsedSeconds: Math.round(elapsedMs / 100) / 10,
      logPath: task.logPath,
      ...task.log.details,
      preview: text,
    });
  };

  const ensureBgStopActive = () => {
    const active = pi.getActiveTools();
    if (active.includes("bg_stop")) return;
    if (!pi.getAllTools().some((tool) => tool.name === "bg_stop")) return;
    pi.setActiveTools([...active, "bg_stop"]);
  };

  const buildActiveTasksMessage = () => {
    if (activeTasks.size === 0) return undefined;
    const now = Date.now();
    const rows: string[] = [];
    for (const task of activeTasks.values()) {
      const elapsed = formatElapsed(now - task.startedAt);
      const remainingPart =
        task.deadlineAt !== undefined
          ? ` remaining=${formatElapsed(Math.max(0, task.deadlineAt - performance.now()))}`
          : "";
      const label =
        task.kind === "monitor" && task.description
          ? `desc="${escapeXmlAttr(truncateSingleLine(task.description, 80))}"`
          : `cmd="${escapeXmlAttr(truncateSingleLine(task.command, 80))}"`;
      rows.push(`- ${task.id} [${task.kind}] elapsed=${elapsed}${remainingPart} log=${task.logPath} ${label}`);
    }
    const content = [
      "<active-background-tasks>",
      "Still running from earlier in this session (will wake this session on exit; stop via `bg_stop` if no longer needed):",
      ...rows,
      "</active-background-tasks>",
    ].join("\n");
    return {
      customType: STATE_MESSAGE_TYPE,
      content,
      display: false as const,
      details: { count: activeTasks.size, ids: [...activeTasks.keys()] },
    };
  };

  const attachLiveTask = (task: LiveTask) => {
    activeTasks.set(task.id, task);
    updateStatus();

    const maybeFinishAfterExit = () => {
      if (!task.exited || task.ended) return;
      if (task.stdoutEnded && task.stderrEnded) {
        finalizeTask(task);
      }
    };

    const armPostExitGrace = () => {
      if (task.postExitTimer) clearTimeout(task.postExitTimer);
      task.postExitTimer = setTimeout(() => {
        if (task.log.backpressured) armPostExitGrace();
        else void finalizeTask(task);
      }, EXIT_STDIO_GRACE_MS);
    };

    const onStdoutData = (chunk: Buffer) => {
      if (task.ended) return;
      task.log.append(chunk);
      if (task.kind === "bash") {
        task.tailRingBytes = appendToRing(task.tailRing, task.tailRingBytes, chunk, task.tailRingLimit);
      } else {
        if (!task.stdoutDecoder) task.stdoutDecoder = new StringDecoder("utf8");
        const decoded = task.stdoutDecoder.write(chunk);
        if (decoded) {
          appendMonitorStdoutBuf(task, Buffer.from(decoded, "utf8"));
          if (!task.batchTimer) {
            task.batchTimer = setTimeout(() => flushMonitorBatch(task), config.monitorBatchMs);
          }
        }
      }
      if (task.exited) armPostExitGrace();
    };

    const onStderrData = (chunk: Buffer) => {
      if (task.ended) return;
      task.log.append(chunk);
      if (task.kind === "bash") {
        task.tailRingBytes = appendToRing(task.tailRing, task.tailRingBytes, chunk, task.tailRingLimit);
      } else {
        task.stderrRingBytes = appendToRing(
          task.stderrRing,
          task.stderrRingBytes,
          chunk,
          MONITOR_STDERR_RING_BYTES,
        );
      }
      if (task.exited) armPostExitGrace();
    };

    const onStdoutEnd = () => {
      task.stdoutEnded = true;
      maybeFinishAfterExit();
    };
    const onStderrEnd = () => {
      task.stderrEnded = true;
      maybeFinishAfterExit();
    };
    const onExit = (code: number | null) => {
      task.exited = true;
      task.exitCode = code;
      maybeFinishAfterExit();
      if (!task.ended) armPostExitGrace();
    };
    const onClose = (code: number | null) => {
      task.exited = true;
      if (task.exitCode === null) task.exitCode = code;
      finalizeTask(task);
    };
    const onError = () => {
      task.endReason = "error";
      finalizeTask(task, "error");
    };

    task.child.stdout?.on("data", onStdoutData);
    task.child.stderr?.on("data", onStderrData);
    task.child.stdout?.once("end", onStdoutEnd);
    task.child.stderr?.once("end", onStderrEnd);
    task.child.once("exit", onExit);
    task.child.once("close", onClose);
    task.child.once("error", onError);

    task.cleanupListeners = () => {
      task.child.stdout?.removeListener("data", onStdoutData);
      task.child.stderr?.removeListener("data", onStderrData);
      task.child.stdout?.removeListener("end", onStdoutEnd);
      task.child.stderr?.removeListener("end", onStderrEnd);
      task.child.removeListener("exit", onExit);
      task.child.removeListener("close", onClose);
      task.child.removeListener("error", onError);
    };

    if (task.exited) {
      maybeFinishAfterExit();
      if (!task.ended) armPostExitGrace();
    }

    if (!task.ended) {
      ensureBgStopActive();
    }

    if (task.timeoutSeconds !== undefined && !task.ended) {
      const remainingMs = Math.max(0, task.deadlineAt === undefined
        ? task.timeoutSeconds * 1000
        : task.deadlineAt - performance.now());
      task.timeoutTimer = setTimeout(() => {
        if (task.ended) return;
        task.endReason = "timed_out";
        killProcessTree(task.child, task.exited);
        finalizeTask(task, "timed_out");
      }, remainingMs);
    }
  };

  const stopTask = async (id: string): Promise<{ ok: boolean; message: string; details?: Record<string, unknown> }> => {
    const task = activeTasks.get(id);
    if (task?.finishing) await task.finishing;
    if (task && !task.ended) {
      const elapsedSeconds = Math.round((Date.now() - task.startedAt) / 100) / 10;
      task.stoppedByUser = true;
      const signalled = killProcessTree(task.child, task.exited);
      const stopNote = signalled ? "" : " Process tree termination unconfirmed.";
      await finalizeTask(task, "stopped");
      return {
        ok: true,
        message: `Stopped ${task.id} (${task.kind}, ${formatElapsed(elapsedSeconds * 1000)}). Log: ${task.logPath}${stopNote}${task.log.note}`,
        details: { id: task.id, kind: task.kind, stopped: true, elapsedSeconds, logPath: task.logPath, ...task.log.details },
      };
    }

    const finished = [...finishedHistory].reverse().find((item) => item.id === id);
    if (finished) {
      return {
        ok: true,
        message: `${finished.id} already finished (status=${finished.status}${
          finished.exitCode !== null ? `, exit_code=${finished.exitCode}` : ""
        }, log=${finished.logPath}).${finished.logError ? `\n[Partial log: ${finished.logError}]` : ""}`,
        details: {
          id: finished.id,
          alreadyFinished: true,
          status: finished.status,
          logPath: finished.logPath,
          ...(finished.logCapped ? { logCapped: true } : {}),
          ...(finished.logError ? { logError: finished.logError } : {}),
        },
      };
    }

    const runningIds = [...activeTasks.keys()];
    const suffix = runningIds.length > 0 ? ` Active: ${runningIds.join(", ")}.` : " No active tasks.";
    return {
      ok: false,
      message: `Unknown task "${id}".${suffix}`,
    };
  };

  const stopAllTasks = async (): Promise<number> => {
    const tasks = [...activeTasks.values()];
    const results = await Promise.all(tasks.map((task) => stopTask(task.id)));
    return results.filter((result) => result.details?.stopped === true).length;
  };

  /**
   * Launch an explicitly backgrounded bash command or monitor with a short startup grace
   * window so immediate failures (typos, EADDRINUSE) return synchronously.
   */
  const startImmediateBackground = async (options: {
    kind: TaskKind;
    command: string;
    description?: string;
    cwd: string;
    timeoutSeconds?: number;
    signal?: AbortSignal;
    ctx: ExtensionContext;
  }) => {
    const { kind, command, description, cwd, timeoutSeconds, signal, ctx } = options;
    if (signal?.aborted) throw new Error("Command aborted");

    if (!fs.existsSync(cwd)) {
      throw new Error(`Working directory does not exist: ${cwd}`);
    }

    const id = allocateId(kind);
    const startedAt = Date.now();
    const startedPerf = performance.now();
    const deadlineAt = timeoutSeconds === undefined ? undefined : startedPerf + timeoutSeconds * 1000;
    const child = await spawnShellProcess(command, cwd, buildShellEnv(ctx), pi.getSettings());
    const { pid } = child;
    let log: TaskLog;
    try {
      log = TaskLog.open(() => makeTaskLogPath(id), child, config.maxLogBytes);
    } catch (error) {
      killProcessTree(child);
      child.stdout?.destroy();
      child.stderr?.destroy();
      throw error;
    }
    const logPath = log.path;
    ownedChildren.add(child);
    const monitorStdoutDecoder = kind === "monitor" ? new StringDecoder("utf8") : undefined;
    const initialStdoutHead: Buffer[] = [];
    let initialStdoutBytes = 0;
    let initialStdoutTruncated = false;
    const initialCombined: Buffer[] = [];
    let initialCombinedBytes = 0;
    const initialStderr: Buffer[] = [];
    let initialStderrBytes = 0;
    let initialOutputBytes = 0;

    const appendInitialMonitorStdout = (chunk: Buffer) => {
      const cap = config.monitorMaxEventBytes + 1;
      if (initialStdoutBytes >= cap) {
        initialStdoutTruncated = true;
        return;
      }
      const remaining = cap - initialStdoutBytes;
      if (chunk.length > remaining) {
        initialStdoutHead.push(chunk.subarray(0, remaining));
        initialStdoutBytes += remaining;
        initialStdoutTruncated = true;
      } else {
        initialStdoutHead.push(chunk);
        initialStdoutBytes += chunk.length;
      }
    };

    return await new Promise<AgentToolResult<ShellDetails>>((resolve, reject) => {
      let settled = false;
      let exited = false;
      let exitCode: number | null = null;
      let stdoutEnded = child.stdout === null;
      let stderrEnded = child.stderr === null;
      let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
      let graceTimer: ReturnType<typeof setTimeout> | undefined;
      let postExitTimer: ReturnType<typeof setTimeout> | undefined;

      const cleanupStartup = () => {
        if (deadlineTimer) clearTimeout(deadlineTimer);
        if (graceTimer) clearTimeout(graceTimer);
        if (postExitTimer) clearTimeout(postExitTimer);
        child.stdout?.removeListener("data", onStdout);
        child.stderr?.removeListener("data", onStderr);
        child.stdout?.removeListener("end", onStdoutEnd);
        child.stderr?.removeListener("end", onStderrEnd);
        child.removeListener("exit", onExit);
        child.removeListener("close", onClose);
        child.removeListener("error", onError);
        signal?.removeEventListener("abort", onAbort);
      };

      const finishEarlyExit = async () => {
        if (settled) return;
        if (deadlineAt !== undefined && performance.now() >= deadlineAt) {
          onTimeout();
          return;
        }
        settled = true;
        cleanupStartup();
        ownedChildren.delete(child);
        child.stdout?.destroy();
        child.stderr?.destroy();
        await closeStream(log.stream);
        if (initialOutputBytes) keepForegroundLog(log);
        else removeLog(logPath);

        const code = resolveExitCode(exitCode, child.signalCode);
        const combinedText = ringToUtf8Tail(initialCombined, DEFAULT_MAX_BYTES).trimEnd();
        const details: ShellDetails = {
          id,
          kind,
          exitCode: code,
          earlyExit: true,
          ...(initialOutputBytes ? { logPath } : {}),
          ...(initialOutputBytes && !log.partial ? { fullOutputPath: logPath } : {}),
          ...log.details,
        };
        const structuredContent = {
          output: combinedText,
          truncated: initialOutputBytes > initialCombinedBytes,
          ...(initialOutputBytes > initialCombinedBytes && !log.partial ? { full_output_path: logPath } : {}),
          exit_code: code,
          wall_time_seconds: Math.round((Date.now() - startedAt) / 100) / 10,
        };
        if (code !== 0) {
          const text = combinedText
            ? `${combinedText}\n\nCommand exited with code ${code}`
            : `Command exited with code ${code}`;
          resolve({
            content: [{ type: "text", text: text + log.note }],
            details,
            structuredContent,
            isError: true,
          });
          return;
        }
        resolve({
          content: [{ type: "text", text: (combinedText || "(no output)") + log.note }],
          details,
          structuredContent,
        });
      };

      const promoteToLive = () => {
        if (settled) return;
        if (deadlineAt !== undefined && performance.now() >= deadlineAt) {
          onTimeout();
          return;
        }

        const task: LiveTask = {
          id,
          kind,
          command,
          description,
          cwd,
          child,
          pid,
          startedAt,
          logPath,
          log,
          timeoutSeconds,
          deadlineAt,
          stoppedByUser: false,
          ended: false,
          tailRing: [...initialCombined],
          tailRingBytes: initialCombinedBytes,
          tailRingLimit: Math.max(config.notificationTailBytes * 2, 8192),
          stdoutDecoder: monitorStdoutDecoder,
          pendingStdoutBuf: [],
          pendingStdoutBytes: 0,
          pendingStdoutTruncated: false,
          eventTimestamps: [],
          stderrRing: [...initialStderr],
          stderrRingBytes: initialStderrBytes,
          exited,
          exitCode,
          stdoutEnded,
          stderrEnded,
        };

        settled = true;
        cleanupStartup();
        attachLiveTask(task);

        if (kind === "monitor") {
          const combined =
            initialStdoutHead.length === 0
              ? Buffer.alloc(0)
              : initialStdoutHead.length === 1
                ? initialStdoutHead[0]
                : Buffer.concat(initialStdoutHead);
          const wasTruncated = initialStdoutTruncated || combined.length > config.monitorMaxEventBytes;
          const initialText = sanitizeOutput(
            sliceUtf8Head(combined, config.monitorMaxEventBytes).replace(/\r\n/g, "\n"),
          ).trimEnd();
          const lines = [
            "Monitor started (stop via `bg_stop`).",
            `id: ${id}`,
            ...(description ? [`description: ${description}`] : []),
            `timeout: ${timeoutSeconds}s`,
            `log: ${logPath}`,
          ];
          if (initialText || wasTruncated) {
            lines.push(
              "",
              "Initial stdout:",
              wasTruncated ? `${initialText}\n[truncated; ${log.label}: ${logPath}]` : initialText,
            );
          }
          resolve({
            content: [{ type: "text", text: lines.join("\n") + log.note }],
            details: { id, kind, pid, logPath, timeoutSeconds, description, backgrounded: true, ...log.details },
          });
          return;
        }

        const initialText = ringToUtf8Tail(initialCombined, config.notificationTailBytes).trimEnd();
        const lines = [
          "Started in background (will wake this session on exit; stop via `bg_stop`).",
          `id: ${id}`,
          ...(description ? [`description: ${description}`] : []),
          ...(timeoutSeconds !== undefined ? [`timeout: ${timeoutSeconds}s`] : []),
          `log: ${logPath}`,
        ];
        if (initialText) lines.push("", "Initial output:", initialText);
        resolve({
          content: [{ type: "text", text: lines.join("\n") + log.note }],
          details: { id, kind, pid, logPath, timeoutSeconds, description, backgrounded: true, ...log.details },
          structuredContent: { backgrounded: true, id, pid, log_path: logPath },
        });
      };

      const armPostExitGrace = () => {
        if (postExitTimer) clearTimeout(postExitTimer);
        postExitTimer = setTimeout(() => {
          if (log.backpressured) armPostExitGrace();
          else void finishEarlyExit();
        }, EXIT_STDIO_GRACE_MS);
      };

      const onStdout = (chunk: Buffer) => {
        log.append(chunk);
        initialOutputBytes += chunk.length;
        initialCombinedBytes = appendToRing(initialCombined, initialCombinedBytes, chunk, DEFAULT_MAX_BYTES);
        if (monitorStdoutDecoder) {
          const decoded = monitorStdoutDecoder.write(chunk);
          if (decoded) appendInitialMonitorStdout(Buffer.from(decoded, "utf8"));
        }
        if (exited && !settled) {
          armPostExitGrace();
        }
      };

      const onStderr = (chunk: Buffer) => {
        log.append(chunk);
        initialOutputBytes += chunk.length;
        initialCombinedBytes = appendToRing(initialCombined, initialCombinedBytes, chunk, DEFAULT_MAX_BYTES);
        if (kind === "monitor") {
          initialStderrBytes = appendToRing(initialStderr, initialStderrBytes, chunk, MONITOR_STDERR_RING_BYTES);
        }
        if (exited && !settled) {
          armPostExitGrace();
        }
      };

      const maybeFinishEarly = () => {
        if (exited && stdoutEnded && stderrEnded) void finishEarlyExit();
      };

      const onStdoutEnd = () => {
        stdoutEnded = true;
        maybeFinishEarly();
      };
      const onStderrEnd = () => {
        stderrEnded = true;
        maybeFinishEarly();
      };
      const onExit = (code: number | null) => {
        exited = true;
        exitCode = code;
        maybeFinishEarly();
        if (!settled) {
          armPostExitGrace();
        }
      };
      const onClose = (code: number | null) => {
        exited = true;
        if (exitCode === null) exitCode = code;
        void finishEarlyExit();
      };
      const onError = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanupStartup();
        ownedChildren.delete(child);
        killProcessTree(child, exited);
        child.stdout?.destroy();
        child.stderr?.destroy();
        void closeStream(log.stream).then(() => {
          removeLog(logPath);
          reject(err);
        });
      };
      const onAbort = () => onError(new Error("Command aborted"));
      const onTimeout = () => onError(new Error(`Command timed out after ${timeoutSeconds} seconds`));

      child.stdout?.on("data", onStdout);
      child.stderr?.on("data", onStderr);
      child.stdout?.once("end", onStdoutEnd);
      child.stderr?.once("end", onStderrEnd);
      child.once("exit", onExit);
      child.once("close", onClose);
      child.once("error", onError);
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }

      if (deadlineAt !== undefined) {
        deadlineTimer = setTimeout(onTimeout, Math.max(0, deadlineAt - performance.now()));
      }
      if (config.startupGraceMs === 0) {
        promoteToLive();
      } else {
        graceTimer = setTimeout(promoteToLive, Math.max(0, startedPerf + config.startupGraceMs - performance.now()));
      }
    });
  };

  /**
   * Run a foreground bash command with optional hard kill `timeout` or automatic
   * promotion to background after `autoBackgroundSeconds` (in interactive/rpc modes).
   */
  const runForegroundBash = async (options: {
    command: string;
    description?: string;
    cwd: string;
    timeoutSeconds?: number;
    signal?: AbortSignal;
    onUpdate?: AgentToolUpdateCallback<ShellDetails | undefined>;
    ctx: ExtensionContext;
  }) => {
    const { command, description, cwd, timeoutSeconds, signal, onUpdate, ctx } = options;
    const timeoutMs = resolveTimeoutMs(timeoutSeconds);
    if (signal?.aborted) throw new Error("Command aborted");
    if (!fs.existsSync(cwd)) {
      throw new Error(`Working directory does not exist: ${cwd}\nCannot execute bash commands.`);
    }

    const startedAt = Date.now();
    const startedPerf = performance.now();
    const child = await spawnShellProcess(command, cwd, buildShellEnv(ctx), pi.getSettings());
    const { pid } = child;
    ownedChildren.add(child);
    const accumulator = new ForegroundAccumulator(() =>
      TaskLog.open(() => makeTaskLogPath("bash"), child, config.maxLogBytes));

    const formatForegroundOutput = (
      snap: ReturnType<ForegroundAccumulator["snapshot"]>,
      emptyText = "(no output)",
    ) => {
      const truncation = snap.truncation;
      let text = snap.content || emptyText;
      let details: ShellDetails | undefined;
      if (truncation.truncated) {
        const log = accumulator.log!;
        const label = log.partial ? "Partial log" : "Full output";
        details = {
          truncation,
          logPath: log.path,
          ...log.details,
          ...(!log.partial ? { fullOutputPath: log.path } : {}),
        };
        const startLine = Math.max(1, truncation.totalLines - truncation.outputLines + 1);
        const endLine = truncation.totalLines;
        if (truncation.lastLinePartial) {
          const lastLineSize = formatSize(accumulator.getLastLineBytes());
          text += `\n\n[Showing last ${formatSize(truncation.outputBytes)} of line ${endLine} (line is ${lastLineSize}). ${label}: ${log.path}]`;
        } else if (truncation.truncatedBy === "lines") {
          text += `\n\n[Showing lines ${startLine}-${endLine} of ${truncation.totalLines}. ${label}: ${log.path}]`;
        } else {
          text += `\n\n[Showing lines ${startLine}-${endLine} of ${truncation.totalLines} (${formatSize(DEFAULT_MAX_BYTES)} limit). ${label}: ${log.path}]`;
        }
      }
      return { text: text + (accumulator.log?.note ?? ""), details };
    };

    const appendStatus = (text: string, status: string) => `${text ? `${text}\n\n` : ""}${status}`;
    const allowAutoBackground =
      timeoutMs === undefined &&
      config.autoBackgroundSeconds > 0 &&
      ctx.mode !== "print" &&
      ctx.mode !== "json";

    return await new Promise<AgentToolResult<ShellDetails | undefined>>((resolve, reject) => {
      let settled = false;
      let exited = false;
      let exitCode: number | null = null;
      let shellExitedAfterMs: number | undefined;
      let stdoutEnded = child.stdout === null;
      let stderrEnded = child.stderr === null;
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      let autoBgTimer: ReturnType<typeof setTimeout> | undefined;
      let postExitTimer: ReturnType<typeof setTimeout> | undefined;

      let updateTimer: ReturnType<typeof setTimeout> | undefined;
      let updateDirty = false;
      let lastUpdateAt = 0;

      const emitUpdate = () => {
        if (!onUpdate || !updateDirty) return;
        updateDirty = false;
        lastUpdateAt = Date.now();
        try {
          const snap = accumulator.snapshot();
          onUpdate({
            content: [{ type: "text", text: snap.content || "" }],
            details: {
              truncation: snap.truncation.truncated ? snap.truncation : undefined,
              fullOutputPath: snap.fullOutputPath,
              ...accumulator.log?.details,
            },
          });
        } catch (error) {
          void finish(undefined, error);
        }
      };

      const clearUpdateTimer = () => {
        if (updateTimer) {
          clearTimeout(updateTimer);
          updateTimer = undefined;
        }
      };

      const scheduleUpdate = () => {
        if (!onUpdate) return;
        updateDirty = true;
        const delay = BASH_UPDATE_THROTTLE_MS - (Date.now() - lastUpdateAt);
        if (delay <= 0) {
          clearUpdateTimer();
          emitUpdate();
          return;
        }
        updateTimer ??= setTimeout(() => {
          updateTimer = undefined;
          emitUpdate();
        }, delay);
      };

      const onErrorListener = (err: Error) => void finish(undefined, err);
      const onAbortListener = () => void finish("Command aborted");

      const cleanupForeground = () => {
        clearUpdateTimer();
        if (killTimer) clearTimeout(killTimer);
        if (autoBgTimer) clearTimeout(autoBgTimer);
        if (postExitTimer) clearTimeout(postExitTimer);
        child.stdout?.removeListener("data", onData);
        child.stderr?.removeListener("data", onData);
        child.stdout?.removeListener("end", onStdoutEnd);
        child.stderr?.removeListener("end", onStderrEnd);
        child.removeListener("exit", onExit);
        child.removeListener("close", onClose);
        child.removeListener("error", onErrorListener);
        signal?.removeEventListener("abort", onAbortListener);
      };

      const finish = async (status?: string, failure?: unknown) => {
        if (settled) return;
        settled = true;
        cleanupForeground();
        ownedChildren.delete(child);
        if (status || failure) killProcessTree(child, exited);
        child.stdout?.destroy();
        child.stderr?.destroy();
        try {
          if (failure) throw failure;
          const snap = accumulator.snapshot();
          await accumulator.close();
          const { text, details } = formatForegroundOutput(snap, status ? "" : "(no output)");
          const resolvedCode = resolveExitCode(exitCode, child.signalCode);
          const full = accumulator.readFullOutput(STRUCTURED_OUTPUT_MAX_BYTES);
          const structuredContent = {
            output: full.content,
            truncated: full.truncated,
            ...(full.truncated && accumulator.log && !accumulator.log.partial ? { full_output_path: accumulator.log.path } : {}),
            exit_code: resolvedCode,
            wall_time_seconds: Math.round((performance.now() - startedPerf) / 100) / 10,
          };
          keepForegroundLog(accumulator.log);
          if (status) {
            reject(new Error(appendStatus(text, status)));
            return;
          }
          resolve({
            content: [{ type: "text", text: resolvedCode ? appendStatus(text, `Command exited with code ${resolvedCode}`) : text }],
            details,
            structuredContent,
            ...(resolvedCode ? { isError: true } : {}),
          });
        } catch (error) {
          if (!status && !failure) killProcessTree(child, exited);
          await accumulator.close();
          if (accumulator.log) removeLog(accumulator.log.path);
          reject(error);
        }
      };

      const promoteAutoBackground = () => {
        if (settled) return;
        let id: string;
        let log: TaskLog;
        try {
          id = allocateId("bash");
          log = accumulator.openFile(() => TaskLog.open(() => makeTaskLogPath(id), child, config.maxLogBytes));
        } catch (error) {
          void finish(undefined, error);
          return;
        }
        const logPath = log.path;
        const tail = accumulator.getTailText(DEFAULT_MAX_BYTES);
        const tailBuf = Buffer.from(tail, "utf8");
        const tailRingLimit = Math.max(config.notificationTailBytes * 2, 8192);
        const tailRing: Buffer[] = [];
        const tailRingBytes = appendToRing(tailRing, 0, tailBuf, tailRingLimit);

        const defaultCapSeconds =
          config.backgroundDefaultTimeoutSeconds > 0 ? config.backgroundDefaultTimeoutSeconds : undefined;
        const nowPerf = performance.now();
        const remainingMs =
          defaultCapSeconds === undefined
            ? undefined
            : Math.max(1000, startedPerf + defaultCapSeconds * 1000 - nowPerf);
        const deadlineAt = remainingMs === undefined ? undefined : nowPerf + remainingMs;

        const task: LiveTask = {
          id,
          kind: "bash",
          command,
          description,
          cwd,
          child,
          pid,
          startedAt,
          logPath,
          log,
          timeoutSeconds: defaultCapSeconds,
          deadlineAt,
          stoppedByUser: false,
          ended: false,
          tailRing,
          tailRingBytes,
          tailRingLimit,
          pendingStdoutBuf: [],
          pendingStdoutBytes: 0,
          pendingStdoutTruncated: false,
          eventTimestamps: [],
          stderrRing: [],
          stderrRingBytes: 0,
          exited,
          exitCode,
          stdoutEnded,
          stderrEnded,
        };

        settled = true;
        cleanupForeground();
        attachLiveTask(task);

        const preview = ringToUtf8Tail(tailRing, config.notificationTailBytes).trimEnd();
        const lines = [
          `Still running after ${config.autoBackgroundSeconds}s; moved to background and will wake this session on exit.`,
          `Decide now: if hung or no longer needed, call \`bg_stop({ id: "${id}" })\` (do not \`kill\` directly); otherwise continue or end your turn to wait.`,
          `id: ${id}`,
          ...(description ? [`description: ${description}`] : []),
          ...(defaultCapSeconds !== undefined && remainingMs !== undefined
            ? [`timeout: ${defaultCapSeconds}s (remaining ${formatElapsed(remainingMs)})`]
            : []),
          `log: ${logPath}`,
        ];
        if (preview) lines.push("", "Recent output:", preview);

        resolve({
          content: [{ type: "text", text: lines.join("\n") + log.note }],
          details: {
            id,
            kind: "bash",
            pid,
            logPath,
            ...(defaultCapSeconds !== undefined ? { timeoutSeconds: defaultCapSeconds } : {}),
            description,
            autoBackgrounded: true,
            ...log.details,
          },
          structuredContent: { backgrounded: true, id, pid, log_path: logPath, auto_backgrounded: true },
        });
      };

      const armPostExitGrace = () => {
        if (postExitTimer) clearTimeout(postExitTimer);
        postExitTimer = setTimeout(() => {
          if (accumulator.log?.backpressured) armPostExitGrace();
          else void finish();
        }, EXIT_STDIO_GRACE_MS);
      };

      const onData = (chunk: Buffer) => {
        if (settled) return;
        try {
          accumulator.append(chunk);
          scheduleUpdate();
        } catch (error) {
          void finish(undefined, error);
          return;
        }
        if (exited && !settled) {
          armPostExitGrace();
        }
      };

      const maybeFinish = () => {
        if (exited && stdoutEnded && stderrEnded) {
          void finish();
        }
      };

      const onStdoutEnd = () => {
        stdoutEnded = true;
        maybeFinish();
      };
      const onStderrEnd = () => {
        stderrEnded = true;
        maybeFinish();
      };
      const onExit = (code: number | null) => {
        exited = true;
        exitCode = resolveExitCode(code, child.signalCode);
        shellExitedAfterMs = performance.now() - startedPerf;
        maybeFinish();
        if (!settled) {
          armPostExitGrace();
        }
      };
      const onClose = (code: number | null) => {
        exited = true;
        if (exitCode === null) exitCode = code;
        void finish();
      };
      child.stdout?.on("data", onData);
      child.stderr?.on("data", onData);
      child.stdout?.once("end", onStdoutEnd);
      child.stderr?.once("end", onStderrEnd);
      child.once("exit", onExit);
      child.once("close", onClose);
      child.once("error", onErrorListener);

      if (signal) {
        if (signal.aborted) {
          onAbortListener();
          return;
        }
        signal.addEventListener("abort", onAbortListener, { once: true });
      }

      if (timeoutMs !== undefined) {
        killTimer = setTimeout(() => {
          let status = `Command timed out after ${timeoutSeconds} seconds`;
          if (shellExitedAfterMs !== undefined) {
            const afterSec = Math.round(shellExitedAfterMs / 100) / 10;
            status += `. The shell exited with code ${exitCode} after ${afterSec} seconds, but background processes it started kept writing output until the timeout.`;
          }
          void finish(status);
        }, Math.max(0, startedPerf + timeoutMs - performance.now()));
      } else if (allowAutoBackground) {
        autoBgTimer = setTimeout(promoteAutoBackground, config.autoBackgroundSeconds * 1000);
      }
      try {
        onUpdate?.({ content: [], details: undefined });
      } catch (error) {
        void finish(undefined, error);
      }
    });
  };

  // Lifecycle hooks
  pi.on("session_start", (_event, ctx) => {
    if (shutdownController.signal.aborted) {
      shutdownController = new AbortController();
      if (!process.listeners("exit").includes(onProcessExit)) {
        process.on("exit", onProcessExit);
      }
    }
    compacting = false;
    config = loadConfig();
    cachedSystemHint = undefined;
    latestCtx = ctx;
    currentSessionId = ctx.sessionManager.getSessionId() || currentSessionId;
    for (const entry of ctx.sessionManager.getEntries()) {
      const details = entry.type === "message" && entry.message.role === "toolResult"
        ? entry.message.details : entry.type === "custom_message" ? entry.details : undefined;
      if (details && typeof details === "object" && "id" in details && typeof details.id === "string" && /^(?:bg|mon)_/.test(details.id)) {
        usedIds.add(details.id);
      }
    }
    updateStatus(ctx);
  });

  pi.on("before_agent_start", (event, ctx) => {
    latestCtx = ctx;
    if (cachedSystemHint === undefined) {
      cachedSystemHint = resolveSystemHint(config);
    }
    const activeTools = pi.getActiveTools();
    const canUseMonitor = activeTools.includes("monitor") || activeTools.includes("tool_search");
    if (cachedSystemHint && canUseMonitor) {
      event.systemPromptOptions.sections.background = cachedSystemHint;
    } else {
      delete event.systemPromptOptions.sections.background;
    }
    if (event.messageType === "user") {
      const message = buildActiveTasksMessage();
      if (message) return { message };
    }
  });

  pi.on("session_before_compact", () => {
    clearTimeout(compactFlushTimer);
    compacting = true;
  });

  const endCompaction = (event: { reason: string }, ctx: ExtensionContext) => {
    // Manual session_compact is emitted before pi releases its compaction state.
    // Later extension handlers may still be awaiting I/O. Wait until sending a
    // follow-up can start an idle turn or queue behind an already running turn.
    if (event.reason === "manual" && !ctx.isIdle() && !ctx.signal) {
      compactFlushTimer = setTimeout(() => endCompaction(event, ctx), 10);
      return;
    }
    flushBufferedEvents();
  };
  pi.on("session_compact_failed", endCompaction);
  // Overflow recovery calls agent.continue() directly. Pi queues non-triggering
  // messages until the turn ends, so the state below can miss the immediate
  // retry. Keep the persisted history consistent with stateful bridges.
  pi.on("session_compact", (event, ctx) => {
    endCompaction(event, ctx);
    const message = buildActiveTasksMessage();
    if (!message) return;
    try {
      pi.sendMessage(message, { triggerTurn: false });
    } catch {
      // Ignore if session is closing
    }
  });

  pi.events.on("pi-door:list-active-work", (data) => {
    const report = data as (item: { kind: "subagent" | "background"; label: string }) => void;
    for (const task of activeTasks.values()) {
      if (task.ended) continue;
      const summary = task.description || task.command.slice(0, 80);
      report({ kind: "background", label: `${task.kind} ${task.id}: ${summary}` });
    }
  });

  pi.on("session_shutdown", async () => {
    const closingController = shutdownController;
    clearTimeout(compactFlushTimer);
    compacting = true;
    bufferedEvents.length = 0;
    const tasks = [...activeTasks.values()];
    for (const task of tasks) {
      task.stoppedByUser = true;
      if (!task.ended) killProcessTree(task.child, task.exited);
    }
    closingController.abort();

    const cleanup = Promise.allSettled([
      ...tasks.map((task) => finalizeTask(task, "stopped")),
      ...pendingShellRuns,
    ]);
    let cleanupTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        cleanup,
        new Promise<void>((resolve) => {
          cleanupTimer = setTimeout(resolve, SHUTDOWN_CLEANUP_TIMEOUT_MS);
        }),
      ]);
    } finally {
      clearTimeout(cleanupTimer);
    }
    if (shutdownController === closingController) {
      bufferedEvents.length = 0;
      process.removeListener("exit", onProcessExit);
    }
  });

  // TUI message renderer for background push notifications
  pi.registerMessageRenderer<BackgroundEventDetails>(EVENT_MESSAGE_TYPE, (message, { expanded }, theme) => {
    const details = message.details;
    if (!details) {
      return new Text(typeof message.content === "string" ? message.content : "", 0, 0);
    }
    const tag = details.kind === "monitor" ? "monitor" : "bg";
    const titleLabel = details.description || truncateSingleLine(details.command, 60);
    let header: string;
    if (details.event === "stdout") {
      header = `${theme.fg("accent", `[${tag}:${details.id}]`)} ${titleLabel} ${theme.fg("muted", `(${details.elapsedSeconds}s)`)}`;
    } else {
      const isOk = details.status === "completed";
      const statusColor = isOk ? "success" : details.status === "timed_out" ? "warning" : "error";
      const codeStr = details.exitCode !== undefined && details.exitCode !== null ? ` code=${details.exitCode}` : "";
      header = `${theme.fg(statusColor, `[${tag}:${details.id} ${details.status ?? "ended"}${codeStr}]`)} ${titleLabel} ${theme.fg("muted", `(${details.elapsedSeconds}s)`)}`;
    }

    const lines = [header];
    if (expanded) {
      lines.push(theme.fg("muted", `log: ${details.logPath}`));
      if (details.preview) lines.push(theme.fg("toolOutput", details.preview));
    } else if (details.preview) {
      const previewLines = details.preview.split("\n");
      const shown = previewLines.slice(-3).join("\n");
      lines.push(theme.fg("toolOutput", shown));
      if (previewLines.length > 3) {
        lines.push(theme.fg("muted", `... (${previewLines.length - 3} more lines; log: ${details.logPath})`));
      }
    }
    if (details.logError) lines.push(theme.fg("warning", `Partial log: ${details.logError}`));
    const box = new Box(1, 0, (t) => theme.bg("customMessageBg", t));
    box.addChild(new Text(lines.join("\n"), 0, 0));
    return box;
  });

  // Human slash command: /bg [stop <id|all>]
  pi.registerCommand("bg", {
    description: "List or stop active background commands and monitors (/bg [stop <id|all>])",
    handler: async (args, ctx) => {
      latestCtx = ctx;
      const trimmed = args.trim();
      if (trimmed.startsWith("stop")) {
        const target = trimmed.slice(4).trim();
        if (!target) {
          ctx.ui.notify("Usage: /bg stop <id|all>", "warning");
          return;
        }
        if (target === "all") {
          const count = await stopAllTasks();
          ctx.ui.notify(count > 0 ? `Stopped ${count} background task(s).` : "No background tasks were stopped.", "info");
          return;
        }
        const res = await stopTask(target);
        ctx.ui.notify(res.message, res.ok ? "info" : "warning");
        return;
      }

      const now = Date.now();
      const lines: string[] = [];
      if (activeTasks.size === 0) {
        lines.push("No active background tasks.");
      } else {
        lines.push(`Active (${activeTasks.size}):`);
        for (const task of activeTasks.values()) {
          const elapsed = formatElapsed(now - task.startedAt);
          const rem =
            task.deadlineAt !== undefined ? ` rem=${formatElapsed(Math.max(0, task.deadlineAt - performance.now()))}` : "";
          const label = task.description || truncateSingleLine(task.command, 60);
          lines.push(`- ${task.id} [${task.kind}] pid=${task.pid} ${elapsed}${rem} - ${label}`);
          lines.push(`  log: ${task.logPath}`);
        }
      }
      if (finishedHistory.length > 0) {
        const recent = finishedHistory.slice(-5).reverse();
        lines.push("", "Recent:");
        for (const item of recent) {
          const code = item.exitCode !== null ? ` code=${item.exitCode}` : "";
          const label = item.description || truncateSingleLine(item.command, 50);
          lines.push(`- ${item.id} [${item.kind}] ${item.status}${code} (${item.elapsedSeconds}s) - ${label}`);
        }
      }
      ctx.ui.notify(lines.join("\n"), "info");
    },
  });

  // 1. Override built-in `bash` tool
  const bgDescParts: string[] = [];
  if (config.autoBackgroundSeconds > 0) {
    bgDescParts.push(`Commands without \`timeout\` auto-background after ${config.autoBackgroundSeconds}s`);
  }
  if (config.backgroundDefaultTimeoutSeconds > 0) {
    bgDescParts.push(
      `background tasks default to a ${config.backgroundDefaultTimeoutSeconds}s cap (pass \`timeout\` for longer jobs)`,
    );
  }
  const bgDescSentence =
    bgDescParts.length > 0
      ? ` ${bgDescParts.join("; ").replace(/^[a-z]/, (char) => char.toUpperCase())}.`
      : "";

  pi.registerTool({
    name: "bash",
    label: "bash",
    description: `Run a bash command in cwd. Returns combined stdout/stderr; large output is truncated with a temp file path.${bgDescSentence}`,
    promptSnippet: baseBash.promptSnippet,
    promptGuidelines: baseBash.promptGuidelines,
    parameters: Type.Object({
      command: Type.String({ description: "Shell command" }),
      description: Type.Optional(
        Type.String({
          description: "Clear, concise description of what this command does in active voice",
        }),
      ),
      timeout: Type.Optional(
        Type.Number({
          description:
            "Hard kill timeout in seconds (disables auto-background in foreground; overrides default cap in background)",
        }),
      ),
      run_in_background: Type.Optional(
        Type.Boolean({ description: "Run in background; logs to file and notifies on exit" }),
      ),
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
        if (typeof current === "string" && !current.includes("(background)")) {
          rendered.setText(`${current}${theme.fg("muted", " (background)")}`);
        }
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
        const effectiveTimeout =
          params.timeout !== undefined
            ? params.timeout
            : config.backgroundDefaultTimeoutSeconds > 0
              ? config.backgroundDefaultTimeoutSeconds
              : undefined;
        if (effectiveTimeout !== undefined) resolveTimeoutMs(effectiveTimeout);
        return await runShellTool(signal, (runSignal) => startImmediateBackground({
          kind: "bash",
          command: params.command,
          description,
          cwd,
          timeoutSeconds: effectiveTimeout,
          signal: runSignal,
          ctx,
        }));
      }

      return await runShellTool(signal, (runSignal) => runForegroundBash({
        command: params.command,
        description,
        cwd,
        timeoutSeconds: params.timeout,
        signal: runSignal,
        onUpdate,
        ctx,
      }));
    },
  });

  // 2. Deferred `monitor` tool
  pi.registerTool({
    name: "monitor",
    label: "monitor",
    description:
      "Background command pushing batched stdout bursts as notifications. Only stdout triggers events (redirect `2>&1` if needed); stderr logs to file and surfaces on failure. Filter streams line-buffered (`grep --line-buffered`, `jq --unbuffered`) or pace with `sleep`; excessive rate auto-stops. Ends at `timeout` (re-arm if needed) or `bg_stop`.",
    exposure: "deferred",
    executionMode: "parallel",
    parameters: Type.Object({
      command: Type.String({ description: "Shell command (stdout emits events)" }),
      description: Type.String({
        description: "Short label for notifications (e.g. 'deploy.log errors', 'migration check')",
      }),
      timeout: Type.Optional(
        Type.Number({
          description: `Lifetime in seconds (default ${config.monitorDefaultTimeoutSeconds}, max ${config.monitorMaxTimeoutSeconds})`,
        }),
      ),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      latestCtx = ctx;
      currentSessionId = ctx.sessionManager.getSessionId() || currentSessionId;
      const command = params.command.trim();
      const description = params.description.trim();
      if (!command) throw new Error("monitor requires a non-empty command.");
      if (!description) throw new Error("monitor requires a non-empty description.");

      const rawTimeout = params.timeout ?? config.monitorDefaultTimeoutSeconds;
      resolveTimeoutMs(rawTimeout);
      if (rawTimeout > config.monitorMaxTimeoutSeconds) {
        throw new Error(
          `monitor timeout exceeds max (${config.monitorMaxTimeoutSeconds}s); re-arm on timeout if longer watching is needed.`,
        );
      }

      return await runShellTool(signal, (runSignal) => startImmediateBackground({
        kind: "monitor",
        command,
        description,
        cwd: ctx.cwd || process.cwd(),
        timeoutSeconds: rawTimeout,
        signal: runSignal,
        ctx,
      }));
    },
  });

  // 3. Deferred `bg_stop` tool
  pi.registerTool({
    name: "bg_stop",
    label: "bg_stop",
    description: "Stop a background bash task or monitor by ID (kills its process group).",
    exposure: "deferred",
    executionMode: "parallel",
    parameters: Type.Object({
      id: Type.String({
        description: "Task ID returned on start",
      }),
    }),
    async execute(_toolCallId, params) {
      const id = params.id.trim();
      if (!id) throw new Error("bg_stop requires a non-empty task id.");
      const result = await stopTask(id);
      if (!result.ok) {
        return {
          content: [{ type: "text", text: result.message }],
          details: undefined,
          isError: true,
        };
      }
      return {
        content: [{ type: "text", text: result.message }],
        details: result.details,
      };
    },
  });
}
