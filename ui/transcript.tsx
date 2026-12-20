import { Marked, Renderer } from "marked";
import type { ComponentChildren, RefObject } from "preact";
import { memo } from "preact/compat";
import { useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { parseUserMessage, type AttachedFileBlock, type SkillBlock } from "../shared/attached-files";
import { isAllowedExternalUrl } from "../shared/client";
import type {
  AgentListResult, AgentMessage, AgentSendResult, AssistantAgentMessage, AssistantBlock,
  BackgroundTaskItem, CustomAgentMessage, ImageContent, PiModel, SubagentItem, ToolCallBlock, ToolExecutionState,
} from "../shared/protocol";
import {
  extractImages, extractTextOnly, formatDuration, formatElapsed, formatModelDisplayName, formatTokens,
  getActivityLabel, imageSrc, summarizeCustomEvent, summarizeToolArgs, type SessionState, type ToolRuns,
} from "../shared/session-state";
import { copyText, openExternalUrl, saveMarkdown } from "./browser-actions";
import { PreviewableImage, type OpenImagePreview } from "./composer";
import { attachLightDismissFallback } from "./dialog";
import { CHECK_ICON_HTML, CheckIcon, CloseIcon, COPY_ICON_HTML, CopyIcon, ERROR_ICON_HTML, FileIcon } from "./icons";
import { ensureLanguage, escapeHtml, highlightCached, isLanguageLoaded, resolveLanguage, subscribeLanguage } from "./highlight";
import { SessionClientContext, useSessionClient, useViewActive } from "./session-client";

const COPY_RESET_MS = 1500;
let lastCopyAnnouncement = "";
const formatCopyAnnouncement = (message: string) =>
  lastCopyAnnouncement = message === lastCopyAnnouncement ? `${message}\u00A0` : message;

function useCopyTimers() {
  const nextToken = useRef(0);
  const timers = useRef(new Map<unknown, { token: number; timer?: number }>());

  useLayoutEffect(() => () => {
    for (const entry of timers.current.values()) if (entry.timer !== undefined) window.clearTimeout(entry.timer);
    timers.current.clear();
  }, []);

  const clear = useCallback((key: unknown) => {
    const entry = timers.current.get(key);
    if (entry?.timer !== undefined) window.clearTimeout(entry.timer);
    timers.current.delete(key);
  }, []);

  const trigger = useCallback((
    key: unknown, text: string, onStatus: (ok: boolean, announcement: string) => void,
    onReset: () => void, isAlive: () => boolean = () => true,
  ) => {
    clear(key);
    const token = ++nextToken.current;
    timers.current.set(key, { token });
    void copyText(text).then((ok) => {
      const current = timers.current.get(key);
      if (!current || current.token !== token || !isAlive()) return;
      onStatus(ok, formatCopyAnnouncement(ok ? "Copied" : "Copy failed"));
      current.timer = window.setTimeout(() => {
        if (timers.current.get(key)?.token !== token) return;
        timers.current.delete(key);
        if (isAlive()) onReset();
      }, COPY_RESET_MS);
    });
  }, [clear]);

  return { trigger, clear };
}

const HTML_ALLOWED_ELEMENTS = [
  "p", "br", "hr", "h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol", "li", "blockquote", "pre", "code", "span", "div",
  "a", "strong", "em", "del", "s", "table", "thead", "tbody", "tr", "th", "td", "input", "button",
] as const;
const SVG_NS = "http://www.w3.org/2000/svg";
const SVG_ALLOWED_ELEMENTS = ["svg", "rect", "path"] as const;
const SANITIZER_ATTRIBUTES = [
  "class", "title", "align", "colspan", "rowspan", "start", "type", "checked", "disabled", "tabindex", "role",
  "aria-label", "aria-hidden", "data-pi-copy-id", "data-pi-file-id", "data-pi-ext-id", "width", "height", "viewBox",
  "fill", "stroke", "stroke-width", "stroke-linecap", "stroke-linejoin", "x", "y", "rx", "d",
] as const;
export const NATIVE_SANITIZER_CONFIG = {
  elements: [...HTML_ALLOWED_ELEMENTS, ...SVG_ALLOWED_ELEMENTS.map((name) => ({ name, namespace: SVG_NS }))],
  attributes: [...SANITIZER_ATTRIBUTES],
};

export const DOMPURIFY_CONFIG = {
  ALLOWED_TAGS: [...HTML_ALLOWED_ELEMENTS, ...SVG_ALLOWED_ELEMENTS, "#text"],
  ALLOWED_ATTR: [...SANITIZER_ATTRIBUTES],
  ADD_URI_SAFE_ATTR: ["aria-label", "data-pi-copy-id", "data-pi-file-id", "data-pi-ext-id"],
  ALLOW_ARIA_ATTR: false,
  ALLOW_DATA_ATTR: false,
  KEEP_CONTENT: false,
};

const DOMPURIFY_RETRY_COOLDOWN_MS = 30_000;
type SanitizerElement = Element & { setHTML?: (input: string, options?: { sanitizer?: unknown }) => void };
type DomPurifyLike = { sanitize(dirty: string, cfg: typeof DOMPURIFY_CONFIG): string };
let cachedDomPurify: DomPurifyLike | null = null;
let domPurifyPromise: Promise<DomPurifyLike | null> | null = null;
let domPurifyFailedAt = 0;
const elementRenderSeq = new WeakMap<HTMLElement, number>();

function extractSafePlainText(html: string): string {
  if (typeof DOMParser !== "undefined") {
    const doc = new DOMParser().parseFromString(html, "text/html");
    doc.querySelectorAll("script, style").forEach((node) => node.remove());
    return doc.body?.textContent ?? "";
  }
  return html.replace(/<script\b[^>]*>[\s\S]*?<\/script>|<style\b[^>]*>[\s\S]*?<\/style>/gi, "").replace(/<[^>]*>/g, "");
}

export function safeSetHTML(el: HTMLElement, html: string): void {
  const seq = (elementRenderSeq.get(el) ?? 0) + 1;
  elementRenderSeq.set(el, seq);
  if ("setHTML" in el && typeof (el as SanitizerElement).setHTML === "function") {
    (el as SanitizerElement).setHTML!(html, { sanitizer: NATIVE_SANITIZER_CONFIG });
    return;
  }
  if (cachedDomPurify) {
    el.innerHTML = cachedDomPurify.sanitize(html, DOMPURIFY_CONFIG);
    return;
  }
  if (domPurifyFailedAt > 0 && Date.now() - domPurifyFailedAt < DOMPURIFY_RETRY_COOLDOWN_MS) {
    el.textContent = extractSafePlainText(html);
    return;
  }
  domPurifyPromise ??= import("dompurify")
    .then((mod) => {
      domPurifyFailedAt = 0;
      cachedDomPurify = mod.default;
      return cachedDomPurify;
    })
    .catch(() => {
      domPurifyFailedAt = Date.now();
      domPurifyPromise = null;
      return null;
    });
  void domPurifyPromise.then((purify) => {
    if (elementRenderSeq.get(el) !== seq || !el.isConnected) return;
    if (!purify) {
      el.textContent = extractSafePlainText(html);
      return;
    }
    el.innerHTML = purify.sanitize(html, DOMPURIFY_CONFIG);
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
      return cap ? { type: "del", raw: cap[0], text: cap[2], tokens: this.lexer.inlineTokens(cap[2]) } : undefined;
    },
  },
  walkTokens(token) {
    // Marked treats text in raw HTML as pre-escaped. These tokens still contain source text.
    if (token.type === "text" && "escaped" in token) token.escaped = false;
  },
});

