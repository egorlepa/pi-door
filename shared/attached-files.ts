export interface AttachedFileBlock {
  name: string;
  path?: string;
  pages?: number;
  content: string;
}

export interface ParsedUserMessage {
  text: string;
  files: AttachedFileBlock[];
}

function sanitizeAttr(value: string): string {
  return value.replace(/[\r\n"<>]/g, "_").trim();
}

export function formatAttachedFile(file: AttachedFileBlock): string {
  const attrs = [`name="${sanitizeAttr(file.name) || "file"}"`];
  if (file.path) attrs.push(`path="${sanitizeAttr(file.path)}"`);
  if (file.pages !== undefined && Number.isFinite(file.pages) && file.pages > 0) {
    attrs.push(`pages="${Math.floor(file.pages)}"`);
  }
  const safeContent = file.content.replaceAll("</attached_file>", "<\\/attached_file>");
  const body = safeContent.endsWith("\n") ? safeContent : `${safeContent}\n`;
  return `<attached_file ${attrs.join(" ")}>\n${body}</attached_file>`;
}

export function formatMessageWithAttachedFiles(text: string, files: readonly AttachedFileBlock[]): string {
  const parts: string[] = [];
  const trimmed = text.trim();
  if (trimmed) parts.push(trimmed);
  for (const file of files) parts.push(formatAttachedFile(file));
  return parts.join("\n\n");
}

const ATTACHED_FILE_RE = /<attached_file\s+([^>]+)>\n([\s\S]*?)\n?<\/attached_file>/g;
const ATTR_RE = /([a-z]+)="([^"]*)"/g;

export function parseAttachedFiles(raw: string): ParsedUserMessage {
  if (!raw.includes("<attached_file ")) return { text: raw, files: [] };

  const files: AttachedFileBlock[] = [];
  const remaining = raw.replace(ATTACHED_FILE_RE, (full, attrStr: string, body: string) => {
    const attrs = new Map<string, string>();
    for (const match of attrStr.matchAll(ATTR_RE)) {
      attrs.set(match[1], match[2]);
    }
    const name = attrs.get("name");
    if (!name) return full;
    const path = attrs.get("path") || undefined;
    const pagesRaw = attrs.get("pages");
    const pages = pagesRaw && /^\d+$/.test(pagesRaw) ? Number(pagesRaw) : undefined;
    files.push({
      name,
      ...(path ? { path } : {}),
      ...(pages !== undefined ? { pages } : {}),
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
