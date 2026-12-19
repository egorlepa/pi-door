import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { stripTerminalSequences } from "@earendil-works/pi-tui";

const CONTROL_CHARS_LABEL_RE = /[\r\n\t\x00-\x1f\x7f-\x9f]+/g;
const CONTROL_CHARS_DISPLAY_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g;

export const errMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));
export const clip = (text: string, maxLen: number): string => {
  if (text.length <= maxLen) return text;
  return maxLen <= 3 ? text.slice(0, Math.max(0, maxLen)) : `${text.slice(0, maxLen - 3)}...`;
};

export function escapeXmlAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function xmlAttrs(attrs: ReadonlyArray<readonly [string, string | number | undefined]>): string {
  return attrs
    .filter((entry): entry is readonly [string, string | number] => entry[1] !== undefined)
    .map(([k, v]) => `${k}="${escapeXmlAttr(String(v))}"`)
    .join(" ");
}

export function sliceUtf8Start(buf: Buffer, maxBytes: number): string {
  if (maxBytes <= 0 || buf.length === 0) return "";
  if (buf.length <= maxBytes) return buf.toString("utf8");
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString("utf8");
}

export function utf8CompleteLength(buf: Buffer): number {
  const len = buf.length;
  if (len === 0) return 0;
  let i = len - 1;
  let seen = 0;
  while (i >= 0 && seen < 3 && (buf[i] & 0xc0) === 0x80) {
    i--;
    seen++;
  }
  if (i < 0) return len;
  const lead = buf[i];
  const expected = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
  return expected > 1 && len - i < expected ? i : len;
}

export function safeUnlink(filePath: string): void {
  try { fs.unlinkSync(filePath); } catch { /* ignore missing or busy */ }
}

export const expandHome = (p: string): string =>
  p === "~"
    ? os.homedir()
    : p.startsWith("~/") || (process.platform === "win32" && p.startsWith("~\\"))
      ? path.join(os.homedir(), p.slice(2))
      : p;

export const resolveUserPath = (p: string, baseDir: string): string => {
  const expanded = expandHome(p);
  return path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(baseDir, expanded);
};

export function isPathInsideDir(targetPath: string, dir: string, allowEqual = false): boolean {
  const rel = path.relative(path.resolve(dir), path.resolve(targetPath));
  if (rel === "") return allowEqual;
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

export function safeSegment(value: string, fallback: string): string {
  return value.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || fallback;
}

export function shortRef(sessionId: string): string {
  const alnum = sessionId.replace(/[^a-zA-Z0-9]/g, "");
  return (alnum.length >= 6 ? alnum : safeSegment(sessionId, "000000")).slice(-6).toLowerCase();
}

export const sanitizeLabel = (value: string): string =>
  stripTerminalSequences(value).replace(CONTROL_CHARS_LABEL_RE, " ").trim();

export const sanitizeDisplayText = (value: string): string =>
  stripTerminalSequences(value).replace(CONTROL_CHARS_DISPLAY_RE, "");

export function extractMessageText(content: string | ReadonlyArray<{ type: string; text?: string }>): string {
  if (typeof content === "string") return content;
  return content.map((part) => (part.type === "text" && typeof part.text === "string" ? part.text : "")).join("\n");
}

export function readBoundedNumber(value: unknown, fallback: number, min: number, max: number): number {
  return typeof value !== "number" || !Number.isFinite(value) || value < min || value > max ? fallback : value;
}

export const readBoundedInt = (value: unknown, fallback: number, min: number, max: number): number =>
  Math.trunc(readBoundedNumber(value, fallback, min, max));

export interface LineReader { push(chunk: Buffer): void; flush(): void; stop(): void; }
export interface LineReaderOptions { maxBytes: number; onLine: (line: string) => void; onOverflow: () => void; singleLine?: boolean; }

export function createLineReader({ maxBytes, onLine, onOverflow, singleLine = false }: LineReaderOptions): LineReader {
  let chunks: Buffer[] = [];
  let lineBytes = 0;
  let stopped = false;

  const stop = () => { stopped = true; chunks = []; lineBytes = 0; };
  const drain = () => {
    const buf = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, lineBytes);
    chunks = [];
    lineBytes = 0;
    if (singleLine) stopped = true;
    const end = buf.length > 0 && buf[buf.length - 1] === 0x0d ? buf.length - 1 : buf.length;
    onLine(end === 0 ? "" : buf.subarray(0, end).toString("utf8"));
  };

  return {
    push(chunk: Buffer) {
      if (stopped || chunk.length === 0) return;
      let start = 0;
      while (start < chunk.length) {
        const nl = chunk.indexOf(0x0a, start);
        const end = nl === -1 ? chunk.length : nl;
        const partLen = end - start;
        lineBytes += partLen;
        if (lineBytes > maxBytes) { stop(); onOverflow(); return; }
        if (partLen > 0) chunks.push(start === 0 && end === chunk.length ? chunk : chunk.subarray(start, end));
        if (nl === -1) return;
        drain();
        if (stopped) return;
        start = nl + 1;
      }
    },
    flush() { if (!stopped && lineBytes > 0) drain(); },
    stop,
  };
}

export function attachLineReader(stream: NodeJS.ReadableStream | null | undefined, options: LineReaderOptions) {
  const reader = createLineReader(options);
  const onData = (chunk: Buffer | string) => reader.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
  stream?.on("data", onData);
  return { reader, detach: () => { stream?.removeListener("data", onData); } };
}