export function classifyMarkdownLink(rawHref: string): { kind: "external" | "file"; href: string } | undefined {
  const href = rawHref.trim();
  if (!href || href.startsWith("#") || href.startsWith("//") || /[\x00-\x1f\x7f]/.test(href)) return undefined;
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(href);
  if (schemeMatch) {
    const scheme = schemeMatch[1].toLowerCase();
    if (scheme === "http" || scheme === "https" || scheme === "mailto") {
      return isAllowedExternalUrl(href) ? { kind: "external", href: new URL(href).href } : undefined;
    }
    if (scheme === "file") {
      try { return new URL(href).protocol === "file:" ? { kind: "file", href } : undefined; }
      catch { return undefined; }
    }
    if (!/^(?:[^:/?#]+\/[^:?#]+|[^:/?#]*\.[^:/?#]+):\d+(?::\d+)?(?:-\d+(?::\d+)?)?$/.test(href)) return undefined;
  }
  return { kind: "file", href };
}

let nextMarkdownId = 0;

export function renderMarkdown(md: string): {
  html: string; codeBlocks: Map<string, string>; fileLinks: Map<string, string>;
  externalLinks: Map<string, string>; pendingLanguages: string[];
} {
  const codeBlocks = new Map<string, string>();
  const fileLinks = new Map<string, string>();
  const externalLinks = new Map<string, string>();
  const pendingLanguages = new Set<string>();
  const renderer = new Renderer();
  renderer.html = ({ text }) => escapeHtml(text);
  renderer.image = ({ text, tokens }) =>
    `[image: ${escapeHtml(tokens ? renderer.parser.parseInline(tokens, renderer.parser.textRenderer) : text)}]`;
  renderer.link = ({ href, title, tokens }) => {
    const link = classifyMarkdownLink(href);
    if (!link) return renderer.parser.parseInline(tokens);
    const id = String(++nextMarkdownId);
    const isFile = link.kind === "file";
    (isFile ? fileLinks : externalLinks).set(id, link.href);
    const tip = isFile ? (title || link.href) : (title && title !== link.href ? `${title}\n${link.href}` : (title || link.href));
    const attrs = isFile
      ? `role="button" tabindex="0" class="file-link" data-pi-file-id="${id}"`
      : `role="link" tabindex="0" class="external-link" data-pi-ext-id="${id}"`;
    return `<a ${attrs} title="${escapeHtml(tip)}">${renderer.parser.parseInline(tokens)}</a>`;
  };
  renderer.code = ({ text, lang, codeBlockStyle }) => {
    const cleanLang = (lang ?? "").trim().split(/\s+/)[0].toLowerCase();
    const canonical = cleanLang ? resolveLanguage(cleanLang) : undefined;
    let highlighted = escapeHtml(text);
    let codeClass = "";
    if (canonical) {
      if (isLanguageLoaded(canonical)) {
        try {
          highlighted = highlightCached(text, canonical);
          codeClass = ` class="hljs language-${escapeHtml(cleanLang)}"`;
        } catch { /* Keep escaped text if highlighting fails. */ }
      } else {
        pendingLanguages.add(canonical);
      }
    }
    let copyButton = "";
    if (codeBlockStyle !== "indented") {
      const copyId = String(++nextMarkdownId);
      codeBlocks.set(copyId, text);
      copyButton = `<span class="code-copy-wrap"><button type="button" class="code-copy-btn" data-pi-copy-id="${copyId}" title="Copy code" aria-label="${escapeHtml(cleanLang ? `Copy ${cleanLang} code` : "Copy code")}">${COPY_ICON_HTML}${CHECK_ICON_HTML}${ERROR_ICON_HTML}</button><span class="copy-live" role="status"></span></span>`;
    }
    return `<div class="code-block">${copyButton}<pre tabindex="0" role="region" aria-label="${escapeHtml(cleanLang ? `${cleanLang} code block` : "Code block")}"><code${codeClass}>${highlighted}</code></pre></div>`;
  };

  try {
    return {
      html: marked.parse(md, { async: false, renderer }),
      codeBlocks, fileLinks, externalLinks, pendingLanguages: [...pendingLanguages],
    };
  } catch {
    return {
      html: `<pre tabindex="0" role="region" aria-label="Code block">${escapeHtml(md)}</pre>`,
      codeBlocks: new Map(), fileLinks: new Map(), externalLinks: new Map(), pendingLanguages: [],
    };
  }
}

export const MarkdownBlock = memo(function MarkdownBlock({ text, onOpenFile }: { text: string; onOpenFile?: (href: string) => void }) {
  const client = useContext(SessionClientContext);
  const [langVersion, setLangVersion] = useState(0);
  const rendered = useMemo(() => renderMarkdown(text), [text, langVersion]);
  const pendingKey = rendered.pendingLanguages.join(",");
  const containerRef = useRef<HTMLDivElement>(null);
  const copyTimers = useCopyTimers();

  useEffect(() => {
    if (!pendingKey) return;
    const onLoaded = () => setLangVersion((v) => v + 1);
    const unsubs: Array<() => void> = [];
    let alreadyLoaded = false;
    for (const lang of pendingKey.split(",")) {
      if (isLanguageLoaded(lang)) alreadyLoaded = true;
      else { unsubs.push(subscribeLanguage(lang, onLoaded)); ensureLanguage(lang); }
    }
    if (alreadyLoaded) onLoaded();
    return () => { for (const unsub of unsubs) unsub(); };
  }, [pendingKey]);

  useLayoutEffect(() => {
    if (containerRef.current) safeSetHTML(containerRef.current, rendered.html);
  }, [rendered]);

  const getLiveRegion = (btn: HTMLButtonElement) => btn.parentElement?.querySelector<HTMLElement>(".copy-live") ?? null;
  const resolveLink = (target: EventTarget | null): { type: "open_file" | "open_external"; href: string } | undefined => {
    if (!(target instanceof Element)) return undefined;
    const fileLink = target.closest<HTMLAnchorElement>("a.file-link[data-pi-file-id]");
    if (fileLink?.dataset.piFileId) {
      const href = rendered.fileLinks.get(fileLink.dataset.piFileId);
      return href !== undefined ? { type: "open_file", href } : undefined;
    }
    const extLink = target.closest<HTMLAnchorElement>("a.external-link[data-pi-ext-id]");
    if (extLink?.dataset.piExtId) {
      const href = rendered.externalLinks.get(extLink.dataset.piExtId);
      return href !== undefined ? { type: "open_external", href } : undefined;
    }
    return undefined;
  };
  const openLink = (action: { type: "open_file" | "open_external"; href: string }) =>
    action.type === "open_external" ? openExternalUrl(action.href) : (onOpenFile ?? client?.openFile)?.(action.href);

  const handleClick = (ev: MouseEvent) => {
    const linkAction = resolveLink(ev.target);
    if (linkAction) { ev.preventDefault(); ev.stopPropagation(); openLink(linkAction); return; }
    const btn = ev.target instanceof Element ? ev.target.closest<HTMLButtonElement>("button.code-copy-btn[data-pi-copy-id]") : null;
    const copyId = btn?.dataset.piCopyId;
    const code = copyId ? rendered.codeBlocks.get(copyId) : undefined;
    if (!btn || !copyId || code === undefined) return;
    ev.preventDefault();
    ev.stopPropagation();
    copyTimers.trigger(
      btn, code,
      (ok, announcement) => {
        btn.dataset.copyState = ok ? "copied" : "failed";
        btn.title = ok ? "Copied" : "Copy failed";
        const live = getLiveRegion(btn);
        if (live) live.textContent = announcement;
      },
      () => {
        copyTimers.clear(btn);
        delete btn.dataset.copyState;
        btn.title = "Copy code";
        const live = getLiveRegion(btn);
        if (live) live.textContent = "";
      },
      () => btn.isConnected,
    );
  };

  const handleMouseDown = (ev: MouseEvent) => {
    if (ev.button === 1 && resolveLink(ev.target)?.type === "open_external") ev.preventDefault();
  };
  const handleAuxClick = (ev: MouseEvent) => {
    if (ev.button !== 1) return;
    const linkAction = resolveLink(ev.target);
    if (linkAction?.type !== "open_external") return;
    ev.preventDefault(); ev.stopPropagation(); openExternalUrl(linkAction.href);
  };
  const handleKeyDown = (ev: KeyboardEvent) => {
    if (ev.altKey || ev.ctrlKey || ev.metaKey || ev.shiftKey) return;
    const linkAction = resolveLink(ev.target);
    if (!linkAction) return;
    if (!(linkAction.type === "open_file" ? (ev.key === "Enter" || ev.key === " ") : ev.key === "Enter")) return;
    ev.preventDefault(); ev.stopPropagation(); openLink(linkAction);
  };

  return <div ref={containerRef} class="markdown-body" onClick={handleClick} onMouseDown={handleMouseDown} onAuxClick={handleAuxClick} onKeyDown={handleKeyDown} />;
});

function useLiveElapsed(active: boolean, startedAt: number | undefined): number {
  const running = active && useViewActive();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!running || startedAt === undefined) return;
    setNow(Date.now());
    const interval = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(interval);
  }, [running, startedAt]);
  return startedAt === undefined ? 0 : Math.max(0, now - startedAt);
}

const ActivityRow = ({ label, startedAt }: { label: string; startedAt: number }) => (
  <div class="activity-row">
    <span class="tool-dot dot-running" aria-hidden="true" />
    <span class="activity-text">{label}</span>
    <span class="activity-time">{formatElapsed(useLiveElapsed(true, startedAt))}</span>
  </div>
);

const MessageImages = ({ images, alt, onPreviewImage }: {
  images: ImageContent[]; alt: string; onPreviewImage: OpenImagePreview;
}) => images.length === 0 ? null : (
  <div class="msg-images">
    {images.map((img, i) => <PreviewableImage key={i} src={imageSrc(img)} class="chat-image" alt={alt} lazy onPreview={onPreviewImage} />)}
  </div>
);

const ChevronIcon = ({ open }: { open: boolean }) => (
  <svg class={`card-chevron ${open ? "card-chevron-open" : ""}`} width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <path d="M6 4L10 8L6 12" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />
  </svg>
);

