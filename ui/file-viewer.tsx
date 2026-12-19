import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import { shortenPath } from "../shared/client";
import {
  fileRawUrl, formatFileSize, isMarkdownFileName, languageFromFileName, parentDirectory, relativeToRoot,
  type FileContentResponse,
} from "../shared/files";
import {
  parseUnifiedDiff,
  type GitChangedFile, type GitChangeStatus, type GitDiffResponse,
} from "../shared/git";
import { copyText } from "./browser-actions";
import {
  ensureLanguage, escapeHtml, highlightCached, isLanguageLoaded, resolveLanguage, splitHighlightedLines,
  subscribeLanguage,
} from "./highlight";
import { CheckIcon, CloseIcon, CopyIcon, FileIcon, RevealIcon } from "./icons";
import { MarkdownBlock } from "./transcript";

export type FileViewMode = "preview" | "raw" | "diff";

export interface OpenFileTab {
  path: string;
  name: string;
  lineStart?: number;
  lineEnd?: number;
  lineFocusSeq?: number;
  viewMode?: FileViewMode;
  loading: boolean;
  data?: FileContentResponse;
  error?: string;
  gitStatus?: GitChangeStatus;
  gitOldPath?: string;
  diffLoading?: boolean;
  diffData?: GitDiffResponse;
  diffError?: string;
}

export interface FileViewerProps {
  tabs: readonly OpenFileTab[];
  activePath?: string;
  rootPath?: string;
  maximized: boolean;
  gitChangedPaths?: ReadonlyMap<string, GitChangedFile>;
  onSelectTab(path: string): void;
  onCloseTab(path: string): void;
  onCloseAll(): void;
  onRefresh(path: string, mode: "file" | "diff"): void;
  onSetViewMode(path: string, mode: FileViewMode): void;
  onSelectLineRange(path: string, lineStart: number, lineEnd?: number): void;
  onOpenFileAtLine?(path: string, line: number): void;
  onToggleMaximize(): void;
  onRevealInTree(path: string): void;
  onOpenReference(href: string, baseDir?: string): void;
}

const MAX_HIGHLIGHT_BYTES = 250 * 1024;
const CHUNK_LINE_THRESHOLD = 500;
const CHUNK_LINE_SIZE = 100;

function countContentLines(content: string): number {
  if (content.length === 0) return 1;
  let count = 1;
  for (let i = 0; i < content.length; i++) {
    if (content.charCodeAt(i) === 10) count++;
  }
  return count;
}

const DownloadSvg = () => (
  <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <path d="M8 2.5v7.25m0 0-2.75-2.75M8 9.75l2.75-2.75M2.75 12.25v.5a.75.75 0 0 0 .75.75h9a.75.75 0 0 0 .75-.75v-.5" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" />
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

  const isChunked = lines.length > CHUNK_LINE_THRESHOLD;
  const chunks = useMemo(() => {
    if (!isChunked) return undefined;
    const out: Array<{ startIdx: number; slice: string[] }> = [];
    for (let i = 0; i < lines.length; i += CHUNK_LINE_SIZE) {
      out.push({ startIdx: i, slice: lines.slice(i, i + CHUNK_LINE_SIZE) });
    }
    return out;
  }, [lines, isChunked]);

  const renderLine = (htmlLine: string, lineNum: number) => {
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
      <div class="fv-code-lines" style={isChunked ? { display: "block" } : undefined}>
        {chunks ? chunks.map((chunk) => {
          const chunkStartLine = chunk.startIdx + 1;
          const chunkEndLine = chunk.startIdx + chunk.slice.length;
          const containsTarget = rangeStart !== undefined && rangeEnd !== undefined
            && chunkStartLine <= rangeEnd && chunkEndLine >= rangeStart;
          const chunkStyle: Record<string, string> = {
            display: wrap ? "block" : "table",
            minInlineSize: "100%",
            ...(containsTarget ? {} : {
              contentVisibility: "auto",
              containIntrinsicSize: "auto 2000px",
            }),
          };
          return (
            <div key={chunkStartLine} class="fv-code-chunk" style={chunkStyle}>
              {chunk.slice.map((htmlLine, offset) => renderLine(htmlLine, chunkStartLine + offset))}
            </div>
          );
        }) : lines.map((htmlLine, idx) => renderLine(htmlLine, idx + 1))}
      </div>
    </div>
  );
}

