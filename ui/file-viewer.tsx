import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import { shortenPath } from "../shared/client";
import {
  fileRawUrl, formatFileSize, isMarkdownFileName, languageFromFileName, parentDirectory, relativeToRoot,
  type FileContentResponse,
} from "../shared/files";
import { copyText } from "./browser-actions";
import {
  ensureLanguage, escapeHtml, highlightCached, isLanguageLoaded, resolveLanguage, splitHighlightedLines,
  subscribeLanguage,
} from "./highlight";
import { CheckIcon, CloseIcon, CopyIcon, FileIcon } from "./icons";
import { MarkdownBlock } from "./transcript";

export interface OpenFileTab {
  path: string;
  name: string;
  lineStart?: number;
  lineEnd?: number;
  lineFocusSeq?: number;
  viewMode?: "preview" | "raw";
  loading: boolean;
  data?: FileContentResponse;
  error?: string;
}

export interface FileViewerProps {
  tabs: readonly OpenFileTab[];
  activePath?: string;
  rootPath?: string;
  maximized: boolean;
  onSelectTab(path: string): void;
  onCloseTab(path: string): void;
  onCloseAll(): void;
  onRefresh(path: string): void;
  onSetViewMode(path: string, mode: "preview" | "raw"): void;
  onSelectLineRange(path: string, lineStart: number, lineEnd?: number): void;
  onToggleMaximize(): void;
  onRevealInTree(path: string): void;
  onOpenReference(href: string, baseDir?: string): void;
}

const MAX_HIGHLIGHT_BYTES = 250 * 1024;

const DownloadSvg = () => (
  <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <path d="M8 2.5v7.25m0 0-2.75-2.75M8 9.75l2.75-2.75M2.75 12.25v.5a.75.75 0 0 0 .75.75h9a.75.75 0 0 0 .75-.75v-.5" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" />
  </svg>
);

const RevealSvg = () => (
  <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <path d="M2 4.25A1.25 1.25 0 0 1 3.25 3h3l1.2 1.3h5.3A1.25 1.25 0 0 1 14 5.55v6.2A1.25 1.25 0 0 1 12.75 13h-9.5A1.25 1.25 0 0 1 2 11.75v-7.5Z" stroke="currentColor" stroke-width="1.25" stroke-linejoin="round" />
    <circle cx="8" cy="8.75" r="1.4" fill="currentColor" />
  </svg>
);

const ExpandSvg = ({ expanded }: { expanded: boolean }) => (
  <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    {expanded ? (
      <path d="M6 2.5v3.5H2.5M10 13.5V10h3.5M10 2.5v3.5h3.5M6 13.5V10H2.5" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" />
    ) : (
      <path d="M2.5 6V2.5H6M13.5 10v3.5H10M13.5 6V2.5H10M2.5 10v3.5H6" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" />
    )}
  </svg>
);

const WrapSvg = () => (
  <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <path d="M2.5 4h11M2.5 8h8a2 2 0 1 1 0 4H8.5m0 0 1.75-1.75M8.5 12l1.75 1.75M2.5 12h3" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" />
  </svg>
);