function scrollIntoViewAsync(target: HTMLElement, options: ScrollIntoViewOptions, scroller: HTMLElement | null): Promise<void> {
  const result = target.scrollIntoView(options) as unknown;
  if (result instanceof Promise) return result as Promise<void>;
  const container: EventTarget = scroller ?? window;
  return new Promise<void>((resolve) => {
    let timeoutId: number;
    const finish = () => {
      window.clearTimeout(timeoutId);
      container.removeEventListener("scrollend", finish);
      container.removeEventListener("scroll", onScroll);
      resolve();
    };
    const onScroll = () => { window.clearTimeout(timeoutId); timeoutId = window.setTimeout(finish, 100); };
    container.addEventListener("scrollend", finish, { once: true });
    container.addEventListener("scroll", onScroll, { passive: true });
    timeoutId = window.setTimeout(finish, 100);
  });
}

function CollapsibleCard({ id, className, headerClassName, header, meta, openSignal, children }: {
  id?: string; className: string; headerClassName: string; header: ComponentChildren;
  meta?: ComponentChildren; openSignal?: number; children: ComponentChildren;
}) {
  const [open, setOpen] = useState(false);
  useEffect(() => { if (openSignal && openSignal > 0) setOpen(true); }, [openSignal]);
  return (
    <div id={id} class={`${className} ${open ? "card-open" : ""}`}>
      <button type="button" class={`card-toggle ${headerClassName}`} aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        {header}
        <span class="card-right">{meta && <span class="tool-meta">{meta}</span>}<ChevronIcon open={open} /></span>
      </button>
      {open && children}
    </div>
  );
}

const ToolIoRow = ({ label, className, contentClass = "", children }: {
  label?: string; className?: string; contentClass?: string; children: ComponentChildren;
}) => (
  <div class={className ? `tool-io-row ${className}` : "tool-io-row"}>
    {label && <div class="tool-io-label">{label}</div>}
    <div class={contentClass ? `tool-io-content ${contentClass}` : "tool-io-content"}>{children}</div>
  </div>
);

const ThinkingCard = memo(function ThinkingCard({ thinking, redacted, startedAt, durationMs, streaming }: {
  thinking: string; redacted?: boolean; startedAt?: number; durationMs?: number; streaming?: boolean;
}) {
  const isLive = streaming === true && startedAt !== undefined;
  const elapsedMs = useLiveElapsed(isLive, startedAt);
  const text = (redacted ? "[redacted thinking]" : thinking).trim();
  const durationLabel = isLive ? formatElapsed(elapsedMs) : durationMs !== undefined ? formatDuration(durationMs) : "";
  return (
    <CollapsibleCard
      className="thinking-block" headerClassName="thinking-summary"
      header={<><span class={`tool-dot ${isLive ? "dot-running" : "dot-neutral"}`} aria-hidden={isLive || undefined} /><span class="thinking-title">{isLive ? "Thinking..." : "Thinking"}</span></>}
      meta={durationLabel || undefined}
    >
      <div class="thinking-body"><pre class="thinking-pre">{text || "..."}</pre></div>
    </CollapsibleCard>
  );
});

const AUTO_OPEN_ARGUMENT_DEPTH = 2;
const AUTO_OPEN_ARGUMENT_SIZE = 24;
const MAX_INLINE_ARGUMENT_LENGTH = 160;
const formatToolScalar = (value: unknown) => typeof value === "string" && value.trim() ? value : JSON.stringify(value);

function ToolArgumentBranch({ label, children }: { label: string; children: ComponentChildren }) {
  const [open, setOpen] = useState(false);
  return (
    <details class="tool-argument-branch" onToggle={(ev) => setOpen(ev.currentTarget.open)}>
      <summary>{label}</summary>{open && children}
    </details>
  );
}

function ToolArgumentValue({ value, depth }: { value: unknown; depth: number }) {
  if (typeof value === "string" && value.length > MAX_INLINE_ARGUMENT_LENGTH) return <LongToolArgument text={value} />;
  if (value === null || typeof value !== "object") return formatToolScalar(value);
  const isArray = Array.isArray(value);
  const entries = Object.entries(value);
  if (entries.length === 0) return isArray ? "[]" : "{}";
  const compact = isArray && value.every((item) => item === null || typeof item !== "object");
  const fields = <ToolArgumentFields entries={entries} depth={depth + 1} compact={compact} />;
  return depth < AUTO_OPEN_ARGUMENT_DEPTH && entries.length <= AUTO_OPEN_ARGUMENT_SIZE
    ? fields
    : <ToolArgumentBranch label={`${isArray ? "Array" : "Object"} (${entries.length})`}>{fields}</ToolArgumentBranch>;
}

function LongToolArgument({ text }: { text: string }) {
  const headingId = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  const preview = text.slice(0, MAX_INLINE_ARGUMENT_LENGTH).replace(/\s+/g, " ").trim();
  useLayoutEffect(() => dialogRef.current ? attachLightDismissFallback(dialogRef.current) : undefined, []);

  return (
    <>
      <button
        type="button" class="tool-value-open" title="Open full value" aria-label="Open full value" aria-haspopup="dialog"
        onClick={() => { dialogRef.current?.showModal(); setOpen(true); }}
      >
        <span class="tool-value-preview">{preview ? `${preview}…` : "Open full value"}</span>
        <span class="tool-value-expand" aria-hidden="true">↗</span>
      </button>
      <dialog class="tool-value-dialog" aria-labelledby={headingId} ref={dialogRef} {...({ closedby: "any" } as Record<string, unknown>)} onClose={() => setOpen(false)}>
        <div class="tool-value-window">
          <div class="tool-value-header">
            <h1 id={headingId}>Argument value</h1>
            <form method="dialog"><button type="submit" class="icon-btn" aria-label="Close value"><CloseIcon size={14} /></button></form>
          </div>
          <div class="tool-value-body" tabIndex={-1}>{open && <pre>{text}</pre>}</div>
        </div>
      </dialog>
    </>
  );
}

const ToolArgumentFields = ({ entries, depth = 0, compact = false }: {
  entries: [string, unknown][]; depth?: number; compact?: boolean;
}) => compact ? (
  <ul class="tool-argument-list">{entries.map(([k, v]) => <li key={k}><ToolArgumentValue value={v} depth={depth} /></li>)}</ul>
) : (
  <dl class={`tool-fields ${depth === 0 ? "tool-fields-root" : "tool-fields-nested"}`}>
    {entries.map(([k, v]) => <div key={k}><dt>{k}</dt><dd><ToolArgumentValue value={v} depth={depth} /></dd></div>)}
  </dl>
);

function ToolArguments({ args, partialJson }: { args?: Record<string, unknown>; partialJson?: string }) {
  const entries = Object.entries(args ?? {});
  if (entries.length === 0 && !partialJson) return null;
  return (
    <ToolIoRow label="IN">
      {entries.length > 0 ? <ToolArgumentFields entries={entries} /> : <pre class="tool-pre">{partialJson}</pre>}
    </ToolIoRow>
  );
}

const AgentListOutput = ({ peers, olderDormant }: AgentListResult) => (
  <div class="tool-agent-list">
    <table aria-label="Other sessions">
      {olderDormant !== undefined && <caption>{olderDormant} older resumable sessions omitted</caption>}
      <thead><tr><th scope="col">Ref</th><th scope="col">Status</th><th scope="col">Title</th><th scope="col">Working directory</th></tr></thead>
      <tbody>
        {peers.map((p) => (
          <tr key={p.ref}><td class="agent-list-ref">{p.ref}</td><td>{p.status}</td><td>{p.title}</td><td class="agent-list-cwd">{p.cwd}</td></tr>
        ))}
      </tbody>
    </table>
  </div>
);

function AgentSendOutput({ to, delivered, mode, revived }: AgentSendResult) {
  const entries: [string, string][] = [
    ["To", to], ["Delivery", delivered === "queued" ? "Queued" : "Triggered"], ["Mode", mode === "followUp" ? "Follow-up" : "Steer"],
  ];
  if (revived) entries.push(["Session", "Revived"]);
  return <ToolArgumentFields entries={entries} />;
}

function ToolOutput({ run, onPreviewImage }: { run: ToolExecutionState; onPreviewImage: OpenImagePreview }) {
  const { output, images, status, outputMimeType } = run;
  const structured = status !== "done" ? null
    : run.agentList ? <AgentListOutput {...run.agentList} />
    : run.agentSend ? <AgentSendOutput {...run.agentSend} /> : null;
  if (!output && !images?.length && !structured) return null;
  return (
    <ToolIoRow label="OUT" className="tool-io-out">
      {structured ?? (output && (status === "done" && outputMimeType === "text/markdown"
        ? <div class="tool-output-markdown"><MarkdownBlock text={output} /></div>
        : <pre class="tool-pre">{output}</pre>))}
      {images && <MessageImages images={images} alt="tool output image" onPreviewImage={onPreviewImage} />}
    </ToolIoRow>
  );
}

type ActiveBackgroundTasks = ReadonlyMap<string, BackgroundTaskItem>;
type SubagentsByRef = ReadonlyMap<string, SubagentItem>;
type OpenSubagent = (subagentId: string) => void;

