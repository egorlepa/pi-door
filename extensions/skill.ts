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

const SKILL_TOOL_NAME = "skill";
const SKILL_COMMAND_PREFIX = "/skill:";
const SKILL_COMMAND_NAME_PREFIX = "skill:";

type SkillRef = {
  name: string;
  baseDir: string;
  filePath: string;
};

type SkillResultDetails = {
  name: string;
  filePath: string;
  alreadyInContext?: boolean;
};

function formatSkillsSection(skills: readonly Skill[]): string {
  const lines = [
    "The following skills provide specialized instructions for specific tasks.",
    "Call the `skill` tool before acting when a matching skill's instructions are missing from the current context.",
    "",
  ];
  for (const skill of skills) {
    const desc = skill.description.replace(/\s+/g, " ").trim();
    lines.push(`- ${skill.name}: ${desc}`);
  }
  return lines.join("\n");
}

function formatSkillBody(baseDir: string, body: string): string {
  const refNote = `> References are relative to \`${baseDir}\`. Use absolute paths in tool calls.`;
  return body ? `${body}\n\n---\n\n${refNote}` : refNote;
}

function formatAlreadyInContext(name: string): string {
  return `Skill "${name}" is already in the current context.`;
}

function formatSkillCommandBlock(skill: SkillRef, content: string, args: string): string {
  const block = `<skill name="${skill.name}" location="${skill.filePath}">\n${content}\n</skill>`;
  return args ? `${block}\n\n${args}` : block;
}

function parseSkillCommandInput(text: string): { name: string; args: string } | null {
  if (!text.startsWith(SKILL_COMMAND_PREFIX)) return null;
  const rest = text.slice(SKILL_COMMAND_PREFIX.length);
  const match = /^(\S+)(?:[ \t\r\n]+([\s\S]*))?$/.exec(rest);
  if (!match) return null;
  return {
    name: match[1],
    args: (match[2] ?? "").trim(),
  };
}

function findSkillForCommand(pi: ExtensionAPI, name: string): SkillRef | null {
  const commandName = `${SKILL_COMMAND_NAME_PREFIX}${name}`;
  const command = pi.getCommands().find(
    (cmd) => cmd.source === "skill" && cmd.name === commandName,
  );
  const filePath = command?.sourceInfo.path;
  if (!filePath) return null;
  const baseDir = path.dirname(filePath);
  return { name, filePath, baseDir };
}

