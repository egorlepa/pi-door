import { expect, test } from "bun:test";
import { findMentionTrigger, findSkillTrigger, formatFileCompletion, insertCompletion, matchSkills } from "../src/webview/autocomplete";

test("recognizes skills only at the leading token up to the caret", () => {
  expect(findSkillTrigger("/", 1)).toEqual({ query: "", start: 0, end: 1 });
  expect(findSkillTrigger("/skill:dialectic argument", 10)).toEqual({ query: "skill:dia", start: 0, end: 16 });
  expect(findSkillTrigger("/skill:dialectic ", 17)).toBeNull();
  expect(findSkillTrigger("/dialectic\n", 11)).toBeNull();
  expect(findSkillTrigger("text /di", 8)).toBeNull();
  expect(findSkillTrigger(" /di", 4)).toBeNull();
});

test("ranks skill prefixes before substrings across names and commands", () => {
  const skills = ["radial", "dialectic", "grilling"].map((name) => ({ name, command: `skill:${name}` }));
  expect(matchSkills(skills, "DiA").map(({ name }) => name)).toEqual(["dialectic", "radial"]);
  expect(matchSkills(skills, "skill:gr").map(({ name }) => name)).toEqual(["grilling"]);
});

test("recognizes a file mention after whitespace while ignoring emails and completed tokens", () => {
  expect(findMentionTrigger("@", 1)).toEqual({ query: "", start: 0, end: 1 });
  expect(findMentionTrigger("check\n@src/p next", 12)).toEqual({ query: "src/p", start: 6, end: 12 });
  expect(findMentionTrigger("me@example", 10)).toBeNull();
  expect(findMentionTrigger("@file ", 6)).toBeNull();
  expect(findMentionTrigger("text@@file", 10)).toBeNull();
});

test("quotes paths with spaces and preserves all content after the mention caret", () => {
  const text = "Review @my-old suffix";
  const trigger = findMentionTrigger(text, 10)!;
  expect(insertCompletion(text, trigger, formatFileCompletion("src/my file.ts"))).toEqual({
    text: 'Review "src/my file.ts" -old suffix', caret: 24,
  });
  expect(formatFileCompletion("src/file.ts")).toBe("src/file.ts");
  expect(insertCompletion("/dialectic", findSkillTrigger("/dialectic", 4)!, "/skill:dialectic")).toEqual({
    text: "/skill:dialectic ", caret: 17,
  });
});
