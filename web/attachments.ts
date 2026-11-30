import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { formatMessageWithAttachedFiles, type AttachedFileBlock } from "../shared/attached-files";
import type { FileAttachment } from "../shared/protocol";

export const MAX_TEXT_FILE_BYTES = 256 * 1024;
export const MAX_TEXT_TOTAL_BYTES = 512 * 1024;
export const MAX_PDF_FILE_BYTES = 10 * 1024 * 1024;
const MAX_INLINE_PDF_TEXT_CHARS = 64_000;
const PDF_TOOL_TIMEOUT_MS = 10_000;

function sanitizeFilename(name: string, fallbackExt: string): string {
  const base = basename(name.replace(/\\/g, "/")).replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+/, "");
  const trimmed = base.slice(0, 120) || `attachment${fallbackExt}`;
  return trimmed.toLowerCase().endsWith(fallbackExt) ? trimmed : `${trimmed}${fallbackExt}`;
}

async function runCommand(cmd: string[], timeoutMs = PDF_TOOL_TIMEOUT_MS): Promise<string | undefined> {
  try {
    const proc = Bun.spawn(cmd, { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill();
    }, timeoutMs);
    const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    clearTimeout(timer);
    if (timedOut || code !== 0) return undefined;
    return stdout;
  } catch {
    return undefined;
  }
}

async function readPdfPages(path: string): Promise<number | undefined> {
  const info = await runCommand(["pdfinfo", path], 5_000);
  const match = info?.match(/^Pages:\s+(\d+)/m);
  return match ? Number(match[1]) : undefined;
}

async function preparePdfAttachment(
  sessionId: string,
  file: FileAttachment,
  attachmentsRoot: string,
): Promise<AttachedFileBlock> {
  const buffer = Buffer.from(file.data, "base64");
  if (buffer.byteLength === 0 || buffer.byteLength > MAX_PDF_FILE_BYTES) {
    throw new Error(`${file.name}: PDF too large (max ${Math.round(MAX_PDF_FILE_BYTES / (1024 * 1024))} MB).`);
  }
  if (buffer.subarray(0, 5).toString("ascii") !== "%PDF-") {
    throw new Error(`${file.name}: invalid PDF file.`);
  }

  const safeSession = sessionId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 80) || "session";
  const dir = join(attachmentsRoot, safeSession);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const savedPath = join(dir, `${randomUUID().slice(0, 8)}-${sanitizeFilename(file.name, ".pdf")}`);
  await writeFile(savedPath, buffer, { mode: 0o600 });

  const [pages, extracted] = await Promise.all([
    readPdfPages(savedPath),
    runCommand(["pdftotext", savedPath, "-"]),
  ]);
  const text = extracted?.replace(/\f/g, "\n\n").trim() ?? "";
  const pageNote = pages ? ` (${pages} ${pages === 1 ? "page" : "pages"})` : "";

  if (text.length > 0 && text.length <= MAX_INLINE_PDF_TEXT_CHARS) {
    return { name: file.name, path: savedPath, pages, content: text };
  }
  if (text.length > MAX_INLINE_PDF_TEXT_CHARS) {
    const kb = Math.max(1, Math.round(text.length / 1024));
    return {
      name: file.name,
      path: savedPath,
      pages,
      content: `PDF saved at ${savedPath}${pageNote} (${kb} KB of extracted text - too large to inline). Use bash (pdftotext or pdftoppm) to inspect specific pages.`,
    };
  }
  return {
    name: file.name,
    path: savedPath,
    pages,
    content: `PDF saved at ${savedPath}${pageNote} (no extractable text). Use bash (pdftoppm) and read to inspect pages as images.`,
  };
}

export async function prepareMessageWithFiles(
  sessionId: string,
  message: string,
  files?: readonly FileAttachment[],
  attachmentsRoot = join(tmpdir(), "pi-door-attachments"),
): Promise<string> {
  if (!files || files.length === 0) return message;
  const blocks: AttachedFileBlock[] = [];
  for (const file of files) {
    if (file.encoding === "utf8") {
      blocks.push({ name: file.name, content: file.data });
    } else if (file.encoding === "base64" && file.mimeType === "application/pdf") {
      blocks.push(await preparePdfAttachment(sessionId, file, attachmentsRoot));
    } else {
      throw new Error(`${file.name}: unsupported attachment format.`);
    }
  }
  return formatMessageWithAttachedFiles(message, blocks);
}
