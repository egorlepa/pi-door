import type { LanguageFn } from "highlight.js";
import hljs from "highlight.js/lib/core";
import { Marked, Renderer } from "marked";
import type { ComponentChildren, RefObject } from "preact";
import { memo } from "preact/compat";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { parseUserMessage, type AttachedFileBlock, type SkillBlock } from "../shared/attached-files";
import { isAllowedExternalUrl } from "../shared/client";
import type {
  AgentListResult, AgentMessage, AgentSendResult, AssistantAgentMessage, AssistantBlock,
  BackgroundTaskItem, ImageContent, PiModel, ToolCallBlock, ToolExecutionState,
} from "../shared/protocol";
import {
  extractImages, extractTextOnly, formatDuration, formatElapsed, formatModelDisplayName, formatTokens,
  getActivityLabel, imageSrc, summarizeCustomEvent, summarizeToolArgs, type SessionState, type ToolRuns,
} from "../shared/session-state";
import { copyText, openExternalUrl, saveMarkdown } from "./browser-actions";
import { PreviewableImage, type OpenImagePreview } from "./composer";
import { attachLightDismissFallback } from "./dialog";
import { CHECK_ICON_HTML, CheckIcon, CloseIcon, COPY_ICON_HTML, CopyIcon, ERROR_ICON_HTML, FileIcon } from "./icons";
import { useSessionClient, useViewActive } from "./session-client";
import { TranscriptConnectors } from "./transcript-connectors";

