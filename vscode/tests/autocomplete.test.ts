import { expect, test } from "bun:test";
import { findSkillTrigger, insertCompletion, matchSkills } from "../src/webview/autocomplete";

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

test("replaces the skill token and preserves its arguments", () => {
  expect(insertCompletion("/dialectic argument", findSkillTrigger("/dialectic argument", 4)!, "/skill:dialectic")).toEqual({
    text: "/skill:dialectic  argument", caret: 17,
  });
});
