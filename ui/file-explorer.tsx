import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import { pathBasename, webApi } from "../shared/client";
import {
  ancestorDirsBetween, type FileSearchResponse, type FileSearchResult, type FileTreeEntry, type FileTreeResponse,
} from "../shared/files";
import { CloseIcon } from "./icons";

export interface RevealRequest {
  path: string;
  isDir?: boolean;
  seq: number;
}

export interface DirtyDirsEvent {
  dirs: readonly string[];
  seq: number;
}

export interface FileExplorerProps {
  rootPath?: string;
  activeFilePath?: string;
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

export function dropExplorerCache(root: string): void {
  rootCaches.delete(root);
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

const ChevronSvg = ({ open }: { open: boolean }) => (
  <svg class={`fe-chevron-svg${open ? " is-open" : ""}`} width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <path d="M6 4l4 4-4 4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />
  </svg>
);

const FolderSvg = ({ open }: { open: boolean }) => (
  <svg class="fe-entry-icon fe-icon-dir" width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    {open ? (
      <path d="M1.75 4.25A1.25 1.25 0 0 1 3 3h3l1.25 1.35h5.25A1.25 1.25 0 0 1 13.75 5.6v.9H3.5L1.9 12.25A1.25 1.25 0 0 1 1.75 11.7V4.25Zm1.75 2.25h10.75l-1.35 5.5a1 1 0 0 1-.97.75H2.85a.75.75 0 0 1-.73-.93L3.5 6.5Z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" />
    ) : (
      <path d="M2 4.25A1.25 1.25 0 0 1 3.25 3h3.1l1.3 1.4h5.1A1.25 1.25 0 0 1 14 5.65v6.1A1.25 1.25 0 0 1 12.75 13h-9.5A1.25 1.25 0 0 1 2 11.75v-7.5Z" stroke="currentColor" stroke-width="1.25" stroke-linejoin="round" />
    )}
  </svg>
);

const FileSvg = ({ name }: { name: string }) => (
  <svg class={`fe-entry-icon fe-icon-file ${fileExtCategory(name)}`} width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <path d="M4 2.25h5.25L12.5 5.5v8.25a.75.75 0 0 1-.75.75H4.25a.75.75 0 0 1-.75-.75V3a.75.75 0 0 1 .5-.75Z" stroke="currentColor" stroke-width="1.25" stroke-linejoin="round" />
    <path d="M9 2.5V5.75H12.25" stroke="currentColor" stroke-width="1.25" stroke-linejoin="round" />
  </svg>
);

const HiddenSvg = () => (
  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <path d="M1.75 8s2.25-4 6.25-4 6.25 4 6.25 4-2.25 4-6.25 4-6.25-4-6.25-4Z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round" />
    <circle cx="8" cy="8" r="1.75" stroke="currentColor" stroke-width="1.3" />
  </svg>
);

const CollapseSvg = () => (
  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <path d="M3 4.5h10M5.5 8l2.5 2.5L10.5 8M5.5 13l2.5-2.5L10.5 13" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" />
  </svg>
);

const SearchSvg = () => (
  <svg class="fe-search-icon" width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <circle cx="7" cy="7" r="4.5" stroke="currentColor" stroke-width="1.4" />
    <path d="M10.5 10.5 14 14" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" />
  </svg>
);

export function FileExplorer({
  rootPath,
  activeFilePath,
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
  const [searchResults, setSearchResults] = useState<FileSearchResult[]>([]);
  const [searchTruncated, setSearchTruncated] = useState(false);
  const [searchLoading, setSearchLoading] = useState(false);
  const [searchError, setSearchError] = useState<string | undefined>(undefined);
  const [searchIndex, setSearchIndex] = useState(0);

  const searchInputRef = useRef<HTMLInputElement>(null);
  const treeRef = useRef<HTMLDivElement>(null);
  const inFlightDirs = useRef(new Map<string, Promise<FileTreeResponse | undefined>>());
  const rootRef = useRef(rootPath);
  rootRef.current = rootPath;
  const hiddenRef = useRef(showHidden);
  hiddenRef.current = showHidden;

  const bumpTree = useCallback(() => setTreeVersion((v) => v + 1), []);

  const fetchDir = useCallback(async (dirPath: string, force = false): Promise<FileTreeResponse | undefined> => {
    const currentRoot = rootRef.current;
    if (!currentRoot) return undefined;
    const cache = getRootCache(currentRoot);
    if (!force && cache.dirs.has(dirPath)) return cache.dirs.get(dirPath);

    const hidden = hiddenRef.current;
    const flightKey = `${hidden ? "1" : "0"}\0${dirPath}`;
    const existing = inFlightDirs.current.get(flightKey);
    if (existing && !force) return existing;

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

    const params = new URLSearchParams({ path: dirPath, hidden: hidden ? "1" : "0" });
    const promise = webApi<FileTreeResponse>(`/api/files/tree?${params.toString()}`)
      .then((res) => {
        if (rootRef.current === currentRoot && hiddenRef.current === hidden) {
          cache.dirs.set(dirPath, res);
          bumpTree();
        }
        return res;
      })
      .catch((err) => {
        if (rootRef.current === currentRoot && hiddenRef.current === hidden) {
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
        if (inFlightDirs.current.get(flightKey) === promise) inFlightDirs.current.delete(flightKey);
        setLoadingDirs((prev) => {
          if (!prev.has(dirPath)) return prev;
          const next = new Set(prev);
          next.delete(dirPath);
          return next;
        });
      });

    inFlightDirs.current.set(flightKey, promise);
    return promise;
  }, [bumpTree]);

  // Load root directory whenever rootPath changes
  useEffect(() => {
    setQuery("");
    setSearchResults([]);
    setSearchError(undefined);
    setDirErrors(new Map());
    if (!rootPath) return;
    const cache = getRootCache(rootPath);
    if (!cache.dirs.has(rootPath)) void fetchDir(rootPath);
    else bumpTree();
  }, [rootPath, fetchDir, bumpTree]);

  // Refetch open directories when showHidden changes
  const prevHidden = useRef(showHidden);
  useEffect(() => {
    if (prevHidden.current === showHidden) return;
    prevHidden.current = showHidden;
    if (!rootPath) return;
    const cache = getRootCache(rootPath);
    cache.dirs.clear();
    bumpTree();
    void fetchDir(rootPath, true);
    for (const dir of cache.expanded) void fetchDir(dir, true);
  }, [showHidden, rootPath, fetchDir, bumpTree]);

  // Focus search on Ctrl+P
  useEffect(() => {
    if (!focusSearchSeq) return;
    searchInputRef.current?.focus();
    searchInputRef.current?.select();
  }, [focusSearchSeq]);

  // Handle reveal requests (from "Reveal in tree" or directory link in chat)
  const lastRevealSeq = useRef(0);
  useEffect(() => {
    if (!revealRequest || !rootPath || revealRequest.seq === lastRevealSeq.current) return;
    lastRevealSeq.current = revealRequest.seq;
    const ancestors = ancestorDirsBetween(revealRequest.path, rootPath, Boolean(revealRequest.isDir));
    if (ancestors.length === 0) return;

    let cancelled = false;
    setQuery("");
    const cache = getRootCache(rootPath);

    void (async () => {
      for (const dir of ancestors) {
        if (cancelled) return;
        if (dir !== rootPath) cache.expanded.add(dir);
        await fetchDir(dir);
      }
      if (cancelled) return;
      bumpTree();
      setFocusedPath(revealRequest.path);
      requestAnimationFrame(() => {
        if (cancelled || !treeRef.current) return;
        const rows = treeRef.current.querySelectorAll<HTMLElement>("[data-tree-path]");
        for (const row of rows) {
          if (row.dataset.treePath === revealRequest.path) {
            row.scrollIntoView({ block: "nearest" });
            break;
          }
        }
      });
    })();

    return () => { cancelled = true; };
  }, [revealRequest, rootPath, fetchDir, bumpTree]);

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
  }, [query, rootPath, showHidden]);

  const toggleDir = useCallback((dirPath: string) => {
    if (!rootPath) return;
    const cache = getRootCache(rootPath);
    if (cache.expanded.has(dirPath)) {
      cache.expanded.delete(dirPath);
      bumpTree();
    } else {
      cache.expanded.add(dirPath);
      bumpTree();
      if (!cache.dirs.has(dirPath)) void fetchDir(dirPath);
    }
  }, [rootPath, fetchDir, bumpTree]);

  // Report currently visible directories (root + expanded) to the FS watcher
  const lastWatchedKeyRef = useRef("");
  useEffect(() => {
    void treeVersion;
    if (!onWatchedDirsChange) return;
    const dirs = rootPath ? [rootPath, ...getRootCache(rootPath).expanded] : [];
    const key = dirs.join("\0");
    if (key === lastWatchedKeyRef.current) return;
    lastWatchedKeyRef.current = key;
    onWatchedDirsChange(dirs);
  }, [rootPath, treeVersion, onWatchedDirsChange]);

  // Silently refresh directories notified by the FS watcher
  const lastDirtySeq = useRef(0);
  useEffect(() => {
    if (!dirtyDirs || !rootPath || dirtyDirs.seq === lastDirtySeq.current) return;
    lastDirtySeq.current = dirtyDirs.seq;
    const cache = getRootCache(rootPath);
    for (const dir of dirtyDirs.dirs) {
      if (dir === rootPath || cache.expanded.has(dir)) {
        void fetchDir(dir, true);
      }
    }
  }, [dirtyDirs, rootPath, fetchDir]);

  const handleCollapseAll = useCallback(() => {
    if (!rootPath) return;
    const cache = getRootCache(rootPath);
    if (cache.expanded.size === 0) return;
    cache.expanded.clear();
    bumpTree();
  }, [rootPath, bumpTree]);

  const flatRows = useMemo((): FlatTreeRow[] => {
    void treeVersion;
    if (!rootPath) return [];
    const cache = getRootCache(rootPath);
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
  }, [rootPath, treeVersion, loadingDirs, dirErrors]);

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
    const cache = getRootCache(rootPath);
    const ancestors = ancestorDirsBetween(item.path, rootPath, true);
    setQuery("");
    void (async () => {
      for (const dir of ancestors) {
        if (dir !== rootPath) cache.expanded.add(dir);
        await fetchDir(dir);
      }
      bumpTree();
      focusTreeRow(item.path);
    })();
  }, [onOpenFile, rootPath, fetchDir, bumpTree, focusTreeRow]);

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

