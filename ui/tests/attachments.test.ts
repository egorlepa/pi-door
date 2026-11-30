import { expect, test } from "bun:test";
import { fileToPendingFile, MAX_TEXT_FILE_BYTES } from "../attachments";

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
