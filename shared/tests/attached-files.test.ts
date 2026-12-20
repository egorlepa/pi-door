import { expect, test } from "bun:test";
import { formatAttachedFile, formatMessageWithAttachedFiles, parseAttachedFiles, parseSkillBlock, parseUserMessage } from "../attached-files";

test("format and parse attached text files round-trip cleanly", () => {
  const formatted = formatMessageWithAttachedFiles("Summarize these", [
    { name: "notes.md", content: "# Title\n\nContains </attached_file> literally." },
    { name: "config.json", content: "{\"ok\": true}" },
  ]);

  expect(parseAttachedFiles(formatted)).toEqual({
    text: "Summarize these",
    files: [
      { name: "notes.md", content: "# Title\n\nContains </attached_file> literally." },
      { name: "config.json", content: "{\"ok\": true}" },
    ],
  });

  const fileOnly = formatMessageWithAttachedFiles("", [{ name: "README.md", content: "hello" }]);
  expect(fileOnly).toBe(formatAttachedFile({ name: "README.md", content: "hello" }));
  expect(parseAttachedFiles(fileOnly)).toEqual({ text: "", files: [{ name: "README.md", content: "hello" }] });
});

test("parseSkillBlock handles valid, trailing-arg, non-leading, and malformed blocks", () => {
  const content = "References are relative to /home/u/.pi/agent/skills/die.\n\nClose out the session.";
  const skillOnly = `<skill name="die" location="/home/u/.pi/agent/skills/die/SKILL.md">\n${content}\n</skill>`;
  const expectedSkill = {
    name: "die",
    location: "/home/u/.pi/agent/skills/die/SKILL.md",
    content,
  };

  expect(parseSkillBlock(skillOnly)).toEqual({ skill: expectedSkill, text: "" });
  expect(parseSkillBlock(`${skillOnly}\n\nskip docs`)).toEqual({ skill: expectedSkill, text: "skip docs" });

  const baseDirSkill = `<skill name="die" base_dir="/home/u/.config/door/skills/die">\n${content}\n</skill>`;
  const expectedBaseDirSkill = {
    name: "die",
    location: "/home/u/.config/door/skills/die",
    content,
  };
  expect(parseSkillBlock(baseDirSkill)).toEqual({ skill: expectedBaseDirSkill, text: "" });
  expect(parseSkillBlock(`${baseDirSkill}\n\nskip docs`)).toEqual({ skill: expectedBaseDirSkill, text: "skip docs" });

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
