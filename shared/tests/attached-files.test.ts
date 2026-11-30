import { expect, test } from "bun:test";
import { formatAttachedFile, formatMessageWithAttachedFiles, parseAttachedFiles } from "../attached-files";

test("format and parse attached text files round-trip cleanly", () => {
  const formatted = formatMessageWithAttachedFiles("Summarize these", [
    { name: "notes.md", content: "# Title\n\nContains </attached_file> literally." },
    { name: "config.json", content: "{\"ok\": true}" },
  ]);

  const parsed = parseAttachedFiles(formatted);
  expect(parsed.text).toBe("Summarize these");
  expect(parsed.files).toEqual([
    { name: "notes.md", content: "# Title\n\nContains </attached_file> literally." },
    { name: "config.json", content: "{\"ok\": true}" },
  ]);
});

test("parseAttachedFiles leaves plain text untouched", () => {
  const plain = "Just a normal prompt with <code>tags</code>";
  expect(parseAttachedFiles(plain)).toEqual({ text: plain, files: [] });
});

test("formatAttachedFile handles file-only message without extra blank lines", () => {
  const msg = formatMessageWithAttachedFiles("", [{ name: "README.md", content: "hello" }]);
  expect(msg).toBe(formatAttachedFile({ name: "README.md", content: "hello" }));
  expect(parseAttachedFiles(msg)).toEqual({ text: "", files: [{ name: "README.md", content: "hello" }] });
});
