import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getAgentDir, type ExtensionAPI, type ToolResultEvent } from "@earendil-works/pi-coding-agent";

interface OutputGuardConfig {
  maxBytes: number;
  headBytes: number;
  tailBytes: number;
  excludeTools: string[];
}

const DEFAULT_CONFIG: OutputGuardConfig = {
  maxBytes: 12 * 1024,
  headBytes: 2048,
  tailBytes: 0,
  excludeTools: ["read", "edit", "write", "skill"],
};

let cachedTmpDir: string | undefined;
let cachedRealTmpDir: string | undefined;

function getRealTmpDir(): string {
  const tmpDir = os.tmpdir();
  if (cachedTmpDir !== tmpDir || cachedRealTmpDir === undefined) {
    cachedTmpDir = tmpDir;
    cachedRealTmpDir = fs.realpathSync(tmpDir);
  }
  return cachedRealTmpDir;
}

function loadConfig(): OutputGuardConfig {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(getAgentDir(), "output-guard.json"), "utf8")) as Partial<OutputGuardConfig>;
    const bytes = (v: unknown, fb: number, min: number) =>
      typeof v === "number" && Number.isSafeInteger(v) && v >= min ? v : fb;
    const maxBytes = bytes(raw.maxBytes, DEFAULT_CONFIG.maxBytes, 1);
    const headBytes = Math.min(bytes(raw.headBytes, DEFAULT_CONFIG.headBytes, 0), maxBytes);
    const tailBytes = Math.min(bytes(raw.tailBytes, DEFAULT_CONFIG.tailBytes, 0), maxBytes - headBytes);
    return {
      maxBytes, headBytes, tailBytes,
      excludeTools: Array.isArray(raw.excludeTools)
        ? raw.excludeTools.filter((item): item is string => typeof item === "string")
        : DEFAULT_CONFIG.excludeTools,
    };
  } catch {
    return DEFAULT_CONFIG;
  }
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  return bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)}KB` : `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

function skipUtf8Continuation(buf: Buffer, start: number, end = buf.length): number {
  while (start < end && (buf[start] & 0xc0) === 0x80) start++;
  return start;
}

function sliceUtf8Start(buf: Buffer, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (buf.length <= maxBytes) return buf.toString("utf8");
  let end = maxBytes;
  // Back up over any UTF-8 continuation bytes (10xxxxxx) and incomplete lead byte
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString("utf8");
}

function sliceUtf8End(buf: Buffer, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (buf.length <= maxBytes) return buf.toString("utf8");
  return buf.subarray(skipUtf8Continuation(buf, buf.length - maxBytes)).toString("utf8");
}

function readChunk(fd: number, len: number, pos: number, fileSize: number, skipLead: boolean): string {
  const buf = Buffer.allocUnsafe(len);
  const n = fs.readSync(fd, buf, 0, len, pos);
  const slice = buf.subarray(skipLead && pos > 0 ? skipUtf8Continuation(buf, 0, n) : 0, n);
  return pos + n < fileSize
    ? new TextDecoder("utf-8", { ignoreBOM: true }).decode(slice, { stream: true })
    : slice.toString("utf8");
}

function readHeadAndTailFromFile(filePath: string, fileSize: number, headBytes: number, tailBytes: number) {
  const fd = fs.openSync(filePath, "r");
  try {
    const head = headBytes > 0 ? readChunk(fd, Math.min(headBytes, fileSize), 0, fileSize, false) : "";
    const tailLen = tailBytes > 0 && fileSize > headBytes ? Math.min(tailBytes, fileSize - headBytes) : 0;
    const tail = tailLen > 0 ? readChunk(fd, tailLen, Math.max(0, fileSize - tailLen), fileSize, true) : "";
    return { head, tail };
  } finally {
    fs.closeSync(fd);
  }
}

function isPathInsideDir(targetPath: string, dirPath: string): boolean {
  const rel = path.relative(dirPath, targetPath);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function writeFullOutput(toolCallId: string, text: string): string {
  const safeId = toolCallId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64) || "out";
  const filePath = path.join(os.tmpdir(), `pi-tool-result-${safeId}-${randomBytes(8).toString("hex")}.txt`);
  try {
    fs.writeFileSync(filePath, text, { encoding: "utf8", mode: 0o600, flag: "wx" });
    return filePath;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
      try { fs.rmSync(filePath, { force: true }); } catch { /* best-effort cleanup */ }
    }
    throw err;
  }
}

function extractExistingFullOutputPath(details: unknown): { path: string; size: number } | undefined {
  const candidate = details && typeof details === "object" ? (details as { fullOutputPath?: unknown }).fullOutputPath : undefined;
  if (typeof candidate !== "string" || !candidate) return undefined;
  try {
    const lstat = fs.lstatSync(candidate);
    if (lstat.isSymbolicLink() || !lstat.isFile()) return undefined;
    const realCandidate = fs.realpathSync(candidate);
    return isPathInsideDir(realCandidate, getRealTmpDir()) ? { path: realCandidate, size: lstat.size } : undefined;
  } catch {
    return undefined;
  }
}