function CodeView({
  path,
  name,
  content,
  lineStart,
  lineEnd,
  lineFocusSeq,
  wrap,
  onSelectLineRange,
}: {
  path: string;
  name: string;
  content: string;
  lineStart?: number;
  lineEnd?: number;
  lineFocusSeq?: number;
  wrap: boolean;
  onSelectLineRange(lineStart: number, lineEnd?: number): void;
}) {
  const [langVersion, setLangVersion] = useState(0);
  const scrollerRef = useRef<HTMLDivElement>(null);

  const canonicalLang = useMemo(() => {
    const hint = languageFromFileName(name);
    return hint ? resolveLanguage(hint) : undefined;
  }, [name]);

  const canHighlight = Boolean(canonicalLang && content.length <= MAX_HIGHLIGHT_BYTES);

  useEffect(() => {
    if (!canHighlight || !canonicalLang) return;
    if (isLanguageLoaded(canonicalLang)) return;
    const unsub = subscribeLanguage(canonicalLang, () => setLangVersion((v) => v + 1));
    ensureLanguage(canonicalLang);
    return unsub;
  }, [canHighlight, canonicalLang]);

  const lines = useMemo(() => {
    void langVersion;
    const normalized = content.replace(/\r\n/g, "\n");
    if (normalized.length === 0) return [""];
    if (canHighlight && canonicalLang && isLanguageLoaded(canonicalLang)) {
      try {
        return splitHighlightedLines(highlightCached(normalized, canonicalLang));
      } catch {
        /* Fall back to plain escaped lines if highlighting fails. */
      }
    }
    return normalized.split("\n").map(escapeHtml);
  }, [content, canHighlight, canonicalLang, langVersion]);

  const scrolledKeyRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!lineStart || !scrollerRef.current || lines.length === 0) return;
    const key = `${path}\0${lineStart}\0${lineFocusSeq ?? 0}`;
    if (scrolledKeyRef.current === key) return;
    const target = scrollerRef.current.querySelector<HTMLElement>(`.fv-line[data-line="${lineStart}"]`);
    if (!target) return;
    scrolledKeyRef.current = key;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    target.scrollIntoView({ block: "center", behavior: reduced ? "instant" : "smooth" });
  }, [path, lineStart, lineFocusSeq, lines.length]);

  const gutterChars = Math.max(3, String(lines.length).length);
  const rangeStart = lineStart;
  const rangeEnd = lineEnd ?? lineStart;

  const handleLineClick = (ev: MouseEvent, lineNum: number) => {
    if (ev.shiftKey && lineStart !== undefined) {
      const a = Math.min(lineStart, lineNum);
      const b = Math.max(lineStart, lineNum);
      onSelectLineRange(a, a === b ? undefined : b);
    } else {
      onSelectLineRange(lineNum, undefined);
    }
  };

  return (
    <div
      ref={scrollerRef}
      class={`fv-code-scroll${wrap ? " is-wrapped" : ""}`}
      style={{ "--fv-ln-ch": String(gutterChars) } as Record<string, string>}
      tabIndex={0}
      role="region"
      aria-label={`Source code of ${name}`}
    >
      <div class="fv-code-lines">
        {lines.map((htmlLine, idx) => {
          const lineNum = idx + 1;
          const highlighted = rangeStart !== undefined && rangeEnd !== undefined && lineNum >= rangeStart && lineNum <= rangeEnd;
          return (
            <div key={lineNum} class={`fv-line${highlighted ? " is-highlighted" : ""}`} data-line={lineNum}>
              <button
                type="button"
                class="fv-ln"
                aria-label={`Line ${lineNum}`}
                onClick={(ev) => handleLineClick(ev, lineNum)}
              >
                {lineNum}
              </button>
              <span class="fv-code" dangerouslySetInnerHTML={{ __html: htmlLine || " " }} />
            </div>
          );
        })}
      </div>
    </div>
  );
}

function ImageView({ path, name, size, mtimeMs, mimeType }: { path: string; name: string; size: number; mtimeMs: number; mimeType: string }) {
  const [actualSize, setActualSize] = useState(false);
  const [dims, setDims] = useState<{ w: number; h: number } | undefined>(undefined);
  const [loadFailed, setLoadFailed] = useState(false);
  const src = fileRawUrl(path, { mtimeMs });

  useEffect(() => {
    setActualSize(false);
    setDims(undefined);
    setLoadFailed(false);
  }, [src]);

  return (
    <div class="fv-media-scroll">
      {loadFailed ? (
        <div class="fv-card">
          <FileIcon size={28} />
          <p class="fv-card-title">{name}</p>
          <p class="fv-card-meta">Could not render image preview.</p>
          <a class="fv-download-btn" href={fileRawUrl(path, { download: true })} download={name}>Download file</a>
        </div>
      ) : (
        <>
          <div class={`fv-image-stage${actualSize ? " is-actual" : ""}`}>
            <img
              src={src}
              alt={name}
              class="fv-image"
              onClick={() => setActualSize((v) => !v)}
              onLoad={(ev) => {
                const img = ev.currentTarget as HTMLImageElement;
                if (img.naturalWidth && img.naturalHeight) setDims({ w: img.naturalWidth, h: img.naturalHeight });
              }}
              onError={() => setLoadFailed(true)}
              title={actualSize ? "Click to fit to view" : "Click to inspect actual size"}
            />
          </div>
          <div class="fv-media-caption">
            <span>{mimeType}</span>
            {dims && <span>{dims.w} × {dims.h}</span>}
            <span>{formatFileSize(size)}</span>
          </div>
        </>
      )}
    </div>
  );
}

