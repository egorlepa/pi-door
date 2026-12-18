import { useHostBridge } from "./host";
import { randomClientId } from "../shared/client-id";
import type { ComponentChildren, RefObject } from "preact";
import { memo } from "preact/compat";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { Marked, Renderer } from "marked";
import hljs from "highlight.js/lib/common";
import type {
  AgentListResult, AgentMessage, AgentSendResult, AssistantAgentMessage, AssistantBlock, BackgroundTaskItem, ImageContent, PiModel, ToolCallBlock, ToolExecutionState,
} from "../shared/protocol";
import { TranscriptConnectors } from "./transcript-connectors";
import { parseUserMessage, type AttachedFileBlock, type SkillBlock } from "../shared/attached-files";
import { CloseIcon, FileIcon, PreviewableImage, type OpenImagePreview } from "./composer";
import {
  extractImages, extractTextOnly, formatDuration, formatElapsed, formatModelDisplayName, formatTokens, getActivityLabel, imageSrc,
  summarizeCustomEvent, summarizeToolArgs, type ToolRuns, type WebviewSessionState,
} from "../shared/session-state";

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const COPY_ICON_HTML =
  "<svg class=\"code-copy-icon code-copy-icon-copy\" width=\"13\" height=\"13\" viewBox=\"0 0 16 16\" fill=\"none\" aria-hidden=\"true\">" +
  "<rect x=\"5.5\" y=\"5.5\" width=\"8\" height=\"8\" rx=\"1.5\" stroke=\"currentColor\" stroke-width=\"1.4\"/>" +
  "<path d=\"M10.5 5.5V3.5C10.5 2.95 10.05 2.5 9.5 2.5H3.5C2.95 2.5 2.5 2.95 2.5 3.5V9.5C2.5 10.05 2.95 10.5 3.5 10.5H5.5\" stroke=\"currentColor\" stroke-width=\"1.4\"/>" +
  "</svg>";

const CHECK_ICON_HTML =
  "<svg class=\"code-copy-icon code-copy-icon-check\" width=\"13\" height=\"13\" viewBox=\"0 0 16 16\" fill=\"none\" aria-hidden=\"true\">" +
  "<path d=\"M3.5 8.5L6.5 11.5L12.5 4.5\" stroke=\"currentColor\" stroke-width=\"1.7\" stroke-linecap=\"round\" stroke-linejoin=\"round\"/>" +
  "</svg>";

const ERROR_ICON_HTML =
  "<svg class=\"code-copy-icon code-copy-icon-error\" width=\"13\" height=\"13\" viewBox=\"0 0 16 16\" fill=\"none\" aria-hidden=\"true\">" +
  "<path d=\"M4 4L12 12M12 4L4 12\" stroke=\"currentColor\" stroke-width=\"1.7\" stroke-linecap=\"round\"/>" +
  "</svg>";

function CopyIcon({ size = 13 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" stroke="currentColor" stroke-width="1.4" />
      <path
        d="M10.5 5.5V3.5C10.5 2.95 10.05 2.5 9.5 2.5H3.5C2.95 2.5 2.5 2.95 2.5 3.5V9.5C2.5 10.05 2.95 10.5 3.5 10.5H5.5"
        stroke="currentColor"
        stroke-width="1.4"
      />
    </svg>
  );
}

function CheckIcon({ size = 13 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M3.5 8.5L6.5 11.5L12.5 4.5"
        stroke="currentColor"
        stroke-width="1.7"
        stroke-linecap="round"
        stroke-linejoin="round"
      />
    </svg>
  );
}

let lastCopyAnnouncement = "";
function formatCopyAnnouncement(message: string): string {
  const next = message === lastCopyAnnouncement ? `${message}\u00A0` : message;
  lastCopyAnnouncement = next;
  return next;
}

const HTML_ALLOWED_ELEMENTS = [
  "p", "br", "hr", "h1", "h2", "h3", "h4", "h5", "h6",
  "ul", "ol", "li", "blockquote", "pre", "code", "span", "div",
  "a", "strong", "em", "del", "s",
  "table", "thead", "tbody", "tr", "th", "td",
  "input", "button",
] as const;

const SVG_NS = "http://www.w3.org/2000/svg";
const SVG_ALLOWED_ELEMENTS = ["svg", "rect", "path"] as const;

const SANITIZER_ATTRIBUTES = [
  "class", "title", "align", "colspan", "rowspan", "start",
  "type", "checked", "disabled", "tabindex", "role", "aria-label", "aria-hidden",
  "data-pi-copy-id", "data-pi-file-id", "data-pi-ext-id",
  "width", "height", "viewBox", "fill", "stroke", "stroke-width",
  "stroke-linecap", "stroke-linejoin", "x", "y", "rx", "d",
] as const;

const NATIVE_SANITIZER_CONFIG = {
  elements: [
    ...HTML_ALLOWED_ELEMENTS,
    ...SVG_ALLOWED_ELEMENTS.map((name) => ({ name, namespace: SVG_NS })),
  ],
  attributes: [...SANITIZER_ATTRIBUTES],
};

type SanitizerElement = Element & {
  setHTML?: (input: string, options?: { sanitizer?: unknown }) => void;
};

let domPurifyPromise: Promise<typeof import("dompurify").default> | undefined;

function loadDOMPurify() {
  domPurifyPromise ??= import("dompurify").then((mod) => mod.default ?? (mod as unknown as typeof import("dompurify").default));
  return domPurifyPromise;
}

async function safeSetHTML(el: HTMLElement, html: string, isCancelled?: () => boolean): Promise<void> {
  if ("setHTML" in Element.prototype && typeof (el as SanitizerElement).setHTML === "function") {
    (el as SanitizerElement).setHTML!(html, { sanitizer: NATIVE_SANITIZER_CONFIG });
    return;
  }
  const DOMPurify = await loadDOMPurify();
  if (isCancelled?.()) return;
  el.innerHTML = DOMPurify.sanitize(html, {
    ALLOWED_TAGS: [...HTML_ALLOWED_ELEMENTS, ...SVG_ALLOWED_ELEMENTS, "#text"],
    ALLOWED_ATTR: [...SANITIZER_ATTRIBUTES],
    ADD_URI_SAFE_ATTR: ["aria-label", "data-pi-copy-id", "data-pi-file-id", "data-pi-ext-id"],
    ALLOW_ARIA_ATTR: false,
    ALLOW_DATA_ATTR: false,
    KEEP_CONTENT: false,
  });
}

const DOUBLE_TILDE_DEL_RE = /^(~~)(?=[^\s~])((?:\\.|[^\\])*?(?:\\.|[^\s~\\]))\1(?=[^~]|$)/;

const marked = new Marked({
  gfm: true,
  breaks: false,
  tokenizer: {
    // GFM allows single-tilde ~strikethrough~, which misfires on approximations like (~7.6 GB) ... (~20 GB).
    del(src) {
      const cap = DOUBLE_TILDE_DEL_RE.exec(src);
      if (!cap) return undefined;
      return {
        type: "del",
        raw: cap[0],
        text: cap[2],
        tokens: this.lexer.inlineTokens(cap[2]),
      };
    },
  },
  walkTokens(token) {
    // Marked treats text in raw HTML as pre-escaped. These tokens still contain source text.
    if (token.type === "text" && "escaped" in token) token.escaped = false;
  },
});
const LINK_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);

