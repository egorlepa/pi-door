import { expect, test } from "bun:test";
import { fileToPendingFile, MAX_TEXT_FILE_BYTES } from "../attachments";

test("reads markdown and code files even when browser provides empty MIME type", async () => {
  const md = new File(["# План\n\n- пункт 1\n"], "plan.md", { type: "" });
  const pending = await fileToPendingFile(md);
  expect(pending.name).toBe("plan.md");
  expect(pending.encoding).toBe("utf8");
  expect(pending.mimeType).toBe("text/plain");
  expect(pending.data).toBe("# План\n\n- пункт 1\n");
});

test("reads valid PDF files as base64", async () => {
  const pdf = new File(["%PDF-1.4\n%fake\n"], "spec.pdf", { type: "application/pdf" });
  const pending = await fileToPendingFile(pdf);
  expect(pending.name).toBe("spec.pdf");
  expect(pending.encoding).toBe("base64");
  expect(pending.mimeType).toBe("application/pdf");
  expect(Buffer.from(pending.data, "base64").toString("ascii")).toBe("%PDF-1.4\n%fake\n");
});

test("rejects fake PDFs, audio/video, binary files, and oversized text files", async () => {
  await expect(fileToPendingFile(new File(["not a pdf"], "bad.pdf", { type: "application/pdf" })))
    .rejects.toThrow("Invalid PDF");
  await expect(fileToPendingFile(new File(["RIFF"], "clip.mp3", { type: "audio/mpeg" })))
    .rejects.toThrow("Unsupported file type");
  await expect(fileToPendingFile(new File([new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 0x00])], "binfile", { type: "" })))
    .rejects.toThrow("Binary files are not supported");
  await expect(fileToPendingFile(new File(["a".repeat(MAX_TEXT_FILE_BYTES + 1)], "huge.md", { type: "text/markdown" })))
    .rejects.toThrow("max 256 KB");
});
