import { expect, test } from "bun:test";
import { MAX_IMAGE_DIMENSION } from "../../shared/protocol";
import {
  clampImageDimensions,
  fileToPendingFile,
  MAX_TEXT_FILE_BYTES,
  parseImageDataUrl,
  targetCanvasMime,
} from "../attachments";

test("reads markdown and code files even when browser provides empty MIME type", async () => {
  const md = new File(["# План\n\n- пункт 1\n"], "plan.md", { type: "" });
  const pending = await fileToPendingFile(md);
  expect(pending.name).toBe("plan.md");
  expect(pending.content).toBe("# План\n\n- пункт 1\n");
  expect(pending.size).toBe(md.size);
});

test("rejects PDFs, audio/video, binary files, and oversized text files", async () => {
  await expect(fileToPendingFile(new File(["%PDF-1.4\n"], "spec.pdf", { type: "application/pdf" })))
    .rejects.toThrow("Unsupported file type");
  await expect(fileToPendingFile(new File(["RIFF"], "clip.mp3", { type: "audio/mpeg" })))
    .rejects.toThrow("Unsupported file type");
  await expect(fileToPendingFile(new File([new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 0x00])], "binfile", { type: "" })))
    .rejects.toThrow("Binary files are not supported");
  await expect(fileToPendingFile(new File(["a".repeat(MAX_TEXT_FILE_BYTES + 1)], "huge.md", { type: "text/markdown" })))
    .rejects.toThrow("max 256 KB");
});

test("clampImageDimensions leaves images within the strictest envelope untouched and scales larger ones proportionally", () => {
  expect(clampImageDimensions(1280, 720)).toEqual({ width: 1280, height: 720, resized: false });
  expect(clampImageDimensions(MAX_IMAGE_DIMENSION, MAX_IMAGE_DIMENSION)).toEqual({
    width: MAX_IMAGE_DIMENSION,
    height: MAX_IMAGE_DIMENSION,
    resized: false,
  });
  expect(clampImageDimensions(4000, 2252)).toEqual({ width: 1568, height: 883, resized: true });
  expect(clampImageDimensions(2252, 4000)).toEqual({ width: 883, height: 1568, resized: true });
  expect(() => clampImageDimensions(0, 100)).toThrow("Invalid image dimensions");
});

test("targetCanvasMime preserves lossy photo formats and defaults others to PNG", () => {
  expect(targetCanvasMime("image/jpeg")).toBe("image/jpeg");
  expect(targetCanvasMime("image/webp")).toBe("image/webp");
  expect(targetCanvasMime("image/png")).toBe("image/png");
  expect(targetCanvasMime("image/gif")).toBe("image/png");
  expect(targetCanvasMime("image/heic")).toBe("image/png");
});

test("parseImageDataUrl extracts supported MIME and base64 payload and rejects malformed input", () => {
  expect(parseImageDataUrl("data:image/jpeg;base64,AAAA")).toEqual({ mimeType: "image/jpeg", data: "AAAA" });
  expect(parseImageDataUrl("data:image/png;base64,AQID")).toEqual({ mimeType: "image/png", data: "AQID" });
  expect(() => parseImageDataUrl("data:image/svg+xml;base64,AAAA")).toThrow("Invalid image data");
  expect(() => parseImageDataUrl("data:image/png;base64,AAA")).toThrow("Invalid image data");
  expect(() => parseImageDataUrl("not-a-data-url")).toThrow("Invalid image data");
});
