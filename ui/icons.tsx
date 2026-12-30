import type { ComponentChildren } from "preact";

const COPY_SVG =
  '<rect x="5.5" y="5.5" width="8" height="8" rx="1.5" stroke="currentColor" stroke-width="1.4"/>' +
  '<path d="M10.5 5.5V3.5C10.5 2.95 10.05 2.5 9.5 2.5H3.5C2.95 2.5 2.5 2.95 2.5 3.5V9.5C2.5 10.05 2.95 10.5 3.5 10.5H5.5" stroke="currentColor" stroke-width="1.4"/>';
const CHECK_SVG =
  '<path d="M3.5 8.5L6.5 11.5L12.5 4.5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>';
const CLOSE_SVG =
  '<path d="M4 4L12 12M12 4L4 12" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/>';

const iconHtml = (cls: string, body: string) =>
  `<svg class="code-copy-icon ${cls}" width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">${body}</svg>`;

export const COPY_ICON_HTML = iconHtml("code-copy-icon-copy", COPY_SVG);
export const CHECK_ICON_HTML = iconHtml("code-copy-icon-check", CHECK_SVG);
export const ERROR_ICON_HTML = iconHtml("code-copy-icon-error", CLOSE_SVG);

export const Svg = ({
  size, viewBox = "0 0 16 16", class: className, stroke, strokeWidth, strokeLinecap, strokeLinejoin, children,
}: {
  size: number; viewBox?: string; class?: string; stroke?: string; strokeWidth?: number; strokeLinecap?: "round"; strokeLinejoin?: "round"; children: ComponentChildren;
}) => (
  <svg class={className} width={size} height={size} viewBox={viewBox} fill="none" stroke={stroke} stroke-width={strokeWidth} stroke-linecap={strokeLinecap} stroke-linejoin={strokeLinejoin} aria-hidden="true">{children}</svg>
);

const FOLDER_CLOSED_PATH =
  "M2 4.25A1.25 1.25 0 0 1 3.25 3h3.1l1.3 1.4h5.1A1.25 1.25 0 0 1 14 5.65v6.1A1.25 1.25 0 0 1 12.75 13h-9.5A1.25 1.25 0 0 1 2 11.75v-7.5Z";

export const CopyIcon = ({ size = 13 }: { size?: number }) => (
  <Svg size={size}>
    <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" stroke="currentColor" stroke-width="1.4" />
    <path d="M10.5 5.5V3.5C10.5 2.95 10.05 2.5 9.5 2.5H3.5C2.95 2.5 2.5 2.95 2.5 3.5V9.5C2.5 10.05 2.95 10.5 3.5 10.5H5.5" stroke="currentColor" stroke-width="1.4" />
  </Svg>
);

export const CheckIcon = ({ size = 13 }: { size?: number }) => (
  <Svg size={size}>
    <path d="M3.5 8.5L6.5 11.5L12.5 4.5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" />
  </Svg>
);

export const CloseIcon = ({ size = 12 }: { size?: number }) => (
  <Svg size={size}>
    <path d="M4 4L12 12M12 4L4 12" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" />
  </Svg>
);

export const FileIcon = ({ size = 14, strokeWidth = 1.3, class: className }: { size?: number; strokeWidth?: number; class?: string }) => (
  <Svg size={size} class={className}>
    <path d="M4 2.25h5.25L12.5 5.5v8.25a.75.75 0 0 1-.75.75H4.25a.75.75 0 0 1-.75-.75V3a.75.75 0 0 1 .5-.75Z" stroke="currentColor" stroke-width={strokeWidth} stroke-linejoin="round" />
    <path d="M9 2.5V5.75H12.25" stroke="currentColor" stroke-width={strokeWidth} stroke-linejoin="round" />
  </Svg>
);