type ClassifiedLink =
  | { kind: "external"; href: string }
  | { kind: "file"; href: string };

export function classifyMarkdownLink(rawHref: string): ClassifiedLink | undefined {
  const href = rawHref.trim();
  if (!href || href.startsWith("#") || href.startsWith("//") || /[\x00-\x1f\x7f]/.test(href)) {
    return undefined;
  }

  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(href);
  if (schemeMatch) {
    const scheme = schemeMatch[1].toLowerCase();
    if (scheme === "http" || scheme === "https" || scheme === "mailto") {
      try {
        const url = new URL(href);
        return LINK_PROTOCOLS.has(url.protocol) ? { kind: "external", href: url.href } : undefined;
      } catch {
        return undefined;
      }
    }
    if (scheme === "file") {
      try {
        const url = new URL(href);
        return url.protocol === "file:" ? { kind: "file", href } : undefined;
      } catch {
        return undefined;
      }
    }
    if (!/^[^:/?#]+:\d+(?::\d+)?(?:-\d+(?::\d+)?)?$/.test(href)) {
      return undefined;
    }
  }

  return { kind: "file", href };
}

export function renderMarkdown(md: string): {
  html: string;
  codeBlocks: Map<string, string>;
  fileLinks: Map<string, string>;
  externalLinks: Map<string, string>;
} {
  const codeBlocks = new Map<string, string>();
  const fileLinks = new Map<string, string>();
  const externalLinks = new Map<string, string>();
  let nonce: string | undefined;
  const renderer = new Renderer();
  renderer.html = ({ text }) => escapeHtml(text);
  renderer.image = ({ text, tokens }) => {
    const alt = tokens ? renderer.parser.parseInline(tokens, renderer.parser.textRenderer) : text;
    return `[image: ${escapeHtml(alt)}]`;
  };
  renderer.link = ({ href, title, tokens }) => {
    const link = classifyMarkdownLink(href);
    if (!link) return escapeHtml(renderer.parser.parseInline(tokens, renderer.parser.textRenderer));
    if (link.kind === "file") {
      nonce ??= randomClientId();
      const fileId = `${nonce}-f${fileLinks.size}`;
      fileLinks.set(fileId, link.href);
      const titleAttr = ` title="${escapeHtml(title || link.href)}"`;
      return `<a role="button" tabindex="0" class="file-link" data-pi-file-id="${fileId}"${titleAttr}>${renderer.parser.parseInline(tokens)}</a>`;
    }
    nonce ??= randomClientId();
    const extId = `${nonce}-e${externalLinks.size}`;
    externalLinks.set(extId, link.href);
    const tooltip = title && title !== link.href ? `${title}\n${link.href}` : (title || link.href);
    const titleAttr = ` title="${escapeHtml(tooltip)}"`;
    return `<a role="link" tabindex="0" class="external-link" data-pi-ext-id="${extId}"${titleAttr}>${renderer.parser.parseInline(tokens)}</a>`;
  };
  renderer.code = ({ text, lang, codeBlockStyle }) => {
    const cleanLang = (lang ?? "").trim().split(/\s+/)[0].toLowerCase();
    let highlighted = escapeHtml(text);
    let codeClass = "";
    if (cleanLang && hljs.getLanguage(cleanLang)) {
      try {
        highlighted = hljs.highlight(text, { language: cleanLang, ignoreIllegals: true }).value;
        codeClass = ` class="hljs language-${escapeHtml(cleanLang)}"`;
      } catch {
        // The escaped text remains available if the highlighter fails.
      }
    }

    let copyButton = "";
    if (codeBlockStyle !== "indented") {
      nonce ??= randomClientId();
      const copyId = `${nonce}-${codeBlocks.size}`;
      codeBlocks.set(copyId, text);
      const copyAriaLabel = cleanLang ? `Copy ${cleanLang} code` : "Copy code";
      copyButton = `<span class="code-copy-wrap"><button type="button" class="code-copy-btn" data-pi-copy-id="${copyId}" title="Copy code" aria-label="${escapeHtml(copyAriaLabel)}">${COPY_ICON_HTML}${CHECK_ICON_HTML}${ERROR_ICON_HTML}</button><span class="copy-live" role="status"></span></span>`;
    }
    const preAriaLabel = cleanLang ? `${cleanLang} code block` : "Code block";
    return `<div class="code-block">${copyButton}<pre tabindex="0" role="region" aria-label="${escapeHtml(preAriaLabel)}"><code${codeClass}>${highlighted}</code></pre></div>`;
  };

  try {
    return { html: marked.parse(md, { async: false, renderer }), codeBlocks, fileLinks, externalLinks };
  } catch {
    return { html: `<pre tabindex="0" role="region" aria-label="Code block">${escapeHtml(md)}</pre>`, codeBlocks: new Map(), fileLinks: new Map(), externalLinks: new Map() };
  }
}

function MarkdownBlock({ text }: { text: string }) {
  const host = useHostBridge();
  const rendered = useMemo(() => renderMarkdown(text), [text]);
  const containerRef = useRef<HTMLDivElement>(null);
  const pendingCopies = useRef(new Map<string, { requestId: string; button: HTMLButtonElement }>());
  const feedbackTimers = useRef(new Map<HTMLButtonElement, number>());
  const unsubscribeCopyResults = useRef<(() => void) | null>(null);

  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    let cancelled = false;
    void safeSetHTML(el, rendered.html, () => cancelled);
    return () => {
      cancelled = true;
    };
  }, [rendered]);

  useLayoutEffect(() => () => {
    unsubscribeCopyResults.current?.();
    unsubscribeCopyResults.current = null;
    pendingCopies.current.clear();
    for (const timer of feedbackTimers.current.values()) window.clearTimeout(timer);
    feedbackTimers.current.clear();
  }, [rendered]);

  const getLiveRegion = (button: HTMLButtonElement): HTMLElement | null => {
    return button.parentElement?.querySelector<HTMLElement>(".copy-live") ?? null;
  };

  const resetCopyButton = (button: HTMLButtonElement) => {
    const timer = feedbackTimers.current.get(button);
    if (timer !== undefined) window.clearTimeout(timer);
    feedbackTimers.current.delete(button);
    delete button.dataset.copyState;
    button.title = "Copy code";
    const live = getLiveRegion(button);
    if (live) live.textContent = "";
  };

  const resolveLink = (target: EventTarget | null): { type: "open_file" | "open_external"; href: string } | undefined => {
    if (!(target instanceof Element)) return undefined;
    const fileLink = target.closest<HTMLAnchorElement>("a.file-link[data-pi-file-id]");
    if (fileLink) {
      const fileId = fileLink.dataset.piFileId;
      const href = fileId ? rendered.fileLinks.get(fileId) : undefined;
      return href !== undefined ? { type: "open_file", href } : undefined;
    }
    const extLink = target.closest<HTMLAnchorElement>("a.external-link[data-pi-ext-id]");
    if (extLink) {
      const extId = extLink.dataset.piExtId;
      const href = extId ? rendered.externalLinks.get(extId) : undefined;
      return href !== undefined ? { type: "open_external", href } : undefined;
    }
    return undefined;
  };

  const handleClick = (ev: MouseEvent) => {
    const linkAction = resolveLink(ev.target);
    if (linkAction) {
      ev.preventDefault();
      ev.stopPropagation();
      host.send(linkAction);
      return;
    }

    const button = ev.target instanceof Element
      ? ev.target.closest<HTMLButtonElement>("button.code-copy-btn[data-pi-copy-id]")
      : null;
    const copyId = button?.dataset.piCopyId;
    const code = copyId ? rendered.codeBlocks.get(copyId) : undefined;
    if (!button || !copyId || code === undefined) return;
    ev.preventDefault();
    ev.stopPropagation();

    if (feedbackTimers.current.has(button)) resetCopyButton(button);
    const requestId = randomClientId();
    const bridge = host;
    pendingCopies.current.set(copyId, { requestId, button });
    unsubscribeCopyResults.current ??= bridge.onMessage((msg) => {
      if (msg.type !== "copy_result") return;
      for (const [id, pending] of pendingCopies.current) {
        if (pending.requestId !== msg.requestId) continue;
        pendingCopies.current.delete(id);
        if (pending.button.isConnected) {
          const ok = Boolean(msg.ok);
          const statusText = ok ? "Copied" : "Copy failed";
          pending.button.dataset.copyState = ok ? "copied" : "failed";
          pending.button.title = statusText;
          const live = getLiveRegion(pending.button);
          if (live) live.textContent = formatCopyAnnouncement(statusText);
          feedbackTimers.current.set(pending.button, window.setTimeout(() => resetCopyButton(pending.button), 1500));
        }
        break;
      }
      if (pendingCopies.current.size === 0) {
        unsubscribeCopyResults.current?.();
        unsubscribeCopyResults.current = null;
      }
    });
    bridge.send({ type: "copy_text", text: code, requestId });
  };

  const handleMouseDown = (ev: MouseEvent) => {
    if (ev.button !== 1) return;
    const linkAction = resolveLink(ev.target);
    if (linkAction?.type === "open_external") ev.preventDefault();
  };

  const handleAuxClick = (ev: MouseEvent) => {
    if (ev.button !== 1) return;
    const linkAction = resolveLink(ev.target);
    if (linkAction?.type !== "open_external") return;
    ev.preventDefault();
    ev.stopPropagation();
    host.send(linkAction);
  };

  const handleKeyDown = (ev: KeyboardEvent) => {
    if (ev.altKey || ev.ctrlKey || ev.metaKey) return;
    const linkAction = resolveLink(ev.target);
    if (!linkAction) return;
    const activates = linkAction.type === "open_file"
      ? (ev.key === "Enter" || ev.key === " ")
      : ev.key === "Enter";
    if (!activates) return;
    ev.preventDefault();
    ev.stopPropagation();
    host.send(linkAction);
  };

  return (
    <div
      ref={containerRef}
      class="markdown-body"
      onClick={handleClick}
      onMouseDown={handleMouseDown}
      onAuxClick={handleAuxClick}
      onKeyDown={handleKeyDown}
    />
  );
}

