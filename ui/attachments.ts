import { randomClientId } from "../shared/client-id";
import type { PendingFile } from "../shared/session-state";

export const MAX_TEXT_FILE_BYTES = 256 * 1024;
export const MAX_TEXT_TOTAL_BYTES = 512 * 1024;
export const MAX_PDF_FILE_BYTES = 10 * 1024 * 1024;

const UNSUPPORTED_EXTENSIONS = new Set([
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

export function isPdfFile(file: Pick<File, "name" | "type">): boolean {
  return file.type === "application/pdf" || /\.pdf$/i.test(file.name);
}

function fileExtension(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

function isRejectedBinaryType(file: Pick<File, "name" | "type">): boolean {
  const mime = file.type.toLowerCase();
  if (mime.startsWith("audio/") || mime.startsWith("video/") || mime.startsWith("font/")) return true;
  return UNSUPPORTED_EXTENSIONS.has(fileExtension(file.name));
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export async function fileToPendingFile(file: File): Promise<PendingFile> {
  const name = file.name || "attachment";
  try {
    if (isPdfFile(file)) {
      if (file.size === 0) throw new Error("Empty PDF file");
      if (file.size > MAX_PDF_FILE_BYTES) throw new Error("PDF too large (max 10 MB)");
      const bytes = new Uint8Array(await file.arrayBuffer());
      const isPdfHeader = bytes.length >= 5 &&
        bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2d;
      if (!isPdfHeader) throw new Error("Invalid PDF file");
      return {
        id: randomClientId(),
        name,
        mimeType: "application/pdf",
        encoding: "base64",
        data: bytesToBase64(bytes),
        size: file.size,
      };
    }

    if (isRejectedBinaryType(file)) {
      throw new Error("Unsupported file type (attach images, text files, or PDF)");
    }
    if (file.size > MAX_TEXT_FILE_BYTES) {
      throw new Error("Text file too large (max 256 KB)");
    }

    const bytes = new Uint8Array(await file.arrayBuffer());
    if (bytes.includes(0)) {
      throw new Error("Binary files are not supported (attach images, text files, or PDF)");
    }
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new Error("File is not valid UTF-8 text (attach images, text files, or PDF)");
    }
    return {
      id: randomClientId(),
      name,
      mimeType: file.type || "text/plain",
      encoding: "utf8",
      data: text,
      size: file.size,
    };
  } catch (error) {
    throw new Error(`${name}: ${error instanceof Error ? error.message : String(error)}`);
  }
}