function extractUserText(content: string | readonly { type: string; text?: string }[]): string | null {
  if (typeof content === "string") return content;
  const parts: string[] = [];
  for (const block of content) {
    if (block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return parts.length > 0 ? parts.join("\n") : null;
}

function isSkillAlreadyInContext(
  ctx: ExtensionContext,
  name: string,
  filePath: string,
  formattedText: string,
): boolean {
  const alreadyNotice = formatAlreadyInContext(name);
  const { messages } = ctx.sessionManager.buildSessionProjection();

  for (let index = messages.length - 1; index >= 0; index--) {
    const previous = messages[index];

    if (previous.role === "toolResult" && previous.toolName === SKILL_TOOL_NAME && !previous.isError) {
      const previousDetails = previous.details as SkillResultDetails | undefined;
      if (previousDetails?.name !== name || previousDetails.alreadyInContext) continue;

      const [previousText] = previous.content;
      return (
        previousDetails.filePath === filePath &&
        previous.content.length === 1 &&
        previousText?.type === "text" &&
        previousText.text === formattedText
      );
    }

    if (previous.role === "user") {
      const userText = extractUserText(previous.content);
      if (!userText || !userText.startsWith("<skill ")) continue;
      const parsed = parseSkillBlock(userText);
      if (!parsed || parsed.name !== name || parsed.content === alreadyNotice) continue;

      return parsed.location === filePath && parsed.content === formattedText;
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

  const [text] = result.content;
  if (result.content.length !== 1 || text?.type !== "text") return;

  if (!isSkillAlreadyInContext(ctx, details.name, details.filePath, text.text)) return;

  return {
    content: [{ type: "text" as const, text: formatAlreadyInContext(details.name) }],
    details: { ...details, alreadyInContext: true },
  };
}

export default function skillToolExtension(pi: ExtensionAPI) {
  let catalogInitialized = false;
  let visibleSkills: Skill[] = [];
  let skillsByName = new Map<string, Skill>();

  const updateCatalog = (skills: readonly Skill[]) => {
    catalogInitialized = true;
    visibleSkills = skills.filter((s) => !s.disableModelInvocation);
    skillsByName = new Map(visibleSkills.map((s) => [s.name, s]));
  };

  pi.events.on("pi-door:hidden-declarations", (data) => {
    const addHidden = data as (toolName: string) => void;
    if (catalogInitialized && visibleSkills.length === 0) {
      addHidden(SKILL_TOOL_NAME);
    }
  });

  pi.on("session_start", () => {
    catalogInitialized = false;
    visibleSkills = [];
    skillsByName = new Map();
  });

  pi.on("input", (event, ctx) => {
    if (event.source === "extension") return { action: "continue" };
    if (!pi.getActiveTools().includes(SKILL_TOOL_NAME)) return { action: "continue" };

    const parsed = parseSkillCommandInput(event.text);
    if (!parsed) return { action: "continue" };

    const skill = findSkillForCommand(pi, parsed.name);
    if (!skill) return { action: "continue" };

    let raw: string;
    try {
      raw = fs.readFileSync(skill.filePath, "utf8");
    } catch {
      // Fall back to pi's built-in skill expansion so it emits the native error.
      return { action: "continue" };
    }

    const formatted = formatSkillBody(skill.baseDir, stripFrontmatter(raw).trim());
    const content = isSkillAlreadyInContext(ctx, skill.name, skill.filePath, formatted)
      ? formatAlreadyInContext(skill.name)
      : formatted;

    return {
      action: "transform",
      text: formatSkillCommandBlock(skill, content, parsed.args),
    };
  });

  pi.registerTool({
    name: SKILL_TOOL_NAME,
    label: SKILL_TOOL_NAME,
    description: "Load a skill's instructions by exact name from <skills>.",
    promptSnippet: "Load a skill's full instructions by exact name from <skills>",
    defaultActive: false,
    executionMode: "parallel",
    prepareLoadout: () =>
      catalogInitialized && visibleSkills.length === 0 ? { hiddenDeclarations: [SKILL_TOOL_NAME] } : {},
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

      let raw: string;
      try {
        raw = fs.readFileSync(skill.filePath, "utf8");
      } catch (err) {
        throw new Error(
          `Failed to read skill "${skill.name}" (${skill.filePath}): ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      const body = stripFrontmatter(raw).trim();
      return {
        content: [{ type: "text", text: formatSkillBody(skill.baseDir, body) }],
        details: {
          name: skill.name,
          baseDir: skill.baseDir,
          filePath: skill.filePath,
          outputMimeType: "text/markdown",
        },
      };
    },
  });

  pi.on("tool_result", (event, ctx) => {
    if (event.parentToolCallId) return;
    return reuseSkillResult(event, ctx);
  });

  pi.on("message_end", ({ message }, ctx) => {
    if (message.role !== "toolResult") return;
    // Parallel tool results enter session history in source order after the batch completes.
    const reused = reuseSkillResult(message, ctx);
    if (reused) return { message: { ...message, ...reused } };
  });

  pi.on("before_agent_start", (event) => {
    const activeTools = pi.getActiveTools();
    if (!activeTools.includes(SKILL_TOOL_NAME)) {
      return;
    }

    const discovered = event.systemPromptOptions.skills ?? [];
    updateCatalog(discovered);

    // Prevent pi from rendering the built-in <available_skills> (read-based) block.
    event.systemPromptOptions.skills = [];

    if (visibleSkills.length === 0) {
      delete event.systemPromptOptions.sections.skills;
      if (!event.systemPromptOptions.hiddenTools.includes(SKILL_TOOL_NAME)) {
        event.systemPromptOptions.hiddenTools.push(SKILL_TOOL_NAME);
      }
      return;
    }

    event.systemPromptOptions.sections.skills = formatSkillsSection(visibleSkills);
  });
}
