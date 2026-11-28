import * as fs from "node:fs";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import { stripFrontmatter, type ExtensionAPI, type ExtensionContext, type Skill } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const SKILL_TOOL_NAME = "skill";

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

function formatSkillBody(skill: Skill, body: string): string {
  return [
    body,
    "---",
    `> References are relative to \`${skill.baseDir}\`. Use absolute paths in tool calls.`,
  ].filter(Boolean).join("\n\n");
}

type SkillResultDetails = {
  name: string;
  filePath: string;
  alreadyInContext?: boolean;
};

function reuseSkillResult(
  result: Pick<ToolResultMessage, "toolName" | "content" | "isError"> & { details?: unknown },
  ctx: ExtensionContext,
) {
  if (result.toolName !== SKILL_TOOL_NAME || result.isError) return;

  const details = result.details as SkillResultDetails | undefined;
  if (!details?.name || !details.filePath || details.alreadyInContext) return;

  const [text] = result.content;
  if (result.content.length !== 1 || text?.type !== "text") return;

  const { messages } = ctx.sessionManager.buildSessionProjection();
  for (let index = messages.length - 1; index >= 0; index--) {
    const previous = messages[index];
    if (previous.role !== "toolResult" || previous.toolName !== SKILL_TOOL_NAME || previous.isError) continue;

    const previousDetails = previous.details as SkillResultDetails | undefined;
    if (previousDetails?.name !== details.name || previousDetails.alreadyInContext) continue;

    const [previousText] = previous.content;
    if (
      previousDetails.filePath !== details.filePath || previous.content.length !== 1 ||
      previousText?.type !== "text" || previousText.text !== text.text
    ) return;

    return {
      content: [{ type: "text" as const, text: `Skill "${details.name}" is already in the current context.` }],
      details: { ...details, alreadyInContext: true },
    };
  }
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
        content: [{ type: "text", text: formatSkillBody(skill, body) }],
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
