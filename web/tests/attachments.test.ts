import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseAttachedFiles } from "../../shared/attached-files";
import { prepareMessageWithFiles } from "../attachments";

function makeMinimalPdf(text: string): Buffer {
  const escaped = text.replace(/([()\\])/g, "\\$1");
  const stream = `BT /F1 12 Tf 72 720 Td (${escaped}) Tj ET`;
  const objects = [
    "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
    "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj",
    "3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj",
    `4 0 obj << /Length ${stream.length} >> stream\n${stream}\nendstream endobj`,
    "5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj",
  ];
  let out = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(out, "ascii"));
    out += `${obj}\n`;
  }
  const xrefPos = Buffer.byteLength(out, "ascii");
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    out += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  out += `trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(out, "ascii");
}

test("prepareMessageWithFiles formats text files inline and saves/extracts PDFs", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-door-att-test-"));
  try {
    const pdfBuf = makeMinimalPdf("Hello from PDF attachment");
    const result = await prepareMessageWithFiles("sess-1", "Check both files", [
      { name: "guide.md", mimeType: "text/markdown", encoding: "utf8", data: "# Guide\nRead me" },
      { name: "doc.pdf", mimeType: "application/pdf", encoding: "base64", data: pdfBuf.toString("base64") },
    ], root);

    const parsed = parseAttachedFiles(result);
    expect(parsed.text).toBe("Check both files");
    expect(parsed.files).toHaveLength(2);
    expect(parsed.files[0]).toEqual({ name: "guide.md", content: "# Guide\nRead me" });
    expect(parsed.files[1].name).toBe("doc.pdf");
    expect(parsed.files[1].path).toBeDefined();
    expect(Buffer.compare(await readFile(parsed.files[1].path!), pdfBuf)).toBe(0);
    if (Bun.which("pdftotext")) {
      expect(parsed.files[1].content).toContain("Hello from PDF attachment");
    }
    if (Bun.which("pdfinfo")) {
      expect(parsed.files[1].pages).toBe(1);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("prepareMessageWithFiles rejects corrupt PDF payloads", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-door-att-test-"));
  try {
    await expect(prepareMessageWithFiles("sess-1", "", [
      { name: "broken.pdf", mimeType: "application/pdf", encoding: "base64", data: Buffer.from("nope").toString("base64") },
    ], root)).rejects.toThrow("invalid PDF");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
