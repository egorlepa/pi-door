import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

export interface LineRangeSpec {
  startLine: number;
  startCol?: number;
  endLine?: number;
  endCol?: number;
}

export interface ParsedFileLink extends Partial<LineRangeSpec> {
  rawPath: string;
  decodedPath: string;
  unstrippedRawPath?: string;
  unstrippedDecodedPath?: string;
}

export interface ResolvedFileLink extends Partial<LineRangeSpec> {
  resolvedPath: string;
  isDirectory: boolean;
}

const FRAGMENT_LINE_RE = /^[Ll]?(\d+)(?:[Cc:](\d+))?(?:-[Ll]?(\d+)(?:[Cc:](\d+))?)?$/;
const SUFFIX_LINE_RE = /^(.+?):(\d+)(?::(\d+))?(?:-(\d+)(?::(\d+))?)?$/;

function parsePositiveInt(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1) return undefined;
  return n;
}

function normalizeLineRange(
  startLineRaw: string | undefined,
  startColRaw: string | undefined,
  endLineRaw: string | undefined,
  endColRaw: string | undefined,
): LineRangeSpec | undefined {
  let startLine = parsePositiveInt(startLineRaw);
  if (startLine === undefined) return undefined;
  let startCol = parsePositiveInt(startColRaw);
  let endLine = parsePositiveInt(endLineRaw);
  let endCol = parsePositiveInt(endColRaw);

  if (endLine !== undefined && endLine < startLine) {
    [startLine, endLine] = [endLine, startLine];
    [startCol, endCol] = [endCol, startCol];
  } else if (
    endLine !== undefined &&
    endLine === startLine &&
    startCol !== undefined &&
    endCol !== undefined &&
    endCol < startCol
  ) {
    [startCol, endCol] = [endCol, startCol];
  }

  return {
    startLine,
    ...(startCol !== undefined ? { startCol } : {}),
    ...(endLine !== undefined ? { endLine } : {}),
    ...(endCol !== undefined ? { endCol } : {}),
  };
}

function parseFragmentLineRange(fragment: string): LineRangeSpec | undefined {
  const match = FRAGMENT_LINE_RE.exec(fragment.trim());
  if (!match) return undefined;
  return normalizeLineRange(match[1], match[2], match[3], match[4]);
}

function safeDecodeUriPath(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function expandHome(filePath: string): string {
  if (filePath === "~") return os.homedir();
  if (filePath.startsWith("~/")) return path.join(os.homedir(), filePath.slice(2));
  return filePath;
}

export function parseFileLink(rawHref: string): ParsedFileLink | null {
  const href = rawHref.trim();
  if (!href || href.length > 4096 || /[\x00-\x1f\x7f]/.test(href)) return null;
  if (href.startsWith("#") || href.startsWith("//")) return null;

  if (/^file:/i.test(href)) {
    try {
      const url = new URL(href);
      if (url.protocol !== "file:") return null;
      const lineRange = url.hash ? parseFragmentLineRange(url.hash.slice(1)) : undefined;
      url.hash = "";
      url.search = "";
      const filePath = fileURLToPath(url);
      return {
        rawPath: filePath,
        decodedPath: filePath,
        ...lineRange,
      };
    } catch {
      return null;
    }
  }

  // Reject non-file URI schemes unless it is a plain filename:line reference.
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(href) && !/^[^:/?#]+:\d+(?::\d+)?(?:-\d+(?::\d+)?)?$/.test(href)) {
    return null;
  }

  const hashIdx = href.indexOf("#");
  const pathPart = hashIdx >= 0 ? href.slice(0, hashIdx) : href;
  const fragment = hashIdx >= 0 ? href.slice(hashIdx + 1) : "";
  if (!pathPart) return null;

  const fragmentRange = fragment ? parseFragmentLineRange(fragment) : undefined;
  if (fragmentRange) {
    return {
      rawPath: pathPart,
      decodedPath: safeDecodeUriPath(pathPart),
      ...fragmentRange,
    };
  }

  const suffixMatch = SUFFIX_LINE_RE.exec(pathPart);
  if (suffixMatch) {
    const suffixRange = normalizeLineRange(
      suffixMatch[2],
      suffixMatch[3],
      suffixMatch[4],
      suffixMatch[5],
    );
    if (suffixRange) {
      const stripped = suffixMatch[1];
      return {
        rawPath: stripped,
        decodedPath: safeDecodeUriPath(stripped),
        unstrippedRawPath: pathPart,
        unstrippedDecodedPath: safeDecodeUriPath(pathPart),
        ...suffixRange,
      };
    }
  }

  return {
    rawPath: pathPart,
    decodedPath: safeDecodeUriPath(pathPart),
  };
}

async function tryStatCandidate(
  candidate: string,
  baseDirs: readonly string[],
): Promise<{ resolvedPath: string; isDirectory: boolean } | null> {
  const expanded = expandHome(candidate);
  const pathsToTry = path.isAbsolute(expanded)
    ? [path.resolve(expanded)]
    : baseDirs.map((base) => path.resolve(base, expanded));

  const seen = new Set<string>();
  for (const fullPath of pathsToTry) {
    if (seen.has(fullPath)) continue;
    seen.add(fullPath);
    try {
      const stat = await fs.promises.stat(fullPath);
      if (stat.isFile() || stat.isDirectory()) {
        return { resolvedPath: fullPath, isDirectory: stat.isDirectory() };
      }
    } catch {
      // Try next candidate
    }
  }
  return null;
}

export async function resolveFileLink(
  rawHref: string,
  baseDirs: readonly string[],
): Promise<ResolvedFileLink | null> {
  const parsed = parseFileLink(rawHref);
  if (!parsed) return null;

  const primaryCandidates = parsed.decodedPath !== parsed.rawPath
    ? [parsed.decodedPath, parsed.rawPath]
    : [parsed.decodedPath];

  for (const candidate of primaryCandidates) {
    const found = await tryStatCandidate(candidate, baseDirs);
    if (found) {
      return {
        ...found,
        ...(parsed.startLine !== undefined ? { startLine: parsed.startLine } : {}),
        ...(parsed.startCol !== undefined ? { startCol: parsed.startCol } : {}),
        ...(parsed.endLine !== undefined ? { endLine: parsed.endLine } : {}),
        ...(parsed.endCol !== undefined ? { endCol: parsed.endCol } : {}),
      };
    }
  }

  if (parsed.unstrippedDecodedPath) {
    const fallbackCandidates = parsed.unstrippedDecodedPath !== parsed.unstrippedRawPath
      ? [parsed.unstrippedDecodedPath, parsed.unstrippedRawPath!]
      : [parsed.unstrippedDecodedPath];
    for (const candidate of fallbackCandidates) {
      const found = await tryStatCandidate(candidate, baseDirs);
      if (found) return found;
    }
  }

  return null;
}
