import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import { pathBasename, webApi } from "../shared/client";
import {
  ancestorDirsBetween, type FileSearchResponse, type FileSearchResult, type FileTreeEntry, type FileTreeResponse,
} from "../shared/files";
import type { GitChangedFile, GitChangeStatus, GitStatusResponse } from "../shared/git";
import { ChevronRightIcon, CloseIcon, FileIcon, FolderIcon, Svg } from "./icons";

export interface RevealRequest {
  path: string;
  isDir?: boolean;
  seq: number;
}

export interface DirtyDirsEvent {
  dirs: readonly string[];
  seq: number;
}

export type ExplorerMode = "files" | "changes";

export interface FileExplorerProps {
  rootPath?: string;
  nodeId?: string;
  activeFilePath?: string;
  mode?: ExplorerMode;
  onModeChange?(mode: ExplorerMode): void;
  gitStatus?: GitStatusResponse;
  gitLoading?: boolean;
  gitError?: string;
  onRefreshGit?(): void;
  onOpenDiff?(file: GitChangedFile): void;
  focusSearchSeq?: number;
  revealRequest?: RevealRequest;
  dirtyDirs?: DirtyDirsEvent;
  onWatchedDirsChange?(dirs: string[]): void;
  onOpenFile(path: string): void;
  onClose(): void;
}

interface RootCache {
  dirs: Map<string, FileTreeResponse>;
  expanded: Set<string>;
}

interface FlatTreeRow {
  entry: FileTreeEntry;
  depth: number;
  parentPath: string;
  isExpanded: boolean;
  isLoading: boolean;
  error?: string;
  truncatedInfo?: { shown: number; total: number };
}

const rootCaches = new Map<string, RootCache>();

function getRootCache(root: string): RootCache {
  let cache = rootCaches.get(root);
  if (!cache) {
    cache = { dirs: new Map(), expanded: new Set() };
    rootCaches.set(root, cache);
  }
  return cache;
}

export function explorerCacheKey(root: string, nodeId?: string): string {
  return nodeId ? `${nodeId}\0${root}` : root;
}

export function dropExplorerCache(root: string, nodeId?: string): void {
  rootCaches.delete(explorerCacheKey(root, nodeId));
}

function fileExtCategory(name: string): string {
  const lower = name.toLowerCase();
  const dot = lower.lastIndexOf(".");
  if (dot <= 0) return "";
  const ext = lower.slice(dot + 1);
  if (ext === "ts" || ext === "tsx" || ext === "mts" || ext === "cts") return "ft-ts";
  if (ext === "js" || ext === "jsx" || ext === "mjs" || ext === "cjs") return "ft-js";
  if (ext === "json" || ext === "jsonc" || ext === "yaml" || ext === "yml" || ext === "toml") return "ft-data";
  if (ext === "md" || ext === "markdown" || ext === "txt") return "ft-doc";
  if (ext === "css" || ext === "scss" || ext === "less" || ext === "html" || ext === "svg") return "ft-style";
  if (ext === "png" || ext === "jpg" || ext === "jpeg" || ext === "gif" || ext === "webp" || ext === "avif") return "ft-img";
  if (ext === "sh" || ext === "bash" || ext === "zsh" || ext === "py" || ext === "rs" || ext === "go") return "ft-code";
  return "";
}

const FileSvg = ({ name }: { name: string }) => (
  <FileIcon size={14} strokeWidth={1.25} class={`fe-entry-icon fe-icon-file ${fileExtCategory(name)}`} />
);

const HiddenSvg = () => (
  <Svg size={14}>
    <path d="M1.75 8s2.25-4 6.25-4 6.25 4 6.25 4-2.25 4-6.25 4-6.25-4-6.25-4Z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round" />
    <circle cx="8" cy="8" r="1.75" stroke="currentColor" stroke-width="1.3" />
  </Svg>
);
const CollapseSvg = () => (
  <Svg size={14}>
    <path d="M3 4.5h10M5.5 8l2.5 2.5L10.5 8M5.5 13l2.5-2.5L10.5 13" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" />
  </Svg>
);
const SearchSvg = () => (
  <Svg size={13} class="fe-search-icon">
    <circle cx="7" cy="7" r="4.5" stroke="currentColor" stroke-width="1.4" />
    <path d="M10.5 10.5 14 14" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" />
  </Svg>
);
const GitBranchSvg = () => (
  <Svg size={14} class="fe-entry-icon fe-icon-branch">
    <circle cx="5" cy="3.5" r="1.75" stroke="currentColor" stroke-width="1.35" />
    <circle cx="5" cy="12.5" r="1.75" stroke="currentColor" stroke-width="1.35" />
    <circle cx="11.5" cy="6" r="1.75" stroke="currentColor" stroke-width="1.35" />
    <path d="M5 5.25v5.5M5 10.75c0-2.5 6.5-1.5 6.5-3" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" />
  </Svg>
);
const RefreshSvg = () => (
  <Svg size={13} viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
    <path d="M21 12a9 9 0 1 1-2.64-6.36" />
    <path d="M21 3v6h-6" />
  </Svg>
);