  const rootCache = rootPath ? getRootCache(rootPath) : undefined;
  const rootListing = rootPath ? rootCache?.dirs.get(rootPath) : undefined;
  const rootLoading = Boolean(rootPath && loadingDirs.has(rootPath) && !rootListing);
  const rootError = rootPath ? dirErrors.get(rootPath) : undefined;
  const rootLabel = rootPath ? pathBasename(rootPath) : "Files";
  const inSearch = query.trim().length > 0;
  const effectiveFocused = focusedPath && flatRows.some((r) => r.entry.path === focusedPath)
    ? focusedPath
    : (activeFilePath && flatRows.some((r) => r.entry.path === activeFilePath) ? activeFilePath : flatRows[0]?.entry.path);

  return (
    <div class="fe-shell">
      <header class="fe-header">
        <div class="fe-title-wrap" title={rootPath || "Files"}>
          <FolderSvg open={false} />
          <span class="fe-title">{rootLabel}</span>
        </div>
        <div class="fe-actions">
          <button
            type="button"
            class={`fe-icon-btn${showHidden ? " is-active" : ""}`}
            aria-pressed={showHidden}
            title={showHidden ? "Hide dotfiles" : "Show dotfiles"}
            aria-label={showHidden ? "Hide dotfiles" : "Show dotfiles"}
            onClick={() => setShowHidden((v) => !v)}
          >
            <HiddenSvg />
          </button>
          <button type="button" class="fe-icon-btn" title="Collapse all folders" aria-label="Collapse all folders" onClick={handleCollapseAll}>
            <CollapseSvg />
          </button>
          <button type="button" class="fe-icon-btn" title="Close explorer" aria-label="Close explorer" onClick={onClose}>
            <CloseIcon size={13} />
          </button>
        </div>
      </header>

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
            class="fe-search-clear"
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
                      {item.kind === "dir" ? <FolderSvg open={false} /> : <FileSvg name={item.name} />}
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
              <button type="button" class="fe-retry-btn" onClick={() => void fetchDir(rootPath, true)}>Retry</button>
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
                        {isDir ? <ChevronSvg open={row.isExpanded} /> : null}
                      </span>
                      {isDir ? <FolderSvg open={row.isExpanded} /> : <FileSvg name={row.entry.name} />}
                      <span class="fe-name">{row.entry.name}</span>
                      {row.entry.isSymlink && <span class="fe-symlink-tag" aria-label="symlink">→</span>}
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
    </div>
  );
}