export function FileViewer({
  tabs,
  activePath,
  rootPath,
  maximized,
  onSelectTab,
  onCloseTab,
  onCloseAll,
  onRefresh,
  onSetViewMode,
  onSelectLineRange,
  onToggleMaximize,
  onRevealInTree,
  onOpenReference,
}: FileViewerProps) {
  const [wrap, setWrap] = useState(false);
  const [copiedKey, setCopiedKey] = useState<"path" | "content" | undefined>(undefined);
  const copyTimerRef = useRef<number | undefined>(undefined);
  const tablistRef = useRef<HTMLDivElement>(null);

  useEffect(() => () => {
    if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current);
  }, []);

  const triggerCopy = useCallback((kind: "path" | "content", text: string) => {
    if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current);
    void copyText(text).then((ok) => {
      if (!ok) return;
      setCopiedKey(kind);
      copyTimerRef.current = window.setTimeout(() => setCopiedKey(undefined), 1400);
    });
  }, []);

  const activeTab = tabs.find((t) => t.path === activePath) ?? tabs[0];
  if (!activeTab) return null;

  const data = activeTab.data;
  const resolvedPath = data?.path ?? activeTab.path;
  const relPath = relativeToRoot(resolvedPath, rootPath);
  const displayPath = relPath !== undefined && relPath !== "" ? relPath : shortenPath(resolvedPath);
  const isInsideRoot = relPath !== undefined;

  const isMarkdown = data?.kind === "text" && isMarkdownFileName(data.name);
  const isSvg = data?.kind === "svg";
  const supportsPreview = isMarkdown || isSvg;
  const effectiveMode: "preview" | "raw" = supportsPreview
    ? (activeTab.viewMode ?? (activeTab.lineStart ? "raw" : "preview"))
    : "raw";

  const canCopyContent = Boolean(data && (data.kind === "text" || data.kind === "svg"));
  const canWrap = Boolean(data && (data.kind === "text" || data.kind === "svg") && effectiveMode === "raw");

  const lineBadge = activeTab.lineStart
    ? (activeTab.lineEnd && activeTab.lineEnd !== activeTab.lineStart
      ? `L${activeTab.lineStart}-L${activeTab.lineEnd}`
      : `L${activeTab.lineStart}`)
    : undefined;

  const handleTabKeyDown = (ev: KeyboardEvent, idx: number) => {
    let nextIdx: number | undefined;
    if (ev.key === "ArrowRight") nextIdx = (idx + 1) % tabs.length;
    else if (ev.key === "ArrowLeft") nextIdx = (idx - 1 + tabs.length) % tabs.length;
    else if (ev.key === "Home") nextIdx = 0;
    else if (ev.key === "End") nextIdx = tabs.length - 1;
    if (nextIdx === undefined) return;
    ev.preventDefault();
    const target = tabs[nextIdx];
    if (!target) return;
    onSelectTab(target.path);
    requestAnimationFrame(() => {
      const btn = tablistRef.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[nextIdx!];
      btn?.focus();
    });
  };

  return (
    <div class="fv-shell">
      <header class="fv-header">
        <button type="button" class="fv-back-chat" onClick={onCloseAll} aria-label="Back to chat">
          <span class="back-arrow" aria-hidden="true">←</span> Chat
        </button>

        <div ref={tablistRef} class="fv-tabs" role="tablist" aria-label="Open files">
          {tabs.map((tab, idx) => {
            const selected = tab.path === activeTab.path;
            return (
              <div
                key={tab.path}
                class={`fv-tab-item${selected ? " is-selected" : ""}`}
                onAuxClick={(ev) => {
                  if (ev.button === 1) { ev.preventDefault(); onCloseTab(tab.path); }
                }}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  tabIndex={selected ? 0 : -1}
                  class="fv-tab-btn"
                  title={tab.path}
                  onClick={() => onSelectTab(tab.path)}
                  onKeyDown={(ev) => handleTabKeyDown(ev, idx)}
                >
                  <FileIcon size={13} />
                  <span class="fv-tab-name">{tab.name}</span>
                </button>
                <button
                  type="button"
                  class="fv-tab-close"
                  aria-label={`Close ${tab.name}`}
                  title={`Close ${tab.name}`}
                  onClick={(ev) => { ev.stopPropagation(); onCloseTab(tab.path); }}
                >
                  <CloseIcon size={11} />
                </button>
              </div>
            );
          })}
        </div>

        <div class="fv-window-actions">
          <button
            type="button"
            class={`fv-icon-btn fv-maximize-btn${maximized ? " is-active" : ""}`}
            aria-pressed={maximized}
            title={maximized ? "Split with chat" : "Expand file viewer"}
            aria-label={maximized ? "Split with chat" : "Expand file viewer"}
            onClick={onToggleMaximize}
          >
            <ExpandSvg expanded={maximized} />
          </button>
          <button
            type="button"
            class="fv-icon-btn"
            title="Close file viewer"
            aria-label="Close file viewer"
            onClick={onCloseAll}
          >
            <CloseIcon size={13} />
          </button>
        </div>
      </header>

      <div class="fv-toolbar">
        <button
          type="button"
          class="fv-path-btn"
          title={`Copy path: ${resolvedPath}`}
          onClick={() => triggerCopy("path", resolvedPath)}
        >
          <span class="fv-path-text">{displayPath}</span>
          {copiedKey === "path" && <span class="fv-copied-pill">Copied</span>}
        </button>

        <div class="fv-meta-group">
          {lineBadge && <span class="fv-meta-pill fv-meta-line">{lineBadge}</span>}
          {data && data.kind !== "dir" && <span class="fv-meta-text">{formatFileSize(data.size)}</span>}
          {data && (data.kind === "text" || data.kind === "svg") && (
            <span class="fv-meta-text">{data.lineCount} {data.lineCount === 1 ? "line" : "lines"}</span>
          )}
        </div>

        <div class="fv-controls">
          {supportsPreview && (
            <div class="fv-mode-switch" role="group" aria-label="View mode">
              <button
                type="button"
                class={`fv-mode-btn${effectiveMode === "preview" ? " is-active" : ""}`}
                aria-pressed={effectiveMode === "preview"}
                onClick={() => onSetViewMode(activeTab.path, "preview")}
              >
                Preview
              </button>
              <button
                type="button"
                class={`fv-mode-btn${effectiveMode === "raw" ? " is-active" : ""}`}
                aria-pressed={effectiveMode === "raw"}
                onClick={() => onSetViewMode(activeTab.path, "raw")}
              >
                Raw
              </button>
            </div>
          )}

          {canWrap && (
            <button
              type="button"
              class={`fv-icon-btn${wrap ? " is-active" : ""}`}
              aria-pressed={wrap}
              title={wrap ? "Disable line wrap" : "Wrap long lines"}
              aria-label={wrap ? "Disable line wrap" : "Wrap long lines"}
              onClick={() => setWrap((v) => !v)}
            >
              <WrapSvg />
            </button>
          )}

          {canCopyContent && data && (data.kind === "text" || data.kind === "svg") && (
            <button
              type="button"
              class="fv-icon-btn"
              title={copiedKey === "content" ? "Copied" : "Copy file content"}
              aria-label="Copy file content"
              onClick={() => triggerCopy("content", data.content)}
            >
              {copiedKey === "content" ? <CheckIcon size={13} /> : <CopyIcon size={13} />}
            </button>
          )}

          {isInsideRoot && (
            <button
              type="button"
              class="fv-icon-btn"
              title="Reveal in file tree"
              aria-label="Reveal in file tree"
              onClick={() => onRevealInTree(resolvedPath)}
            >
              <RevealSvg />
            </button>
          )}

          {data && data.kind !== "dir" && (
            <a
              class="fv-icon-btn"
              href={fileRawUrl(resolvedPath, { download: true })}
              download={data.name}
              title="Download file"
              aria-label="Download file"
            >
              <DownloadSvg />
            </a>
          )}
        </div>
      </div>

      {data && (data.kind === "text" || data.kind === "svg") && data.truncated && (
        <div class="fv-banner" role="status">
          <span>Showing first {formatFileSize(data.maxBytes)} of {formatFileSize(data.size)}.</span>
          <a href={fileRawUrl(resolvedPath, { download: true })} download={data.name}>Download full file</a>
        </div>
      )}

      <div class="fv-body" role="tabpanel" aria-label={activeTab.name}>
        {activeTab.loading && !data ? (
          <div class="fv-status">Loading {activeTab.name}…</div>
        ) : activeTab.error ? (
          <div class="fv-card fv-error-card">
            <p class="fv-card-title">{activeTab.name}</p>
            <p class="fv-card-meta">{activeTab.error}</p>
            <button type="button" class="fv-retry-btn" onClick={() => onRefresh(activeTab.path)}>Retry</button>
          </div>
        ) : !data ? null : data.kind === "image" || (data.kind === "svg" && effectiveMode === "preview") ? (
          <ImageView path={data.path} name={data.name} size={data.size} mtimeMs={data.mtimeMs} mimeType={data.mimeType} />
        ) : data.kind === "binary" ? (
          <div class="fv-card">
            <FileIcon size={30} />
            <p class="fv-card-title">{data.name}</p>
            <p class="fv-card-meta">Binary file ({data.mimeType}) · {formatFileSize(data.size)}</p>
            <a class="fv-download-btn" href={fileRawUrl(data.path, { download: true })} download={data.name}>Download file</a>
          </div>
        ) : data.kind === "text" && isMarkdown && effectiveMode === "preview" ? (
          <div class="fv-markdown-scroll" tabIndex={0} role="region" aria-label={`Markdown preview of ${data.name}`}>
            <div class="fv-markdown-inner">
              <MarkdownBlock
                text={data.content}
                onOpenFile={(href) => onOpenReference(href, parentDirectory(data.path))}
              />
            </div>
          </div>
        ) : data.kind === "text" || data.kind === "svg" ? (
          <CodeView
            path={data.path}
            name={data.name}
            content={data.content}
            lineStart={activeTab.lineStart}
            lineEnd={activeTab.lineEnd}
            lineFocusSeq={activeTab.lineFocusSeq}
            wrap={wrap}
            onSelectLineRange={(start, end) => onSelectLineRange(activeTab.path, start, end)}
          />
        ) : null}
      </div>
    </div>
  );
}
