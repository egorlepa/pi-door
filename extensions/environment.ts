import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getShellConfig, SettingsManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

const GIT_TIMEOUT_MS = 1500;
const FULL_SHA_RE = /^[0-9a-f]{40}$/i;
const IS_WIN = process.platform === "win32";
const FILE_LINKS_SECTION = [
  "For workspace file, directory, and line references in prose, use Markdown links with workspace-relative paths instead of inline code:",
  "- File: [filename.ts](src/filename.ts)",
  "- Line or range: [filename.ts:42](src/filename.ts#L42), [filename.ts:42-51](src/filename.ts#L42-L51)",
  "- Directory: [src/utils/](src/utils/)",
].join("\n");

let cachedOsInfo: string | undefined;
let cachedHasBinBash: boolean | undefined;
let cachedGitPathKey: string | undefined;
let cachedGitBin: string | undefined;

function getOsInfo(): string {
  if (cachedOsInfo !== undefined) return cachedOsInfo;
  const platform = os.platform();
  const release = os.release();
  if (platform === "linux") {
    let distro: string | undefined;
    try {
      for (const line of fs.readFileSync("/etc/os-release", "utf8").split(/\r?\n/)) {
        if (!line.startsWith("PRETTY_NAME=")) continue;
        const value = line.slice(12).trim().replace(/^["']|["']$/g, "");
        if (value) { distro = value; break; }
      }
    } catch { /* ignore missing or unreadable /etc/os-release */ }
    cachedOsInfo = distro ? `${distro} (Linux ${release})` : `Linux ${release}`;
  } else {
    cachedOsInfo = platform === "darwin" ? `macOS (Darwin ${release})` : `${os.type()} ${release}`;
  }
  return cachedOsInfo;
}

function formatBashShell(shellPath: string | undefined): string {
  if (shellPath) {
    try {
      const configured = SettingsManager.inMemory({ shellPath }).getShellPath();
      return configured ? path.basename(getShellConfig(configured).shell) : "bash (unavailable)";
    } catch {
      return "bash (unavailable)";
    }
  }
  if (IS_WIN) return "bash.exe";
  return (cachedHasBinBash ??= fs.existsSync("/bin/bash")) ? "bash" : "bash or sh";
}

function formatShellInfo(shellPath: string | undefined, hasBash: boolean, hasPowershell: boolean): string {
  const shells: string[] = [];
  if (hasBash) shells.push(formatBashShell(shellPath));
  if (hasPowershell) shells.push("PowerShell");
  const toolLabel = shells.join(", ") || "no shell tool selected";
  let userShell = process.env.SHELL;
  if (!userShell) {
    try { userShell = os.userInfo().shell ?? undefined; } catch { /* ignore */ }
  }
  const loginShell = userShell ? path.basename(userShell) : undefined;
  const norm = (s: string) => (IS_WIN ? s.toLowerCase().replace(/\.exe$/, "") : s);
  return loginShell && !shells.some((s) => norm(s) === norm(loginShell))
    ? `${toolLabel} (login shell: ${loginShell})`
    : toolLabel;
}

function resolveGitBinary(): string | undefined {
  const pathKey = IS_WIN ? (Object.keys(process.env).find((k) => k.toLowerCase() === "path") ?? "PATH") : "PATH";
  const pathValue = process.env[pathKey];
  if (cachedGitPathKey === pathValue) return cachedGitBin;
  cachedGitPathKey = pathValue;
  cachedGitBin = undefined;
  if (!pathValue) return undefined;

  const binName = IS_WIN ? "git.exe" : "git";
  for (const rawDir of pathValue.split(path.delimiter)) {
    const dir = IS_WIN ? rawDir.trim().replace(/^"|"$/g, "") : rawDir;
    if (!path.isAbsolute(dir) || (IS_WIN && path.parse(dir).root.length === 1)) continue;
    const candidate = path.join(dir, binName);
    try {
      if (!fs.statSync(candidate).isFile()) continue;
      fs.accessSync(candidate, IS_WIN ? fs.constants.F_OK : fs.constants.X_OK);
      return (cachedGitBin = candidate);
    } catch { /* try next PATH entry */ }
  }
  return undefined;
}

function runGit(gitBin: string, args: string[], cwd: string): string | undefined {
  try {
    return execFileSync(gitBin, args, {
      cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: GIT_TIMEOUT_MS, windowsHide: true,
    }).trim();
  } catch {
    return undefined;
  }
}

function isSameDirectory(left: string, right: string): boolean {
  if (path.resolve(left) === path.resolve(right)) return true;
  try {
    const [a, b] = [fs.statSync(left, { bigint: true }), fs.statSync(right, { bigint: true })];
    return a.ino !== 0n && a.dev === b.dev && a.ino === b.ino;
  } catch {
    return false;
  }
}

function formatGitResult(headPart: string, toplevel: string | undefined, cwd: string): string {
  if (!toplevel || isSameDirectory(toplevel, cwd)) return `yes (${headPart})`;
  return `yes (${headPart}, root: ${IS_WIN ? toplevel.replace(/\\/g, "/") : toplevel})`;
}

function hasCoreWorktree(gitDir: string): boolean {
  let content: string;
  try {
    content = fs.readFileSync(path.join(gitDir, "config"), "utf8");
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ENOENT";
  }
  let inCore = false;
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    if (line.startsWith("[")) {
      inCore = /^\[core\]$/i.test(line);
      continue;
    }
    if (inCore && /^worktree\s*=/i.test(line)) return true;
  }
  return false;
}

export function tryFastGitInfo(cwd: string): string | undefined {
  if (process.env.GIT_DIR || process.env.GIT_WORK_TREE || process.env.GIT_CEILING_DIRECTORIES) return undefined;
  let dir: string;
  try { dir = fs.realpathSync(cwd); } catch { return undefined; }

  let toplevel: string;
  let gitDir: string;
  while (true) {
    const dotGit = path.join(dir, ".git");
    try {
      const stat = fs.statSync(dotGit);
      if (stat.isDirectory()) { toplevel = dir; gitDir = dotGit; break; }
      if (!stat.isFile()) return undefined;
      const match = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(dotGit, "utf8"));
      if (!match) return undefined;
      toplevel = dir;
      gitDir = path.resolve(dir, match[1]);
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") return undefined;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return "no";
    dir = parent;
  }

  if (hasCoreWorktree(gitDir)) return undefined;

  let head: string;
  try { head = fs.readFileSync(path.join(gitDir, "HEAD"), "utf8").trim(); } catch { return undefined; }
  if (head.startsWith("ref:")) {
    const branch = /^ref:\s*refs\/heads\/(.+)$/.exec(head)?.[1].trim();
    return branch && branch !== ".invalid" ? formatGitResult(`branch: ${branch}`, toplevel, cwd) : undefined;
  }
  return FULL_SHA_RE.test(head) ? formatGitResult(`detached at ${head.slice(0, 7)}`, toplevel, cwd) : undefined;
}

function formatGitInfo(cwd: string): string {
  const fast = tryFastGitInfo(cwd);
  if (fast !== undefined) return fast;
  const gitBin = resolveGitBinary();
  if (!gitBin) return "no";
  const [inside, toplevel] = (runGit(gitBin, ["rev-parse", "--is-inside-work-tree", "--show-toplevel"], cwd) ?? "").split(/\r?\n/);
  if (inside !== "true") return "no";
  const branch = runGit(gitBin, ["branch", "--show-current"], cwd);
  if (branch) return formatGitResult(`branch: ${branch}`, toplevel, cwd);
  const sha = runGit(gitBin, ["rev-parse", "--short", "HEAD"], cwd);
  return formatGitResult(sha ? `detached at ${sha}` : "detached HEAD", toplevel, cwd);
}

function formatLocalDate(now: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  const off = -now.getTimezoneOffset();
  const abs = Math.abs(off);
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())} (${off >= 0 ? "+" : "-"}${p(Math.floor(abs / 60))}:${p(abs % 60)})`;
}

export default function environmentExtension(pi: ExtensionAPI) {
  let cachedBaseKey: string | undefined;
  let cachedPlatform: string | undefined;
  let cachedOs: string | undefined;
  let cachedGit: string | undefined;
  let cachedDate: string | undefined;
  let cachedSectionKey: string | undefined;
  let cachedSection: string | undefined;

  pi.on("session_start", () => {
    cachedBaseKey = cachedPlatform = cachedOs = cachedGit = cachedDate = undefined;
    cachedSectionKey = cachedSection = undefined;
  });

  pi.on("before_agent_start", (event, ctx) => {
    const shellPath = pi.getSettings().shellPath;
    const selectedTools = event.systemPromptOptions.selectedTools;
    const hasBash = selectedTools.includes("bash");
    const hasPowershell = selectedTools.includes("powershell");
    const baseKey = `${ctx.cwd}\0${ctx.mode}`;
    if (cachedBaseKey !== baseKey || cachedGit === undefined || cachedDate === undefined) {
      cachedBaseKey = baseKey;
      cachedPlatform = `${os.platform()} (${os.arch()})`;
      cachedOs = getOsInfo();
      cachedGit = formatGitInfo(ctx.cwd);
      cachedDate = formatLocalDate(new Date());
    }
    const sectionKey = `${baseKey}\0${shellPath ?? ""}\0${hasBash ? 1 : 0}\0${hasPowershell ? 1 : 0}`;
    if (cachedSectionKey !== sectionKey || cachedSection === undefined) {
      cachedSectionKey = sectionKey;
      cachedSection = [
        `- Platform: ${cachedPlatform}`,
        `- OS: ${cachedOs}`,
        `- Shell: ${formatShellInfo(shellPath, hasBash, hasPowershell)}`,
        `- Mode: ${ctx.mode}`,
        `- Git: ${cachedGit}`,
        `- Date: ${cachedDate}`,
      ].join("\n");
    }
    event.systemPromptOptions.sections.environment = cachedSection;
    if (ctx.mode === "rpc" && !process.env.PI_AGENT_BUS_PARENT) {
      event.systemPromptOptions.sections.file_links = FILE_LINKS_SECTION;
    }
  });
}