export const FolderIcon = ({ open = false, size = 14, class: className }: { open?: boolean; size?: number; class?: string }) => (
  <Svg size={size} class={className}>
    {open ? (
      <path d="M1.75 4.25A1.25 1.25 0 0 1 3 3h3l1.25 1.35h5.25A1.25 1.25 0 0 1 13.75 5.6v.9H3.5L1.9 12.25A1.25 1.25 0 0 1 1.75 11.7V4.25Zm1.75 2.25h10.75l-1.35 5.5a1 1 0 0 1-.97.75H2.85a.75.75 0 0 1-.73-.93L3.5 6.5Z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" />
    ) : (
      <path d={FOLDER_CLOSED_PATH} stroke="currentColor" stroke-width="1.25" stroke-linejoin="round" />
    )}
  </Svg>
);

export const RevealIcon = ({ size = 13 }: { size?: number }) => (
  <Svg size={size}>
    <path d={FOLDER_CLOSED_PATH} stroke="currentColor" stroke-width="1.25" stroke-linejoin="round" />
    <circle cx="8" cy="8.75" r="1.4" fill="currentColor" />
  </Svg>
);

export const ChevronRightIcon = ({ size = 12, class: className }: { size?: number; class?: string }) => (
  <Svg size={size} class={className}>
    <path d="M6 4l4 4-4 4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />
  </Svg>
);

export const ArchiveIcon = ({ size = 14, strokeWidth = 1.35 }: { size?: number; strokeWidth?: number }) => (
  <Svg size={size}>
    <rect x="2" y="2.5" width="12" height="3" rx="0.75" stroke="currentColor" stroke-width={strokeWidth} />
    <path d="M3 5.5v7.25a.75.75 0 0 0 .75.75h8.5a.75.75 0 0 0 .75-.75V5.5" stroke="currentColor" stroke-width={strokeWidth} />
    <path d="M6.25 8.5h3.5" stroke="currentColor" stroke-width={strokeWidth} stroke-linecap="round" />
  </Svg>
);

const CHECKPOINT_GLYPH = (
  <>
    <path d="M4 2.25v11.5M2.5 13.75h3" />
    <path d="M4 2.75h8.5l-2 2.75 2 2.75H4" />
  </>
);

const SKULL_GLYPH = (
  <>
    <path d="M5.25 10.75v2a.75.75 0 0 0 .75.75h4a.75.75 0 0 0 .75-.75v-2A4.75 4.75 0 1 0 5.25 10.75Z" />
    <circle cx="6.25" cy="7.25" r="0.9" fill="currentColor" stroke="none" />
    <circle cx="9.75" cy="7.25" r="0.9" fill="currentColor" stroke="none" />
    <path d="M7.25 13.5v-1.75M8.75 13.5v-1.75" />
  </>
);

const COMPOSER_ACTION_GLYPHS: Record<string, ComponentChildren> = {
  checkpoint: CHECKPOINT_GLYPH,
  flag: CHECKPOINT_GLYPH,
  die: SKULL_GLYPH,
  skull: SKULL_GLYPH,
  power: <path d="M8 2.25v5.25M4.8 4.45a5 5 0 1 0 6.4 0" />,
  exit: <path d="M9.5 2.5h2.75a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H9.5M6.5 5l3 3-3 3M2.75 8h6.75" />,
  check: <><circle cx="8" cy="8" r="5.5" /><path d="M5.5 8.25 7.25 10 10.75 6.25" /></>,
  refresh: <path d="M13 8a5 5 0 1 1-1.35-3.42M13 2.75v2.75h-2.75" />,
  spark: <path d="M8 2.25 9.4 6.6 13.75 8 9.4 9.4 8 13.75 6.6 9.4 2.25 8 6.6 6.6 8 2.25Z" />,
  play: <path d="M5 3.25 12.5 8 5 12.75Z" />,
  terminal: <path d="M3 4.5 6.5 8 3 11.5M8 12h5" />,
  bookmark: <path d="M4.25 2.5h7.5v11L8 10.75 4.25 13.5Z" />,
};

export function hasComposerActionIcon(name?: string): boolean {
  if (!name) return false;
  return Object.prototype.hasOwnProperty.call(COMPOSER_ACTION_GLYPHS, name.trim().toLowerCase());
}

