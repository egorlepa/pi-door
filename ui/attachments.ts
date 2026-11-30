import { randomClientId } from "../shared/client-id";
import type { PendingFile } from "../shared/session-state";

export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
export const MAX_TEXT_FILE_BYTES = 256 * 1024;
export const MAX_TEXT_TOTAL_BYTES = 400 * 1024;

const UNSUPPORTED_EXTENSIONS = new Set([
  "pdf",
  "mp3", "wav", "ogg", "flac", "m4a", "aac", "opus", "wma",
  "mp4", "mkv", "webm", "mov", "avi", "wmv", "m4v",
  "zip", "tar", "gz", "bz2", "xz", "7z", "rar", "zst",
  "exe", "dll", "so", "dylib", "wasm", "bin", "iso", "dmg", "deb", "rpm", "vsix",
  "docx", "xlsx", "pptx", "doc", "xls", "ppt", "odt", "ods", "odp", "epub",
  "sqlite", "db", "ttf", "otf", "woff", "woff2",
]);

export function isImageFile(file: Pick<File, "type">): boolean {
  return file.type.startsWith("image/");
}

function fileExtension(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

export function isRejectedBinaryType(file: Pick<File, "name" | "type">): boolean {
  const mime = file.type.toLowerCase();
  if (mime === "application/pdf" || mime.startsWith("audio/") || mime.startsWith("video/") || mime.startsWith("font/")) {
    return true;
  }
  return UNSUPPORTED_EXTENSIONS.has(fileExtension(file.name));
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export async function fileToPendingFile(file: File): Promise<PendingFile> {
  const name = file.name || "attachment";
  try {
    if (isRejectedBinaryType(file)) {
      throw new Error("Unsupported file type (attach images or text files)");
    }
    if (file.size > MAX_TEXT_FILE_BYTES) {
      throw new Error("Text file too large (max 256 KB)");
    }

    const bytes = new Uint8Array(await file.arrayBuffer());
    if (bytes.includes(0)) {
      throw new Error("Binary files are not supported (attach images or text files)");
    }
    let content: string;
    try {
      content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new Error("File is not valid UTF-8 text (attach images or text files)");
    }
    return {
      id: randomClientId(),
      name,
      content,
      size: file.size,
    };
  } catch (error) {
    throw new Error(`${name}: ${error instanceof Error ? error.message : String(error)}`);
  }
}
