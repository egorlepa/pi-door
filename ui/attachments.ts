import { randomClientId } from "../shared/client-id";
import { MAX_IMAGE_DIMENSION, MAX_IMAGE_INPUT_BYTES } from "../shared/protocol";
import type { PendingFile } from "../shared/session-state";

export const MAX_IMAGE_BYTES = MAX_IMAGE_INPUT_BYTES;
export const MAX_TEXT_FILE_BYTES = 256 * 1024;
export const MAX_TEXT_TOTAL_BYTES = 400 * 1024;
export const SUPPORTED_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

export function clampImageDimensions(
  width: number,
  height: number,
  maxDimension = MAX_IMAGE_DIMENSION,
): { width: number; height: number; resized: boolean } {
  if (width <= 0 || height <= 0) throw new Error("Invalid image dimensions");
  if (width <= maxDimension && height <= maxDimension) {
    return { width, height, resized: false };
  }
  const scale = maxDimension / Math.max(width, height);
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
    resized: true,
  };
}

export function targetCanvasMime(sourceMime: string): "image/jpeg" | "image/webp" | "image/png" {
  if (sourceMime === "image/jpeg") return "image/jpeg";
  if (sourceMime === "image/webp") return "image/webp";
  return "image/png";
}

export function parseImageDataUrl(dataUrl: string): { mimeType: string; data: string } {
  const match = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/]+={0,2})$/.exec(dataUrl);
  if (!match || match[2].length === 0 || match[2].length % 4 !== 0) {
    throw new Error("Invalid image data");
  }
  return { mimeType: match[1], data: match[2] };
}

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
    throw new Error(`${name}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}
