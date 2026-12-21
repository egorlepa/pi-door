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
