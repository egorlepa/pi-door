export interface FileTreeEntry {
  name: string;
  path: string;
  kind: "dir" | "file";
  isSymlink?: boolean;
  broken?: boolean;
}

export interface FileTreeResponse {
  path: string;
  entries: FileTreeEntry[];
  truncated: boolean;
  totalCount: number;
}

export interface FileSearchResult {
  name: string;
  path: string;
  relativePath: string;
  kind: "dir" | "file";
}

export interface FileSearchResponse {
  root: string;
  query: string;
  results: FileSearchResult[];
  truncated: boolean;
}

export type FileContentResponse =
  | { kind: "dir"; path: string; name: string }
  | {
    kind: "text";
    path: string;
    name: string;
    size: number;
    mtimeMs: number;
    content: string;
    truncated: boolean;
    lineCount: number;
    maxBytes: number;
  }
  | {
    kind: "svg";
    path: string;
    name: string;
    size: number;
    mtimeMs: number;
    mimeType: string;
    content: string;
    truncated: boolean;
    lineCount: number;
    maxBytes: number;
  }
  | {
    kind: "image";
    path: string;
    name: string;
    size: number;
    mtimeMs: number;
    mimeType: string;
  }
  | {
    kind: "binary";
    path: string;
    name: string;
    size: number;
    mtimeMs: number;
    mimeType: string;
  };

export interface ParsedFileRef {
  path: string;
  lineStart?: number;
  lineEnd?: number;
  column?: number;
  trailingSlash?: boolean;
}

function safeDecodeURIComponent(value: string): string {
  try { return decodeURIComponent(value); }
  catch { return value; }
}

function parseLineRange(fragment: string): { lineStart?: number; lineEnd?: number; column?: number } {
  const match = /^L?(\d+)(?:(?:C|:)(\d+))?(?:-L?(\d+)(?:(?:C|:)\d+)?)?$/i.exec(fragment.trim());
  if (!match) return {};
  let lineStart = Number(match[1]);
  const column = match[2] ? Number(match[2]) : undefined;
  let lineEnd = match[3] ? Number(match[3]) : undefined;
  if (!Number.isSafeInteger(lineStart) || lineStart < 1) return {};
  if (lineEnd !== undefined) {
    if (!Number.isSafeInteger(lineEnd) || lineEnd < 1) lineEnd = undefined;
    else if (lineEnd < lineStart) [lineStart, lineEnd] = [lineEnd, lineStart];
  }
  return { lineStart, ...(lineEnd !== undefined ? { lineEnd } : {}), ...(column ? { column } : {}) };
}

export function parseFileReference(rawHref: string): ParsedFileRef | undefined {
  const trimmed = rawHref.trim();
  if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed)) return undefined;

  let pathPart = trimmed;
  let hashPart = "";

  if (/^file:/i.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      if (url.protocol !== "file:") return undefined;
      if (url.hostname && url.hostname.toLowerCase() !== "localhost") return undefined;
      pathPart = safeDecodeURIComponent(url.pathname);
      if (/^\/[a-zA-Z]:\//.test(pathPart)) pathPart = pathPart.slice(1);
      hashPart = url.hash ? url.hash.slice(1) : "";
    } catch {
      return undefined;
    }
  } else {
    const hashIdx = pathPart.indexOf("#");
    if (hashIdx >= 0) {
      hashPart = pathPart.slice(hashIdx + 1);
      pathPart = pathPart.slice(0, hashIdx);
    }
    const queryIdx = pathPart.indexOf("?");
    if (queryIdx >= 0) pathPart = pathPart.slice(0, queryIdx);
    pathPart = safeDecodeURIComponent(pathPart);
  }

  let range = hashPart ? parseLineRange(hashPart) : {};
  if (range.lineStart === undefined) {
    const suffix = /:(\d+)(?::(\d+)|-(\d+))?$/.exec(pathPart);
    if (suffix && suffix.index > 0) {
      const candidatePath = pathPart.slice(0, suffix.index);
      const parsed = parseLineRange(suffix[0].slice(1));
      if (parsed.lineStart !== undefined) {
        pathPart = candidatePath;
        range = parsed;
      }
    }
  }

  const trailingSlash = pathPart.length > 1 && /[\\/]$/.test(pathPart);
  if (trailingSlash) pathPart = pathPart.replace(/[\\/]+$/, "");
  if (!pathPart) return undefined;

  return {
    path: pathPart,
    ...range,
    ...(trailingSlash ? { trailingSlash: true } : {}),
  };
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx++;
  }
  return `${value >= 100 ? Math.round(value) : Number(value.toFixed(1))} ${units[idx]}`;
}

function stripTrailingSlashes(p: string): string {
  if (p === "/") return "/";
  return p.replace(/\/+$/, "");
}

