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

function loadConfig(): OutputGuardConfig {
  const configPath = path.join(getAgentDir(), "output-guard.json");
  if (!fs.existsSync(configPath)) return DEFAULT_CONFIG;
  try {
    const raw = JSON.parse(fs.readFileSync(configPath, "utf8")) as Partial<OutputGuardConfig>;
    const byteCount = (value: unknown, fallback: number, minimum: number): number =>
      typeof value === "number" && Number.isSafeInteger(value) && value >= minimum
        ? value
        : fallback;
    const maxBytes = byteCount(raw.maxBytes, DEFAULT_CONFIG.maxBytes, 1);
    const headBytes = Math.min(byteCount(raw.headBytes, DEFAULT_CONFIG.headBytes, 0), maxBytes);
    const tailBytes = Math.min(
      byteCount(raw.tailBytes, DEFAULT_CONFIG.tailBytes, 0),
      maxBytes - headBytes,
    );
    return {
      maxBytes,
      headBytes,
      tailBytes,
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
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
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
  let start = buf.length - maxBytes;
  // Advance past any UTF-8 continuation bytes (10xxxxxx)
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) start++;
  return buf.subarray(start).toString("utf8");
}

function readHeadAndTailFromFile(
  filePath: string,
  fileSize: number,
  headBytes: number,
  tailBytes: number,
): { head: string; tail: string } {
  const fd = fs.openSync(filePath, "r");
  try {
    let head = "";
    if (headBytes > 0) {
      const len = Math.min(headBytes, fileSize);
      const buf = Buffer.allocUnsafe(len);
      const n = fs.readSync(fd, buf, 0, len, 0);
      const slice = buf.subarray(0, n);
      head =
        n < fileSize
          ? new TextDecoder("utf-8", { ignoreBOM: true }).decode(slice, { stream: true })
          : slice.toString("utf8");
    }

    let tail = "";
    if (tailBytes > 0 && fileSize > headBytes) {
      const len = Math.min(tailBytes, fileSize - headBytes);
      const pos = Math.max(0, fileSize - len);
      const buf = Buffer.allocUnsafe(len);
      const n = fs.readSync(fd, buf, 0, len, pos);
      let start = 0;
      if (pos > 0) {
        while (start < n && (buf[start] & 0xc0) === 0x80) start++;
      }
      const slice = buf.subarray(start, n);
      tail =
        pos + n < fileSize
          ? new TextDecoder("utf-8", { ignoreBOM: true }).decode(slice, { stream: true })
          : slice.toString("utf8");
    }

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
  const suffix = randomBytes(8).toString("hex");
  const filePath = path.join(os.tmpdir(), `pi-tool-result-${safeId}-${suffix}.txt`);
  try {
    fs.writeFileSync(filePath, text, { encoding: "utf8", mode: 0o600, flag: "wx" });
    return filePath;
  } catch (err) {
    try {
      fs.rmSync(filePath, { force: true });
    } catch {
      // Best-effort cleanup of partial spill file
    }
    throw err;
  }
}

function extractExistingFullOutputPath(details: unknown): string | undefined {
  if (!details || typeof details !== "object") return undefined;
  const candidate = (details as { fullOutputPath?: unknown }).fullOutputPath;
  if (typeof candidate !== "string" || !candidate) return undefined;
  try {
    const lstat = fs.lstatSync(candidate);
    if (lstat.isSymbolicLink() || !lstat.isFile()) return undefined;
    const tmpRoot = fs.realpathSync(os.tmpdir());
    const realCandidate = fs.realpathSync(candidate);
    if (!isPathInsideDir(realCandidate, tmpRoot)) return undefined;
    return realCandidate;
  } catch {
    // Ignore inaccessible or unsafe paths
  }
  return undefined;
}

function extractExistingFileAnnotations(
  event: ToolResultEvent,
  combinedText: string,
  existingPath: string,
): string {
  if ((event.toolName === "bash" || event.toolName === "powershell") && event.isError) {
    const result = event.structuredContent;
    if (result && typeof result === "object" && !Array.isArray(result)) {
      const exitCode = result.exit_code;
      if (typeof exitCode === "number" && Number.isInteger(exitCode) && exitCode !== 0) {
        return `Command exited with code ${exitCode}`;
      }
    }
    return combinedText.match(/\n\n(Command exited with code -?\d+)$/)?.[1] ?? "";
  }

  if (event.toolName === "codemode") {
    const [header, preview, ...rest] = event.content;
    if (header?.type !== "text" || preview?.type !== "text") return combinedText;

    const pointer = `\n\n[Full output: ${existingPath} (read with offset/limit)]`;
    const pointerIndex = preview.text.lastIndexOf(pointer);
    if (pointerIndex === -1) return combinedText;

    const firstImageLabel = preview.text.slice(pointerIndex + pointer.length).replace(/^\n/, "");
    return [
      header.text.trimEnd(),
      firstImageLabel,
      ...rest.flatMap((block) => (block.type === "text" ? [block.text] : [])),
    ].filter(Boolean).join("\n");
  }

  return "";
}

function buildPersistedText(
  totalBytes: number,
  filePath: string,
  head: string,
  tail: string,
  headBytes: number,
  tailBytes: number,
  annotations: string,
): string {
  const parts: string[] = [
    "<persisted-output>",
    `Output too large (${formatSize(totalBytes)}). Full output saved to: ${filePath}`,
  ];

  if (head && tail) {
    parts.push(
      "",
      `Preview (first ${formatSize(headBytes)}):`,
      head.trimEnd(),
      "",
      "...",
      "",
      `Preview (last ${formatSize(tailBytes)}):`,
      tail.trimStart(),
    );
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

  const reload = () => {
    config = loadConfig();
    excluded = new Set(config.excludeTools);
  };

  pi.on("session_start", reload);

  pi.on("tool_result", (event) => {
    // Never truncate nested tool calls (e.g., calls made inside codemode scripts)
    if (event.parentToolCallId) return;
    if (excluded.has(event.toolName)) return;

    const textParts: string[] = [];
    const nonTextBlocks = [];
    for (const block of event.content) {
      if (block.type === "text") {
        textParts.push(block.text);
      } else {
        nonTextBlocks.push(block);
      }
    }
    if (textParts.length === 0) return;

    const combinedText = textParts.join("\n");
    const combinedBuf = Buffer.from(combinedText, "utf8");
    if (combinedBuf.length <= config.maxBytes) {
      return;
    }

    const existingPath = extractExistingFullOutputPath(event.details);

    let filePath: string;
    let totalBytes: number;
    let head: string;
    let tail: string;
    let { headBytes, tailBytes } = config;
    let annotations = "";

    let spillFailed = false;
    if (existingPath) {
      try {
        totalBytes = fs.statSync(existingPath).size;
        filePath = existingPath;
        annotations = extractExistingFileAnnotations(event, combinedText, existingPath);
        const annotationBytes = Buffer.byteLength(annotations, "utf8");
        const persistAnnotations = annotationBytes > config.maxBytes;
        const previewBudget = persistAnnotations ? config.maxBytes : config.maxBytes - annotationBytes;
        headBytes = Math.min(headBytes, previewBudget);
        tailBytes = Math.min(tailBytes, previewBudget - headBytes);

        ({ head, tail } = readHeadAndTailFromFile(existingPath, totalBytes, headBytes, tailBytes));

        if (persistAnnotations) {
          try {
            const annotationsPath = writeFullOutput(event.toolCallId, annotations);
            annotations = `Original tool annotations saved to: ${annotationsPath}`;
          } catch {
            annotations = "Original tool annotations omitted (failed to write temp spill file).";
          }
        }
      } catch {
        // Fall back to bounded truncation of combinedText rather than letting oversized output bypass the guard.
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
    } else {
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
      event.details && typeof event.details === "object"
        ? {
            ...(event.details as Record<string, unknown>),
            ...(spillFailed ? {} : { fullOutputPath: filePath }),
          }
        : spillFailed
          ? {}
          : { fullOutputPath: filePath };
    // The preview contains diagnostic text around fragments of the original output.
    delete nextDetails.outputMimeType;

    return {
      content: [{ type: "text" as const, text: persistedText }, ...nonTextBlocks],
      details: nextDetails,
      ...(event.structuredContent !== undefined ? { structuredContent: event.structuredContent } : {}),
    };
  });
}
