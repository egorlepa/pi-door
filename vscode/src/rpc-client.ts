import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { EventEmitter } from "node:events";

const MAX_RPC_LINE_BYTES = 32 * 1024 * 1024;
const MAX_STDERR_BYTES = 64 * 1024;
const EXIT_DRAIN_MS = 1000;
const TERMINATION_GRACE_MS = 5000;
const isPosix = process.platform !== "win32";

export interface PiRpcOptions {
  cwd: string;
  sessionFile?: string;
  piPath?: string;
  extraArgs?: string[];
  client?: "vscode" | "web";
}

interface PendingRequest {
  resolve: (data: unknown) => void;
  reject: (err: Error) => void;
  command: string;
  timer?: ReturnType<typeof setTimeout>;
}

function isExecutable(file: string): boolean {
  try {
    if (!fs.statSync(file).isFile()) return false;
    if (isPosix) fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function fallbackBinDirs(): string[] {
  const home = os.homedir();
  return [path.join(home, ".local", "bin"), path.join(home, ".cache", ".bun", "bin")];
}

export function resolvePiBinary(explicitPath?: string, cwd = process.cwd()): string {
  const trimmed = explicitPath?.trim();
  if (trimmed) {
    const file = path.resolve(cwd, trimmed);
    if (isExecutable(file)) return file;
    throw new Error(`Configured pi executable is not an executable file: ${file}`);
  }

  const binName = isPosix ? "pi" : "pi.exe";
  const pathEntries = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  for (const dir of [...pathEntries, ...fallbackBinDirs()]) {
    const file = path.resolve(cwd, dir, binName);
    if (isExecutable(file)) return file;
  }
  throw new Error("Cannot find an executable pi. Set piDoor.piPath to its location.");
}

function hasProcessGroup(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function signalProcess(proc: ChildProcessWithoutNullStreams, signal: NodeJS.Signals): void {
  if (isPosix && proc.pid) {
    try {
      process.kill(-proc.pid, signal);
      return;
    } catch {
      // Fall back to the direct child if the process group is unavailable.
    }
  }
  if (proc.exitCode === null && proc.signalCode === null) {
    try {
      proc.kill(signal);
    } catch {
      // The child may have exited between the check and the signal.
    }
  }
}

export class PiRpcClient extends EventEmitter {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private stdoutParts: Buffer[] = [];
  private stdoutBytes = 0;
  private stderrBytes = 0;
  private nextId = 1;
  private pending = new Map<string, PendingRequest>();
  private exiting = false;
  private drained = false;
  private exitReported = false;
  private disposed = false;
  private disposal?: Promise<void>;
  private drainTimer?: ReturnType<typeof setTimeout>;

  constructor(private readonly options: PiRpcOptions) {
    super();
  }

  start(): void {
    if (this.proc || this.exiting || this.disposed) return;

    const args = ["--mode", "rpc"];
    if (this.options.sessionFile) args.push("--session", this.options.sessionFile);
    if (this.options.extraArgs) args.push(...this.options.extraArgs);
    const mergedPath = [...fallbackBinDirs(), process.env.PATH].filter(Boolean).join(path.delimiter);

    let proc: ChildProcessWithoutNullStreams;
    try {
      const bin = resolvePiBinary(this.options.piPath, this.options.cwd);
      proc = spawn(bin, args, {
        cwd: this.options.cwd,
        detached: isPosix,
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, PATH: mergedPath, PI_CLIENT: this.options.client ?? "vscode" },
      });
    } catch (err) {
      this.exiting = true;
      this.reportError(err as Error);
      return;
    }
    this.proc = proc;

    proc.stdout.on("data", (chunk: Buffer) => this.handleStdout(chunk));
    proc.stderr.on("data", (chunk: Buffer) => this.forwardStderr(chunk));
    proc.stdin.on("error", (err) => {
      if (this.exiting || this.disposed) return;
      this.exiting = true;
      this.reportError(err);
      // A broken pipe can arrive before exit. Give stdout time to deliver final replies.
      this.drainTimer = setTimeout(() => {
        this.finishDrain(err);
        this.dispose();
      }, EXIT_DRAIN_MS);
    });
    proc.stdout.on("error", (err) => this.failTransport(err));
    proc.stderr.on("error", (err) => this.reportError(err));
    proc.on("error", (err) => this.failTransport(err));

    proc.on("exit", (code, signal) => {
      this.exiting = true;
      if (this.drained) {
        this.reportExit(code, signal);
        return;
      }
      clearTimeout(this.drainTimer);
      this.drainTimer = setTimeout(() => this.reportExit(code, signal), EXIT_DRAIN_MS);
    });
    proc.on("close", (code, signal) => {
      this.exiting = true;
      this.reportExit(code, signal);
      if (!isPosix || !proc.pid || !hasProcessGroup(proc.pid)) this.proc = null;
    });
  }

  private handleStdout(chunk: Buffer): void {
    if (this.disposed || this.drained) return;
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start);
      const end = newline < 0 ? chunk.length : newline;
      const part = chunk.subarray(start, end);
      this.stdoutBytes += part.length;
      if (this.stdoutBytes > MAX_RPC_LINE_BYTES) {
        this.failTransport(new Error("pi RPC stdout line exceeded 32 MB"));
        return;
      }
      if (newline < 0) {
        this.stdoutParts.push(part);
        return;
      }
      const bytes = this.stdoutParts.length === 0
        ? part
        : Buffer.concat([...this.stdoutParts, part], this.stdoutBytes);
      this.stdoutParts = [];
      this.stdoutBytes = 0;
      const line = bytes.toString("utf8").replace(/\r$/, "");
      if (line) this.handleLine(line);
      if (this.disposed) return;
      start = newline + 1;
    }
  }

  private forwardStderr(chunk: Buffer): void {
    if (this.disposed || this.stderrBytes >= MAX_STDERR_BYTES) return;
    const remaining = MAX_STDERR_BYTES - this.stderrBytes;
    this.stderrBytes += Math.min(remaining, chunk.length);
    this.emit("stderr", chunk.subarray(0, remaining).toString("utf8"));
    if (!this.disposed && this.stderrBytes === MAX_STDERR_BYTES) {
      this.emit("stderr", "\nFurther pi RPC diagnostics suppressed (64 KB limit).\n");
    }
  }

  private handleLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.forwardStderr(Buffer.from(`Malformed RPC JSON: ${line.slice(0, 200)}\n`));
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    const record = parsed as Record<string, unknown>;
    const type = record.type;
    if (type === "response") {
      const id = typeof record.id === "string" ? record.id : undefined;
      const req = id ? this.pending.get(id) : undefined;
      if (id && req) {
        this.pending.delete(id);
        clearTimeout(req.timer);
        if (record.success === true) {
          req.resolve(record.data);
        } else {
          const msg = typeof record.error === "string" ? record.error : `RPC ${req.command} failed`;
          req.reject(new Error(msg));
        }
      }
      return;
    }
    this.emit(type === "extension_ui_request" ? type : "event", record);
  }

  private getWritableStdin(): ChildProcessWithoutNullStreams["stdin"] | undefined {
    if (this.disposed || this.exiting || !this.proc?.stdin.writable) return undefined;
    return this.proc.stdin;
  }

  sendRaw(payload: Record<string, unknown>): void {
    const stdin = this.getWritableStdin();
    if (!stdin) throw new Error("pi RPC process is not running");
    stdin.write(`${JSON.stringify(payload)}\n`);
  }

  request<T = unknown>(
    command: Record<string, unknown>,
    timeoutMs: number | null = command.type === "compact" ? 10 * 60_000 : 60_000,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const id = `req-${this.nextId++}`;
      const cmdName = typeof command.type === "string" ? command.type : "unknown";
      const timer = timeoutMs === null ? undefined : setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`RPC ${cmdName} timed out after ${timeoutMs / 1000}s`));
      }, timeoutMs);
      this.pending.set(id, { resolve: (data) => resolve(data as T), reject, command: cmdName, timer });
      try {
        this.sendRaw({ ...command, id });
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  sendUiResponse(response: Record<string, unknown>): void {
    if (!this.getWritableStdin()) return;
    this.sendRaw({ type: "extension_ui_response", ...response });
  }

  private reportError(err: Error): void {
    if (!this.disposed && this.listenerCount("error") > 0) this.emit("error", err);
  }

  private failTransport(err: Error): void {
    if (this.disposed) return;
    this.exiting = true;
    this.reportError(err);
    this.finishDrain(err);
    this.dispose();
  }

  private reportExit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.exitReported) return;
    this.exitReported = true;
    if (!this.drained) this.finishDrain(new Error(`pi exited (code=${code}, signal=${signal})`));
    this.emit("exit", code, signal);
  }

  private finishDrain(err: Error): void {
    this.drained = true;
    clearTimeout(this.drainTimer);
    this.stdoutParts = [];
    this.stdoutBytes = 0;
    for (const req of this.pending.values()) {
      clearTimeout(req.timer);
      req.reject(err);
    }
    this.pending.clear();
  }

  dispose(): void {
    void this.disposeAsync();
  }

  disposeAsync(): Promise<void> {
    return this.disposal ??= this.terminate();
  }

  private async terminate(): Promise<void> {
    this.disposed = true;
    this.finishDrain(new Error("PiRpcClient disposed"));
    const proc = this.proc;
    if (!proc) return;

    signalProcess(proc, "SIGTERM");
    proc.stdin.destroy();
    const deadline = Date.now() + TERMINATION_GRACE_MS;
    const isAlive = () => proc.pid !== undefined && (
      (proc.exitCode === null && proc.signalCode === null) || (isPosix && hasProcessGroup(proc.pid))
    );
    while (isAlive() && Date.now() < deadline) {
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
    }
    if (isAlive()) {
      signalProcess(proc, "SIGKILL");
      const reapingDeadline = Date.now() + 250;
      while (proc.exitCode === null && proc.signalCode === null && Date.now() < reapingDeadline) {
        await new Promise<void>((resolve) => setTimeout(resolve, 25));
      }
    }
    proc.stdout.destroy();
    proc.stderr.destroy();
    this.proc = null;
  }
}