export const ComposerActionIcon = ({ name, size = 14, strokeWidth = 1.35 }: { name: string; size?: number; strokeWidth?: number }) => {
  const glyph = COMPOSER_ACTION_GLYPHS[name.trim().toLowerCase()];
  if (!glyph) return null;
  return (
    <Svg size={size} stroke="currentColor" strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round">
      {glyph}
    </Svg>
  );
};

export type StepKind =
  | "bash" | "read" | "edit" | "web" | "agents" | "skill" | "search" | "monitor" | "plug" | "thinking" | "event";

const STEP_PATHS: Record<StepKind, ComponentChildren> = {
  bash: <path d="M3 4.5 6.5 8 3 11.5M8 12h5" />,
  read: <path d="M4 2.25h5.25L12.5 5.5v8.25h-8.5V2.25ZM6 8h4.5M6 10.75h3" />,
  edit: <path d="M9.75 3.75l2.5 2.5M3 13l.6-2.9 7.2-7.2a1.06 1.06 0 0 1 1.5 0l.8.8a1.06 1.06 0 0 1 0 1.5L5.9 12.4 3 13Z" />,
  web: <path d="M8 2.25a5.75 5.75 0 1 0 0 11.5 5.75 5.75 0 0 0 0-11.5ZM2.5 8h11M8 2.25c1.9 1.6 2.6 3.6 2.6 5.75S9.9 12.15 8 13.75C6.1 12.15 5.4 10.15 5.4 8S6.1 3.85 8 2.25Z" />,
  agents: <path d="M6 3a2 2 0 1 0 0 4 2 2 0 0 0 0-4ZM2.5 12.75v-1a3.5 3.5 0 0 1 7 0v1M10.5 3.2a2 2 0 0 1 0 3.6M11.5 8.75a3 3 0 0 1 2 2.8v1.2" />,
  skill: <path d="M8 4.25C6.6 3.2 4.7 2.9 2.5 3v9c2.2-.1 4.1.2 5.5 1.25M8 4.25c1.4-1.05 3.3-1.35 5.5-1.25v9c-2.2-.1-4.1.2-5.5 1.25M8 4.25v9" />,
  search: <path d="M7 2.75a4.25 4.25 0 1 0 0 8.5 4.25 4.25 0 0 0 0-8.5ZM10.2 10.2 13.5 13.5" />,
  monitor: <path d="M2 8.5h2.5L6.5 4l3 8.5 2-4H14" />,
  plug: <path d="M5.5 2.75v3m5-3v3m-7 0h9M4.75 5.75V8a3.25 3.25 0 0 0 6.5 0V5.75M8 11.25v2.5" />,
  thinking: <path d="M8 2.25 9.4 6.6 13.75 8 9.4 9.4 8 13.75 6.6 9.4 2.25 8 6.6 6.6 8 2.25Z" />,
  event: <path d="M4.25 11V7a3.75 3.75 0 0 1 7.5 0v4M2.75 11h10.5M6.75 13.25h2.5" />,
};

const TOOL_KINDS: Record<string, StepKind> = {
  bash: "bash", bg_stop: "bash", read: "read", write: "edit", edit: "edit",
  web_search: "web", skill: "skill", tool_search: "search", monitor: "monitor",
};

export function toolStepKind(tool: { short: string; server?: string }): StepKind {
  if (tool.server) return "plug";
  return TOOL_KINDS[tool.short] ?? (tool.short.startsWith("agent_") ? "agents" : "plug");
}

/** Chip that marks a worklog step: the glyph tells the kind, `tone` tells the state. */
export const StepIcon = ({ kind, tone }: { kind: StepKind; tone: string }) => (
  <span class={`step-icon step-${tone}`} aria-hidden="true">
    <Svg size={14} stroke="currentColor" strokeWidth={1.35} strokeLinecap="round" strokeLinejoin="round">{STEP_PATHS[kind]}</Svg>
  </span>
);