function extractExistingFileAnnotations(event: ToolResultEvent, combinedText: string, existingPath: string): string {
  if ((event.toolName === "bash" || event.toolName === "powershell") && event.isError) {
    const result = event.structuredContent;
    if (result && typeof result === "object" && !Array.isArray(result)) {
      const code = (result as { exit_code?: unknown }).exit_code;
      if (typeof code === "number" && Number.isInteger(code) && code !== 0) return `Command exited with code ${code}`;
    }
    return combinedText.match(/\n\n(Command exited with code -?\d+)$/)?.[1] ?? "";
  }
  if (event.toolName === "codemode") {
    const [header, preview, ...rest] = event.content;
    if (header?.type !== "text" || preview?.type !== "text") return combinedText;
    const pointer = `\n\n[Full output: ${existingPath} (read with offset/limit)]`;
    const pointerIndex = preview.text.lastIndexOf(pointer);
    if (pointerIndex === -1) return combinedText;
    const lines = [header.text.trimEnd(), preview.text.slice(pointerIndex + pointer.length).replace(/^\n/, "")];
    for (const block of rest) if (block.type === "text") lines.push(block.text);
    return lines.filter(Boolean).join("\n");
  }
  return "";
}

function buildPersistedText(
  totalBytes: number, filePath: string, head: string, tail: string, headBytes: number, tailBytes: number, annotations: string,
): string {
  const parts = [
    "<persisted-output>",
    `Output too large (${formatSize(totalBytes)}). Full output saved to: ${filePath}`,
  ];
  if (head && tail) {
    parts.push("", `Preview (first ${formatSize(headBytes)}):`, head.trimEnd(), "", "...", "", `Preview (last ${formatSize(tailBytes)}):`, tail.trimStart());
  } else if (head) {
    parts.push("", `Preview (first ${formatSize(headBytes)}):`, head.trimEnd(), "...");
  } else if (tail) {
    parts.push("", `Preview (last ${formatSize(tailBytes)}):`, "...", tail.trimStart());
  }
  if (annotations) parts.push("", annotations);
  parts.push("</persisted-output>");
  return parts.join("\n");
}

export default function outputGuardExtension(pi: ExtensionAPI) {
  let config = loadConfig();
  let excluded = new Set(config.excludeTools);

  pi.on("session_start", () => {
    config = loadConfig();
    excluded = new Set(config.excludeTools);
  });

  pi.on("tool_result", (event) => {
    // Never truncate nested tool calls (e.g., calls made inside codemode scripts)
    if (event.parentToolCallId || excluded.has(event.toolName)) return;

    const content = event.content;
    let combinedText: string;
    let nonTextBlocks: (typeof content)[number][] | undefined;
    if (content.length === 1) {
      if (content[0].type !== "text") return;
      combinedText = content[0].text;
    } else {
      const textParts: string[] = [];
      for (const block of content) {
        if (block.type === "text") textParts.push(block.text);
        else (nonTextBlocks ??= []).push(block);
      }
      if (textParts.length === 0) return;
      combinedText = textParts.length === 1 ? textParts[0] : textParts.join("\n");
    }

    if (combinedText.length * 3 <= config.maxBytes || Buffer.byteLength(combinedText, "utf8") <= config.maxBytes) return;

    const existing = extractExistingFullOutputPath(event.details);
    let filePath: string | undefined;
    let totalBytes = 0;
    let head = "";
    let tail = "";
    let { headBytes, tailBytes } = config;
    let annotations = "";
    let spillFailed = false;

    if (existing) {
      try {
        totalBytes = existing.size;
        filePath = existing.path;
        annotations = extractExistingFileAnnotations(event, combinedText, existing.path);
        const annotationBytes = Buffer.byteLength(annotations, "utf8");
        const persistAnnotations = annotationBytes > config.maxBytes;
        const budget = persistAnnotations ? config.maxBytes : config.maxBytes - annotationBytes;
        headBytes = Math.min(headBytes, budget);
        tailBytes = Math.min(tailBytes, budget - headBytes);
        ({ head, tail } = readHeadAndTailFromFile(existing.path, totalBytes, headBytes, tailBytes));
        if (persistAnnotations) {
          try {
            annotations = `Original tool annotations saved to: ${writeFullOutput(event.toolCallId, annotations)}`;
          } catch {
            annotations = "Original tool annotations omitted (failed to write temp spill file).";
          }
        }
      } catch {
        // Fall back to bounded truncation of combinedText rather than letting oversized output bypass the guard.
        filePath = undefined;
        annotations = "";
        ({ headBytes, tailBytes } = config);
      }
    }

    if (filePath === undefined) {
      const combinedBuf = Buffer.from(combinedText, "utf8");
      totalBytes = combinedBuf.length;
      head = sliceUtf8Start(combinedBuf, config.headBytes);
      tail = sliceUtf8End(combinedBuf, config.tailBytes);
      try {
        filePath = writeFullOutput(event.toolCallId, combinedText);
      } catch {
        filePath = "(unavailable - failed to write temp spill file)";
        spillFailed = true;
      }
    }

    const persistedText = buildPersistedText(totalBytes, filePath, head, tail, headBytes, tailBytes, annotations);
    const nextDetails: Record<string, unknown> =
      event.details && typeof event.details === "object" ? { ...(event.details as Record<string, unknown>) } : {};
    if (!spillFailed) nextDetails.fullOutputPath = filePath;
    // The preview contains diagnostic text around fragments of the original output.
    delete nextDetails.outputMimeType;

    return {
      content: nonTextBlocks
        ? [{ type: "text" as const, text: persistedText }, ...nonTextBlocks]
        : [{ type: "text" as const, text: persistedText }],
      details: nextDetails,
      ...(event.structuredContent !== undefined ? { structuredContent: event.structuredContent } : {}),
    };
  });
}
