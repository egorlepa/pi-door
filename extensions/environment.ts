import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getShellConfig, SettingsManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

const GIT_TIMEOUT_MS = 1500;

function readLinuxDistroName(): string | undefined {
  try {
    const raw = fs.readFileSync("/etc/os-release", "utf8");
    for (const line of raw.split(/\r?\n/)) {
      if (!line.startsWith("PRETTY_NAME=")) continue;
      const value = line.slice("PRETTY_NAME=".length).trim().replace(/^["']|["']$/g, "");
      if (value) return value;
    }
  } catch {
    // Ignore missing or unreadable /etc/os-release
  }
  return undefined;
}

function formatOsInfo(): string {
  const platform = os.platform();
  const release = os.release();
  if (platform === "linux") {
    const distro = readLinuxDistroName();
    return distro ? `${distro} (Linux ${release})` : `Linux ${release}`;
  }
  if (platform === "darwin") {
    return `macOS (Darwin ${release})`;
  }
  return `${os.type()} ${release}`;
}

function normalizeShellName(name: string): string {
  return process.platform === "win32" ? name.toLowerCase().replace(/\.exe$/, "") : name;
}

function formatBashShell(shellPath: string | undefined): string {
  if (shellPath) {
    try {
      const configuredPath = SettingsManager.inMemory({ shellPath }).getShellPath();
      return configuredPath
        ? path.basename(getShellConfig(configuredPath).shell)
        : "bash (unavailable)";
    } catch {
      return "bash (unavailable)";
    }
  }

  if (process.platform === "win32") return "bash.exe";
  return fs.existsSync("/bin/bash") ? "bash" : "bash or sh";
}

function formatShellInfo(shellPath: string | undefined, selectedTools: readonly string[]): string {
  const shells: string[] = [];
  if (selectedTools.includes("bash")) shells.push(formatBashShell(shellPath));
  if (selectedTools.includes("powershell")) shells.push("PowerShell");

  const toolLabel = shells.join(", ") || "no shell tool selected";
  let userShell = process.env.SHELL;
  if (!userShell) {
    try { userShell = os.userInfo().shell ?? undefined; } catch { /* ignore */ }
  }
  const loginShell = userShell ? path.basename(userShell) : undefined;
  if (loginShell && !shells.some((shell) => normalizeShellName(shell) === normalizeShellName(loginShell))) {
    return `${toolLabel} (login shell: ${loginShell})`;
  }
  return toolLabel;
}

function resolveGitBinary(): string | undefined {
  const isWin = process.platform === "win32";
  const pathKey = isWin
    ? Object.keys(process.env).find((key) => key.toLowerCase() === "path") ?? "PATH"
    : "PATH";
  const pathValue = process.env[pathKey];
  if (!pathValue) return undefined;

  const binName = isWin ? "git.exe" : "git";
  for (const rawDir of pathValue.split(path.delimiter)) {
    const dir = isWin ? rawDir.trim().replace(/^"|"$/g, "") : rawDir;
    if (!path.isAbsolute(dir) || (isWin && path.parse(dir).root.length === 1)) continue;

    const candidate = path.join(dir, binName);
    try {
      if (!fs.statSync(candidate).isFile()) continue;
      fs.accessSync(candidate, isWin ? fs.constants.F_OK : fs.constants.X_OK);
      return candidate;
    } catch {
      // Try the next PATH entry.
    }
  }
  return undefined;
}

function runGit(gitBin: string, args: string[], cwd: string): string | undefined {
  try {
    return execFileSync(gitBin, args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: GIT_TIMEOUT_MS,
      windowsHide: true,
    }).trim();
  } catch {
    return undefined;
  }
}

function isSameDirectory(left: string, right: string): boolean {
  if (path.resolve(left) === path.resolve(right)) return true;

  try {
    const leftStat = fs.statSync(left, { bigint: true });
    const rightStat = fs.statSync(right, { bigint: true });
    return leftStat.ino !== 0n && leftStat.dev === rightStat.dev && leftStat.ino === rightStat.ino;
  } catch {
    return false;
  }
}

function formatGitInfo(cwd: string): string {
  const gitBin = resolveGitBinary();
  if (!gitBin) return "no";

  const probe = runGit(gitBin, ["rev-parse", "--is-inside-work-tree", "--show-toplevel"], cwd);
  if (!probe) return "no";

  const [inside, toplevel] = probe.split(/\r?\n/);
  if (inside !== "true") return "no";

  const parts: string[] = [];
  const branch = runGit(gitBin, ["branch", "--show-current"], cwd);
  if (branch) {
    parts.push(`branch: ${branch}`);
  } else {
    const sha = runGit(gitBin, ["rev-parse", "--short", "HEAD"], cwd);
    parts.push(sha ? `detached at ${sha}` : "detached HEAD");
  }

  if (toplevel && !isSameDirectory(toplevel, cwd)) {
    const root = process.platform === "win32" ? toplevel.replace(/\\/g, "/") : toplevel;
    parts.push(`root: ${root}`);
  }

  return `yes (${parts.join(", ")})`;
}

function formatLocalDate(now: Date): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  const offsetMin = -now.getTimezoneOffset();
  const sign = offsetMin >= 0 ? "+" : "-";
  const absMin = Math.abs(offsetMin);
  const hh = String(Math.floor(absMin / 60)).padStart(2, "0");
  const mm = String(absMin % 60).padStart(2, "0");
  return `${y}-${m}-${d} (${sign}${hh}:${mm})`;
}

function buildEnvironmentSection(
  cwd: string,
  mode: string,
  shellPath: string | undefined,
  selectedTools: readonly string[],
): string {
  const lines = [
    `- Platform: ${os.platform()} (${os.arch()})`,
    `- OS: ${formatOsInfo()}`,
    `- Shell: ${formatShellInfo(shellPath, selectedTools)}`,
    `- Mode: ${mode}`,
    `- Git: ${formatGitInfo(cwd)}`,
    `- Date: ${formatLocalDate(new Date())}`,
  ];
  return lines.join("\n");
}

const FILE_LINKS_SECTION = [
  "For workspace file, directory, and line references in prose, use Markdown links with workspace-relative paths instead of inline code:",
  "- File: [filename.ts](src/filename.ts)",
  "- Line or range: [filename.ts:42](src/filename.ts#L42), [filename.ts:42-51](src/filename.ts#L42-L51)",
  "- Directory: [src/utils/](src/utils/)",
].join("\n");

export default function environmentExtension(pi: ExtensionAPI) {
  let cachedKey: string | undefined;
  let cachedSection: string | undefined;

  pi.on("session_start", () => {
    cachedKey = undefined;
    cachedSection = undefined;
  });

  pi.on("before_agent_start", (event, ctx) => {
    const key = `${ctx.cwd}\0${ctx.mode}`;
    if (cachedKey !== key || cachedSection === undefined) {
      cachedKey = key;
      cachedSection = buildEnvironmentSection(
        ctx.cwd,
        ctx.mode,
        pi.getSettings().shellPath,
        event.systemPromptOptions.selectedTools,
      );
    }
    event.systemPromptOptions.sections.environment = cachedSection;
    if (ctx.mode === "rpc" && !process.env.PI_AGENT_BUS_PARENT) {
      event.systemPromptOptions.sections.file_links = FILE_LINKS_SECTION;
    }
  });
}