const ToolCallCard = memo(function ToolCallCard({ block, run, activeBackgroundTask, subagent, onOpenSubagent, onPreviewImage, aborted = false }: {
  block: ToolCallBlock; run?: ToolExecutionState; activeBackgroundTask?: BackgroundTaskItem;
  subagent?: SubagentItem; onOpenSubagent?: OpenSubagent; onPreviewImage: OpenImagePreview; aborted?: boolean;
}) {
  const args = run?.args && Object.keys(run.args).length > 0 ? run.args : block.arguments;
  const summary = summarizeToolArgs(block.name, args);
  const status = run?.status ?? (aborted ? "stopped" : block.partialJson !== undefined ? "running" : "done");
  const isBg = Boolean(activeBackgroundTask);
  const isLiveSubagent = subagent?.status === "starting" || subagent?.status === "running";
  const bgElapsedMs = useLiveElapsed(isBg, activeBackgroundTask?.startedAt);
  const metaText = isBg ? `bg · ${formatElapsed(bgElapsedMs)}`
    : isLiveSubagent ? "running"
    : status === "done" ? formatDuration(run?.durationMs) || undefined : status;
  const subagentId = subagent?.id;

  return (
    <CollapsibleCard
      className={`tool-card tool-${status}${isBg || isLiveSubagent ? " tool-bg-running" : ""}`} headerClassName="tool-summary"
      header={<>
        <span class={`tool-dot ${isBg || isLiveSubagent ? "dot-running" : `dot-${status}`}`} />
        <span class="tool-name">{block.name}</span>
        {summary.text && <span class={`tool-arg ${summary.mono ? "tool-arg-mono" : ""}`}>{summary.text}</span>}
      </>}
      meta={metaText}
    >
      <div class="tool-panel">
        <ToolArguments args={args} partialJson={block.partialJson} />
        {run && <ToolOutput run={run} onPreviewImage={onPreviewImage} />}
        {subagentId && onOpenSubagent && (
          <div class="tool-panel-actions">
            <button type="button" class="tool-subagent-open" onClick={() => onOpenSubagent(subagentId)}>
              Open subagent transcript ↗
            </button>
          </div>
        )}
      </div>
    </CollapsibleCard>
  );
});

function AssistantMessageActions({ text }: { text: string }) {
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const [copyAnnouncement, setCopyAnnouncement] = useState("");
  const mountedRef = useRef(true);
  const copyTimers = useCopyTimers();
  useLayoutEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);

  const copy = () => copyTimers.trigger(
    "self", text,
    (ok, announcement) => { setCopyState(ok ? "copied" : "failed"); setCopyAnnouncement(announcement); },
    () => { setCopyState("idle"); setCopyAnnouncement(""); },
    () => mountedRef.current,
  );
  const copyTitle = copyState === "copied" ? "Copied" : copyState === "failed" ? "Copy failed" : "Copy response";

  return (
    <div class="assistant-message-actions">
      <span class="copy-live-wrap">
        <button type="button" onClick={copy} title={copyTitle} aria-label="Copy response">
          {copyState === "failed" ? <CloseIcon size={13} /> : copyState === "copied" ? <CheckIcon size={13} /> : <CopyIcon size={13} />}
        </button>
        <span class="copy-live sr-only" role="status">{copyAnnouncement}</span>
      </span>
      <button type="button" title="Save to Markdown" aria-label="Save to Markdown" onClick={() => saveMarkdown(text)}>
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path d="M8 2.5v7m-3-3 3 3 3-3M2.5 10v3a.5.5 0 0 0 .5.5h10a.5.5 0 0 0 .5-.5v-3" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
      </button>
    </div>
  );
}