function useLiveElapsed(active: boolean, startedAt: number | undefined): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active || startedAt === undefined) return;
    setNow(Date.now());
    const interval = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(interval);
  }, [active, startedAt]);
  return startedAt === undefined ? 0 : Math.max(0, now - startedAt);
}

function ActivityRow({ label, startedAt }: { label: string; startedAt: number }) {
  const elapsedMs = useLiveElapsed(true, startedAt);
  return (
    <div class="activity-row">
      <span class="tool-dot dot-running" aria-hidden="true" />
      <span class="activity-text">{label}</span>
      <span class="activity-time">{formatElapsed(elapsedMs)}</span>
    </div>
  );
}

function MessageImages({ images, alt, onPreviewImage }: {
  images: ImageContent[];
  alt: string;
  onPreviewImage: OpenImagePreview;
}) {
  if (images.length === 0) return null;
  return (
    <div class="msg-images">
      {images.map((img, i) => (
        <PreviewableImage
          key={i}
          src={imageSrc(img)}
          class="chat-image"
          alt={alt}
          lazy
          onPreview={onPreviewImage}
        />
      ))}
    </div>
  );
}

function ChevronIcon({ open }: { open: boolean }) {
  return (
    <svg
      class={`card-chevron ${open ? "card-chevron-open" : ""}`}
      width="12"
      height="12"
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="M6 4L10 8L6 12"
        stroke="currentColor"
        stroke-width="1.6"
        stroke-linecap="round"
        stroke-linejoin="round"
      />
    </svg>
  );
}

function scrollIntoViewAsync(
  target: HTMLElement,
  options: ScrollIntoViewOptions,
  scroller: HTMLElement | null,
): Promise<void> {
  const result = target.scrollIntoView(options) as unknown;
  if (result instanceof Promise) {
    return result as Promise<void>;
  }
  const container: EventTarget = scroller ?? window;
  return new Promise<void>((resolve) => {
    let timeoutId: number;
    const finish = () => {
      window.clearTimeout(timeoutId);
      container.removeEventListener("scrollend", finish);
      container.removeEventListener("scroll", onScroll);
      resolve();
    };
    const onScroll = () => {
      window.clearTimeout(timeoutId);
      timeoutId = window.setTimeout(finish, 100);
    };
    container.addEventListener("scrollend", finish, { once: true });
    container.addEventListener("scroll", onScroll, { passive: true });
    timeoutId = window.setTimeout(finish, 100);
  });
}

function CollapsibleCard({
  id,
  className,
  headerClassName,
  header,
  meta,
  openSignal,
  children,
}: {
  id?: string;
  className: string;
  headerClassName: string;
  header: ComponentChildren;
  meta?: ComponentChildren;
  openSignal?: number;
  children: ComponentChildren;
}) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (openSignal && openSignal > 0) setOpen(true);
  }, [openSignal]);
  return (
    <div id={id} class={`${className} ${open ? "card-open" : ""}`}>
      <button
        type="button"
        class={`card-toggle ${headerClassName}`}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        {header}
        <span class="card-right">
          {meta && <span class="tool-meta">{meta}</span>}
          <ChevronIcon open={open} />
        </span>
      </button>
      {open && children}
    </div>
  );
}

function ThinkingCard({
  block,
}: {
  block: { thinking: string; redacted?: boolean; startedAt?: number; durationMs?: number; streaming?: boolean };
}) {
  const isLive = block.streaming === true && block.startedAt !== undefined;
  const elapsedMs = useLiveElapsed(isLive, block.startedAt);

  const text = (block.redacted ? "[redacted thinking]" : block.thinking).trim();
  const durationLabel = isLive
    ? formatElapsed(elapsedMs)
    : block.durationMs !== undefined
      ? formatDuration(block.durationMs)
      : "";

  return (
    <CollapsibleCard
      className="thinking-block"
      headerClassName="thinking-summary"
      header={
        <>
          {isLive ? (
            <span class="tool-dot dot-running" aria-hidden="true" />
          ) : (
            <span class="tool-dot dot-neutral" />
          )}
          <span class="thinking-title">{isLive ? "Thinking..." : "Thinking"}</span>
        </>
      }
      meta={durationLabel || undefined}
    >
      <div class="thinking-body">
        <pre class="thinking-pre">{text || "..."}</pre>
      </div>
    </CollapsibleCard>
  );
}

