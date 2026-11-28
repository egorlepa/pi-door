import type { SkillItem } from "../protocol";

interface Trigger {
  query: string;
  start: number;
  end: number;
}

export function findSkillTrigger(text: string, caret: number): Trigger | null {
  const match = /^\/([^\s]*)$/.exec(text.slice(0, caret));
  if (!match || match[0].length !== caret) return null;
  const suffix = /^[^\s]*/.exec(text.slice(caret))?.[0] ?? "";
  return { query: match[1], start: 0, end: caret + suffix.length };
}

export function findMentionTrigger(text: string, caret: number): Trigger | null {
  const match = /(?:^|\s)@([^\s]*)$/.exec(text.slice(0, caret));
  if (!match || match.index + match[0].length !== caret) return null;
  return { query: match[1], start: caret - match[1].length - 1, end: caret };
}

export function matchSkills(skills: SkillItem[], query: string): SkillItem[] {
  const needle = query.toLowerCase();
  const prefix: SkillItem[] = [];
  const substring: SkillItem[] = [];
  for (const skill of skills) {
    const name = skill.name.toLowerCase();
    const command = skill.command.toLowerCase();
    if (name.startsWith(needle) || command.startsWith(needle)) prefix.push(skill);
    else if (name.includes(needle) || command.includes(needle)) substring.push(skill);
  }
  return [...prefix, ...substring];
}

export function insertCompletion(text: string, trigger: Trigger, value: string) {
  const before = `${text.slice(0, trigger.start)}${value} `;
  return { text: before + text.slice(trigger.end), caret: before.length };
}

export function formatFileCompletion(file: string): string {
  return /[\s"]/.test(file) ? JSON.stringify(file) : file;
}