export interface RenderAssistantBlock { index: number; block: AssistantBlock; }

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
    if (thinking || streaming) result.push({ index: pendingIndex, block: { type: "thinking", thinking, startedAt, durationMs, streaming } });
    pendingIndex = -1; thinkingParts = []; startedAt = undefined; durationMs = undefined; streaming = false;
  };

  for (let idx = 0; idx < content.length; idx++) {
    const block = content[idx];
    if (!block) continue;
    if (block.type === "thinking") {
      if (pendingIndex < 0) pendingIndex = idx;
      const text = (block.redacted ? "[redacted thinking]" : block.thinking).trim();
      if (text) thinkingParts.push(text);
      if (block.startedAt !== undefined) startedAt = startedAt === undefined ? block.startedAt : Math.min(startedAt, block.startedAt);
      if (block.durationMs !== undefined) durationMs = (durationMs ?? 0) + block.durationMs;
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

const formatAgentRef = (ref: string, name: string) => name && name !== ref ? `${name} (${ref})` : ref;

const CustomCard = ({ tone, title, arg, meta, children }: {
  tone: string; title: string; arg?: string; meta?: string; children: ComponentChildren;
}) => (
  <CollapsibleCard
    className="tool-card custom-card" headerClassName="tool-summary"
    header={<>
      <span class={`tool-dot dot-${tone}`} />
      <span class="tool-name">{title}</span>
      {arg && <span class="tool-arg" title={arg}>{arg}</span>}
    </>}
    meta={meta || undefined}
  >
    {children}
  </CollapsibleCard>
);

const AgentEventBody = ({ entries, action, children }: { entries: [string, unknown][]; action?: ComponentChildren; children: ComponentChildren }) => (
  <div class="tool-panel">
    {entries.length > 0 && <ToolIoRow label="META"><ToolArgumentFields entries={entries} /></ToolIoRow>}
    <ToolIoRow label="TEXT">{children}</ToolIoRow>
    {action && <div class="tool-panel-actions">{action}</div>}
  </div>
);

function BackgroundTaskEventCard({ details }: { details: Record<string, unknown> }) {
  const str = (k: string) => typeof details[k] === "string" ? details[k] as string : "";
  const id = str("id");
  const isOutput = details.event === "stdout";
  const status = str("status") ? str("status").replaceAll("_", " ") : "ended";
  const elapsed = typeof details.elapsedSeconds === "number" && Number.isFinite(details.elapsedSeconds)
    ? formatElapsed(details.elapsedSeconds * 1000) : undefined;
  const exit = !isOutput && typeof details.exitCode === "number" && details.exitCode !== 0 ? `exit ${details.exitCode}` : undefined;
  const preview = str("preview") || str("summary");
  const logNote = str("logError") ? `Partial log: ${str("logError")}` : details.logCapped === true ? "Log size limit reached." : "";

  return (
    <CustomCard
      tone={status === "failed" || status === "error" ? "error" : "event"}
      title={details.kind === "bash" ? "background bash" : "monitor"} arg={str("description").trim() || str("command") || id}
      meta={[isOutput ? "output" : status, exit, elapsed].filter(Boolean).join(" · ")}
    >
      {(preview || logNote) && (
        <div class="tool-panel">
          <div class="background-task-output tool-io-content tool-io-full">
            {preview && <pre class="tool-pre">{preview}</pre>}
            {logNote && <div class="background-task-log-note">{logNote}</div>}
          </div>
        </div>
      )}
    </CustomCard>
  );
}

function SubagentResultCard({ details, text, subagentId, onOpenSubagent }: {
  details: Record<string, unknown>; text: string; subagentId?: string; onOpenSubagent?: OpenSubagent;
}) {
  const name = typeof details.name === "string" ? details.name.trim() : "";
  const ref = typeof details.ref === "string" ? details.ref : "";
  const status = typeof details.status === "string" ? details.status : "";
  const tokens = typeof details.tokens === "number" && Number.isFinite(details.tokens) && details.tokens >= 0
    ? `${formatTokens(details.tokens)} tokens` : "";
  const entries: [string, unknown][] = [];
  if (ref) entries.push(["Ref", formatAgentRef(ref, name)]);
  if (typeof details.type === "string" && details.type) entries.push(["Type", details.type]);
  if (typeof details.model === "string" && details.model) entries.push(["Model", details.model]);
  if (typeof details.turns === "number" && Number.isSafeInteger(details.turns) && details.turns >= 0) entries.push(["Turns", details.turns]);
  const openAction = subagentId && onOpenSubagent ? (
    <button type="button" class="tool-subagent-open" onClick={() => onOpenSubagent(subagentId)}>
      Open subagent transcript ↗
    </button>
  ) : undefined;

  return (
    <CustomCard tone={status === "error" ? "error" : "event"}
      title="subagent" arg={name || ref} meta={[status, tokens].filter(Boolean).join(" · ")}>
      <AgentEventBody entries={entries} action={openAction}><div class="tool-output-markdown"><MarkdownBlock text={text} /></div></AgentEventBody>
    </CustomCard>
  );
}

function AgentMessageCard({ details, from, text }: { details: Record<string, unknown>; from: string; text: string }) {
  const sender = formatAgentRef(from, typeof details.fromName === "string" ? details.fromName.trim() : "");
  const entries: [string, string][] = [["From", sender]];
  if (details.mode === "steer" || details.mode === "followUp") entries.push(["Mode", details.mode === "followUp" ? "Follow-up" : "Steer"]);
  if (typeof details.fromRole === "string" && details.fromRole) entries.push(["Role", details.fromRole]);
  if (typeof details.fromCwd === "string" && details.fromCwd) entries.push(["Working directory", details.fromCwd]);
  return (
    <CustomCard tone="event" title="agent message" arg={sender}>
      <AgentEventBody entries={entries}><pre class="tool-pre">{text}</pre></AgentEventBody>
    </CustomCard>
  );
}

function CustomMessageCard({ msg, subagentsByRef, onOpenSubagent }: {
  msg: CustomAgentMessage; subagentsByRef: SubagentsByRef; onOpenSubagent?: OpenSubagent;
}) {
  if (msg.display === false) return null;
  const d = msg.details;
  if (msg.customType === "background-task-event" && ((d?.kind === "bash" && d.event === "exit") || (d?.kind === "monitor" && (d.event === "stdout" || d.event === "ended")))) {
    return <BackgroundTaskEventCard details={d} />;
  }
  if (msg.customType === "subagent-result" && typeof d?.text === "string" && d.text.trim()) {
    const ref = typeof d.ref === "string" ? d.ref : "";
    const subagentId = ref ? subagentsByRef.get(ref)?.id : undefined;
    return <SubagentResultCard details={d} text={d.text} subagentId={subagentId} onOpenSubagent={onOpenSubagent} />;
  }
  if (msg.customType === "agent-message" && typeof d?.from === "string" && d.from && typeof d.text === "string") {
    return <AgentMessageCard details={d} from={d.from} text={d.text} />;
  }
  const text = extractTextOnly(msg.content);
  if (!text) return null;
  const info = summarizeCustomEvent(msg.customType, text);
  return (
    <CustomCard tone={info.tone} title={info.title} arg={info.summary} meta={info.meta}>
      <div class="tool-panel"><ToolIoRow contentClass="tool-io-full"><pre class="tool-pre">{text}</pre></ToolIoRow></div>
    </CustomCard>
  );
}

function isVisibleCustomMessage(msg: CustomAgentMessage): boolean {
  if (msg.display === false) return false;
  const d = msg.details;
  if (msg.customType === "background-task-event" && ((d?.kind === "bash" && d.event === "exit") || (d?.kind === "monitor" && (d.event === "stdout" || d.event === "ended")))) {
    return true;
  }
  if (msg.customType === "subagent-result" && typeof d?.text === "string" && d.text.trim()) return true;
  if (msg.customType === "agent-message" && typeof d?.from === "string" && d.from && typeof d.text === "string") return true;
  return Boolean(extractTextOnly(msg.content));
}

export type WorklogItem =
  | { kind: "thinking"; key: string; block: Extract<AssistantBlock, { type: "thinking" }>; timestamp: number }
  | { kind: "toolCall"; key: string; block: ToolCallBlock; aborted: boolean; timestamp: number }
  | { kind: "custom"; key: string; msg: CustomAgentMessage; timestamp: number };

export type TranscriptEntry =
  | { kind: "message"; key: string; msg: AgentMessage; index: number }
  | { kind: "assistantText"; key: string; text: string; actionsText?: string }
  | { kind: "assistantStatus"; key: string; aborted: boolean; errorMessage?: string }
  | { kind: "thinking"; key: string; block: Extract<AssistantBlock, { type: "thinking" }> }
  | { kind: "custom"; key: string; msg: CustomAgentMessage }
  | { kind: "worklog"; key: string; items: WorklogItem[]; isLive: boolean };

export function buildTranscriptEntries(
  messages: readonly AgentMessage[],
  streamingMsg: AssistantAgentMessage | null = null,
): TranscriptEntry[] {
  const entries: TranscriptEntry[] = [];
  let worklog: WorklogItem[] = [];
  let worklogKey = "";
  let worklogHasStreaming = false;

  const flushWorklog = () => {
    if (worklog.length === 0) return;
    const hasTool = worklog.some((item) => item.kind === "toolCall");
    if (!hasTool && worklog.length === 1) {
      const only = worklog[0]!;
      if (only.kind === "thinking") entries.push({ kind: "thinking", key: worklogKey, block: only.block });
      else if (only.kind === "custom") entries.push({ kind: "custom", key: worklogKey, msg: only.msg });
    } else {
      entries.push({ kind: "worklog", key: worklogKey, items: worklog, isLive: worklogHasStreaming });
    }
    worklog = [];
    worklogKey = "";
    worklogHasStreaming = false;
  };

  const pushWorklogItem = (item: WorklogItem, groupKey: string, fromStreaming: boolean) => {
    if (worklog.length === 0) worklogKey = groupKey;
    worklog.push(item);
    if (fromStreaming) worklogHasStreaming = true;
  };

  const processAssistant = (msg: AssistantAgentMessage, msgIndex: number, isStreaming: boolean) => {
    const isAborted = msg.stopReason === "aborted";
    const grouped = groupAssistantBlocks(msg.content);
    const usesTools = msg.stopReason === "toolUse" || msg.content.some((b) => b?.type === "toolCall");
    const fullText = isStreaming || usesTools
      ? ""
      : msg.content.flatMap((b) => b?.type === "text" && b.text ? [b.text] : []).join("\n\n");
    const actionsText = fullText.trim() ? fullText : undefined;

    let lastTextEntryIdx = -1;
    for (const { index: blockIdx, block } of grouped) {
      if (block.type === "thinking") {
        const key = `wl-${msgIndex}-${msg.timestamp}-${blockIdx}`;
        pushWorklogItem({ kind: "thinking", key, block, timestamp: msg.timestamp }, key, isStreaming);
      } else if (block.type === "toolCall") {
        const key = block.id ? `tc-${block.id}` : `wl-${msgIndex}-${msg.timestamp}-${blockIdx}`;
        const groupKey = `wl-${msgIndex}-${msg.timestamp}-${blockIdx}`;
        pushWorklogItem({ kind: "toolCall", key, block, aborted: isAborted, timestamp: msg.timestamp }, groupKey, isStreaming);
      } else if (block.type === "text") {
        flushWorklog();
        lastTextEntryIdx = entries.length;
        entries.push({ kind: "assistantText", key: `txt-${msgIndex}-${msg.timestamp}-${blockIdx}`, text: block.text });
      }
    }

    if (actionsText && lastTextEntryIdx >= 0) {
      const target = entries[lastTextEntryIdx];
      if (target?.kind === "assistantText") target.actionsText = actionsText;
    }

    if (isAborted || msg.errorMessage) {
      flushWorklog();
      entries.push({ kind: "assistantStatus", key: `st-${msgIndex}-${msg.timestamp}`, aborted: isAborted, errorMessage: msg.errorMessage });
    }
  };

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (!msg || msg.role === "system" || msg.role === "toolResult") continue;
    if (msg.role === "assistant") {
      processAssistant(msg, i, false);
      continue;
    }
    if (msg.role === "custom") {
      if (!isVisibleCustomMessage(msg)) continue;
      const key = `wl-${i}-${msg.timestamp}-c`;
      pushWorklogItem({ kind: "custom", key, msg, timestamp: msg.timestamp }, key, false);
      continue;
    }
    flushWorklog();
    entries.push({ kind: "message", key: `${msg.timestamp}-${i}`, msg, index: i });
  }

  if (streamingMsg) processAssistant(streamingMsg, messages.length, true);
  flushWorklog();
  return entries;
}

export interface WorklogSummary {
  headline: string;
  detail: string;
  toolCount: number;
  errorCount: number;
  totalDurationMs: number;
  earliestThinkingStart?: number;
  hasRunningThinking: boolean;
  runningTools: { name: string; text: string; mono: boolean }[];
  activeBgTasks: BackgroundTaskItem[];
  activeSubagentCount: number;
}

export function summarizeWorklog(
  items: readonly WorklogItem[],
  toolRuns: ToolRuns,
  activeBackgroundTasks: ActiveBackgroundTasks,
  subagentsByRef: SubagentsByRef,
): WorklogSummary {
  const toolCounts = new Map<string, number>();
  const peerSenders: string[] = [];
  const runningTools: { name: string; text: string; mono: boolean }[] = [];
  const activeBgTasks: BackgroundTaskItem[] = [];
  const seenBgIds = new Set<string>();
  const seenSubRefs = new Set<string>();
  let toolCount = 0;
  let subagentResults = 0;
  let bgEvents = 0;
  let otherEvents = 0;
  let errorCount = 0;
  let totalDurationMs = 0;
  let earliestThinkingStart: number | undefined;
  let hasRunningThinking = false;
  let activeSubagentCount = 0;

  for (const item of items) {
    if (item.kind === "thinking") {
      if (item.block.streaming === true) hasRunningThinking = true;
      if (item.block.durationMs !== undefined) totalDurationMs += item.block.durationMs;
      if (item.block.startedAt !== undefined) {
        earliestThinkingStart = earliestThinkingStart === undefined
          ? item.block.startedAt : Math.min(earliestThinkingStart, item.block.startedAt);
      }
      continue;
    }
    if (item.kind === "toolCall") {
      const { block } = item;
      toolCount++;
      toolCounts.set(block.name, (toolCounts.get(block.name) ?? 0) + 1);
      const run = toolRuns.get(block.id);
      const status = run?.status ?? (item.aborted ? "stopped" : block.partialJson !== undefined ? "running" : "done");
      if (status === "running") {
        const args = run?.args && Object.keys(run.args).length > 0 ? run.args : block.arguments;
        const summary = summarizeToolArgs(block.name, args);
        runningTools.push({ name: block.name, text: summary.text, mono: summary.mono });
      } else if (status === "error") {
        errorCount++;
      }
      if (run?.durationMs !== undefined) totalDurationMs += run.durationMs;
      if (status === "done" && run?.backgroundTaskId && !seenBgIds.has(run.backgroundTaskId)) {
        const bg = activeBackgroundTasks.get(run.backgroundTaskId);
        if (bg) {
          seenBgIds.add(run.backgroundTaskId);
          activeBgTasks.push(bg);
        }
      }
      if (status === "done" && run?.spawnedSubagentRef && !seenSubRefs.has(run.spawnedSubagentRef)) {
        const sub = subagentsByRef.get(run.spawnedSubagentRef);
        if (sub && (sub.status === "starting" || sub.status === "running")) {
          seenSubRefs.add(run.spawnedSubagentRef);
          activeSubagentCount++;
        }
      }
      continue;
    }
    const { msg } = item;
    const d = msg.details;
    if (msg.customType === "subagent-result" && typeof d?.text === "string" && d.text.trim()) {
      subagentResults++;
      if (d.status === "error") errorCount++;
    } else if (msg.customType === "background-task-event" && ((d?.kind === "bash" && d.event === "exit") || (d?.kind === "monitor" && (d.event === "stdout" || d.event === "ended")))) {
      bgEvents++;
      if (d.status === "failed" || d.status === "error") errorCount++;
    } else if (msg.customType === "agent-message" && typeof d?.from === "string" && d.from && typeof d.text === "string") {
      const fromName = typeof d.fromName === "string" ? d.fromName.trim() : "";
      const label = fromName || d.from;
      if (!peerSenders.includes(label)) peerSenders.push(label);
    } else {
      otherEvents++;
    }
  }

  const headParts: string[] = [];
  if (peerSenders.length > 0) headParts.push(`from ${peerSenders[0]}${peerSenders.length > 1 ? ` +${peerSenders.length - 1}` : ""}`);
  if (subagentResults > 0) headParts.push(`${subagentResults} ${subagentResults === 1 ? "subagent" : "subagents"}`);
  if (bgEvents > 0) headParts.push(`${bgEvents} bg ${bgEvents === 1 ? "event" : "events"}`);

  let detail = "";
  if (toolCount > 0) {
    if (toolCounts.size === 1) {
      const [[onlyTool]] = [...toolCounts.entries()];
      headParts.push(`${toolCount} ${onlyTool}`);
    } else {
      headParts.push(`${toolCount} ${toolCount === 1 ? "call" : "calls"}`);
      const sorted = [...toolCounts.entries()].sort((a, b) => b[1] - a[1]);
      detail = sorted.slice(0, 3).map(([name, count]) => `${count} ${name}`).join(", ");
      if (sorted.length > 3) detail += `, +${sorted.length - 3}`;
    }
  } else if (otherEvents > 0 && headParts.length === 0) {
    headParts.push(`${otherEvents} ${otherEvents === 1 ? "event" : "events"}`);
  }

  return {
    headline: headParts.join(" · ") || "Thinking",
    detail,
    toolCount,
    errorCount,
    totalDurationMs,
    earliestThinkingStart,
    hasRunningThinking,
    runningTools,
    activeBgTasks,
    activeSubagentCount,
  };
}

export function getIdleAsyncActivity(
  state: Pick<SessionState, "backgroundTasks" | "subagents" | "exited" | "lifecycle">,
): { label: string; startedAt: number } | null {
  if (state.exited || state.lifecycle === "archived") return null;
  const runningSubagents = state.subagents.filter((a) => a.status === "starting" || a.status === "running");
  const bgCount = state.backgroundTasks.length;
  const subCount = runningSubagents.length;
  if (bgCount === 0 && subCount === 0) return null;

  const parts: string[] = [];
  if (subCount > 0) parts.push(`${subCount} ${subCount === 1 ? "agent" : "agents"}`);
  if (bgCount > 0) parts.push(`${bgCount} bg`);
  let startedAt = Number.POSITIVE_INFINITY;
  for (const t of state.backgroundTasks) {
    if (Number.isFinite(t.startedAt) && t.startedAt > 0) startedAt = Math.min(startedAt, t.startedAt);
  }
  for (const a of runningSubagents) {
    const t = a.runStartedAt ?? a.startedAt;
    if (Number.isFinite(t) && t > 0) startedAt = Math.min(startedAt, t);
  }
  return {
    label: `Waiting · ${parts.join(", ")} running`,
    startedAt: Number.isFinite(startedAt) ? startedAt : Date.now(),
  };
}

const WorklogGroup = memo(function WorklogGroup({
  items, isLive, runStartedAt, fallbackLiveTool, toolRuns, activeBackgroundTasks, subagentsByRef, onOpenSubagent, onPreviewImage,
}: {
  items: WorklogItem[]; isLive: boolean; runStartedAt: number | null; fallbackLiveTool?: string;
  toolRuns: ToolRuns; activeBackgroundTasks: ActiveBackgroundTasks; subagentsByRef: SubagentsByRef;
  onOpenSubagent?: OpenSubagent; onPreviewImage: OpenImagePreview;
}) {
  const [open, setOpen] = useState(false);
  const summary = summarizeWorklog(items, toolRuns, activeBackgroundTasks, subagentsByRef);
  const effectiveLive = isLive || summary.runningTools.length > 0 || summary.hasRunningThinking;
  const hasLiveAsync = summary.activeBgTasks.length > 0 || summary.activeSubagentCount > 0;
  const liveStartedAt = runStartedAt ?? summary.earliestThinkingStart;
  const liveElapsedMs = useLiveElapsed(effectiveLive && liveStartedAt !== undefined, liveStartedAt);
  const singleBg = summary.activeBgTasks.length === 1 ? summary.activeBgTasks[0] : undefined;
  const bgElapsedMs = useLiveElapsed(Boolean(singleBg), singleBg?.startedAt);

  const dotClass = effectiveLive || hasLiveAsync ? "dot-running" : summary.errorCount > 0 ? "dot-warning" : "dot-done";
  const metaText = effectiveLive
    ? (liveStartedAt !== undefined ? formatElapsed(liveElapsedMs) : undefined)
    : formatDuration(summary.totalDurationMs) || undefined;

  let liveStep: ComponentChildren = null;
  if (effectiveLive) {
    if (summary.runningTools.length > 1) {
      const first = summary.runningTools[0]!;
      liveStep = (
        <span class="worklog-live-step">
          <span class="worklog-live-tool">Running {summary.runningTools.length} tools</span>
          {first.text && <span class={first.mono ? "tool-arg-mono" : undefined}>{first.text}</span>}
        </span>
      );
    } else if (summary.runningTools.length === 1) {
      const cur = summary.runningTools[0]!;
      liveStep = (
        <span class="worklog-live-step">
          <span class="worklog-live-tool">{cur.name}</span>
          {cur.text && <span class={cur.mono ? "tool-arg-mono" : undefined}>{cur.text}</span>}
        </span>
      );
    } else if (summary.hasRunningThinking) {
      liveStep = <span class="worklog-live-step">Thinking...</span>;
    } else if (fallbackLiveTool) {
      liveStep = <span class="worklog-live-step"><span class="worklog-live-tool">{fallbackLiveTool}</span></span>;
    }
  }

  return (
    <div class={`worklog-group ${open ? "card-open" : ""}${effectiveLive ? " worklog-live" : ""}`}>
      <button type="button" class="card-toggle worklog-summary" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <span class={`tool-dot ${dotClass}`} aria-hidden={effectiveLive || hasLiveAsync || undefined} />
        <span class="worklog-label">
          {effectiveLive
            ? <><strong>Working</strong>{summary.headline && summary.headline !== "Thinking" ? ` · ${summary.headline}` : ""}</>
            : <strong>{summary.headline}</strong>}
        </span>
        {effectiveLive ? liveStep : summary.detail && <span class="worklog-detail">{summary.detail}</span>}
        <span class="card-right">
          {summary.activeSubagentCount > 0 && (
            <span class="worklog-badge worklog-badge-sub">
              {summary.activeSubagentCount} {summary.activeSubagentCount === 1 ? "agent" : "agents"} live
            </span>
          )}
          {summary.activeBgTasks.length > 0 && (
            <span class="worklog-badge worklog-badge-live">
              {singleBg ? `bg · ${formatElapsed(bgElapsedMs)}` : `${summary.activeBgTasks.length} bg live`}
            </span>
          )}
          {summary.errorCount > 0 && (
            <span class="worklog-badge worklog-badge-err">{summary.errorCount} err</span>
          )}
          {metaText && <span class="tool-meta">{metaText}</span>}
          <ChevronIcon open={open} />
        </span>
      </button>
      {open && (
        <div class="worklog-items">
          {items.map((item) => {
            if (item.kind === "thinking") {
              return (
                <ThinkingCard
                  key={item.key} thinking={item.block.thinking} redacted={item.block.redacted}
                  startedAt={item.block.startedAt} durationMs={item.block.durationMs} streaming={item.block.streaming}
                />
              );
            }
            if (item.kind === "toolCall") {
              const run = toolRuns.get(item.block.id);
              const bg = run?.status === "done" && run.backgroundTaskId ? activeBackgroundTasks.get(run.backgroundTaskId) : undefined;
              const sub = run?.status === "done" && run.spawnedSubagentRef ? subagentsByRef.get(run.spawnedSubagentRef) : undefined;
              return (
                <ToolCallCard
                  key={item.key} block={item.block} run={run} activeBackgroundTask={bg}
                  subagent={sub} onOpenSubagent={onOpenSubagent} onPreviewImage={onPreviewImage} aborted={item.aborted}
                />
              );
            }
            return <CustomMessageCard key={item.key} msg={item.msg} subagentsByRef={subagentsByRef} onOpenSubagent={onOpenSubagent} />;
          })}
        </div>
      )}
    </div>
  );
}, (prev, next) => {
  if (
    prev.isLive !== next.isLive
    || prev.onPreviewImage !== next.onPreviewImage
    || prev.onOpenSubagent !== next.onOpenSubagent
    || (next.isLive && (prev.runStartedAt !== next.runStartedAt || prev.fallbackLiveTool !== next.fallbackLiveTool))
  ) return false;
  if (prev.items.length !== next.items.length) return false;
  for (let i = 0; i < prev.items.length; i++) {
    const a = prev.items[i]!;
    const b = next.items[i]!;
    if (a.kind !== b.kind || a.key !== b.key) return false;
    if (a.kind === "thinking" && b.kind === "thinking") {
      if (a.block.thinking !== b.block.thinking || a.block.streaming !== b.block.streaming || a.block.durationMs !== b.block.durationMs || a.block.startedAt !== b.block.startedAt) return false;
    } else if (a.kind === "toolCall" && b.kind === "toolCall") {
      if (a.block !== b.block || a.aborted !== b.aborted) return false;
    } else if (a.kind === "custom" && b.kind === "custom") {
      if (a.msg !== b.msg) return false;
    }
  }
  if (prev.toolRuns === next.toolRuns && prev.activeBackgroundTasks === next.activeBackgroundTasks && prev.subagentsByRef === next.subagentsByRef) {
    return true;
  }
  return next.items.every((item) => {
    if (item.kind === "toolCall") {
      const prevRun = prev.toolRuns.get(item.block.id);
      const nextRun = next.toolRuns.get(item.block.id);
      if (prevRun !== nextRun) return false;
      const bgId = nextRun?.backgroundTaskId;
      if (bgId && prev.activeBackgroundTasks.get(bgId) !== next.activeBackgroundTasks.get(bgId)) return false;
      const subRef = nextRun?.spawnedSubagentRef;
      if (subRef && prev.subagentsByRef.get(subRef) !== next.subagentsByRef.get(subRef)) return false;
    } else if (item.kind === "custom" && item.msg.customType === "subagent-result") {
      const ref = typeof item.msg.details?.ref === "string" ? item.msg.details.ref : "";
      if (ref && prev.subagentsByRef.get(ref) !== next.subagentsByRef.get(ref)) return false;
    }
    return true;
  });
});

function UserMessageBody({ skill, text, textClass = "user-text" }: {
  skill: SkillBlock | null; text: string; textClass?: string;
}) {
  const [open, setOpen] = useState(false);
  if (!skill) return text ? <div class={textClass}>{text}</div> : null;
  return (
    <div class={`user-skill-message ${open ? "user-skill-open" : ""}`}>
      <div class="user-skill-lead">
        <button type="button" class="user-skill-chip" title={skill.location} aria-expanded={open} onClick={() => setOpen((v) => !v)}>
          <span class="user-skill-name"><span class="user-skill-slash" aria-hidden="true">/</span>{skill.name}</span>
          <span class="user-skill-chevron" aria-hidden="true"><ChevronIcon open={open} /></span>
        </button>
        {text && <span class={textClass}>{text}</span>}
      </div>
      {open && (
        <div class="user-skill-drawer">
          <div class="user-skill-path" title={skill.location}>{skill.location}</div>
          <div class="user-skill-content"><MarkdownBlock text={skill.content} /></div>
        </div>
      )}
    </div>
  );
}

const MessageFiles = ({ files }: { files: readonly AttachedFileBlock[] }) => files.length === 0 ? null : (
  <div class="user-files">
    {files.map((file, idx) => (
      <details class="user-file-card" key={`${file.name}-${idx}`}>
        <summary class="user-file-summary"><FileIcon size={13} /><span class="user-file-name">{file.name}</span></summary>
        <pre class="user-file-content">{file.content}</pre>
      </details>
    ))}
  </div>
);

export function buildCompactionSummaryLinks(messages: readonly AgentMessage[], baseId: string): {
  summaryIds: Map<number, string>;
  pointTargets: Map<number, string>;
} {
  const summaryIds = new Map<number, string>();
  const pointTargets = new Map<number, string>();
  let latestSummaryId: string | undefined;
  for (let i = 0; i < messages.length; i++) {
    const role = messages[i]?.role;
    if (role === "compactionSummary") {
      const id = `${baseId}-${i}`;
      summaryIds.set(i, id);
      latestSummaryId = id;
    } else if (role === "compactionPoint" && latestSummaryId) {
      pointTargets.set(i, latestSummaryId);
    }
  }
  return { summaryIds, pointTargets };
}

function MessageItemView({
  msg, models, onPreviewImage,
  summaryRevealNonce, compactionSummaryId, targetSummaryId, onJumpToSummary,
}: {
  msg: AgentMessage; models: readonly PiModel[];
  onPreviewImage: OpenImagePreview; summaryRevealNonce: number; compactionSummaryId?: string;
  targetSummaryId?: string; onJumpToSummary: (targetId: string) => void;
}) {
  if (msg.role === "system" || msg.role === "toolResult" || msg.role === "assistant" || msg.role === "custom") return null;
  if (msg.role === "modelChange") {
    const label = formatModelDisplayName(msg, models);
    return (
      <div class="model-change-divider" role="separator" aria-label={`Model changed to ${label}`}>
        <span class="model-change-label" title={msg.provider ? `${msg.provider}/${msg.modelId}` : msg.modelId}>{label}</span>
      </div>
    );
  }
  if (msg.role === "user") {
    const parsed = parseUserMessage(extractTextOnly(msg.content));
    return (
      <div class="msg msg-user">
        <div class="user-bubble">
          <MessageImages images={extractImages(msg.content)} alt="attached image" onPreviewImage={onPreviewImage} />
          <MessageFiles files={parsed.files} />
          <UserMessageBody skill={parsed.skill} text={parsed.text} />
        </div>
      </div>
    );
  }
  if (msg.role === "compactionSummary") {
    return (
      <CollapsibleCard
        id={compactionSummaryId} className="compaction-divider" headerClassName="compaction-summary"
        header="Compaction summary" meta={msg.tokensBefore > 0 ? `${formatTokens(msg.tokensBefore)} tokens` : undefined}
        openSignal={summaryRevealNonce}
      >
        <div class="compaction-body"><MarkdownBlock text={msg.summary} /></div>
      </CollapsibleCard>
    );
  }
  if (msg.role === "compactionPoint") {
    const label = msg.tokensBefore > 0 ? `Context compacted (${formatTokens(msg.tokensBefore)} tokens)` : "Context compacted";
    return (
      <div class="compaction-point-divider" role="separator" aria-label={label}>
        {targetSummaryId ? (
          <button type="button" class="compaction-point-link" title="Jump to compaction summary" onClick={() => onJumpToSummary(targetSummaryId)}>
            <span class="compaction-point-label">{label}</span><span class="compaction-point-jump" aria-hidden="true">Summary ↑</span>
          </button>
        ) : <span class="compaction-point-label">{label}</span>}
      </div>
    );
  }
  if (msg.role === "branchSummary") {
    return (
      <CollapsibleCard className="compaction-divider" headerClassName="compaction-summary" header="Branch summary">
        <div class="compaction-body"><MarkdownBlock text={msg.summary} /></div>
      </CollapsibleCard>
    );
  }
  if (msg.role === "bashExecution") {
    return (
      <CollapsibleCard
        className="tool-card tool-done" headerClassName="tool-summary"
        header={<><span class={`tool-dot ${msg.exitCode === 0 ? "dot-done" : "dot-error"}`} /><span class="tool-name">!</span><span class="tool-arg tool-arg-mono">{msg.command}</span></>}
        meta={`exit ${msg.exitCode ?? "?"}`}
      >
        {msg.output && <div class="tool-panel"><ToolIoRow label="OUT" className="tool-io-out"><pre class="tool-pre">{msg.output}</pre></ToolIoRow></div>}
      </CollapsibleCard>
    );
  }
  return null;
}

const MessageItem = memo(MessageItemView, (prev, next) => {
  if (prev.msg !== next.msg || prev.onPreviewImage !== next.onPreviewImage) return false;
  if (prev.msg.role === "modelChange") return prev.models === next.models;
  if (prev.msg.role === "compactionSummary") return prev.summaryRevealNonce === next.summaryRevealNonce && prev.compactionSummaryId === next.compactionSummaryId;
  if (prev.msg.role === "compactionPoint") return prev.targetSummaryId === next.targetSummaryId && prev.onJumpToSummary === next.onJumpToSummary;
  return true;
});

const AssistantTextItem = memo(function AssistantTextItem({ text, actionsText }: { text: string; actionsText?: string }) {
  return (
    <div class="msg msg-assistant">
      <div class="assistant-text-row"><span class="tool-dot dot-neutral text-dot" /><MarkdownBlock text={text} /></div>
      {actionsText && <AssistantMessageActions text={actionsText} />}
    </div>
  );
});

const AssistantStatusItem = memo(function AssistantStatusItem({ aborted, errorMessage }: { aborted: boolean; errorMessage?: string }) {
  return (
    <div class="msg msg-assistant">
      {aborted ? <div class="msg-aborted">Stopped</div> : errorMessage && <div class="msg-error">{errorMessage}</div>}
    </div>
  );
});

const StandaloneCustomItem = memo(function StandaloneCustomItem({ msg, subagentsByRef, onOpenSubagent }: {
  msg: CustomAgentMessage; subagentsByRef: SubagentsByRef; onOpenSubagent?: OpenSubagent;
}) {
  return <CustomMessageCard msg={msg} subagentsByRef={subagentsByRef} onOpenSubagent={onOpenSubagent} />;
});

export function Transcript({ state, innerRef, scrollContainerRef, onBeforeProgrammaticScroll, onPreviewImage }: {
  state: SessionState; innerRef: RefObject<HTMLDivElement>; scrollContainerRef: RefObject<HTMLDivElement>;
  onBeforeProgrammaticScroll: () => void; onPreviewImage: OpenImagePreview;
}) {
  const client = useSessionClient();
  const { loaded, messages, models, streamingMsg, toolRuns, subagents, backgroundTasks, runStartedAt, isCompacting, queuedPrompts, pendingSend, errorMsg, exited } = state;
  const activeBackgroundTasks = useMemo(() => new Map(backgroundTasks.map((t) => [t.id, t])), [backgroundTasks]);
  const subagentsByRef = useMemo(() => new Map(subagents.map((a) => [a.ref, a])), [subagents]);
  const entries = useMemo(() => buildTranscriptEntries(messages, streamingMsg), [messages, streamingMsg]);
  const compactionBaseId = `pi-compaction-summary-${useId()}`;
  const { summaryIds, pointTargets } = useMemo(() => buildCompactionSummaryLinks(messages, compactionBaseId), [messages, compactionBaseId]);
  const [revealRequest, setRevealRequest] = useState<{ id: string; nonce: number } | null>(null);
  const summaryScrollId = useRef(0);

  const handleJumpToSummary = useCallback((targetId: string) => {
    onBeforeProgrammaticScroll();
    setRevealRequest((prev) => ({ id: targetId, nonce: (prev?.nonce ?? 0) + 1 }));
    const scrollId = ++summaryScrollId.current;
    const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
    requestAnimationFrame(() => {
      if (scrollId !== summaryScrollId.current) return;
      const escapedId = typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(targetId) : targetId;
      const target = innerRef.current?.querySelector<HTMLElement>(`#${escapedId}`);
      if (!target) return;
      void scrollIntoViewAsync(target, { behavior: reducedMotion ? "auto" : "smooth", block: "start" }, scrollContainerRef.current).then(() => {
        if (scrollId !== summaryScrollId.current || !target.isConnected) return;
        target.querySelector<HTMLButtonElement>("button.card-toggle")?.focus({ preventScroll: true });
        if (!reducedMotion) {
          target.classList.remove("is-highlighted");
          void target.offsetWidth;
          target.classList.add("is-highlighted");
          target.addEventListener("animationend", () => target.classList.remove("is-highlighted"), { once: true });
        }
      });
    });
  }, [innerRef, onBeforeProgrammaticScroll, scrollContainerRef]);

  const isRunActive = state.isStreaming && !state.turnFinished;
  const lastEntry = entries.at(-1);
  const trailingLiveWorklog = lastEntry?.kind === "worklog" && (lastEntry.isLive || isRunActive);
  const activityLabel = getActivityLabel(state);
  const idleAsync = !activityLabel ? getIdleAsyncActivity(state) : null;
  const showActiveRow = Boolean(activityLabel && runStartedAt !== null && (isCompacting || !trailingLiveWorklog));
  const fallbackLiveTool = state.subagentView?.currentTool;

  return (
    <div class="messages-inner" ref={innerRef}>
      {!loaded && !errorMsg && !exited && <div class="empty-hint">Loading session...</div>}
      {loaded && messages.length === 0 && !streamingMsg && !pendingSend && (
        <div class="empty-hint">
          {state.subagentView
            ? (state.isStreaming ? "Waiting for subagent output..." : "No messages recorded.")
            : "Type a prompt below to start."}
        </div>
      )}
      {entries.map((entry, idx) => {
        const isLast = idx === entries.length - 1;
        if (entry.kind === "message") {
          const compactionSummaryId = summaryIds.get(entry.index);
          const summaryRevealNonce = compactionSummaryId && revealRequest?.id === compactionSummaryId ? revealRequest.nonce : 0;
          return (
            <MessageItem
              key={entry.key} msg={entry.msg} models={models} onPreviewImage={onPreviewImage}
              compactionSummaryId={compactionSummaryId} summaryRevealNonce={summaryRevealNonce}
              targetSummaryId={pointTargets.get(entry.index)} onJumpToSummary={handleJumpToSummary}
            />
          );
        }
        if (entry.kind === "assistantText") {
          return <AssistantTextItem key={entry.key} text={entry.text} actionsText={entry.actionsText} />;
        }
        if (entry.kind === "assistantStatus") {
          return <AssistantStatusItem key={entry.key} aborted={entry.aborted} errorMessage={entry.errorMessage} />;
        }
        if (entry.kind === "thinking") {
          return (
            <ThinkingCard
              key={entry.key} thinking={entry.block.thinking} redacted={entry.block.redacted}
              startedAt={entry.block.startedAt} durationMs={entry.block.durationMs} streaming={entry.block.streaming}
            />
          );
        }
        if (entry.kind === "custom") {
          return <StandaloneCustomItem key={entry.key} msg={entry.msg} subagentsByRef={subagentsByRef} onOpenSubagent={client.openSubagent} />;
        }
        const groupLive = entry.isLive || (isLast && isRunActive);
        return (
          <WorklogGroup
            key={entry.key} items={entry.items} isLive={groupLive}
            runStartedAt={groupLive ? runStartedAt : null}
            fallbackLiveTool={groupLive ? fallbackLiveTool : undefined}
            toolRuns={toolRuns} activeBackgroundTasks={activeBackgroundTasks}
            subagentsByRef={subagentsByRef} onOpenSubagent={client.openSubagent}
            onPreviewImage={onPreviewImage}
          />
        );
      })}
      <div class="activity-slot">
        {showActiveRow && activityLabel && runStartedAt !== null
          ? <ActivityRow label={activityLabel} startedAt={runStartedAt} />
          : idleAsync && <ActivityRow label={idleAsync.label} startedAt={idleAsync.startedAt} />}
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
                  <button type="button" class="queued-cancel" title="Cancel queued message" aria-label="Cancel queued message"
                    onClick={() => client.sendAction({ type: "cancel_steer", id: item.id })}>
                    <CloseIcon size={11} />
                  </button>
                </div>
              </div>
            );
          })}
          {!isCompacting && (
            <div class="queued-actions">
              <button type="button" class="queued-send-now" title="Interrupt current run and send queued messages now"
                aria-label="Send now" onClick={() => client.sendAction({ type: "send_steer_now" })}>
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
            <div class="user-sending-meta"><span class="tool-dot dot-running" aria-hidden="true" /><span>Sending...</span></div>
          </div>
        </div>
      )}
      {errorMsg && <div class="error-banner">{errorMsg}</div>}
      {exited && <div class="error-banner">{exited}</div>}
    </div>
  );
}