const AUTO_OPEN_ARGUMENT_DEPTH = 2;
const AUTO_OPEN_ARGUMENT_SIZE = 24;
const MAX_INLINE_ARGUMENT_LENGTH = 160;

function formatToolScalar(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : JSON.stringify(value);
}

function ToolArgumentBranch({ label, children }: { label: string; children: ComponentChildren }) {
  const [open, setOpen] = useState(false);
  return (
    <details class="tool-argument-branch" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>{label}</summary>
      {open && children}
    </details>
  );
}

function ToolArgumentValue({ value, depth }: { value: unknown; depth: number }) {
  if (typeof value === "string" && value.length > MAX_INLINE_ARGUMENT_LENGTH) {
    return <LongToolArgument text={value} />;
  }
  if (value === null || typeof value !== "object") return formatToolScalar(value);

  const isArray = Array.isArray(value);
  const entries = Object.entries(value);
  if (entries.length === 0) return isArray ? "[]" : "{}";

  const compact = isArray && value.every((item) => item === null || typeof item !== "object");
  const fields = <ToolArgumentFields entries={entries} depth={depth + 1} compact={compact} />;
  if (depth < AUTO_OPEN_ARGUMENT_DEPTH && entries.length <= AUTO_OPEN_ARGUMENT_SIZE) return fields;

  const label = `${isArray ? "Array" : "Object"} (${entries.length})`;
  return <ToolArgumentBranch label={label}>{fields}</ToolArgumentBranch>;
}

function LongToolArgument({ text }: { text: string }) {
  const headingId = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  const preview = text.slice(0, MAX_INLINE_ARGUMENT_LENGTH).replace(/\s+/g, " ").trim();

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || typeof HTMLDialogElement === "undefined" || "closedBy" in HTMLDialogElement.prototype) return;
    let downOutside = false;
    const isOutside = (ev: PointerEvent): boolean => {
      const rect = dialog.getBoundingClientRect();
      return (
        ev.clientX < rect.left ||
        ev.clientX > rect.right ||
        ev.clientY < rect.top ||
        ev.clientY > rect.bottom
      );
    };
    const onPointerDown = (ev: PointerEvent) => {
      downOutside = ev.target === dialog && isOutside(ev);
    };
    const onPointerUp = (ev: PointerEvent) => {
      const shouldClose = downOutside && ev.target === dialog && isOutside(ev);
      downOutside = false;
      if (shouldClose) dialog.close();
    };
    dialog.addEventListener("pointerdown", onPointerDown);
    dialog.addEventListener("pointerup", onPointerUp);
    return () => {
      dialog.removeEventListener("pointerdown", onPointerDown);
      dialog.removeEventListener("pointerup", onPointerUp);
    };
  }, []);

  return (
    <>
      <button
        type="button"
        class="tool-value-open"
        title="Open full value"
        aria-label="Open full value"
        aria-haspopup="dialog"
        onClick={() => {
          dialogRef.current?.showModal();
          setOpen(true);
        }}
      >
        <span class="tool-value-preview">{preview ? `${preview}…` : "Open full value"}</span>
        <span class="tool-value-expand" aria-hidden="true">↗</span>
      </button>
      <dialog
        class="tool-value-dialog"
        aria-labelledby={headingId}
        ref={dialogRef}
        {...({ closedby: "any" } as Record<string, unknown>)}
        onClose={() => setOpen(false)}
      >
        <div class="tool-value-window">
          <div class="tool-value-header">
            <h1 id={headingId}>Argument value</h1>
            <form method="dialog">
              <button type="submit" class="icon-btn" aria-label="Close value">
                <CloseIcon size={14} />
              </button>
            </form>
          </div>
          <div class="tool-value-body" tabIndex={-1}>
            {open && <pre>{text}</pre>}
          </div>
        </div>
      </dialog>
    </>
  );
}

function ToolArgumentFields({ entries, depth = 0, compact = false }: {
  entries: [string, unknown][];
  depth?: number;
  compact?: boolean;
}) {
  if (compact) {
    return (
      <ul class="tool-argument-list">
        {entries.map(([key, value]) => (
          <li key={key}><ToolArgumentValue value={value} depth={depth} /></li>
        ))}
      </ul>
    );
  }

  return (
    <dl class={`tool-fields ${depth === 0 ? "tool-fields-root" : "tool-fields-nested"}`}>
      {entries.map(([key, value]) => (
        <div key={key}>
          <dt>{key}</dt>
          <dd><ToolArgumentValue value={value} depth={depth} /></dd>
        </div>
      ))}
    </dl>
  );
}

function ToolArguments({ args, partialJson }: {
  args?: Record<string, unknown>;
  partialJson?: string;
}) {
  const entries = Object.entries(args ?? {});
  if (entries.length === 0 && !partialJson) return null;

  return (
    <div class="tool-io-row">
      <div class="tool-io-label">IN</div>
      <div class="tool-io-content">
        {entries.length > 0 ? (
          <ToolArgumentFields entries={entries} />
        ) : <pre class="tool-pre">{partialJson}</pre>}
      </div>
    </div>
  );
}

