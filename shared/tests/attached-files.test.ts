import { expect, test } from "bun:test";
import { formatAttachedFile, formatMessageWithAttachedFiles, parseAttachedFiles, parseSkillBlock, parseUserMessage } from "../attached-files";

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

test("parseSkillBlock extracts expanded pi skill blocks with and without trailing args", () => {
  const skillOnly = `<skill name="die" location="/home/u/.pi/agent/skills/die/SKILL.md">
References are relative to /home/u/.pi/agent/skills/die.

Close out the session.
</skill>`;

  expect(parseSkillBlock(skillOnly)).toEqual({
    skill: {
      name: "die",
      location: "/home/u/.pi/agent/skills/die/SKILL.md",
      content: "References are relative to /home/u/.pi/agent/skills/die.\n\nClose out the session.",
    },
    text: "",
  });

  const withArgs = `${skillOnly}\n\nskip docs`;
  expect(parseSkillBlock(withArgs)).toEqual({
    skill: {
      name: "die",
      location: "/home/u/.pi/agent/skills/die/SKILL.md",
      content: "References are relative to /home/u/.pi/agent/skills/die.\n\nClose out the session.",
    },
    text: "skip docs",
  });
});

test("parseSkillBlock ignores non-leading or malformed skill tags", () => {
  const midText = `Check this:\n<skill name="die" location="/tmp/SKILL.md">\nbody\n</skill>`;
  expect(parseSkillBlock(midText)).toEqual({ skill: null, text: midText });

  const unclosed = `<skill name="die" location="/tmp/SKILL.md">\nbody`;
  expect(parseSkillBlock(unclosed)).toEqual({ skill: null, text: unclosed });
});

test("parseUserMessage extracts skill block before attached files so skill body stays intact", () => {
  const raw = [
    `<skill name="docs" location="/skills/docs/SKILL.md">`,
    `Example: <attached_file name="fake.txt">\nignored\n</attached_file>`,
    `</skill>`,
    ``,
    `Review this`,
    ``,
    formatAttachedFile({ name: "real.txt", content: "actual content" }),
  ].join("\n");

  expect(parseUserMessage(raw)).toEqual({
    skill: {
      name: "docs",
      location: "/skills/docs/SKILL.md",
      content: `Example: <attached_file name="fake.txt">\nignored\n</attached_file>`,
    },
    text: "Review this",
    files: [{ name: "real.txt", content: "actual content" }],
  });
});