const HTML_ESCAPE: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const escapeHtml = (raw: string): string => raw.replace(/[&<>"']/g, (c) => HTML_ESCAPE[c]);

const LANGUAGE_LOADERS: Record<string, () => Promise<{ default: LanguageFn }>> = {
  xml: () => import("highlight.js/lib/languages/xml"),
  bash: () => import("highlight.js/lib/languages/bash"),
  c: () => import("highlight.js/lib/languages/c"),
  cpp: () => import("highlight.js/lib/languages/cpp"),
  csharp: () => import("highlight.js/lib/languages/csharp"),
  css: () => import("highlight.js/lib/languages/css"),
  markdown: () => import("highlight.js/lib/languages/markdown"),
  diff: () => import("highlight.js/lib/languages/diff"),
  ruby: () => import("highlight.js/lib/languages/ruby"),
  go: () => import("highlight.js/lib/languages/go"),
  graphql: () => import("highlight.js/lib/languages/graphql"),
  ini: () => import("highlight.js/lib/languages/ini"),
  java: () => import("highlight.js/lib/languages/java"),
  javascript: () => import("highlight.js/lib/languages/javascript"),
  json: () => import("highlight.js/lib/languages/json"),
  kotlin: () => import("highlight.js/lib/languages/kotlin"),
  less: () => import("highlight.js/lib/languages/less"),
  lua: () => import("highlight.js/lib/languages/lua"),
  makefile: () => import("highlight.js/lib/languages/makefile"),
  perl: () => import("highlight.js/lib/languages/perl"),
  objectivec: () => import("highlight.js/lib/languages/objectivec"),
  php: () => import("highlight.js/lib/languages/php"),
  "php-template": () => import("highlight.js/lib/languages/php-template"),
  plaintext: () => import("highlight.js/lib/languages/plaintext"),
  python: () => import("highlight.js/lib/languages/python"),
  "python-repl": () => import("highlight.js/lib/languages/python-repl"),
  r: () => import("highlight.js/lib/languages/r"),
  rust: () => import("highlight.js/lib/languages/rust"),
  scss: () => import("highlight.js/lib/languages/scss"),
  shell: () => import("highlight.js/lib/languages/shell"),
  sql: () => import("highlight.js/lib/languages/sql"),
  swift: () => import("highlight.js/lib/languages/swift"),
  yaml: () => import("highlight.js/lib/languages/yaml"),
  typescript: () => import("highlight.js/lib/languages/typescript"),
  vbnet: () => import("highlight.js/lib/languages/vbnet"),
  wasm: () => import("highlight.js/lib/languages/wasm"),
};

const LANGUAGE_ALIASES: Record<string, string> = {};
for (const entry of [
  "xml:html xhtml rss atom xjb xsd xsl plist wsf svg", "bash:sh zsh",
  "cpp:cc c++ h++ hpp h hh hxx cxx", "csharp:cs c#", "markdown:md mkdown mkd", "diff:patch",
  "ruby:rb gemspec podspec thor irb", "go:golang", "graphql:gql", "ini:toml", "java:jsp",
  "javascript:js jsx mjs cjs", "json:jsonc json5", "kotlin:kt kts ktm ktx", "lua:pluto",
  "makefile:mk mak make", "perl:pl pm", "objectivec:mm objc obj-c obj-c++ objective-c++",
  "plaintext:text txt", "python:py gyp ipython", "python-repl:pycon", "rust:rs",
  "shell:console shellsession", "yaml:yml", "typescript:ts tsx mts cts", "vbnet:vb",
]) {
  const [target, list] = entry.split(":");
  for (const alias of list.split(" ")) LANGUAGE_ALIASES[alias] = target;
}

function resolveLanguage(raw: string): string | undefined {
  const lower = raw.toLowerCase();
  if (Object.hasOwn(LANGUAGE_LOADERS, lower)) return lower;
  return Object.hasOwn(LANGUAGE_ALIASES, lower) ? LANGUAGE_ALIASES[lower] : undefined;
}

const languagePromises = new Map<string, Promise<boolean>>();
const languageListeners = new Map<string, Set<() => void>>();

function subscribeLanguage(lang: string, listener: () => void): () => void {
  let set = languageListeners.get(lang);
  if (!set) languageListeners.set(lang, set = new Set());
  set.add(listener);
  return () => {
    set!.delete(listener);
    if (set!.size === 0) languageListeners.delete(lang);
  };
}

function ensureLanguage(lang: string): void {
  if (hljs.getLanguage(lang) || languagePromises.has(lang)) return;
  const loader = Object.hasOwn(LANGUAGE_LOADERS, lang) ? LANGUAGE_LOADERS[lang] : undefined;
  if (!loader) return;
  const promise = loader()
    .then((mod) => {
      if (!hljs.getLanguage(lang)) hljs.registerLanguage(lang, mod.default ?? (mod as unknown as LanguageFn));
      const listeners = languageListeners.get(lang);
      if (listeners) {
        languageListeners.delete(lang);
        for (const listener of listeners) listener();
      }
      return true;
    })
    .catch(() => { languagePromises.delete(lang); return false; });
  languagePromises.set(lang, promise);
}

const HIGHLIGHT_CACHE_LIMIT = 256;
const highlightCache = new Map<string, string>();

function highlightCached(text: string, canonical: string): string {
  const key = `${canonical}\0${text}`;
  const cached = highlightCache.get(key);
  if (cached !== undefined) {
    highlightCache.delete(key);
    highlightCache.set(key, cached);
    return cached;
  }
  const value = hljs.highlight(text, { language: canonical, ignoreIllegals: true }).value;
  if (highlightCache.size >= HIGHLIGHT_CACHE_LIMIT) {
    const oldest = highlightCache.keys().next().value;
    if (oldest !== undefined) highlightCache.delete(oldest);
  }
  highlightCache.set(key, value);
  return value;
}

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
const NATIVE_SANITIZER_CONFIG = {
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

type SanitizerElement = Element & { setHTML?: (input: string, options?: { sanitizer?: unknown }) => void };
type DomPurifyLike = { sanitize(dirty: string, cfg: typeof DOMPURIFY_CONFIG): string };
let cachedDomPurify: DomPurifyLike | null = null;
let domPurifyPromise: Promise<DomPurifyLike | null> | null = null;
const elementRenderSeq = new WeakMap<HTMLElement, number>();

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
  domPurifyPromise ??= import("dompurify")
    .then((mod) => cachedDomPurify = mod.default)
    .catch(() => { domPurifyPromise = null; return null; });
  void domPurifyPromise.then((purify) => {
    if (!purify || elementRenderSeq.get(el) !== seq || !el.isConnected) return;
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
    if (!/^[^:/?#]+:\d+(?::\d+)?(?:-\d+(?::\d+)?)?$/.test(href)) return undefined;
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
    if (!link) return escapeHtml(renderer.parser.parseInline(tokens, renderer.parser.textRenderer));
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
      if (hljs.getLanguage(canonical)) {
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

const MarkdownBlock = memo(function MarkdownBlock({ text }: { text: string }) {
  const client = useSessionClient();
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
      if (hljs.getLanguage(lang)) alreadyLoaded = true;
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
    action.type === "open_external" ? openExternalUrl(action.href) : client.openFile?.(action.href);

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

const ToolCallCard = memo(function ToolCallCard({ block, run, activeBackgroundTask, onPreviewImage, aborted = false }: {
  block: ToolCallBlock; run?: ToolExecutionState; activeBackgroundTask?: BackgroundTaskItem;
  onPreviewImage: OpenImagePreview; aborted?: boolean;
}) {
  const args = run?.args && Object.keys(run.args).length > 0 ? run.args : block.arguments;
  const summary = summarizeToolArgs(block.name, args);
  const status = run?.status ?? (aborted ? "stopped" : block.partialJson !== undefined ? "running" : "done");
  const completed = status === "done" ? run : undefined;
  const isBg = Boolean(activeBackgroundTask);
  const bgElapsedMs = useLiveElapsed(isBg, activeBackgroundTask?.startedAt);
  const connectorStart = completed?.backgroundTaskId ? `task:${completed.backgroundTaskId}`
    : completed?.spawnedSubagentRef ? `subagent:${completed.spawnedSubagentRef}` : undefined;
  const connectorEvent = completed?.agentSend ? `subagent:${completed.agentSend.to}` : undefined;
  const metaText = isBg ? `bg · ${formatElapsed(bgElapsedMs)}`
    : status === "done" ? formatDuration(run?.durationMs) || undefined : status;

  return (
    <CollapsibleCard
      className={`tool-card tool-${status}${isBg ? " tool-bg-running" : ""}`} headerClassName="tool-summary"
      header={<>
        <span class={`tool-dot ${isBg ? "dot-running" : `dot-${status}`}`} data-connector-start={connectorStart} data-connector-event={connectorEvent} />
        <span class="tool-name">{block.name}</span>
        {summary.text && <span class={`tool-arg ${summary.mono ? "tool-arg-mono" : ""}`}>{summary.text}</span>}
      </>}
      meta={metaText}
    >
      <div class="tool-panel">
        <ToolArguments args={args} partialJson={block.partialJson} />
        {run && <ToolOutput run={run} onPreviewImage={onPreviewImage} />}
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

const AssistantMessageView = memo(function AssistantMessageView({
  msg, toolRuns, activeBackgroundTasks, onPreviewImage, streaming = false,
}: {
  msg: AssistantAgentMessage; toolRuns: ToolRuns; activeBackgroundTasks: ActiveBackgroundTasks;
  onPreviewImage: OpenImagePreview; streaming?: boolean;
}) {
  const isAborted = msg.stopReason === "aborted";
  const rendered = groupAssistantBlocks(msg.content).map(({ index: idx, block }) => {
    if (block.type === "thinking") {
      return <ThinkingCard key={`t-${idx}`} thinking={block.thinking} redacted={block.redacted} startedAt={block.startedAt} durationMs={block.durationMs} streaming={block.streaming} />;
    }
    if (block.type === "text") {
      return <div key={`txt-${idx}`} class="assistant-text-row"><span class="tool-dot dot-neutral text-dot" /><MarkdownBlock text={block.text} /></div>;
    }
    if (block.type === "toolCall") {
      const run = toolRuns.get(block.id);
      const bg = run?.status === "done" && run.backgroundTaskId ? activeBackgroundTasks.get(run.backgroundTaskId) : undefined;
      return <ToolCallCard key={block.id || `tc-${idx}`} block={block} run={run} activeBackgroundTask={bg} onPreviewImage={onPreviewImage} aborted={isAborted} />;
    }
    return null;
  }).filter(Boolean);
  if (rendered.length === 0 && !isAborted && !msg.errorMessage) return null;

  const usesTools = msg.stopReason === "toolUse" || msg.content.some((b) => b?.type === "toolCall");
  const text = streaming || usesTools ? "" : msg.content.flatMap((b) => b?.type === "text" && b.text ? [b.text] : []).join("\n\n");
  return (
    <div class="msg msg-assistant">
      {rendered}
      {isAborted ? <div class="msg-aborted">Stopped</div> : msg.errorMessage && <div class="msg-error">{msg.errorMessage}</div>}
      {text.trim() && <AssistantMessageActions text={text} />}
    </div>
  );
});

const formatAgentRef = (ref: string, name: string) => name && name !== ref ? `${name} (${ref})` : ref;

const CustomCard = ({ tone, connectorEvent, title, arg, meta, children }: {
  tone: string; connectorEvent?: string; title: string; arg?: string; meta?: string; children: ComponentChildren;
}) => (
  <CollapsibleCard
    className="tool-card custom-card" headerClassName="tool-summary"
    header={<>
      <span class={`tool-dot dot-${tone}`} data-connector-event={connectorEvent} />
      <span class="tool-name">{title}</span>
      {arg && <span class="tool-arg" title={arg}>{arg}</span>}
    </>}
    meta={meta || undefined}
  >
    {children}
  </CollapsibleCard>
);

const AgentEventBody = ({ entries, children }: { entries: [string, unknown][]; children: ComponentChildren }) => (
  <div class="tool-panel">
    {entries.length > 0 && <ToolIoRow label="META"><ToolArgumentFields entries={entries} /></ToolIoRow>}
    <ToolIoRow label="TEXT">{children}</ToolIoRow>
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
      tone={status === "failed" || status === "error" ? "error" : "event"} connectorEvent={id ? `task:${id}` : undefined}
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

function SubagentResultCard({ details, text }: { details: Record<string, unknown>; text: string }) {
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

  return (
    <CustomCard tone={status === "error" ? "error" : "event"} connectorEvent={ref ? `subagent:${ref}` : undefined}
      title="subagent" arg={name || ref} meta={[status, tokens].filter(Boolean).join(" · ")}>
      <AgentEventBody entries={entries}><div class="tool-output-markdown"><MarkdownBlock text={text} /></div></AgentEventBody>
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

function MessageItemView({
  msg, models, toolRuns, activeBackgroundTasks, onPreviewImage,
  summaryRevealNonce, compactionSummaryId, hasCompactionSummary, onJumpToSummary,
}: {
  msg: AgentMessage; models: readonly PiModel[]; toolRuns: ToolRuns; activeBackgroundTasks: ActiveBackgroundTasks;
  onPreviewImage: OpenImagePreview; summaryRevealNonce: number; compactionSummaryId: string;
  hasCompactionSummary: boolean; onJumpToSummary: () => void;
}) {
  if (msg.role === "system" || msg.role === "toolResult") return null;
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
  if (msg.role === "assistant") {
    return <AssistantMessageView msg={msg} toolRuns={toolRuns} activeBackgroundTasks={activeBackgroundTasks} onPreviewImage={onPreviewImage} />;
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
        {hasCompactionSummary ? (
          <button type="button" class="compaction-point-link" title="Jump to compaction summary" onClick={onJumpToSummary}>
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
  if (msg.role === "custom") {
    if (msg.display === false) return null;
    const d = msg.details;
    if (msg.customType === "background-task-event" && ((d?.kind === "bash" && d.event === "exit") || (d?.kind === "monitor" && (d.event === "stdout" || d.event === "ended")))) {
      return <BackgroundTaskEventCard details={d} />;
    }
    if (msg.customType === "subagent-result" && typeof d?.text === "string" && d.text.trim()) {
      return <SubagentResultCard details={d} text={d.text} />;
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
  return null;
}

const MessageItem = memo(MessageItemView, (prev, next) => {
  if (prev.msg !== next.msg || prev.onPreviewImage !== next.onPreviewImage) return false;
  if (prev.msg.role === "modelChange") return prev.models === next.models;
  if (prev.msg.role === "compactionSummary") return prev.summaryRevealNonce === next.summaryRevealNonce && prev.compactionSummaryId === next.compactionSummaryId;
  if (prev.msg.role === "compactionPoint") return prev.hasCompactionSummary === next.hasCompactionSummary && prev.onJumpToSummary === next.onJumpToSummary;
  if (prev.msg.role !== "assistant") return true;
  if (prev.toolRuns === next.toolRuns && prev.activeBackgroundTasks === next.activeBackgroundTasks) return true;
  return prev.msg.content.every((b) => {
    if (b?.type !== "toolCall") return true;
    const prevRun = prev.toolRuns.get(b.id);
    const nextRun = next.toolRuns.get(b.id);
    if (prevRun !== nextRun) return false;
    const bgId = nextRun?.backgroundTaskId;
    return !bgId || prev.activeBackgroundTasks.get(bgId) === next.activeBackgroundTasks.get(bgId);
  });
});

const MessageHistory = memo(function MessageHistory(props: {
  messages: AgentMessage[]; models: readonly PiModel[]; toolRuns: ToolRuns; activeBackgroundTasks: ActiveBackgroundTasks;
  onPreviewImage: OpenImagePreview; summaryRevealNonce: number; compactionSummaryId: string;
  hasCompactionSummary: boolean; onJumpToSummary: () => void;
}) {
  const { messages, ...rest } = props;
  return <>{messages.map((msg, i) => <MessageItem key={`${msg.timestamp}-${i}`} msg={msg} {...rest} />)}</>;
});

export function Transcript({ state, innerRef, scrollContainerRef, onBeforeProgrammaticScroll, onPreviewImage }: {
  state: SessionState; innerRef: RefObject<HTMLDivElement>; scrollContainerRef: RefObject<HTMLDivElement>;
  onBeforeProgrammaticScroll: () => void; onPreviewImage: OpenImagePreview;
}) {
  const client = useSessionClient();
  const { loaded, messages, models, streamingMsg, toolRuns, backgroundTasks, runStartedAt, isCompacting, queuedPrompts, pendingSend, errorMsg, exited } = state;
  const activeBackgroundTasks = useMemo(() => new Map(backgroundTasks.map((t) => [t.id, t])), [backgroundTasks]);
  const compactionSummaryId = `pi-compaction-summary-${useId()}`;
  const hasCompactionSummary = useMemo(() => messages.some((m) => m.role === "compactionSummary"), [messages]);
  const [summaryRevealNonce, setSummaryRevealNonce] = useState(0);
  const summaryScrollId = useRef(0);

  const handleJumpToSummary = useCallback(() => {
    onBeforeProgrammaticScroll();
    setSummaryRevealNonce((n) => n + 1);
    const scrollId = ++summaryScrollId.current;
    const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
    requestAnimationFrame(() => {
      if (scrollId !== summaryScrollId.current) return;
      const escapedId = typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(compactionSummaryId) : compactionSummaryId;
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
  }, [compactionSummaryId, innerRef, onBeforeProgrammaticScroll, scrollContainerRef]);

  const activityLabel = getActivityLabel(state);
  return (
    <div class="messages-inner" ref={innerRef}>
      <TranscriptConnectors innerRef={innerRef} />
      {!loaded && <div class="empty-hint">Loading session...</div>}
      {loaded && messages.length === 0 && !streamingMsg && !pendingSend && <div class="empty-hint">Type a prompt below to start.</div>}
      <MessageHistory
        messages={messages} models={models} toolRuns={toolRuns} activeBackgroundTasks={activeBackgroundTasks}
        onPreviewImage={onPreviewImage} summaryRevealNonce={summaryRevealNonce} compactionSummaryId={compactionSummaryId}
        hasCompactionSummary={hasCompactionSummary} onJumpToSummary={handleJumpToSummary}
      />
      {streamingMsg && (
        <AssistantMessageView msg={streamingMsg} toolRuns={toolRuns} activeBackgroundTasks={activeBackgroundTasks} onPreviewImage={onPreviewImage} streaming />
      )}
      <div class="activity-slot">{activityLabel && runStartedAt !== null && <ActivityRow label={activityLabel} startedAt={runStartedAt} />}</div>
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