function gitStatusClass(status: GitChangeStatus): string {
  switch (status) {
    case "A": return "is-added";
    case "D": return "is-deleted";
    case "R":
    case "C": return "is-renamed";
    case "U": return "is-conflict";
    case "?": return "is-untracked";
    default: return "is-modified";
  }
}

function gitStatusTitle(file: GitChangedFile): string {
  const labels: Record<GitChangeStatus, string> = {
    M: "Modified",
    A: "Added",
    D: "Deleted",
    R: "Renamed",
    C: "Copied",
    U: "Unmerged",
    "?": "Untracked",
  };
  const suffix = file.oldPath ? ` (from ${file.oldPath})` : "";
  return `${file.path} - ${labels[file.status]}${suffix}`;
}

export function FileExplorer({
  rootPath,
  nodeId,
  activeFilePath,
  mode = "files",
  onModeChange,
  gitStatus,
  gitLoading,
  gitError,
  onRefreshGit,
  onOpenDiff,
  focusSearchSeq,
  revealRequest,
  dirtyDirs,
  onWatchedDirsChange,
  onOpenFile,
  onClose,
}: FileExplorerProps) {
  const [showHidden, setShowHidden] = useState(false);
  const [treeVersion, setTreeVersion] = useState(0);
  const [loadingDirs, setLoadingDirs] = useState<Set<string>>(() => new Set());
  const [dirErrors, setDirErrors] = useState<Map<string, string>>(() => new Map());
  const [focusedPath, setFocusedPath] = useState<string | undefined>(undefined);

  const [query, setQuery] = useState("");
  const [changesFilter, setChangesFilter] = useState("");
  const [searchResults, setSearchResults] = useState<FileSearchResult[]>([]);
  const [searchTruncated, setSearchTruncated] = useState(false);
  const [searchLoading, setSearchLoading] = useState(false);
  const [searchError, setSearchError] = useState<string | undefined>(undefined);
  const [searchIndex, setSearchIndex] = useState(0);

  const searchInputRef = useRef<HTMLInputElement>(null);
  const treeRef = useRef<HTMLDivElement>(null);
  const inFlightDirs = useRef(new Map<string, Promise<FileTreeResponse | undefined>>());
  const dirReqSeq = useRef(new Map<string, number>());
  const dirControllers = useRef(new Map<string, AbortController>());
  const rootRef = useRef(rootPath);
  rootRef.current = rootPath;
  const nodeRef = useRef(nodeId);
  nodeRef.current = nodeId;
  const hiddenRef = useRef(showHidden);
  hiddenRef.current = showHidden;

  const bumpTree = useCallback(() => setTreeVersion((v) => v + 1), []);

  const fetchDir = useCallback(async (dirPath: string, force = false): Promise<FileTreeResponse | undefined> => {
    const currentRoot = rootRef.current;
    if (!currentRoot) return undefined;
    const cache = getRootCache(explorerCacheKey(currentRoot, nodeRef.current));
    if (!force && cache.dirs.has(dirPath)) return cache.dirs.get(dirPath);

    const hidden = hiddenRef.current;
    const curNode = nodeRef.current;
    const flightKey = `${curNode ?? ""}\0${currentRoot}\0${hidden ? "1" : "0"}\0${dirPath}`;
    const existing = inFlightDirs.current.get(flightKey);
    if (existing && !force) return existing;

    if (force) {
      dirControllers.current.get(flightKey)?.abort();
    }
    const seq = (dirReqSeq.current.get(flightKey) ?? 0) + 1;
    dirReqSeq.current.set(flightKey, seq);
    const controller = new AbortController();
    dirControllers.current.set(flightKey, controller);
    const isCurrent = () => dirReqSeq.current.get(flightKey) === seq && !controller.signal.aborted;

    setLoadingDirs((prev) => {
      if (prev.has(dirPath)) return prev;
      const next = new Set(prev);
      next.add(dirPath);
      return next;
    });
    setDirErrors((prev) => {
      if (!prev.has(dirPath)) return prev;
      const next = new Map(prev);
      next.delete(dirPath);
      return next;
    });

    const params = new URLSearchParams({ dir: dirPath, hidden: hidden ? "1" : "0" });
    if (curNode) params.set("node", curNode);
    const promise = webApi<FileTreeResponse>(`/api/files/tree?${params.toString()}`, undefined, controller.signal)
      .then((res) => {
        if (!isCurrent()) return undefined;
        if (rootRef.current === currentRoot && nodeRef.current === curNode && hiddenRef.current === hidden) {
          cache.dirs.set(dirPath, res);
          bumpTree();
        }
        return res;
      })
      .catch((err) => {
        if (isCurrent() && rootRef.current === currentRoot && hiddenRef.current === hidden) {
          if (dirPath !== currentRoot && cache.dirs.has(dirPath)) {
            cache.dirs.delete(dirPath);
            cache.expanded.delete(dirPath);
            bumpTree();
            return undefined;
          }
          const msg = err instanceof Error ? err.message : String(err);
          setDirErrors((prev) => new Map(prev).set(dirPath, msg));
        }
        return undefined;
      })
      .finally(() => {
        if (dirControllers.current.get(flightKey) === controller) dirControllers.current.delete(flightKey);
        if (inFlightDirs.current.get(flightKey) === promise) inFlightDirs.current.delete(flightKey);
        if (dirReqSeq.current.get(flightKey) === seq) {
          setLoadingDirs((prev) => {
            if (!prev.has(dirPath)) return prev;
            const next = new Set(prev);
            next.delete(dirPath);
            return next;
          });
        }
      });

    inFlightDirs.current.set(flightKey, promise);
    return promise;
  }, [bumpTree]);

  // Load root directory whenever rootPath changes
  useEffect(() => {
    setQuery("");
    setChangesFilter("");
    setSearchResults([]);
    setSearchError(undefined);
    setDirErrors(new Map());
    if (!rootPath) return;
    const cache = getRootCache(explorerCacheKey(rootPath, nodeId));
    if (!cache.dirs.has(rootPath)) void fetchDir(rootPath);
    else bumpTree();
  }, [rootPath, nodeId, fetchDir, bumpTree]);

  // Refetch open directories when showHidden changes
  const prevHidden = useRef(showHidden);
  useEffect(() => {
    if (prevHidden.current === showHidden) return;
    prevHidden.current = showHidden;
    if (!rootPath) return;
    const cache = getRootCache(explorerCacheKey(rootPath, nodeId));
    cache.dirs.clear();
    bumpTree();
    void fetchDir(rootPath, true);
    for (const dir of cache.expanded) void fetchDir(dir, true);
  }, [showHidden, rootPath, nodeId, fetchDir, bumpTree]);

  // Focus search when requested
  useEffect(() => {
    if (!focusSearchSeq) return;
    searchInputRef.current?.focus();
    searchInputRef.current?.select();
  }, [focusSearchSeq]);

  const expandAncestors = useCallback(async (targetPath: string, targetRoot: string, isDir: boolean, isCancelled: () => boolean) => {
    const ancestors = ancestorDirsBetween(targetPath, targetRoot, isDir);
    if (ancestors.length === 0) return false;
    setQuery("");
    const cache = getRootCache(explorerCacheKey(targetRoot, nodeRef.current));
    for (const dir of ancestors) {
      if (isCancelled()) return false;
      if (dir !== targetRoot) cache.expanded.add(dir);
      await fetchDir(dir);
    }
    if (isCancelled()) return false;
    bumpTree();
    return true;
  }, [fetchDir, bumpTree]);

  // Handle reveal requests (from "Reveal in tree" or directory link in chat)
  const lastRevealSeq = useRef(0);
  useEffect(() => {
    if (!revealRequest || !rootPath || revealRequest.seq === lastRevealSeq.current) return;
    lastRevealSeq.current = revealRequest.seq;
    let cancelled = false;
    void expandAncestors(revealRequest.path, rootPath, Boolean(revealRequest.isDir), () => cancelled).then((ok) => {
      if (!ok) return;
      setFocusedPath(revealRequest.path);
      requestAnimationFrame(() => {
        if (cancelled || !treeRef.current) return;
        for (const row of treeRef.current.querySelectorAll<HTMLElement>("[data-tree-path]")) {
          if (row.dataset.treePath === revealRequest.path) { row.scrollIntoView({ block: "nearest" }); break; }
        }
      });
    });
    return () => { cancelled = true; };
  }, [revealRequest, rootPath, expandAncestors]);

  // Debounced workspace file search
  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed || !rootPath) {
      setSearchResults([]);
      setSearchTruncated(false);
      setSearchLoading(false);
      setSearchError(undefined);
      setSearchIndex(0);
      return;
    }
    const controller = new AbortController();
    setSearchLoading(true);
    setSearchError(undefined);
    const timer = window.setTimeout(() => {
      const params = new URLSearchParams({ root: rootPath, q: trimmed, hidden: showHidden ? "1" : "0" });
      if (nodeId) params.set("node", nodeId);
      void webApi<FileSearchResponse>(`/api/files/search?${params.toString()}`, undefined, controller.signal)
        .then((res) => {
          if (controller.signal.aborted) return;
          setSearchResults(res.results);
          setSearchTruncated(res.truncated);
          setSearchIndex(0);
          setSearchLoading(false);
        })
        .catch((err) => {
          if (controller.signal.aborted) return;
          setSearchError(err instanceof Error ? err.message : String(err));
          setSearchLoading(false);
        });
    }, 150);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [query, rootPath, nodeId, showHidden]);

  const toggleDir = useCallback((dirPath: string) => {
    if (!rootPath) return;
    const cache = getRootCache(explorerCacheKey(rootPath, nodeId));
    if (cache.expanded.has(dirPath)) {
      cache.expanded.delete(dirPath);
      bumpTree();
    } else {
      cache.expanded.add(dirPath);
      bumpTree();
      if (!cache.dirs.has(dirPath)) void fetchDir(dirPath);
    }
  }, [rootPath, nodeId, fetchDir, bumpTree]);

  // Report currently visible directories (root + expanded) to the FS watcher
  const lastWatchedKeyRef = useRef("");
  useEffect(() => {
    void treeVersion;
    if (!onWatchedDirsChange) return;
    const dirs = rootPath ? [rootPath, ...getRootCache(explorerCacheKey(rootPath, nodeId)).expanded] : [];
    const key = `${nodeId ?? ""}\0${dirs.join("\0")}`;
    if (key === lastWatchedKeyRef.current) return;
    lastWatchedKeyRef.current = key;
    onWatchedDirsChange(dirs);
  }, [rootPath, nodeId, treeVersion, onWatchedDirsChange]);

  // Silently refresh directories notified by the FS watcher
  const lastDirtySeq = useRef(0);
  useEffect(() => {
    if (!dirtyDirs || !rootPath || dirtyDirs.seq === lastDirtySeq.current) return;
    lastDirtySeq.current = dirtyDirs.seq;
    const cache = getRootCache(explorerCacheKey(rootPath, nodeId));
    for (const dir of dirtyDirs.dirs) {
      if (dir === rootPath || cache.expanded.has(dir)) {
        void fetchDir(dir, true);
      }
    }
  }, [dirtyDirs, rootPath, nodeId, fetchDir]);

  const handleCollapseAll = useCallback(() => {
    if (!rootPath) return;
    const cache = getRootCache(explorerCacheKey(rootPath, nodeId));
    if (cache.expanded.size === 0) return;
    cache.expanded.clear();
    bumpTree();
  }, [rootPath, nodeId, bumpTree]);

  const flatRows = useMemo((): FlatTreeRow[] => {
    void treeVersion;
    if (!rootPath) return [];
    const cache = getRootCache(explorerCacheKey(rootPath, nodeId));
    const rows: FlatTreeRow[] = [];

    const walk = (dirPath: string, depth: number) => {
      const listing = cache.dirs.get(dirPath);
      if (!listing) return;
      for (const entry of listing.entries) {
        const isExpanded = entry.kind === "dir" && cache.expanded.has(entry.path);
        const childListing = isExpanded ? cache.dirs.get(entry.path) : undefined;
        rows.push({
          entry,
          depth,
          parentPath: dirPath,
          isExpanded,
          isLoading: isExpanded && loadingDirs.has(entry.path) && !childListing,
          error: isExpanded ? dirErrors.get(entry.path) : undefined,
          truncatedInfo: childListing?.truncated ? { shown: childListing.entries.length, total: childListing.totalCount } : undefined,
        });
        if (isExpanded && childListing) walk(entry.path, depth + 1);
      }
    };

    walk(rootPath, 0);
    return rows;
  }, [rootPath, nodeId, treeVersion, loadingDirs, dirErrors]);

  const focusTreeRow = useCallback((targetPath: string) => {
    setFocusedPath(targetPath);
    requestAnimationFrame(() => {
      if (!treeRef.current) return;
      const rows = treeRef.current.querySelectorAll<HTMLButtonElement>("button[data-tree-path]");
      for (const btn of rows) {
        if (btn.dataset.treePath === targetPath) {
          btn.focus();
          break;
        }
      }
    });
  }, []);

  const handleTreeKeyDown = (ev: KeyboardEvent, index: number) => {
    const row = flatRows[index];
    if (!row) return;
    if (ev.key === "ArrowDown") {
      ev.preventDefault();
      const next = flatRows[index + 1];
      if (next) focusTreeRow(next.entry.path);
    } else if (ev.key === "ArrowUp") {
      ev.preventDefault();
      const prev = flatRows[index - 1];
      if (prev) focusTreeRow(prev.entry.path);
    } else if (ev.key === "Home") {
      ev.preventDefault();
      if (flatRows[0]) focusTreeRow(flatRows[0].entry.path);
    } else if (ev.key === "End") {
      ev.preventDefault();
      const last = flatRows[flatRows.length - 1];
      if (last) focusTreeRow(last.entry.path);
    } else if (ev.key === "ArrowRight") {
      ev.preventDefault();
      if (row.entry.kind === "dir") {
        if (!row.isExpanded) toggleDir(row.entry.path);
        else {
          const next = flatRows[index + 1];
          if (next && next.depth > row.depth) focusTreeRow(next.entry.path);
        }
      }
    } else if (ev.key === "ArrowLeft") {
      ev.preventDefault();
      if (row.entry.kind === "dir" && row.isExpanded) {
        toggleDir(row.entry.path);
      } else if (row.depth > 0) {
        focusTreeRow(row.parentPath);
      }
    }
  };

  const openSearchResult = useCallback((item: FileSearchResult) => {
    if (item.kind === "file") {
      onOpenFile(item.path);
      return;
    }
    if (!rootPath) return;
    const targetRoot = rootPath;
    const targetNode = nodeId;
    void expandAncestors(item.path, targetRoot, true, () => rootRef.current !== targetRoot || nodeRef.current !== targetNode).then((ok) => {
      if (ok) focusTreeRow(item.path);
    });
  }, [onOpenFile, rootPath, nodeId, expandAncestors, focusTreeRow]);

  const handleSearchKeyDown = (ev: KeyboardEvent) => {
    if (ev.key === "Escape") {
      ev.preventDefault();
      if (query) setQuery("");
      else onClose();
    } else if (ev.key === "ArrowDown") {
      ev.preventDefault();
      if (searchResults.length > 0) setSearchIndex((i) => Math.min(i + 1, searchResults.length - 1));
    } else if (ev.key === "ArrowUp") {
      ev.preventDefault();
      if (searchResults.length > 0) setSearchIndex((i) => Math.max(i - 1, 0));
    } else if (ev.key === "Enter") {
      const target = searchResults[searchIndex];
      if (target) {
        ev.preventDefault();
        openSearchResult(target);
      }
    }
  };

  const rootCache = rootPath ? getRootCache(explorerCacheKey(rootPath, nodeId)) : undefined;
  const rootListing = rootPath ? rootCache?.dirs.get(rootPath) : undefined;
  const rootLoading = Boolean(rootPath && loadingDirs.has(rootPath) && !rootListing);
  const rootError = rootPath ? dirErrors.get(rootPath) : undefined;
  const isGitRepo = Boolean(gitStatus?.isRepo);
  const effectiveMode: ExplorerMode = isGitRepo && mode === "changes" ? "changes" : "files";
  const gitStatusByPath = useMemo(() => {
    const map = new Map<string, GitChangeStatus>();
    if (gitStatus?.isRepo) {
      for (const f of gitStatus.files) map.set(f.absPath, f.status);
    }
    return map;
  }, [gitStatus]);

  const filteredChanges = useMemo(() => {
    const files = gitStatus?.files ?? [];
    const needle = changesFilter.trim().toLowerCase();
    if (!needle) return files;
    return files.filter((f) => f.path.toLowerCase().includes(needle) || (f.oldPath?.toLowerCase().includes(needle) ?? false));
  }, [gitStatus, changesFilter]);

  const rootLabel = rootPath ? pathBasename(rootPath) : "Files";
  const inSearch = effectiveMode === "files" && query.trim().length > 0;
  const effectiveFocused = focusedPath && flatRows.some((r) => r.entry.path === focusedPath)
    ? focusedPath
    : (activeFilePath && flatRows.some((r) => r.entry.path === activeFilePath) ? activeFilePath : flatRows[0]?.entry.path);

  const branchLabel = gitStatus?.branch || "HEAD";
  const syncParts: string[] = [];
  if (gitStatus?.ahead) syncParts.push(`↑${gitStatus.ahead}`);
  if (gitStatus?.behind) syncParts.push(`↓${gitStatus.behind}`);
  const syncLabel = syncParts.join(" ");

  return (
    <div class="fe-shell">
      <header class="fe-header">
        {effectiveMode === "changes" ? (
          <div class="fe-title-wrap" title={gitStatus?.repoRoot || rootPath || "Git"}>
            <GitBranchSvg />
            <span class="fe-title">{branchLabel}</span>
            {syncLabel && <span class="fe-git-sync" title="Commits ahead/behind upstream">{syncLabel}</span>}
          </div>
        ) : (
          <div class="fe-title-wrap" title={rootPath || "Files"}>
            <FolderIcon open={false} size={14} class="fe-entry-icon fe-icon-dir" />
            <span class="fe-title">{rootLabel}</span>
          </div>
        )}
        <div class="fe-actions">
          {effectiveMode === "changes" ? (
            <button
              type="button"
              class="icon-btn"
              title="Refresh git status"
              aria-label="Refresh git status"
              onClick={() => onRefreshGit?.()}
            >
              <RefreshSvg />
            </button>
          ) : (
            <>
              <button
                type="button"
                class={`icon-btn${showHidden ? " is-active" : ""}`}
                aria-pressed={showHidden}
                title={showHidden ? "Hide dotfiles" : "Show dotfiles"}
                aria-label={showHidden ? "Hide dotfiles" : "Show dotfiles"}
                onClick={() => setShowHidden((v) => !v)}
              >
                <HiddenSvg />
              </button>
              <button type="button" class="icon-btn" title="Collapse all folders" aria-label="Collapse all folders" onClick={handleCollapseAll}>
                <CollapseSvg />
              </button>
            </>
          )}
          <button type="button" class="icon-btn" title="Close explorer" aria-label="Close explorer" onClick={onClose}>
            <CloseIcon size={13} />
          </button>
        </div>
      </header>

      {isGitRepo && (
        <div class="fe-tabs" role="tablist" aria-label="Explorer view">
          <button
            type="button"
            role="tab"
            aria-selected={effectiveMode === "files"}
            class={`fe-tab${effectiveMode === "files" ? " is-active" : ""}`}
            onClick={() => onModeChange?.("files")}
          >
            Files
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={effectiveMode === "changes"}
            class={`fe-tab${effectiveMode === "changes" ? " is-active" : ""}`}
            onClick={() => onModeChange?.("changes")}
          >
            <span>Changes</span>
            {(gitStatus?.totalCount ?? 0) > 0 && (
              <span class="fe-tab-badge">{gitStatus!.totalCount}</span>
            )}
          </button>
        </div>
      )}

      {effectiveMode === "changes" ? (
        <>
          {(gitStatus?.files.length ?? 0) > 0 && (
            <div class="fe-search-bar">
              <SearchSvg />
              <input
                type="text"
                class="fe-search-input"
                value={changesFilter}
                onInput={(ev) => setChangesFilter((ev.currentTarget as HTMLInputElement).value)}
                onKeyDown={(ev) => {
                  if (ev.key === "Escape" && changesFilter) {
                    ev.preventDefault();
                    setChangesFilter("");
                  }
                }}
                placeholder="Filter changes…"
                aria-label="Filter changed files"
                autocapitalize="none"
                spellcheck={false}
                autocomplete="off"
              />
              {changesFilter && (
                <button
                  type="button"
                  class="fe-search-clear icon-btn icon-btn-sm"
                  aria-label="Clear filter"
                  onClick={() => setChangesFilter("")}
                >
                  <CloseIcon size={11} />
                </button>
              )}
            </div>
          )}
          <div class="fe-body" role="region" aria-label="Git changed files">
            {gitError ? (
              <div class="fe-empty fe-error">
                <p>{gitError}</p>
                <button type="button" class="btn btn-sm" onClick={() => onRefreshGit?.()}>Retry</button>
              </div>
            ) : gitLoading && !gitStatus ? (
              <div class="fe-empty">Loading…</div>
            ) : (gitStatus?.files.length ?? 0) === 0 ? (
              <div class="fe-empty">Working tree clean.</div>
            ) : filteredChanges.length === 0 ? (
              <div class="fe-empty">No matching changes.</div>
            ) : (
              <ul class="fe-changes-list" role="listbox" aria-label="Changed files">
                {filteredChanges.map((file) => {
                  const name = pathBasename(file.path) || file.path;
                  const dirPart = file.path.includes("/") ? file.path.slice(0, file.path.lastIndexOf("/")) : "";
                  const isActive = file.absPath === activeFilePath;
                  return (
                    <li key={file.path} role="presentation">
                      <button
                        type="button"
                        role="option"
                        aria-selected={isActive}
                        class={`fe-change-item${isActive ? " is-active" : ""}`}
                        title={gitStatusTitle(file)}
                        onClick={() => (onOpenDiff ? onOpenDiff(file) : onOpenFile(file.absPath))}
                      >
                        <FileSvg name={name} />
                        <span class="fe-search-text">
                          <span class="fe-search-name">{name}</span>
                          {dirPart && <span class="fe-search-dir">{dirPart}</span>}
                        </span>
                        <span class={`fe-git-badge ${gitStatusClass(file.status)}`} aria-hidden="true">
                          {file.status}
                        </span>
                      </button>
                    </li>
                  );
                })}
                {gitStatus?.truncated && (
                  <li class="fe-notice">Showing {gitStatus.files.length} of {gitStatus.totalCount} changes</li>
                )}
              </ul>
            )}
          </div>
        </>
      ) : (
        <>
      <div class="fe-search-bar">
        <SearchSvg />
        <input
          ref={searchInputRef}
          type="text"
          class="fe-search-input"
          value={query}
          onInput={(ev) => setQuery((ev.currentTarget as HTMLInputElement).value)}
          onKeyDown={handleSearchKeyDown}
          placeholder="Search files…"
          aria-label="Search files in workspace"
          autocapitalize="none"
          spellcheck={false}
          autocomplete="off"
        />
        {query && (
          <button
            type="button"
            class="fe-search-clear icon-btn icon-btn-sm"
            aria-label="Clear search"
            onClick={() => { setQuery(""); searchInputRef.current?.focus(); }}
          >
            <CloseIcon size={11} />
          </button>
        )}
      </div>

      {!rootPath ? (
        <div class="fe-empty">No workspace folder for this session.</div>
      ) : inSearch ? (
        <div class="fe-body" role="region" aria-label="File search results">
          {searchError ? (
            <div class="fe-empty fe-error">{searchError}</div>
          ) : searchLoading && searchResults.length === 0 ? (
            <div class="fe-empty">Searching…</div>
          ) : searchResults.length === 0 ? (
            <div class="fe-empty">No matching files.</div>
          ) : (
            <ul class="fe-search-list" role="listbox" aria-label="Matching files">
              {searchResults.map((item, idx) => {
                const dirPart = item.relativePath.includes("/")
                  ? item.relativePath.slice(0, item.relativePath.lastIndexOf("/"))
                  : "";
                return (
                  <li key={item.path} role="presentation">
                    <button
                      type="button"
                      role="option"
                      aria-selected={idx === searchIndex}
                      class={`fe-search-item${idx === searchIndex ? " is-highlighted" : ""}${item.path === activeFilePath ? " is-active" : ""}`}
                      title={item.relativePath}
                      onMouseEnter={() => setSearchIndex(idx)}
                      onClick={() => openSearchResult(item)}
                    >
                      {item.kind === "dir" ? <FolderIcon open={false} size={14} class="fe-entry-icon fe-icon-dir" /> : <FileSvg name={item.name} />}
                      <span class="fe-search-text">
                        <span class="fe-search-name">{item.name}</span>
                        {dirPart && <span class="fe-search-dir">{dirPart}</span>}
                      </span>
                    </button>
                  </li>
                );
              })}
              {searchTruncated && <li class="fe-notice">More matches available - refine search</li>}
            </ul>
          )}
        </div>
      ) : (
        <div ref={treeRef} class="fe-body" role="tree" aria-label={`Files in ${rootLabel}`}>
          {rootError ? (
            <div class="fe-empty fe-error">
              <p>{rootError}</p>
              <button type="button" class="btn btn-sm" onClick={() => void fetchDir(rootPath, true)}>Retry</button>
            </div>
          ) : rootLoading ? (
            <div class="fe-empty">Loading…</div>
          ) : flatRows.length === 0 ? (
            <div class="fe-empty">Empty folder.</div>
          ) : (
            <>
              {flatRows.map((row, idx) => {
                const isDir = row.entry.kind === "dir";
                const isActive = !isDir && row.entry.path === activeFilePath;
                return (
                  <div key={row.entry.path} class="fe-row-wrap">
                    <button
                      type="button"
                      role="treeitem"
                      aria-level={row.depth + 1}
                      aria-expanded={isDir ? row.isExpanded : undefined}
                      aria-selected={isActive}
                      tabIndex={row.entry.path === effectiveFocused ? 0 : -1}
                      data-tree-path={row.entry.path}
                      class={`fe-row${isActive ? " is-active" : ""}${row.entry.broken ? " is-broken" : ""}`}
                      style={{ "--fe-depth": String(row.depth) } as Record<string, string>}
                      title={row.entry.isSymlink ? `${row.entry.name} (symlink)` : row.entry.name}
                      onClick={() => {
                        setFocusedPath(row.entry.path);
                        if (isDir) toggleDir(row.entry.path);
                        else onOpenFile(row.entry.path);
                      }}
                      onKeyDown={(ev) => handleTreeKeyDown(ev, idx)}
                    >
                      <span class="fe-chevron">
                        {isDir ? <ChevronRightIcon size={12} class={`fe-chevron-svg${row.isExpanded ? " is-open" : ""}`} /> : null}
                      </span>
                      {isDir ? <FolderIcon open={row.isExpanded} size={14} class="fe-entry-icon fe-icon-dir" /> : <FileSvg name={row.entry.name} />}
                      <span class="fe-name">{row.entry.name}</span>
                      {row.entry.isSymlink && <span class="fe-symlink-tag" aria-label="symlink">→</span>}
                      {!isDir && gitStatusByPath.has(row.entry.path) && (
                        <span class={`fe-git-badge ${gitStatusClass(gitStatusByPath.get(row.entry.path)!)}`} aria-hidden="true">
                          {gitStatusByPath.get(row.entry.path)}
                        </span>
                      )}
                    </button>
                    {row.isLoading && (
                      <div class="fe-inline-note" style={{ "--fe-depth": String(row.depth + 1) } as Record<string, string>}>
                        Loading…
                      </div>
                    )}
                    {row.error && (
                      <div class="fe-inline-note fe-error" style={{ "--fe-depth": String(row.depth + 1) } as Record<string, string>}>
                        {row.error}
                      </div>
                    )}
                    {row.truncatedInfo && (
                      <div class="fe-inline-note" style={{ "--fe-depth": String(row.depth + 1) } as Record<string, string>}>
                        Showing {row.truncatedInfo.shown} of {row.truncatedInfo.total}
                      </div>
                    )}
                  </div>
                );
              })}
              {rootListing?.truncated && (
                <div class="fe-notice">Showing {rootListing.entries.length} of {rootListing.totalCount} entries</div>
              )}
            </>
          )}
        </div>
      )}
        </>
      )}
    </div>
  );
}
