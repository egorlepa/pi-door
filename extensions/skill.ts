import * as fs from "node:fs";
import * as path from "node:path";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import {
  parseSkillBlock,
  stripFrontmatter,
  type ExtensionAPI,
  type ExtensionContext,
  type Skill,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { escapeXmlAttr, xmlAttrs } from "./lib/utils.ts";

const SKILL_TOOL_NAME = "skill";
const SKILL_COMMAND_PREFIX = "/skill:";

type SkillRef = { name: string; baseDir: string; filePath: string };
type SkillResultDetails = { name: string; filePath: string; alreadyInContext?: boolean };

function formatSkillsSection(skills: readonly Skill[]): string {
  return [
    "The following skills provide specialized instructions for specific tasks.",
    "Call the `skill` tool before acting when a matching skill's instructions are missing from the current context.",
    "",
    ...skills.map((skill) => `- ${skill.name}: ${skill.description.replace(/\s+/g, " ").trim()}`),
  ].join("\n");
}

function readFormattedSkill(skill: SkillRef): string {
  const body = stripFrontmatter(fs.readFileSync(skill.filePath, "utf8")).trim();
  const refNote = `> References are relative to \`${skill.baseDir}\`. Use absolute paths in tool calls.`;
  return body ? `${body}\n\n---\n\n${refNote}` : refNote;
}

const formatAlreadyInContext = (name: string) => `Skill "${name}" is already in the current context.`;

function findSkillForCommand(pi: ExtensionAPI, name: string): SkillRef | null {
  const commandName = `skill:${name}`;
  const filePath = pi.getCommands().find((cmd) => cmd.source === "skill" && cmd.name === commandName)?.sourceInfo.path;
  return filePath ? { name, filePath, baseDir: path.dirname(filePath) } : null;
}

function extractUserText(content: string | readonly { type: string; text?: string }[]): string | null {
  if (typeof content === "string") return content;
  const parts = content.filter((b) => b.type === "text" && typeof b.text === "string").map((b) => b.text as string);
  return parts.length > 0 ? parts.join("\n") : null;
}

function sameSkills(a: readonly Skill[], b: readonly Skill[]): boolean {
  return a.length === b.length && a.every((x, i) => {
    const y = b[i];
    return x === y || (
      x.name === y.name &&
      x.filePath === y.filePath &&
      x.baseDir === y.baseDir &&
      x.description === y.description &&
      x.disableModelInvocation === y.disableModelInvocation
    );
  });
}

function dedupeFirstByName(skills: readonly Skill[]): Skill[] {
  const seen = new Set<string>();
  const out: Skill[] = [];
  for (const skill of skills) {
    if (seen.has(skill.name)) continue;
    seen.add(skill.name);
    out.push(skill);
  }
  return out;
}

function isSkillAlreadyInContext(ctx: ExtensionContext, name: string, filePath: string, formattedText: string): boolean {
  const alreadyNotice = formatAlreadyInContext(name);
  const escapedName = escapeXmlAttr(name);
  const escapedFilePath = escapeXmlAttr(filePath);
  const { messages } = ctx.sessionManager.buildSessionProjection();
  for (let i = messages.length - 1; i >= 0; i--) {
    const prev = messages[i];
    if (prev.role === "toolResult" && prev.toolName === SKILL_TOOL_NAME && !prev.isError) {
      const details = prev.details as SkillResultDetails | undefined;
      if (details?.name !== name || details.alreadyInContext) continue;
      return (
        details.filePath === filePath &&
        prev.content.length === 1 &&
        prev.content[0]?.type === "text" &&
        prev.content[0].text === formattedText
      );
    }
    if (prev.role === "user") {
      const userText = extractUserText(prev.content);
      if (!userText || !userText.startsWith("<skill ")) continue;
      const parsed = parseSkillBlock(userText);
      if (!parsed || parsed.name !== escapedName || parsed.content === alreadyNotice) continue;
      return parsed.location === escapedFilePath && parsed.content === formattedText;
    }
  }
  return false;
}

function reuseSkillResult(
  result: Pick<ToolResultMessage, "toolName" | "content" | "isError"> & { details?: unknown },
  ctx: ExtensionContext,
) {
  if (result.toolName !== SKILL_TOOL_NAME || result.isError) return;
  const details = result.details as SkillResultDetails | undefined;
  if (!details?.name || !details.filePath || details.alreadyInContext) return;
  if (result.content.length !== 1 || result.content[0]?.type !== "text") return;
  if (!isSkillAlreadyInContext(ctx, details.name, details.filePath, result.content[0].text)) return;
  return {
    content: [{ type: "text" as const, text: formatAlreadyInContext(details.name) }],
    details: { ...details, alreadyInContext: true },
  };
}

export default function skillToolExtension(pi: ExtensionAPI) {
  let catalogInitialized = false;
  let lastDiscovered: readonly Skill[] = [];
  let visibleSkills: Skill[] = [];
  let skillsByName = new Map<string, Skill>();
  let cachedSection: string | undefined;
  const checkedLeafByToolCallId = new Map<string, string | null>();
  const shouldHideTool = () => catalogInitialized && visibleSkills.length === 0;

  pi.events.on("pi-door:hidden-declarations", (data) => {
    if (shouldHideTool()) (data as (toolName: string) => void)(SKILL_TOOL_NAME);
  });

  pi.on("session_start", () => {
    catalogInitialized = false;
    lastDiscovered = visibleSkills = [];
    skillsByName = new Map();
    cachedSection = undefined;
    checkedLeafByToolCallId.clear();
  });

  pi.on("input", (event, ctx) => {
    if (event.source === "extension" || !event.text.startsWith(SKILL_COMMAND_PREFIX)) return { action: "continue" };
    const match = /^(\S+)(?:[ \t\r\n]+([\s\S]*))?$/.exec(event.text.slice(SKILL_COMMAND_PREFIX.length));
    if (!match || !pi.getActiveTools().includes(SKILL_TOOL_NAME)) return { action: "continue" };
    const skill = findSkillForCommand(pi, match[1]);
    if (!skill) return { action: "continue" };

    let formatted: string;
    try {
      formatted = readFormattedSkill(skill);
    } catch {
      // Fall back to pi's built-in skill expansion so it emits the native error.
      return { action: "continue" };
    }
    const content = isSkillAlreadyInContext(ctx, skill.name, skill.filePath, formatted)
      ? formatAlreadyInContext(skill.name)
      : formatted;
    const args = (match[2] ?? "").trim();
    const block = `<skill ${xmlAttrs([["name", skill.name], ["location", skill.filePath]])}>\n${content}\n</skill>`;
    return { action: "transform", text: args ? `${block}\n\n${args}` : block };
  });

  pi.registerTool({
    name: SKILL_TOOL_NAME,
    label: SKILL_TOOL_NAME,
    description: "Load a skill's instructions by exact name from <skills>.",
    promptSnippet: "Load a skill's full instructions by exact name from <skills>",
    defaultActive: false,
    executionMode: "parallel",
    prepareLoadout: () => (shouldHideTool() ? { hiddenDeclarations: [SKILL_TOOL_NAME] } : {}),
    parameters: Type.Object({
      name: Type.String({
        description: "Exact skill name listed in <skills>",
      }),
    }),
    async execute(_toolCallId, { name }) {
      const requested = name.trim();
      const skill = skillsByName.get(requested);
      if (!skill) {
        const available = visibleSkills.map((s) => s.name).sort();
        const hint = available.length > 0 ? `Available skills: ${available.join(", ")}` : "No skills are available.";
        throw new Error(`Unknown skill "${requested}". ${hint}`);
      }
      try {
        return {
          content: [{ type: "text", text: readFormattedSkill(skill) }],
          details: { name: skill.name, baseDir: skill.baseDir, filePath: skill.filePath, outputMimeType: "text/markdown" },
        };
      } catch (err) {
        throw new Error(`Failed to read skill "${skill.name}" (${skill.filePath}): ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  });

  pi.on("tool_result", (event, ctx) => {
    if (event.parentToolCallId) return;
    const reused = reuseSkillResult(event, ctx);
    if (reused) return reused;
    if (event.toolName === SKILL_TOOL_NAME && !event.isError) {
      checkedLeafByToolCallId.set(event.toolCallId, ctx.sessionManager.getLeafId());
    }
  });

  pi.on("message_end", ({ message }, ctx) => {
    if (message.role !== "toolResult") return;
    if (message.toolName === SKILL_TOOL_NAME) {
      const checkedLeaf = checkedLeafByToolCallId.get(message.toolCallId);
      checkedLeafByToolCallId.delete(message.toolCallId);
      if (checkedLeaf !== undefined && checkedLeaf === ctx.sessionManager.getLeafId()) return;
    }
    // Parallel tool results enter session history in source order after the batch completes.
    const reused = reuseSkillResult(message, ctx);
    if (reused) return { message: { ...message, ...reused } };
  });

  pi.on("before_agent_start", (event) => {
    if (!pi.getActiveTools().includes(SKILL_TOOL_NAME)) return;
    const discovered = event.systemPromptOptions.skills ?? [];
    if (!catalogInitialized || !sameSkills(discovered, lastDiscovered)) {
      catalogInitialized = true;
      lastDiscovered = discovered;
      visibleSkills = dedupeFirstByName(discovered.filter((s) => !s.disableModelInvocation));
      skillsByName = new Map(visibleSkills.map((s) => [s.name, s]));
      cachedSection = visibleSkills.length > 0 ? formatSkillsSection(visibleSkills) : undefined;
    }
    // Prevent pi from rendering the built-in <available_skills> (read-based) block.
    event.systemPromptOptions.skills = [];
    if (shouldHideTool()) {
      delete event.systemPromptOptions.sections.skills;
      if (!event.systemPromptOptions.hiddenTools.includes(SKILL_TOOL_NAME)) {
        event.systemPromptOptions.hiddenTools.push(SKILL_TOOL_NAME);
      }
      return;
    }
    event.systemPromptOptions.sections.skills = cachedSection!;
  });
}