function DiffView({
  name,
  diff,
  wrap,
  canJumpToLine,
  onJumpToLine,
}: {
  name: string;
  diff: GitDiffResponse;
  wrap: boolean;
  canJumpToLine: boolean;
  onJumpToLine(line: number): void;
}) {
  const [langVersion, setLangVersion] = useState(0);

  const canonicalLang = useMemo(() => {
    const hint = languageFromFileName(name);
    return hint ? resolveLanguage(hint) : undefined;
  }, [name]);

  const parsed = useMemo(() => parseUnifiedDiff(diff.diff), [diff.diff]);
  const canHighlight = Boolean(canonicalLang && diff.diff.length <= MAX_HIGHLIGHT_BYTES);

  useEffect(() => {
    if (!canHighlight || !canonicalLang) return;
    if (isLanguageLoaded(canonicalLang)) return;
    const unsub = subscribeLanguage(canonicalLang, () => setLangVersion((v) => v + 1));
    ensureLanguage(canonicalLang);
    return unsub;
  }, [canHighlight, canonicalLang]);

  const renderedLines = useMemo(() => {
    void langVersion;
    const lines = parsed.lines;
    if (lines.length === 0) return [];

    const shouldHighlight = Boolean(canHighlight && canonicalLang && isLanguageLoaded(canonicalLang));
    const result: Array<(typeof lines)[number] & { html: string }> = [];

    const flushHunk = (hunkLines: typeof lines) => {
      if (hunkLines.length === 0) return;
      let oldHtml: string[] | undefined;
      let newHtml: string[] | undefined;

      if (shouldHighlight && canonicalLang) {
        const oldTexts: string[] = [];
        const newTexts: string[] = [];
        for (const line of hunkLines) {
          if (line.kind === "context" || line.kind === "del") oldTexts.push(line.text);
          if (line.kind === "context" || line.kind === "add") newTexts.push(line.text);
        }
        try {
          if (oldTexts.length > 0) oldHtml = splitHighlightedLines(highlightCached(oldTexts.join("\n"), canonicalLang));
          if (newTexts.length > 0) newHtml = splitHighlightedLines(highlightCached(newTexts.join("\n"), canonicalLang));
        } catch {
          oldHtml = undefined;
          newHtml = undefined;
        }
      }

      let oldIdx = 0;
      let newIdx = 0;
      for (const line of hunkLines) {
        if (line.kind === "meta") {
          result.push({ ...line, html: escapeHtml(line.text) });
        } else if (line.kind === "del") {
          const html = oldHtml?.[oldIdx] ?? escapeHtml(line.text);
          oldIdx++;
          result.push({ ...line, html });
        } else if (line.kind === "add") {
          const html = newHtml?.[newIdx] ?? escapeHtml(line.text);
          newIdx++;
          result.push({ ...line, html });
        } else {
          const html = newHtml?.[newIdx] ?? oldHtml?.[oldIdx] ?? escapeHtml(line.text);
          oldIdx++;
          newIdx++;
          result.push({ ...line, html });
        }
      }
    };

    let currentHunk: typeof lines = [];
    for (const line of lines) {
      if (line.kind === "hunk") {
        flushHunk(currentHunk);
        currentHunk = [];
        result.push({ ...line, html: escapeHtml(line.text) });
      } else {
        currentHunk.push(line);
      }
    }
    flushHunk(currentHunk);
    return result;
  }, [parsed, canHighlight, canonicalLang, langVersion]);

  let maxOld = 0;
  let maxNew = 0;
  for (const line of parsed.lines) {
    if (line.oldLine && line.oldLine > maxOld) maxOld = line.oldLine;
    if (line.newLine && line.newLine > maxNew) maxNew = line.newLine;
  }
  const oldChars = Math.max(3, String(maxOld || 1).length);
  const newChars = Math.max(3, String(maxNew || 1).length);

  return (
    <div
      class={`fv-code-scroll fv-diff-scroll${wrap ? " is-wrapped" : ""}`}
      style={{ "--fv-old-ch": String(oldChars), "--fv-new-ch": String(newChars) } as Record<string, string>}
      tabIndex={0}
      role="region"
      aria-label={`Git diff of ${name}`}
    >
      <div class="fv-code-lines fv-diff-lines">
        {renderedLines.map((line, idx) => {
          if (line.kind === "hunk") {
            return (
              <div key={idx} class="fv-line fv-diff-row fv-diff-hunk">
                <span class="fv-diff-ln fv-diff-ln-old" aria-hidden="true"></span>
                <span class="fv-diff-ln fv-diff-ln-new" aria-hidden="true"></span>
                <span class="fv-diff-sign" aria-hidden="true"></span>
                <span class="fv-code fv-diff-hunk-text">{line.text}</span>
              </div>
            );
          }
          if (line.kind === "meta") {
            return (
              <div key={idx} class="fv-line fv-diff-row fv-diff-meta">
                <span class="fv-diff-ln fv-diff-ln-old" aria-hidden="true"></span>
                <span class="fv-diff-ln fv-diff-ln-new" aria-hidden="true"></span>
                <span class="fv-diff-sign" aria-hidden="true"></span>
                <span class="fv-code fv-diff-meta-text">{line.text}</span>
              </div>
            );
          }
          const sign = line.kind === "add" ? "+" : line.kind === "del" ? "-" : " ";
          const rowClass = line.kind === "add" ? "fv-diff-add" : line.kind === "del" ? "fv-diff-del" : "fv-diff-ctx";
          return (
            <div key={idx} class={`fv-line fv-diff-row ${rowClass}`}>
              <span class="fv-diff-ln fv-diff-ln-old" aria-hidden="true">{line.oldLine ?? ""}</span>
              {canJumpToLine && line.newLine !== undefined ? (
                <button
                  type="button"
                  class="fv-diff-ln fv-diff-ln-new is-clickable"
                  title={`Open file at line ${line.newLine}`}
                  aria-label={`Open line ${line.newLine}`}
                  onClick={() => onJumpToLine(line.newLine!)}
                >
                  {line.newLine}
                </button>
              ) : (
                <span class="fv-diff-ln fv-diff-ln-new" aria-hidden="true">{line.newLine ?? ""}</span>
              )}
              <span class="fv-diff-sign" aria-hidden="true">{sign}</span>
              <span class="fv-code" dangerouslySetInnerHTML={{ __html: line.html || " " }} />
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
  gitChangedPaths,
  onSelectTab,
  onCloseTab,
  onCloseAll,
  onRefresh,
  onSetViewMode,
  onSelectLineRange,
  onOpenFileAtLine,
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
  const activeData = activeTab?.data;
  const previewLineCount = useMemo(() => (
    activeData && (activeData.kind === "text" || activeData.kind === "svg") && activeData.truncated
      ? countContentLines(activeData.content)
      : undefined
  ), [activeData]);
  if (!activeTab) return null;

  const data = activeTab.data;
  const lineBeyondPreview = previewLineCount !== undefined
    && activeTab.lineStart !== undefined
    && activeTab.lineStart > previewLineCount;
  const diffData = activeTab.diffData;
  const resolvedPath = data?.path ?? diffData?.absPath ?? activeTab.path;
  const relPath = relativeToRoot(resolvedPath, rootPath);
  const displayPath = relPath !== undefined && relPath !== "" ? relPath : shortenPath(resolvedPath);
  const isInsideRoot = relPath !== undefined;

  const gitFile = gitChangedPaths?.get(resolvedPath) ?? gitChangedPaths?.get(activeTab.path);
  const effectiveGitStatus = diffData?.status ?? gitFile?.status ?? activeTab.gitStatus;
  const isDeleted = effectiveGitStatus === "D" && !data;
  const canShowDiff = Boolean(gitFile || activeTab.viewMode === "diff" || diffData || activeTab.diffLoading || activeTab.diffError);

  const isMarkdown = (data?.kind === "text" && isMarkdownFileName(data.name)) || (!data && !isDeleted && isMarkdownFileName(activeTab.name));
  const isSvg = data?.kind === "svg" || (!data && !isDeleted && activeTab.name.toLowerCase().endsWith(".svg"));
  const supportsPreview = !isDeleted && (isMarkdown || isSvg);

  const effectiveMode: FileViewMode = activeTab.viewMode === "diff" || isDeleted
    ? "diff"
    : supportsPreview
      ? (activeTab.viewMode === "raw" ? "raw" : (activeTab.lineStart && !activeTab.viewMode ? "raw" : "preview"))
      : "raw";

  const isDiffMode = effectiveMode === "diff";
  const canCopyContent = isDiffMode
    ? Boolean(diffData && !diffData.binary && !diffData.empty && diffData.diff)
    : Boolean(data && (data.kind === "text" || data.kind === "svg"));
  const canWrap = isDiffMode
    ? Boolean(diffData && !diffData.binary && !diffData.empty)
    : Boolean(data && (data.kind === "text" || data.kind === "svg") && effectiveMode === "raw");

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
          {isDiffMode ? (
            <>
              {isDeleted && <span class="fv-meta-pill fv-meta-deleted">Deleted</span>}
              {diffData?.oldPath && (
                <span class="fv-meta-text" title={`Renamed from ${diffData.oldPath}`}>from {diffData.oldPath}</span>
              )}
              {diffData && !diffData.binary && !diffData.empty && (
                <span class="fv-diff-stats" aria-label={`${diffData.additions} additions, ${diffData.deletions} deletions`}>
                  <span class="fv-stat-add">+{diffData.additions}</span>
                  <span class="fv-stat-del">-{diffData.deletions}</span>
                </span>
              )}
            </>
          ) : (
            <>
              {lineBadge && <span class="fv-meta-pill fv-meta-line">{lineBadge}</span>}
              {data && data.kind !== "dir" && <span class="fv-meta-text">{formatFileSize(data.size)}</span>}
              {data && (data.kind === "text" || data.kind === "svg") && (
                <span class="fv-meta-text">{data.lineCount} {data.lineCount === 1 ? "line" : "lines"}</span>
              )}
            </>
          )}
        </div>

        <div class="fv-controls">
          {(supportsPreview || (canShowDiff && !isDeleted)) && (
            <div class="fv-mode-switch" role="group" aria-label="View mode">
              {supportsPreview ? (
                <>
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
                </>
              ) : (
                <button
                  type="button"
                  class={`fv-mode-btn${effectiveMode === "raw" ? " is-active" : ""}`}
                  aria-pressed={effectiveMode === "raw"}
                  onClick={() => onSetViewMode(activeTab.path, "raw")}
                >
                  File
                </button>
              )}
              {canShowDiff && (
                <button
                  type="button"
                  class={`fv-mode-btn${effectiveMode === "diff" ? " is-active" : ""}`}
                  aria-pressed={effectiveMode === "diff"}
                  onClick={() => onSetViewMode(activeTab.path, "diff")}
                >
                  Diff
                </button>
              )}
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

          {canCopyContent && (
            <button
              type="button"
              class="fv-icon-btn"
              title={copiedKey === "content" ? "Copied" : (isDiffMode ? "Copy diff" : "Copy file content")}
              aria-label={isDiffMode ? "Copy diff" : "Copy file content"}
              onClick={() => {
                const text = isDiffMode
                  ? (diffData?.diff ?? "")
                  : (data && (data.kind === "text" || data.kind === "svg") ? data.content : "");
                triggerCopy("content", text);
              }}
            >
              {copiedKey === "content" ? <CheckIcon size={13} /> : <CopyIcon size={13} />}
            </button>
          )}

          {isInsideRoot && !isDeleted && (
            <button
              type="button"
              class="fv-icon-btn"
              title="Reveal in file tree"
              aria-label="Reveal in file tree"
              onClick={() => onRevealInTree(resolvedPath)}
            >
              <RevealIcon size={13} />
            </button>
          )}

          {!isDeleted && data && data.kind !== "dir" && (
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

      {!isDiffMode && data && (data.kind === "text" || data.kind === "svg") && data.truncated && (
        <div class="fv-banner" role="status">
          <span>
            Showing first {formatFileSize(data.maxBytes)} of {formatFileSize(data.size)}.
            {lineBeyondPreview ? ` Line ${activeTab.lineStart} is beyond the preview limit.` : ""}
          </span>
          <a href={fileRawUrl(resolvedPath, { download: true })} download={data.name}>Download full file</a>
        </div>
      )}

      {isDiffMode && diffData?.truncated && (
        <div class="fv-banner" role="status">
          <span>Diff truncated to first {formatFileSize(diffData.maxBytes)}.</span>
        </div>
      )}

      <div class="fv-body" role="tabpanel" aria-label={activeTab.name}>
        {isDiffMode ? (
          activeTab.diffLoading && !diffData ? (
            <div class="fv-status">Loading diff for {activeTab.name}…</div>
          ) : activeTab.diffError ? (
            <div class="fv-card fv-error-card">
              <p class="fv-card-title">{activeTab.name}</p>
              <p class="fv-card-meta">{activeTab.diffError}</p>
              <button type="button" class="fv-retry-btn" onClick={() => onRefresh(activeTab.path, "diff")}>Retry</button>
            </div>
          ) : !diffData ? null : diffData.binary ? (
            <div class="fv-card">
              <FileIcon size={30} />
              <p class="fv-card-title">{activeTab.name}</p>
              <p class="fv-card-meta">Binary file changed - text diff unavailable.</p>
              {!isDeleted && (
                <button type="button" class="fv-retry-btn" onClick={() => onSetViewMode(activeTab.path, "raw")}>
                  View file
                </button>
              )}
            </div>
          ) : diffData.empty ? (
            <div class="fv-card">
              <p class="fv-card-title">{activeTab.name}</p>
              <p class="fv-card-meta">No textual changes against HEAD.</p>
              {!isDeleted && (
                <button type="button" class="fv-retry-btn" onClick={() => onSetViewMode(activeTab.path, "raw")}>
                  View file
                </button>
              )}
            </div>
          ) : (
            <DiffView
              name={activeTab.name}
              diff={diffData}
              wrap={wrap}
              canJumpToLine={!isDeleted && Boolean(onOpenFileAtLine)}
              onJumpToLine={(line) => onOpenFileAtLine?.(activeTab.path, line)}
            />
          )
        ) : activeTab.loading && !data ? (
          <div class="fv-status">Loading {activeTab.name}…</div>
        ) : activeTab.error ? (
          <div class="fv-card fv-error-card">
            <p class="fv-card-title">{activeTab.name}</p>
            <p class="fv-card-meta">{activeTab.error}</p>
            <button type="button" class="fv-retry-btn" onClick={() => onRefresh(activeTab.path, "file")}>Retry</button>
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