export function relativeToRoot(filePath: string, rootDir?: string): string | undefined {
  if (!rootDir) return undefined;
  const root = stripTrailingSlashes(rootDir);
  const target = stripTrailingSlashes(filePath);
  if (target === root) return "";
  const prefix = root === "/" ? "/" : `${root}/`;
  return target.startsWith(prefix) ? target.slice(prefix.length) : undefined;
}

export function ancestorDirsBetween(targetPath: string, rootDir: string, targetIsDir = false): string[] {
  const rel = relativeToRoot(targetPath, rootDir);
  if (rel === undefined) return [];
  const root = stripTrailingSlashes(rootDir);
  if (!rel) return [root];
  const segments = rel.split("/").filter(Boolean);
  const dirSegments = targetIsDir ? segments : segments.slice(0, -1);
  const result = [root];
  let current = root;
  for (const seg of dirSegments) {
    current = current === "/" ? `/${seg}` : `${current}/${seg}`;
    result.push(current);
  }
  return result;
}

export function parentDirectory(filePath: string): string {
  const normalized = stripTrailingSlashes(filePath);
  if (normalized === "/") return "/";
  const idx = normalized.lastIndexOf("/");
  if (idx < 0) return "";
  return idx === 0 ? "/" : normalized.slice(0, idx);
}

const SPECIAL_BASENAME_LANGS: Record<string, string> = {
  makefile: "makefile",
  gnumakefile: "makefile",
  dockerfile: "bash",
  containerfile: "bash",
  cmakelists: "cmake",
  ".bashrc": "bash",
  ".zshrc": "bash",
  ".profile": "bash",
  ".bash_profile": "bash",
  ".zprofile": "bash",
  ".env": "ini",
  ".gitignore": "ini",
  ".gitattributes": "ini",
  ".gitconfig": "ini",
  ".editorconfig": "ini",
  ".npmrc": "ini",
  ".dockerignore": "ini",
  "cargo.lock": "ini",
  "bun.lock": "json",
};

const EXT_LANGS: Record<string, string> = {
  ts: "typescript", tsx: "typescript", mts: "typescript", cts: "typescript",
  js: "javascript", jsx: "javascript", mjs: "javascript", cjs: "javascript",
  json: "json", jsonc: "json", json5: "json", map: "json",
  md: "markdown", markdown: "markdown", mdx: "markdown", mkd: "markdown",
  html: "xml", htm: "xml", xhtml: "xml", xml: "xml", svg: "xml", plist: "xml", xsl: "xml",
  css: "css", scss: "scss", less: "less",
  sh: "bash", bash: "bash", zsh: "bash", fish: "bash", ksh: "bash",
  py: "python", pyi: "python", pyw: "python",
  rs: "rust", go: "go", rb: "ruby", php: "php", java: "java", kt: "kotlin", kts: "kotlin",
  c: "c", h: "c", cc: "cpp", cpp: "cpp", cxx: "cpp", hpp: "cpp", hh: "cpp", hxx: "cpp",
  cs: "csharp", m: "objectivec", mm: "objectivec", swift: "swift",
  sql: "sql", gql: "graphql", graphql: "graphql",
  yml: "yaml", yaml: "yaml",
  toml: "ini", ini: "ini", cfg: "ini", conf: "ini", service: "ini", timer: "ini", socket: "ini", env: "ini",
  lua: "lua", pl: "perl", pm: "perl", r: "r", vb: "vbnet",
  diff: "diff", patch: "diff",
  mk: "makefile", mak: "makefile",
  wat: "wasm",
  txt: "plaintext", log: "plaintext",
};

export function languageFromFileName(fileName: string): string | undefined {
  const lower = fileName.toLowerCase();
  if (Object.hasOwn(SPECIAL_BASENAME_LANGS, lower)) return SPECIAL_BASENAME_LANGS[lower];
  if (lower.startsWith(".env.")) return "ini";
  if (lower.startsWith("dockerfile.")) return "bash";
  const dot = lower.lastIndexOf(".");
  if (dot <= 0 || dot === lower.length - 1) return undefined;
  const ext = lower.slice(dot + 1);
  return Object.hasOwn(EXT_LANGS, ext) ? EXT_LANGS[ext] : undefined;
}

export function isMarkdownFileName(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  return lower.endsWith(".md") || lower.endsWith(".markdown") || lower.endsWith(".mkd");
}

export function fileRawUrl(filePath: string, options?: { download?: boolean; mtimeMs?: number }): string {
  const params = new URLSearchParams({ path: filePath });
  if (options?.download) params.set("download", "1");
  if (options?.mtimeMs !== undefined) params.set("v", String(Math.floor(options.mtimeMs)));
  return `/api/files/raw?${params.toString()}`;
}

export interface FileWatchEvent {
  dirs?: string[];
  files?: string[];
}