function AgentListOutput({ peers, olderDormant }: AgentListResult) {
  return (
    <div class="tool-agent-list">
      <table aria-label="Other sessions">
        {olderDormant !== undefined && <caption>{olderDormant} older resumable sessions omitted</caption>}
        <thead>
          <tr>
            <th scope="col">Ref</th>
            <th scope="col">Status</th>
            <th scope="col">Title</th>
            <th scope="col">Working directory</th>
          </tr>
        </thead>
        <tbody>
          {peers.map((peer) => (
            <tr key={peer.ref}>
              <td class="agent-list-ref">{peer.ref}</td>
              <td>{peer.status}</td>
              <td>{peer.title}</td>
              <td class="agent-list-cwd">{peer.cwd}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function AgentSendOutput({ to, delivered, mode, revived }: AgentSendResult) {
  const entries: [string, string][] = [
    ["To", to],
    ["Delivery", delivered === "queued" ? "Queued" : "Triggered"],
    ["Mode", mode === "followUp" ? "Follow-up" : "Steer"],
  ];
  if (revived) entries.push(["Session", "Revived"]);
  return <ToolArgumentFields entries={entries} />;
}

function ToolOutput({ run, onPreviewImage }: {
  run: ToolExecutionState;
  onPreviewImage: OpenImagePreview;
}) {
  const { output, images, status, outputMimeType } = run;
  const structuredOutput = status !== "done" ? null :
    run.agentList ? <AgentListOutput {...run.agentList} /> :
    run.agentSend ? <AgentSendOutput {...run.agentSend} /> : null;
  if (!output && !images?.length && !structuredOutput) return null;
  const showMarkdown = status === "done" && outputMimeType === "text/markdown";

  return (
    <div class="tool-io-row tool-io-out">
      <div class="tool-io-label">OUT</div>
      <div class="tool-io-content">
        {structuredOutput ?? (output && (showMarkdown ? (
          <div class="tool-output-markdown"><MarkdownBlock text={output} /></div>
        ) : <pre class="tool-pre">{output}</pre>))}
        {images && images.length > 0 && (
          <div class="msg-images">
            {images.map((img, i) => (
              <PreviewableImage
                key={i}
                src={imageSrc(img)}
                class="chat-image"
                alt="tool output image"
                lazy
                onPreview={onPreviewImage}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

type ActiveBackgroundTasks = ReadonlyMap<string, BackgroundTaskItem>;

function ToolCallCard({
  block,
  run,
  activeBackgroundTasks,
  onPreviewImage,
  aborted = false,
}: {
  block: ToolCallBlock;
  run?: ToolExecutionState;
  activeBackgroundTasks: ActiveBackgroundTasks;
  onPreviewImage: OpenImagePreview;
  aborted?: boolean;
}) {
  const args = run?.args && Object.keys(run.args).length > 0 ? run.args : block.arguments;
  const summary = summarizeToolArgs(block.name, args);
  const status = run?.status ?? (aborted ? "stopped" : block.partialJson !== undefined ? "running" : "done");
  const completed = status === "done" ? run : undefined;
  const activeBackgroundTask = completed?.backgroundTaskId
    ? activeBackgroundTasks.get(completed.backgroundTaskId)
    : undefined;
  const isBackgroundRunning = Boolean(activeBackgroundTask);
  const bgElapsedMs = useLiveElapsed(isBackgroundRunning, activeBackgroundTask?.startedAt);
  const connectorStart = completed?.backgroundTaskId ? `task:${completed.backgroundTaskId}` :
    completed?.spawnedSubagentRef ? `subagent:${completed.spawnedSubagentRef}` : undefined;
  const connectorEvent = completed?.agentSend ? `subagent:${completed.agentSend.to}` : undefined;
  const duration = formatDuration(run?.durationMs);
  const dotClass = isBackgroundRunning ? "dot-running" : `dot-${status}`;
  const metaText =
    isBackgroundRunning
      ? `bg · ${formatElapsed(bgElapsedMs)}`
      : status === "running"
        ? "running"
        : status === "error"
          ? "error"
          : status === "stopped"
            ? "stopped"
            : duration || undefined;

  return (
    <CollapsibleCard
      className={`tool-card tool-${status}${isBackgroundRunning ? " tool-bg-running" : ""}`}
      headerClassName="tool-summary"
      header={
        <>
          <span class={`tool-dot ${dotClass}`} data-connector-start={connectorStart} data-connector-event={connectorEvent} />
          <span class="tool-name">{block.name}</span>
          {summary.text && (
            <span class={`tool-arg ${summary.mono ? "tool-arg-mono" : ""}`}>{summary.text}</span>
          )}
        </>
      }
      meta={metaText}
    >
      <div class="tool-panel">
        <ToolArguments args={args} partialJson={block.partialJson} />
        {run && <ToolOutput run={run} onPreviewImage={onPreviewImage} />}
      </div>
    </CollapsibleCard>
  );
}

function AssistantMessageActions({ text }: { text: string }) {
  const host = useHostBridge();
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const [copyAnnouncement, setCopyAnnouncement] = useState("");
  const cleanupCopy = useRef<() => void>();

  useLayoutEffect(() => () => cleanupCopy.current?.(), []);

  const copy = () => {
    cleanupCopy.current?.();
    const requestId = randomClientId();
    const bridge = host;
    const unsubscribe = bridge.onMessage((msg) => {
      if (msg.type !== "copy_result" || msg.requestId !== requestId) return;
      unsubscribe();
      const ok = Boolean(msg.ok);
      setCopyState(ok ? "copied" : "failed");
      setCopyAnnouncement(formatCopyAnnouncement(ok ? "Copied" : "Copy failed"));
      const timer = window.setTimeout(() => {
        setCopyState("idle");
        setCopyAnnouncement("");
      }, 1500);
      cleanupCopy.current = () => window.clearTimeout(timer);
    });
    cleanupCopy.current = unsubscribe;
    bridge.send({ type: "copy_text", text, requestId });
  };

  const copyTitle = copyState === "copied" ? "Copied" : copyState === "failed" ? "Copy failed" : "Copy response";

  return (
    <div class="assistant-message-actions">
      <span class="copy-live-wrap">
        <button type="button" onClick={copy} title={copyTitle} aria-label="Copy response">
          {copyState === "failed"
            ? <CloseIcon size={13} />
            : copyState === "copied"
              ? <CheckIcon size={13} />
              : <CopyIcon size={13} />}
        </button>
        <span class="copy-live sr-only" role="status">{copyAnnouncement}</span>
      </span>
      <button
        type="button"
        title="Save to Markdown"
        aria-label="Save to Markdown"
        onClick={() => host.send({ type: "save_markdown", text })}
      >
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path
            d="M8 2.5v7m-3-3 3 3 3-3M2.5 10v3a.5.5 0 0 0 .5.5h10a.5.5 0 0 0 .5-.5v-3"
            stroke="currentColor"
            stroke-width="1.4"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
        </svg>
      </button>
    </div>
  );
}

export interface RenderAssistantBlock {
  index: number;
  block: AssistantBlock;
}

export function groupAssistantBlocks(content: readonly (AssistantBlock | undefined)[]): RenderAssistantBlock[] {
  const result: RenderAssistantBlock[] = [];
  let pendingIndex = -1;
  let thinkingParts: string[] = [];
  let startedAt: number | undefined;
  let durationMs: number | undefined;
  let streaming = false;

  const flushThinking = () => {
    if (pendingIndex < 0) return;
    const thinking = thinkingParts.join("\n\n");
    if (thinking || streaming) {
      result.push({
        index: pendingIndex,
        block: {
          type: "thinking",
          thinking,
          startedAt,
          durationMs,
          streaming,
        },
      });
    }
    pendingIndex = -1;
    thinkingParts = [];
    startedAt = undefined;
    durationMs = undefined;
    streaming = false;
  };

  for (let idx = 0; idx < content.length; idx++) {
    const block = content[idx];
    if (!block) continue;
    if (block.type === "thinking") {
      if (pendingIndex < 0) pendingIndex = idx;
      const text = (block.redacted ? "[redacted thinking]" : block.thinking).trim();
      if (text) thinkingParts.push(text);
      if (block.startedAt !== undefined) {
        startedAt = startedAt === undefined ? block.startedAt : Math.min(startedAt, block.startedAt);
      }
      if (block.durationMs !== undefined) {
        durationMs = (durationMs ?? 0) + block.durationMs;
      }
      if (block.streaming === true) streaming = true;
      continue;
    }
    if (block.type === "text" && !block.text) continue;
    flushThinking();
    result.push({ index: idx, block });
  }
  flushThinking();
  return result;
}

function AssistantMessageView({
  msg,
  toolRuns,
  activeBackgroundTasks,
  onPreviewImage,
  streaming = false,
}: {
  msg: AssistantAgentMessage;
  toolRuns: ToolRuns;
  activeBackgroundTasks: ActiveBackgroundTasks;
  onPreviewImage: OpenImagePreview;
  streaming?: boolean;
}) {
  const isAborted = msg.stopReason === "aborted";
  const rendered = groupAssistantBlocks(msg.content)
    .map(({ index: idx, block }) => {
      if (block.type === "thinking") {
        return <ThinkingCard key={`t-${idx}`} block={block} />;
      }
      if (block.type === "text") {
        return (
          <div key={`txt-${idx}`} class="assistant-text-row">
            <span class="tool-dot dot-neutral text-dot" />
            <MarkdownBlock text={block.text} />
          </div>
        );
      }
      if (block.type === "toolCall") {
        return (
          <ToolCallCard
            key={block.id || `tc-${idx}`}
            block={block}
            run={toolRuns.get(block.id)}
            activeBackgroundTasks={activeBackgroundTasks}
            onPreviewImage={onPreviewImage}
            aborted={isAborted}
          />
        );
      }
      return null;
    })
    .filter(Boolean);
  if (rendered.length === 0 && !isAborted && !msg.errorMessage) {
    return null;
  }

  const usesTools = msg.stopReason === "toolUse" || msg.content.some((block) => block?.type === "toolCall");
  const text = streaming || usesTools ? "" : msg.content
    .flatMap((block) => block?.type === "text" && block.text ? [block.text] : [])
    .join("\n\n");
  return (
    <div class="msg msg-assistant">
      {rendered}
      {isAborted ? (
        <div class="msg-aborted">Stopped</div>
      ) : (
        msg.errorMessage && <div class="msg-error">{msg.errorMessage}</div>
      )}
      {text.trim() && <AssistantMessageActions text={text} />}
    </div>
  );
}

function BackgroundTaskEventCard({ details }: { details: Record<string, unknown> }) {
  const description = typeof details.description === "string" ? details.description.trim() : "";
  const command = typeof details.command === "string" ? details.command : "";
  const id = typeof details.id === "string" ? details.id : "";
  const isOutput = details.event === "stdout";
  const status = typeof details.status === "string" ? details.status.replaceAll("_", " ") : "ended";
  const elapsed = typeof details.elapsedSeconds === "number" && Number.isFinite(details.elapsedSeconds)
    ? formatElapsed(details.elapsedSeconds * 1000)
    : undefined;
  const exit = !isOutput && typeof details.exitCode === "number" && details.exitCode !== 0
    ? `exit ${details.exitCode}`
    : undefined;
  const meta = [isOutput ? "output" : status, exit, elapsed].filter(Boolean).join(" · ");
  const tone = status === "failed" || status === "error" ? "error" : "event";
  const preview = typeof details.preview === "string" && details.preview ? details.preview :
    typeof details.summary === "string" ? details.summary : "";
  const logNote = typeof details.logError === "string" && details.logError
    ? `Partial log: ${details.logError}`
    : details.logCapped === true ? "Log size limit reached." : "";
  const label = description || command || id;

  return (
    <CollapsibleCard
      className="tool-card custom-card"
      headerClassName="tool-summary"
      header={
        <>
          <span class={`tool-dot dot-${tone}`} data-connector-event={id ? `task:${id}` : undefined} />
          <span class="tool-name">{details.kind === "bash" ? "background bash" : "monitor"}</span>
          {label && <span class="tool-arg" title={label}>{label}</span>}
        </>
      }
      meta={meta}
    >
      {(preview || logNote) && (
        <div class="tool-panel">
          <div class="background-task-output tool-io-content tool-io-full">
            {preview && <pre class="tool-pre">{preview}</pre>}
            {logNote && <div class="background-task-log-note">{logNote}</div>}
          </div>
        </div>
      )}
    </CollapsibleCard>
  );
}

function AgentEventBody({ entries, children }: { entries: [string, unknown][]; children: ComponentChildren }) {
  return (
    <div class="tool-panel">
      {entries.length > 0 && (
        <div class="tool-io-row">
          <div class="tool-io-label">META</div>
          <div class="tool-io-content"><ToolArgumentFields entries={entries} /></div>
        </div>
      )}
      <div class="tool-io-row">
        <div class="tool-io-label">TEXT</div>
        <div class="tool-io-content">{children}</div>
      </div>
    </div>
  );
}

function formatAgentRef(ref: string, name: string): string {
  return name && name !== ref ? `${name} (${ref})` : ref;
}

function SubagentResultCard({ details, text }: { details: Record<string, unknown>; text: string }) {
  const name = typeof details.name === "string" ? details.name.trim() : "";
  const ref = typeof details.ref === "string" ? details.ref : "";
  const label = name || ref;
  const status = typeof details.status === "string" ? details.status : "";
  const tokens = typeof details.tokens === "number" && Number.isFinite(details.tokens) && details.tokens >= 0
    ? `${formatTokens(details.tokens)} tokens`
    : "";
  const meta = [status, tokens].filter(Boolean).join(" · ");
  const entries: [string, unknown][] = [];
  if (ref) entries.push(["Ref", formatAgentRef(ref, name)]);
  if (typeof details.type === "string" && details.type) entries.push(["Type", details.type]);
  if (typeof details.model === "string" && details.model) entries.push(["Model", details.model]);
  if (typeof details.turns === "number" && Number.isSafeInteger(details.turns) && details.turns >= 0) {
    entries.push(["Turns", details.turns]);
  }

  return (
    <CollapsibleCard
      className="tool-card custom-card"
      headerClassName="tool-summary"
      header={
        <>
          <span class={`tool-dot ${status === "error" ? "dot-error" : "dot-event"}`} data-connector-event={ref ? `subagent:${ref}` : undefined} />
          <span class="tool-name">subagent</span>
          {label && <span class="tool-arg" title={label}>{label}</span>}
        </>
      }
      meta={meta || undefined}
    >
      <AgentEventBody entries={entries}>
        <div class="tool-output-markdown"><MarkdownBlock text={text} /></div>
      </AgentEventBody>
    </CollapsibleCard>
  );
}

function AgentMessageCard({ details, from, text }: { details: Record<string, unknown>; from: string; text: string }) {
  const fromName = typeof details.fromName === "string" ? details.fromName.trim() : "";
  const sender = formatAgentRef(from, fromName);
  const entries: [string, string][] = [["From", sender]];
  if (details.mode === "steer" || details.mode === "followUp") {
    entries.push(["Mode", details.mode === "followUp" ? "Follow-up" : "Steer"]);
  }
  if (typeof details.fromRole === "string" && details.fromRole) entries.push(["Role", details.fromRole]);
  if (typeof details.fromCwd === "string" && details.fromCwd) entries.push(["Working directory", details.fromCwd]);

  return (
    <CollapsibleCard
      className="tool-card custom-card"
      headerClassName="tool-summary"
      header={
        <>
          <span class="tool-dot dot-event" />
          <span class="tool-name">agent message</span>
          <span class="tool-arg" title={sender}>{sender}</span>
        </>
      }
    >
      <AgentEventBody entries={entries}>
        <pre class="tool-pre">{text}</pre>
      </AgentEventBody>
    </CollapsibleCard>
  );
}

function UserMessageBody({
  skill,
  text,
  textClass = "user-text",
}: {
  skill: SkillBlock | null;
  text: string;
  textClass?: string;
}) {
  const [open, setOpen] = useState(false);

  if (!skill) {
    return text ? <div class={textClass}>{text}</div> : null;
  }

  return (
    <div class={`user-skill-message ${open ? "user-skill-open" : ""}`}>
      <div class="user-skill-lead">
        <button
          type="button"
          class="user-skill-chip"
          title={skill.location}
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
        >
          <span class="user-skill-name"><span class="user-skill-slash" aria-hidden="true">/</span>{skill.name}</span>
          <span class="user-skill-chevron" aria-hidden="true">
            <ChevronIcon open={open} />
          </span>
        </button>
        {text && <span class={textClass}>{text}</span>}
      </div>
      {open && (
        <div class="user-skill-drawer">
          <div class="user-skill-path" title={skill.location}>{skill.location}</div>
          <div class="user-skill-content">
            <MarkdownBlock text={skill.content} />
          </div>
        </div>
      )}
    </div>
  );
}

function MessageFiles({ files }: { files: readonly AttachedFileBlock[] }) {
  if (files.length === 0) return null;
  return (
    <div class="user-files">
      {files.map((file, idx) => (
        <details class="user-file-card" key={`${file.name}-${idx}`}>
          <summary class="user-file-summary">
            <FileIcon size={13} />
            <span class="user-file-name">{file.name}</span>
          </summary>
          <pre class="user-file-content">{file.content}</pre>
        </details>
      ))}
    </div>
  );
}

function MessageItemView({
  msg,
  models,
  toolRuns,
  activeBackgroundTasks,
  onPreviewImage,
  summaryRevealNonce,
  hasCompactionSummary,
  onJumpToSummary,
}: {
  msg: AgentMessage;
  models: readonly PiModel[];
  toolRuns: ToolRuns;
  activeBackgroundTasks: ActiveBackgroundTasks;
  onPreviewImage: OpenImagePreview;
  summaryRevealNonce: number;
  hasCompactionSummary: boolean;
  onJumpToSummary: () => void;
}) {
  if (msg.role === "system" || msg.role === "toolResult") {
    return null;
  }

  if (msg.role === "modelChange") {
    const label = formatModelDisplayName(msg, models);
    const fullId = msg.provider ? `${msg.provider}/${msg.modelId}` : msg.modelId;
    return (
      <div class="model-change-divider" role="separator" aria-label={`Model changed to ${label}`}>
        <span class="model-change-label" title={fullId}>{label}</span>
      </div>
    );
  }

  if (msg.role === "user") {
    const parsed = parseUserMessage(extractTextOnly(msg.content));
    const images = extractImages(msg.content);
    return (
      <div class="msg msg-user">
        <div class="user-bubble">
          <MessageImages images={images} alt="attached image" onPreviewImage={onPreviewImage} />
          <MessageFiles files={parsed.files} />
          <UserMessageBody skill={parsed.skill} text={parsed.text} />
        </div>
      </div>
    );
  }

  if (msg.role === "assistant") {
    return <AssistantMessageView msg={msg} toolRuns={toolRuns} activeBackgroundTasks={activeBackgroundTasks} onPreviewImage={onPreviewImage} />;
  }

  if (msg.role === "compactionSummary") {
    const tokensMeta = msg.tokensBefore > 0 ? `${formatTokens(msg.tokensBefore)} tokens` : undefined;
    return (
      <CollapsibleCard
        id="pi-compaction-summary"
        className="compaction-divider"
        headerClassName="compaction-summary"
        header="Compaction summary"
        meta={tokensMeta}
        openSignal={summaryRevealNonce}
      >
        <div class="compaction-body">
          <MarkdownBlock text={msg.summary} />
        </div>
      </CollapsibleCard>
    );
  }

  if (msg.role === "compactionPoint") {
    const label = msg.tokensBefore > 0
      ? `Context compacted (${formatTokens(msg.tokensBefore)} tokens)`
      : "Context compacted";
    return (
      <div class="compaction-point-divider" role="separator" aria-label={label}>
        {hasCompactionSummary ? (
          <button
            type="button"
            class="compaction-point-link"
            title="Jump to compaction summary"
            onClick={onJumpToSummary}
          >
            <span class="compaction-point-label">{label}</span>
            <span class="compaction-point-jump" aria-hidden="true">Summary ↑</span>
          </button>
        ) : (
          <span class="compaction-point-label">{label}</span>
        )}
      </div>
    );
  }

  if (msg.role === "branchSummary") {
    return (
      <CollapsibleCard
        className="compaction-divider"
        headerClassName="compaction-summary"
        header="Branch summary"
      >
        <div class="compaction-body">
          <MarkdownBlock text={msg.summary} />
        </div>
      </CollapsibleCard>
    );
  }

  if (msg.role === "bashExecution") {
    return (
      <CollapsibleCard
        className="tool-card tool-done"
        headerClassName="tool-summary"
        header={
          <>
            <span class={`tool-dot ${msg.exitCode === 0 ? "dot-done" : "dot-error"}`} />
            <span class="tool-name">!</span>
            <span class="tool-arg tool-arg-mono">{msg.command}</span>
          </>
        }
        meta={`exit ${msg.exitCode ?? "?"}`}
      >
        {msg.output && (
          <div class="tool-panel">
            <div class="tool-io-row tool-io-out">
              <div class="tool-io-label">OUT</div>
              <div class="tool-io-content">
                <pre class="tool-pre">{msg.output}</pre>
              </div>
            </div>
          </div>
        )}
      </CollapsibleCard>
    );
  }

  if (msg.role === "custom") {
    if (msg.display === false) return null;
    const details = msg.details;
    if (msg.customType === "background-task-event" && (
      (details?.kind === "bash" && details.event === "exit") ||
      (details?.kind === "monitor" && (details.event === "stdout" || details.event === "ended"))
    )) {
      return <BackgroundTaskEventCard details={details} />;
    }
    if (msg.customType === "subagent-result" && typeof details?.text === "string" && details.text.trim()) {
      return <SubagentResultCard details={details} text={details.text} />;
    }
    if (msg.customType === "agent-message" && typeof details?.from === "string" && details.from &&
      typeof details.text === "string") {
      return <AgentMessageCard details={details} from={details.from} text={details.text} />;
    }
    const text = extractTextOnly(msg.content);
    if (!text) return null;
    const info = summarizeCustomEvent(msg.customType, text);
    return (
      <CollapsibleCard
        className="tool-card custom-card"
        headerClassName="tool-summary"
        header={
          <>
            <span class={`tool-dot ${info.tone === "error" ? "dot-error" : "dot-event"}`} />
            <span class="tool-name">{info.title}</span>
            {info.summary && <span class="tool-arg">{info.summary}</span>}
          </>
        }
        meta={info.meta || undefined}
      >
        <div class="tool-panel">
          <div class="tool-io-row">
            <div class="tool-io-content tool-io-full">
              <pre class="tool-pre">{text}</pre>
            </div>
          </div>
        </div>
      </CollapsibleCard>
    );
  }

  return null;
}

const MessageItem = memo(MessageItemView, (prev, next) => {
  if (prev.msg !== next.msg || prev.onPreviewImage !== next.onPreviewImage) return false;
  if (prev.msg.role === "modelChange") return prev.models === next.models;
  if (prev.msg.role === "compactionSummary") return prev.summaryRevealNonce === next.summaryRevealNonce;
  if (prev.msg.role === "compactionPoint") {
    return prev.hasCompactionSummary === next.hasCompactionSummary && prev.onJumpToSummary === next.onJumpToSummary;
  }
  if (prev.msg.role !== "assistant") return true;
  if (prev.toolRuns === next.toolRuns && prev.activeBackgroundTasks === next.activeBackgroundTasks) return true;
  return prev.msg.content.every((block) => {
    if (block?.type !== "toolCall") return true;
    const prevRun = prev.toolRuns.get(block.id);
    const nextRun = next.toolRuns.get(block.id);
    if (prevRun !== nextRun) return false;
    const bgId = nextRun?.backgroundTaskId;
    return !bgId || prev.activeBackgroundTasks.get(bgId) === next.activeBackgroundTasks.get(bgId);
  });
});

const MessageHistory = memo(function MessageHistory({
  messages,
  models,
  toolRuns,
  activeBackgroundTasks,
  onPreviewImage,
  summaryRevealNonce,
  hasCompactionSummary,
  onJumpToSummary,
}: {
  messages: AgentMessage[];
  models: readonly PiModel[];
  toolRuns: ToolRuns;
  activeBackgroundTasks: ActiveBackgroundTasks;
  onPreviewImage: OpenImagePreview;
  summaryRevealNonce: number;
  hasCompactionSummary: boolean;
  onJumpToSummary: () => void;
}) {
  return <>{messages.map((msg, i) => (
    <MessageItem
      key={`${msg.timestamp}-${i}`}
      msg={msg}
      models={models}
      toolRuns={toolRuns}
      activeBackgroundTasks={activeBackgroundTasks}
      onPreviewImage={onPreviewImage}
      summaryRevealNonce={summaryRevealNonce}
      hasCompactionSummary={hasCompactionSummary}
      onJumpToSummary={onJumpToSummary}
    />
  ))}</>;
});

export function Transcript({
  state,
  innerRef,
  scrollContainerRef,
  onBeforeProgrammaticScroll,
  onPreviewImage,
}: {
  state: WebviewSessionState;
  innerRef: RefObject<HTMLDivElement>;
  scrollContainerRef?: RefObject<HTMLDivElement>;
  onBeforeProgrammaticScroll?: () => void;
  onPreviewImage: OpenImagePreview;
}) {
  const host = useHostBridge();
  const { loaded, messages, models, streamingMsg, toolRuns, backgroundTasks, runStartedAt, isCompacting, queuedPrompts, pendingSend, errorMsg, exited } = state;
  const activeBackgroundTasks = useMemo(
    () => new Map(backgroundTasks.map((task) => [task.id, task])),
    [backgroundTasks],
  );
  const hasCompactionSummary = useMemo(
    () => messages.some((msg) => msg.role === "compactionSummary"),
    [messages],
  );
  const [summaryRevealNonce, setSummaryRevealNonce] = useState(0);
  const summaryScrollId = useRef(0);
  const handleJumpToSummary = useCallback(() => {
    onBeforeProgrammaticScroll?.();
    setSummaryRevealNonce((n) => n + 1);
    const scrollId = ++summaryScrollId.current;
    const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;

    requestAnimationFrame(() => {
      if (scrollId !== summaryScrollId.current) return;
      const target = innerRef.current?.querySelector<HTMLElement>("#pi-compaction-summary");
      if (!target) return;
      void scrollIntoViewAsync(
        target,
        { behavior: reducedMotion ? "auto" : "smooth", block: "start" },
        scrollContainerRef?.current ?? null,
      ).then(() => {
        if (scrollId !== summaryScrollId.current || !target.isConnected) return;
        const toggle = target.querySelector<HTMLButtonElement>("button.card-toggle");
        toggle?.focus({ preventScroll: true });
        if (!reducedMotion) {
          target.classList.remove("is-highlighted");
          void target.offsetWidth;
          target.classList.add("is-highlighted");
          target.addEventListener("animationend", () => target.classList.remove("is-highlighted"), { once: true });
        }
      });
    });
  }, [innerRef, onBeforeProgrammaticScroll, scrollContainerRef]);
  const activityLabel = getActivityLabel(state);
  return (
    <div class="messages-inner" ref={innerRef}>
      <TranscriptConnectors innerRef={innerRef} />
      {!loaded && <div class="empty-hint">Loading session...</div>}
      {loaded && messages.length === 0 && !streamingMsg && !pendingSend && (
        <div class="empty-hint">Type a prompt below to start.</div>
      )}
      <MessageHistory
        messages={messages}
        models={models}
        toolRuns={toolRuns}
        activeBackgroundTasks={activeBackgroundTasks}
        onPreviewImage={onPreviewImage}
        summaryRevealNonce={summaryRevealNonce}
        hasCompactionSummary={hasCompactionSummary}
        onJumpToSummary={handleJumpToSummary}
      />
      {streamingMsg && (
        <AssistantMessageView
          msg={streamingMsg}
          toolRuns={toolRuns}
          activeBackgroundTasks={activeBackgroundTasks}
          onPreviewImage={onPreviewImage}
          streaming
        />
      )}
      <div class="activity-slot">
        {activityLabel && runStartedAt !== null && <ActivityRow label={activityLabel} startedAt={runStartedAt} />}
      </div>
      {queuedPrompts.length > 0 && (
        <div class="queued-group">
          {queuedPrompts.map((item) => {
            const parsed = parseUserMessage(item.text);
            return (
            <div class="msg msg-user" key={item.id}>
              <div class="user-bubble user-bubble-queued">
                <div class="queued-body">
                  {item.images && <MessageImages images={item.images} alt="attached image" onPreviewImage={onPreviewImage} />}
                  <MessageFiles files={parsed.files} />
                  <UserMessageBody skill={parsed.skill} text={parsed.text} textClass="queued-text" />
                </div>
                <button
                  type="button"
                  class="queued-cancel"
                  title="Cancel queued message"
                  aria-label="Cancel queued message"
                  onClick={() => host.send({ type: "cancel_steer", id: item.id })}
                >
                  <CloseIcon size={11} />
                </button>
              </div>
            </div>
            );
          })}
          {!isCompacting && (
            <div class="queued-actions">
              <button
                type="button"
                class="queued-send-now"
                title="Interrupt current run and send queued messages now"
                aria-label="Send now"
                onClick={() => host.send({ type: "send_steer_now" })}
              >
                Send now
              </button>
            </div>
          )}
        </div>
      )}
      {pendingSend && (
        <div class="msg msg-user" key={`pending-${pendingSend.clientId}`}>
          <div class="user-bubble user-bubble-sending" aria-live="polite">
            <MessageImages images={pendingSend.images} alt="attached image" onPreviewImage={onPreviewImage} />
            <MessageFiles files={pendingSend.files} />
            {pendingSend.text && <div class="user-text">{pendingSend.text}</div>}
            <div class="user-sending-meta">
              <span class="tool-dot dot-running" aria-hidden="true" />
              <span>Sending...</span>
            </div>
          </div>
        </div>
      )}
      {errorMsg && <div class="error-banner">{errorMsg}</div>}
      {exited && <div class="error-banner">{exited}</div>}
    </div>
  );
}
