export interface AttachedFileBlock {
  name: string;
  content: string;
}

export interface SkillBlock {
  name: string;
  location: string;
  content: string;
}

export interface ParsedUserMessage {
  text: string;
  files: AttachedFileBlock[];
}

export interface ParsedUserContent extends ParsedUserMessage {
  skill: SkillBlock | null;
}

function sanitizeAttr(value: string): string {
  return value.replace(/[\r\n"<>]/g, "_").trim();
}

export function formatAttachedFile(file: AttachedFileBlock): string {
  const safeContent = file.content.replaceAll("</attached_file>", "<\\/attached_file>");
  const body = safeContent.endsWith("\n") ? safeContent : `${safeContent}\n`;
  return `<attached_file name="${sanitizeAttr(file.name) || "file"}">\n${body}</attached_file>`;
}

export function formatMessageWithAttachedFiles(text: string, files: readonly AttachedFileBlock[]): string {
  const parts: string[] = [];
  const trimmed = text.trim();
  if (trimmed) parts.push(trimmed);
  for (const file of files) parts.push(formatAttachedFile(file));
  return parts.join("\n\n");
}

const ATTACHED_FILE_RE = /<attached_file\s+name="([^"]+)">\n([\s\S]*?)\n?<\/attached_file>/g;

export function parseAttachedFiles(raw: string): ParsedUserMessage {
  if (!raw.includes("<attached_file ")) return { text: raw, files: [] };

  const files: AttachedFileBlock[] = [];
  const remaining = raw.replace(ATTACHED_FILE_RE, (_full, name: string, body: string) => {
    files.push({
      name,
      content: body.replaceAll("<\\/attached_file>", "</attached_file>"),
    });
    return "";
  });

  if (files.length === 0) return { text: raw, files: [] };
  return {
    text: remaining.replace(/\n{3,}/g, "\n\n").trim(),
    files,
  };
}

const SKILL_BLOCK_RE = /^<skill name="([^"]+)" location="([^"]+)">\r?\n([\s\S]*?)\r?\n<\/skill>(?:\r?\n\r?\n([\s\S]*)|\s*)?$/;

export function parseSkillBlock(raw: string): { skill: SkillBlock | null; text: string } {
  if (!raw.startsWith("<skill ")) return { skill: null, text: raw };
  const match = SKILL_BLOCK_RE.exec(raw);
  if (!match) return { skill: null, text: raw };
  return {
    skill: {
      name: match[1],
      location: match[2],
      content: match[3],
    },
    text: match[4]?.trim() ?? "",
  };
}

export function parseUserMessage(raw: string): ParsedUserContent {
  const { skill, text } = parseSkillBlock(raw);
  const { text: body, files } = parseAttachedFiles(text);
  return { skill, text: body, files };
}
