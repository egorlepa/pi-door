import { render } from "preact";
import { pathBasename, webApi } from "../shared/client";
import { parseFileReference, type FileContentResponse, type FileWatchEvent } from "../shared/files";
import type { GitChangedFile, GitChangeStatus, GitDiffResponse, GitStatusResponse } from "../shared/git";
import { dropExplorerCache, FileExplorer, type DirtyDirsEvent, type ExplorerMode, type RevealRequest } from "./file-explorer";
import { FileViewer, type FileViewMode, type OpenFileTab } from "./file-viewer";

const MIN_EXPLORER_WIDTH = 180;
const MAX_EXPLORER_WIDTH = 480;
const DEFAULT_VIEWER_RATIO = 50;
const MIN_VIEWER_RATIO = 25;
const MAX_VIEWER_RATIO = 75;
const MAX_OPEN_TABS = 12;
const SESSION_STORAGE_KEY = "pi-door:session-files";

interface PersistedTab {
  path: string;
  lineStart?: number;
  lineEnd?: number;
  viewMode?: FileViewMode;
}

interface PersistedSessionState {
  explorerOpen?: boolean;
  explorerMode?: ExplorerMode;
  tabs?: PersistedTab[];
  activePath?: string;
}

interface SessionFileState {
  cwd?: string;
  nodeId?: string;
  explorerOpen: boolean;
  explorerMode?: ExplorerMode;
  tabs: OpenFileTab[];
  activePath?: string;
}

export interface FileWorkspaceElements {
  workspace: HTMLElement;
  conversationBody: HTMLElement;
  explorerPanel: HTMLElement;
  explorerResizer: HTMLElement;
  viewerPanel: HTMLElement;
  paneResizer: HTMLElement;
  toggleExplorerBtn: HTMLButtonElement;
  gitBtn?: HTMLButtonElement;
  gitBranchEl?: HTMLElement;
  gitCountEl?: HTMLElement;
  openWatch?: (url: string, handlers: { onMessage: (data: string) => void; onReconnect: () => void }) => { close(): void };
}

export interface FileWorkspaceController {
  setSession(sessionId: string | undefined, cwd: string | undefined, nodeId?: string): void;
  updateCwd(sessionId: string, cwd: string | undefined, nodeId?: string): void;
  dropSession(sessionId: string): void;
  pruneSessions(liveSessionIds: ReadonlySet<string>): void;
  openReference(href: string, baseDir?: string): void;
  scheduleGitRefresh(): void;
  toggleExplorer(): void;
  closeMobileOverlays(): void;
}

function resolveClientPath(requested: string, baseDir?: string): string {
  if (!baseDir || requested.startsWith("/") || requested.startsWith("~") || /^file:/i.test(requested)) {
    return requested;
  }
  const baseParts = baseDir.replace(/\/+$/, "").split("/").filter(Boolean);
  for (const part of requested.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") baseParts.pop();
    else baseParts.push(part);
  }
  return "/" + baseParts.join("/");
}

function loadPersistedStates(): Map<string, SessionFileState> {
  const result = new Map<string, SessionFileState>();
  try {
    const raw = sessionStorage.getItem(SESSION_STORAGE_KEY);
    if (!raw) return result;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return result;
    for (const [id, entry] of Object.entries(parsed as Record<string, unknown>)) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const obj = entry as PersistedSessionState;
      const explorerOpen = obj.explorerOpen === true;
      const explorerMode: ExplorerMode | undefined = obj.explorerMode === "changes" ? "changes" : undefined;
      const tabs: OpenFileTab[] = [];
      if (Array.isArray(obj.tabs)) {
        for (const item of obj.tabs.slice(0, MAX_OPEN_TABS)) {
          if (!item || typeof item !== "object" || typeof item.path !== "string" || !item.path) continue;
          tabs.push({
            path: item.path,
            name: pathBasename(item.path) || item.path,
            ...(typeof item.lineStart === "number" && item.lineStart >= 1 ? { lineStart: item.lineStart } : {}),
            ...(typeof item.lineEnd === "number" && item.lineEnd >= 1 ? { lineEnd: item.lineEnd } : {}),
            ...(item.viewMode === "preview" || item.viewMode === "raw" || item.viewMode === "diff" ? { viewMode: item.viewMode } : {}),
            loading: false,
          });
        }
      }
      if (!explorerOpen && tabs.length === 0) continue;
      const activePath = typeof obj.activePath === "string" && tabs.some((t) => t.path === obj.activePath)
        ? obj.activePath
        : tabs[0]?.path;
      result.set(id, { explorerOpen, ...(explorerMode ? { explorerMode } : {}), tabs, activePath });
    }
  } catch { /* Ignore corrupt or unavailable sessionStorage. */ }
  return result;
}

function savePersistedStates(states: Map<string, SessionFileState>): void {
  try {
    const out: Record<string, PersistedSessionState> = {};
    let count = 0;
    for (const [id, state] of states) {
      if (!state.explorerOpen && state.tabs.length === 0) continue;
      out[id] = {
        ...(state.explorerOpen ? { explorerOpen: true } : {}),
        ...(state.explorerMode === "changes" ? { explorerMode: "changes" } : {}),
        ...(state.tabs.length > 0 ? {
          tabs: state.tabs.map((t) => ({
            path: t.path,
            ...(t.lineStart !== undefined ? { lineStart: t.lineStart } : {}),
            ...(t.lineEnd !== undefined ? { lineEnd: t.lineEnd } : {}),
            ...(t.viewMode ? { viewMode: t.viewMode } : {}),
          })),
          ...(state.activePath ? { activePath: state.activePath } : {}),
        } : {}),
      };
      count++;
    }
    if (count === 0) sessionStorage.removeItem(SESSION_STORAGE_KEY);
    else sessionStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(out));
  } catch { /* Ignore quota or private-mode errors. */ }
}

export function mountFileWorkspace(els: FileWorkspaceElements): FileWorkspaceController {
  const mobileQuery = window.matchMedia("(max-width: 900px)");
  const sessionStates = loadPersistedStates();
  const persistStates = () => savePersistedStates(sessionStates);

  let currentSessionId: string | undefined;
  let currentCwd: string | undefined;
  let currentNodeId: string | undefined;
  const gitCacheKey = (cwd: string, nodeId?: string) => (nodeId ? `${nodeId}\0${cwd}` : cwd);
  let mobileExplorerOpen = false;
  let explorerWidth: number | undefined;
  let viewerRatio = DEFAULT_VIEWER_RATIO;
  let viewerMaximized = false;
  let revealSeq = 0;
  let dirtyDirsSeq = 0;
  let lineFocusSeq = 0;
  let revealRequest: RevealRequest | undefined;
  let dirtyDirs: DirtyDirsEvent | undefined;
  let watchedExplorerDirs: string[] = [];
  let watchSource: { close(): void } | undefined;
  let watchTimer: number | undefined;
  let currentWatchUrl = "";
  const fileControllers = new WeakMap<OpenFileTab, AbortController>();
  const diffControllers = new WeakMap<OpenFileTab, AbortController>();
  const gitCache = new Map<string, GitStatusResponse>();
  let gitLoading = false;
  let gitError: string | undefined;
  let gitReqSeq = 0;
  let gitRefreshTimer: number | undefined;

  const startTabReq = (map: WeakMap<OpenFileTab, AbortController>, tab: OpenFileTab): AbortController => {
    map.get(tab)?.abort();
    const controller = new AbortController();
    map.set(tab, controller);
    return controller;
  };
  const isTabReqCurrent = (map: WeakMap<OpenFileTab, AbortController>, sessionId: string, state: SessionFileState, tab: OpenFileTab, controller: AbortController): boolean =>
    map.get(tab) === controller && !controller.signal.aborted && sessionStates.get(sessionId) === state && state.tabs.includes(tab);

  function abortTabRequests(tab: OpenFileTab): void {
    fileControllers.get(tab)?.abort();
    fileControllers.delete(tab);
    diffControllers.get(tab)?.abort();
    diffControllers.delete(tab);
  }

  function ensureTab(
    state: SessionFileState,
    tabPath: string,
    opts?: { fallbackName?: string; matchPath?: string; defaults?: Partial<OpenFileTab> },
  ): { tab: OpenFileTab; existing: boolean } {
    const existing = state.tabs.find(
      (t) => t.path === tabPath || (opts?.matchPath !== undefined && t.path === opts.matchPath),
    );
    if (existing) return { tab: existing, existing: true };
    if (state.tabs.length >= MAX_OPEN_TABS) {
      const evictIdx = state.tabs.findIndex((t) => t.path !== state.activePath);
      const [evicted] = state.tabs.splice(evictIdx >= 0 ? evictIdx : 0, 1);
      if (evicted) abortTabRequests(evicted);
    }
    const tab: OpenFileTab = {
      path: tabPath,
      name: opts?.fallbackName || pathBasename(tabPath) || tabPath,
      loading: false,
      ...opts?.defaults,
    };
    state.tabs.push(tab);
    return { tab, existing: false };
  }

  const applyDimensions = () => {
    if (explorerWidth === undefined) {
      els.workspace.style.removeProperty("--explorer-width");
      els.explorerResizer.removeAttribute("aria-valuenow");
    } else {
      els.workspace.style.setProperty("--explorer-width", `${Math.round(explorerWidth)}px`);
      els.explorerResizer.setAttribute("aria-valuenow", String(Math.round(explorerWidth)));
    }
    els.conversationBody.style.setProperty("--viewer-ratio", `${viewerRatio.toFixed(1)}%`);
    els.paneResizer.setAttribute("aria-valuenow", String(Math.round(viewerRatio)));
  };
  applyDimensions();

  const getState = (sessionId: string): SessionFileState => {
    let state = sessionStates.get(sessionId);
    if (!state) {
      state = { cwd: sessionId === currentSessionId ? currentCwd : undefined, nodeId: sessionId === currentSessionId ? currentNodeId : undefined, explorerOpen: false, tabs: [] };
      sessionStates.set(sessionId, state);
    }
    return state;
  };

  const isExplorerVisible = (): boolean => {
    if (!currentSessionId) return false;
    if (mobileQuery.matches) return mobileExplorerOpen;
    return sessionStates.get(currentSessionId)?.explorerOpen === true;
  };


  const getExplorerMode = (): ExplorerMode => {
    if (!currentSessionId) return "files";
    return sessionStates.get(currentSessionId)?.explorerMode === "changes" ? "changes" : "files";
  };

  const setExplorerMode = (mode: ExplorerMode) => {
    if (!currentSessionId) return;
    getState(currentSessionId).explorerMode = mode;
    persistStates();
    syncLayout();
  };

  const getCurrentGitStatus = (): GitStatusResponse | undefined => (
    currentCwd ? gitCache.get(gitCacheKey(currentCwd, currentNodeId)) : undefined
  );

  const getGitWatchFiles = (): string[] => {
    const status = getCurrentGitStatus();
    if (!status?.isRepo || !status.gitDir) return [];
    const base = status.gitDir.replace(/\/+$/, "");
    return [`${base}/HEAD`, `${base}/index`];
  };

  const closeWatch = () => {
    if (watchTimer !== undefined) { window.clearTimeout(watchTimer); watchTimer = undefined; }
    watchSource?.close();
    watchSource = undefined;
    currentWatchUrl = "";
  };

  async function fetchGitStatus(cwd: string, options?: { silent?: boolean; skipDiffRefresh?: boolean }): Promise<void> {
    const reqId = ++gitReqSeq;
    const nodeId = currentNodeId;
    const cacheKey = gitCacheKey(cwd, nodeId);
    if (!options?.silent && !gitCache.has(cacheKey)) {
      gitLoading = true;
      gitError = undefined;
      if (currentCwd === cwd && currentNodeId === nodeId) syncLayout();
    }
    try {
      const gitParams = new URLSearchParams({ dir: cwd });
      if (nodeId) gitParams.set("node", nodeId);
      const res = await webApi<GitStatusResponse>(`/api/git/status?${gitParams.toString()}`);
      if (reqId !== gitReqSeq || currentCwd !== cwd || currentNodeId !== nodeId) return;
      gitCache.set(cacheKey, res);
      gitLoading = false;
      gitError = undefined;
      syncLayout();
      if (!options?.skipDiffRefresh && currentSessionId && res.isRepo) {
        const activeState = sessionStates.get(currentSessionId);
        const activeTab = activeState?.tabs.find((t) => t.path === activeState.activePath);
        if (activeTab && activeTab.viewMode === "diff") {
          const matched = res.files.find((f) => f.absPath === activeTab.path);
          void fetchDiffIntoTab(currentSessionId, activeTab.path, {
            oldPath: matched?.oldPath ?? activeTab.gitOldPath,
            gitStatus: matched?.status ?? activeTab.gitStatus,
            silent: true,
          });
        }
      }
    } catch (err) {
      if (reqId !== gitReqSeq || currentCwd !== cwd || currentNodeId !== nodeId) return;
      gitLoading = false;
      if (!options?.silent) {
        gitError = err instanceof Error ? err.message : String(err);
        syncLayout();
      }
    }
  }

  function scheduleGitRefresh(): void {
    if (!currentSessionId || !currentCwd) return;
    const cwd = currentCwd;
    const nodeId = currentNodeId;
    if (gitRefreshTimer !== undefined) window.clearTimeout(gitRefreshTimer);
    gitRefreshTimer = window.setTimeout(() => {
      gitRefreshTimer = undefined;
      if (currentSessionId && currentCwd === cwd && currentNodeId === nodeId) {
        void fetchGitStatus(cwd, { silent: true });
      }
    }, 250);
  }

  async function fetchDiffIntoTab(
    sessionId: string,
    tabPath: string,
    opts?: { oldPath?: string; gitStatus?: GitChangeStatus; silent?: boolean; activate?: boolean },
  ): Promise<void> {
    const state = getState(sessionId);
    const nodeId = state.nodeId ?? currentNodeId;
    const repoRoot = state.cwd ? (gitCache.get(gitCacheKey(state.cwd, nodeId))?.repoRoot ?? state.cwd) : currentCwd;
    if (!repoRoot) return;

    const { tab } = ensureTab(state, tabPath, {
      defaults: { viewMode: "diff", loading: false, diffLoading: true },
    });

    const controller = startTabReq(diffControllers, tab);

    if (opts?.gitStatus) tab.gitStatus = opts.gitStatus;
    if (opts?.oldPath !== undefined) tab.gitOldPath = opts.oldPath;
    if (!opts?.silent) {
      tab.viewMode = "diff";
      tab.diffLoading = true;
      tab.diffError = undefined;
      if (opts?.activate !== false) state.activePath = tab.path;
      persistStates();
      if (mobileQuery.matches && opts?.activate !== false) mobileExplorerOpen = false;
      if (currentSessionId === sessionId) syncLayout();
    }

    const params = new URLSearchParams({ dir: repoRoot, path: tab.path });
    if (tab.gitOldPath) params.set("oldPath", tab.gitOldPath);
    if (nodeId) params.set("node", nodeId);

    try {
      const res = await webApi<GitDiffResponse>(`/api/git/diff?${params.toString()}`, undefined, controller.signal);
      if (!isTabReqCurrent(diffControllers, sessionId, state, tab, controller)) {
        return;
      }
      diffControllers.delete(tab);
      const prev = tab.diffData;
      if (
        opts?.silent && prev && !tab.diffError
        && prev.diff === res.diff && prev.status === res.status
        && prev.binary === res.binary && prev.empty === res.empty
        && prev.truncated === res.truncated && prev.oldPath === res.oldPath
      ) {
        return;
      }
      tab.diffData = res;
      tab.gitStatus = res.status;
      tab.gitOldPath = res.oldPath;
      tab.diffLoading = false;
      tab.diffError = undefined;
      if (currentSessionId === sessionId) syncLayout();
    } catch (err) {
      if (!isTabReqCurrent(diffControllers, sessionId, state, tab, controller)) {
        return;
      }
      diffControllers.delete(tab);
      const wasLoading = Boolean(tab.diffLoading);
      tab.diffLoading = false;
      if (opts?.silent && tab.diffData) {
        if (wasLoading && currentSessionId === sessionId) syncLayout();
        return;
      }
      tab.diffError = err instanceof Error ? err.message : String(err);
      if (currentSessionId === sessionId) syncLayout();
    }
  }

  async function refreshTabSilently(
    sessionId: string,
    tabPath: string,
    opts?: { skipDiffRefresh?: boolean },
  ): Promise<void> {
    const state = sessionStates.get(sessionId);
    const tab = state?.tabs.find((t) => t.path === tabPath);
    if (!state || !tab) return;
    if (tab.viewMode === "diff") {
      if (!opts?.skipDiffRefresh) {
        await fetchDiffIntoTab(sessionId, tab.path, {
          oldPath: tab.gitOldPath,
          gitStatus: tab.gitStatus,
          silent: true,
        });
      }
      if (!tab.data || sessionStates.get(sessionId) !== state || !state.tabs.includes(tab)) return;
    }
    const controller = startTabReq(fileControllers, tab);
    try {
      const res = await webApi<FileContentResponse>(
        `/api/files/content?${(() => { const p = new URLSearchParams({ path: tab.path }); const nid = state.nodeId ?? currentNodeId; if (nid) p.set("node", nid); return p.toString(); })()}`,
        undefined,
        controller.signal,
      );
      if (!isTabReqCurrent(fileControllers, sessionId, state, tab, controller)) {
        return;
      }
      fileControllers.delete(tab);
      if (res.kind === "dir") return;
      const prev = tab.data;
      if (
        prev && !tab.error && prev.kind === res.kind
        && prev.mtimeMs === res.mtimeMs && prev.size === res.size
      ) {
        return;
      }
      tab.data = res;
      tab.name = res.name;
      tab.error = undefined;
      tab.loading = false;
      if (currentSessionId === sessionId) syncLayout();
    } catch (err) {
      if (!isTabReqCurrent(fileControllers, sessionId, state, tab, controller)) {
        return;
      }
      fileControllers.delete(tab);
      if (tab.viewMode === "diff") {
        tab.data = undefined;
        if (currentSessionId === sessionId) syncLayout();
        return;
      }
      tab.loading = false;
      tab.error = err instanceof Error ? err.message : String(err);
      if (currentSessionId === sessionId) syncLayout();
    }
  }

  const syncWatch = () => {
    if (!els.openWatch) return;
    const explorerVisible = isExplorerVisible();
    const dirs = explorerVisible
      ? [...new Set(watchedExplorerDirs.length > 0 ? watchedExplorerDirs : (currentCwd ? [currentCwd] : []))].sort()
      : [];
    const tabFiles = currentSessionId
      ? (sessionStates.get(currentSessionId)?.tabs ?? []).map((t) => t.path)
      : [];
    const gitFiles = currentSessionId ? getGitWatchFiles() : [];
    const files = [...new Set([...tabFiles, ...gitFiles])].sort();

    if (dirs.length === 0 && files.length === 0) {
      closeWatch();
      return;
    }

    const params = new URLSearchParams();
    for (const d of dirs) params.append("dir", d);
    for (const f of files) params.append("file", f);
    if (currentNodeId) params.set("node", currentNodeId);
    const nextUrl = `/api/files/watch?${params.toString()}`;
    if (watchTimer !== undefined) {
      window.clearTimeout(watchTimer);
      watchTimer = undefined;
    }
    if (nextUrl === currentWatchUrl) return;

    watchTimer = window.setTimeout(() => {
      watchTimer = undefined;
      if (nextUrl === currentWatchUrl) return;
      watchSource?.close();
      currentWatchUrl = nextUrl;
      watchSource = els.openWatch!(nextUrl, {
        onMessage(raw) {
          let payload: FileWatchEvent;
          try { payload = JSON.parse(raw) as FileWatchEvent; }
          catch { return; }
          const gitWatchSet = new Set(getGitWatchFiles());
          if (payload.dirs && payload.dirs.length > 0) {
            if (isExplorerVisible()) {
              dirtyDirs = { dirs: payload.dirs, seq: ++dirtyDirsSeq };
              syncLayout();
            }
            scheduleGitRefresh();
          }
          if (payload.files && payload.files.length > 0 && currentSessionId) {
            const sid = currentSessionId;
            const activeState = sessionStates.get(sid);
            let touchedGit = false;
            for (const f of payload.files) {
              if (gitWatchSet.has(f)) {
                touchedGit = true;
              } else {
                touchedGit = true;
                const isActiveDiffTab = activeState?.activePath === f
                  && activeState.tabs.some((t) => t.path === f && t.viewMode === "diff");
                void refreshTabSilently(sid, f, { skipDiffRefresh: isActiveDiffTab });
              }
            }
            if (touchedGit) scheduleGitRefresh();
          }
        },
        onReconnect() {
          if (isExplorerVisible() && watchedExplorerDirs.length > 0) {
            dirtyDirs = { dirs: [...watchedExplorerDirs], seq: ++dirtyDirsSeq };
            syncLayout();
          }
          if (currentSessionId) {
            const activeState = sessionStates.get(currentSessionId);
            const activePath = activeState?.activePath;
            if (activePath) {
              const isActiveDiffTab = activeState?.tabs.some((t) => t.path === activePath && t.viewMode === "diff") ?? false;
              void refreshTabSilently(currentSessionId, activePath, { skipDiffRefresh: isActiveDiffTab });
            }
          }
          scheduleGitRefresh();
        },
      });
    }, 80);
  };

  const syncLayout = () => {
    const hasSession = Boolean(currentSessionId);
    const state = currentSessionId ? sessionStates.get(currentSessionId) : undefined;
    const tabs = state?.tabs ?? [];
    const hasViewer = hasSession && tabs.length > 0;
    const explorerVisible = isExplorerVisible();

    els.explorerPanel.hidden = !explorerVisible;
    els.explorerResizer.hidden = !explorerVisible || mobileQuery.matches;
    els.viewerPanel.hidden = !hasViewer;
    els.paneResizer.hidden = !hasViewer || viewerMaximized || mobileQuery.matches;

    els.workspace.classList.toggle("has-explorer", explorerVisible);
    els.workspace.classList.toggle("mobile-explorer-open", hasSession && mobileQuery.matches && mobileExplorerOpen);
    els.conversationBody.classList.toggle("has-viewer", hasViewer);
    els.conversationBody.classList.toggle("viewer-maximized", hasViewer && viewerMaximized);

    const gitStatus = getCurrentGitStatus();
    const explorerMode: ExplorerMode = gitStatus?.isRepo && state?.explorerMode === "changes" ? "changes" : "files";
    const gitChangedPaths = new Map<string, GitChangedFile>();
    if (gitStatus?.isRepo) {
      for (const f of gitStatus.files) gitChangedPaths.set(f.absPath, f);
    }

    els.toggleExplorerBtn.setAttribute("aria-pressed", String(explorerVisible));
    els.toggleExplorerBtn.classList.toggle("is-active", explorerVisible);

    if (els.gitBtn) {
      const showGit = hasSession && Boolean(gitStatus?.isRepo);
      els.gitBtn.hidden = !showGit;
      if (showGit && gitStatus) {
        const branch = gitStatus.branch || "HEAD";
        if (els.gitBranchEl) els.gitBranchEl.textContent = branch;
        if (els.gitCountEl) {
          if (gitStatus.totalCount > 0) {
            els.gitCountEl.textContent = String(gitStatus.totalCount);
            els.gitCountEl.hidden = false;
          } else {
            els.gitCountEl.hidden = true;
          }
        }
        const gitActive = explorerVisible && explorerMode === "changes";
        els.gitBtn.setAttribute("aria-pressed", String(gitActive));
        els.gitBtn.classList.toggle("is-active", gitActive);
        els.gitBtn.title = gitStatus.totalCount > 0
          ? `${branch} (${gitStatus.totalCount} changed) - click to toggle git changes`
          : `${branch} (clean) - click to toggle git changes`;
      }
    }

    if (explorerVisible) {
      const sid = currentSessionId!;
      render(
        <FileExplorer
          rootPath={currentCwd}
          nodeId={currentNodeId}
          activeFilePath={state?.activePath}
          mode={explorerMode}
          onModeChange={(nextMode) => {
            setExplorerMode(nextMode);
            if (nextMode === "changes" && currentCwd) {
              void fetchGitStatus(currentCwd, { silent: gitCache.has(gitCacheKey(currentCwd, currentNodeId)), skipDiffRefresh: true });
            }
          }}
          gitStatus={gitStatus}
          gitLoading={gitLoading}
          gitError={gitError}
          onRefreshGit={() => {
            if (currentCwd) void fetchGitStatus(currentCwd);
          }}
          onOpenDiff={(file) => {
            void fetchDiffIntoTab(sid, file.absPath, {
              oldPath: file.oldPath,
              gitStatus: file.status,
              activate: true,
            });
          }}
          revealRequest={revealRequest}
          dirtyDirs={dirtyDirs}
          onWatchedDirsChange={(dirs) => {
            watchedExplorerDirs = dirs;
            syncWatch();
          }}
          onOpenFile={(filePath) => openFilePath(filePath)}
          onClose={() => setExplorerOpen(false)}
        />,
        els.explorerPanel,
      );
    } else {
      watchedExplorerDirs = [];
      render(null, els.explorerPanel);
    }

    if (hasViewer && currentSessionId) {
      const sid = currentSessionId;
      render(
        <FileViewer
          tabs={tabs}
          activePath={state?.activePath}
          rootPath={currentCwd}
          nodeId={currentNodeId}
          maximized={viewerMaximized}
          gitChangedPaths={gitChangedPaths}
          onSelectTab={(path) => {
            const s = getState(sid);
            s.activePath = path;
            persistStates();
            const target = s.tabs.find((t) => t.path === path);
            if (target?.viewMode === "diff") {
              if (!target.diffData && !target.diffLoading && !target.diffError) {
                const matched = gitChangedPaths.get(target.path);
                void fetchDiffIntoTab(sid, path, {
                  oldPath: matched?.oldPath ?? target.gitOldPath,
                  gitStatus: matched?.status ?? target.gitStatus,
                });
              } else {
                syncLayout();
              }
            } else if (target && !target.data && !target.loading && !target.error) {
              void fetchIntoTab(sid, path);
            } else {
              syncLayout();
            }
          }}
          onCloseTab={(path) => closeTab(sid, path)}
          onCloseAll={() => closeAllTabs(sid)}
          onRefresh={(path, mode) => {
            const s = getState(sid);
            const target = s.tabs.find((t) => t.path === path);
            if (mode === "diff") {
              const matched = gitChangedPaths.get(target?.path ?? path);
              void fetchDiffIntoTab(sid, path, {
                oldPath: matched?.oldPath ?? target?.gitOldPath,
                gitStatus: matched?.status ?? target?.gitStatus,
              });
            } else {
              void fetchIntoTab(sid, path);
            }
          }}
          onSetViewMode={(path, mode) => {
            const s = getState(sid);
            const tab = s.tabs.find((t) => t.path === path);
            if (!tab) return;
            tab.viewMode = mode;
            persistStates();
            if (mode === "diff") {
              const matched = gitChangedPaths.get(tab.path);
              void fetchDiffIntoTab(sid, path, {
                oldPath: matched?.oldPath ?? tab.gitOldPath,
                gitStatus: matched?.status ?? tab.gitStatus,
                silent: Boolean(tab.diffData),
              });
              if (tab.diffData) syncLayout();
            } else if (!tab.data && !tab.loading) {
              void fetchIntoTab(sid, path, { keepViewMode: mode });
            } else {
              syncLayout();
            }
          }}
          onSelectLineRange={(path, lineStart, lineEnd) => {
            const s = getState(sid);
            const tab = s.tabs.find((t) => t.path === path);
            if (!tab) return;
            tab.lineStart = lineStart;
            tab.lineEnd = lineEnd;
            persistStates();
            syncLayout();
          }}
          onOpenFileAtLine={(path, line) => {
            const s = getState(sid);
            const tab = s.tabs.find((t) => t.path === path);
            if (tab?.data && !tab.error) {
              tab.viewMode = "raw";
              tab.lineStart = line;
              tab.lineEnd = undefined;
              tab.lineFocusSeq = ++lineFocusSeq;
              s.activePath = tab.path;
              persistStates();
              if (mobileQuery.matches) mobileExplorerOpen = false;
              syncLayout();
              return;
            }
            void fetchIntoTab(sid, path, { lineStart: line });
          }}
          onToggleMaximize={() => {
            viewerMaximized = !viewerMaximized;
            syncLayout();
          }}
          onRevealInTree={(path) => revealInTree(path, false)}
          onOpenReference={(href, baseDir) => openReference(href, baseDir)}
        />,
        els.viewerPanel,
      );
    } else {
      render(null, els.viewerPanel);
    }
    syncWatch();
  };

  function setExplorerOpen(open: boolean): void {
    if (!currentSessionId) return;
    if (mobileQuery.matches) {
      mobileExplorerOpen = open;
    } else {
      getState(currentSessionId).explorerOpen = open;
      persistStates();
    }
    syncLayout();
  }

  function revealInTree(targetPath: string, isDir: boolean): void {
    if (!currentSessionId) return;
    getState(currentSessionId).explorerMode = "files";
    persistStates();
    revealRequest = { path: targetPath, isDir, seq: ++revealSeq };
    setExplorerOpen(true);
  }

  function closeTab(sessionId: string, path: string): void {
    const state = sessionStates.get(sessionId);
    if (!state) return;
    const idx = state.tabs.findIndex((t) => t.path === path);
    if (idx < 0) return;
    const [removed] = state.tabs.splice(idx, 1);
    if (removed) abortTabRequests(removed);
    if (state.activePath === path) {
      const next = state.tabs[idx] ?? state.tabs[idx - 1];
      state.activePath = next?.path;
    }
    if (state.tabs.length === 0) viewerMaximized = false;
    persistStates();
    if (currentSessionId === sessionId) syncLayout();
  }

  function closeAllTabs(sessionId: string): void {
    const state = sessionStates.get(sessionId);
    if (!state) return;
    for (const tab of state.tabs) abortTabRequests(tab);
    state.tabs = [];
    state.activePath = undefined;
    viewerMaximized = false;
    persistStates();
    if (currentSessionId === sessionId) syncLayout();
  }

  function dropSession(sessionId: string): void {
    const removed = sessionStates.get(sessionId);
    if (removed) {
      for (const tab of removed.tabs) abortTabRequests(tab);
    }
    sessionStates.delete(sessionId);
    if (removed) persistStates();
    if (removed?.cwd) {
      let stillReferenced = false;
      for (const state of sessionStates.values()) {
        if (state.cwd === removed.cwd && state.nodeId === removed.nodeId) { stillReferenced = true; break; }
      }
      if (!stillReferenced) { dropExplorerCache(removed.cwd, removed.nodeId); gitCache.delete(gitCacheKey(removed.cwd, removed.nodeId)); }
    }
    if (currentSessionId === sessionId) {
      currentSessionId = undefined;
      currentCwd = undefined;
      currentNodeId = undefined;
      mobileExplorerOpen = false;
      viewerMaximized = false;
      syncLayout();
    }
  }


  function pruneSessions(liveSessionIds: ReadonlySet<string>): void {
    const toDrop: string[] = [];
    for (const id of sessionStates.keys()) {
      if (id !== currentSessionId && !liveSessionIds.has(id)) toDrop.push(id);
    }
    for (const id of toDrop) dropSession(id);
  }

  async function fetchIntoTab(
    sessionId: string,
    requestedPath: string,
    opts?: { baseDir?: string; lineStart?: number; lineEnd?: number; keepViewMode?: FileViewMode },
  ): Promise<void> {
    const state = getState(sessionId);
    const guessedPath = resolveClientPath(requestedPath, opts?.baseDir);
    const { tab, existing } = ensureTab(state, guessedPath, {
      matchPath: requestedPath,
      fallbackName: pathBasename(guessedPath) || requestedPath,
      defaults: { loading: true },
    });

    const controller = startTabReq(fileControllers, tab);

    if (opts?.lineStart !== undefined) {
      tab.lineStart = opts.lineStart;
      tab.lineEnd = opts.lineEnd;
      tab.lineFocusSeq = ++lineFocusSeq;
      tab.viewMode = "raw";
    } else if (opts?.keepViewMode) {
      tab.viewMode = opts.keepViewMode;
    } else if (tab.viewMode === "diff") {
      tab.viewMode = undefined;
    }
    tab.loading = true;
    tab.error = undefined;
    state.activePath = tab.path;
    persistStates();
    if (mobileQuery.matches) mobileExplorerOpen = false;
    if (currentSessionId === sessionId) syncLayout();

    const params = new URLSearchParams({ path: requestedPath });
    if (opts?.baseDir) params.set("baseDir", opts.baseDir);
    const nodeId = state.nodeId ?? currentNodeId;
    if (nodeId) params.set("node", nodeId);

    try {
      const res = await webApi<FileContentResponse>(`/api/files/content?${params.toString()}`, undefined, controller.signal);
      if (!isTabReqCurrent(fileControllers, sessionId, state, tab, controller)) {
        return;
      }
      fileControllers.delete(tab);

      if (res.kind === "dir") {
        if (!existing) {
          const tempIdx = state.tabs.indexOf(tab);
          if (tempIdx >= 0) state.tabs.splice(tempIdx, 1);
          abortTabRequests(tab);
          if (state.activePath === tab.path) state.activePath = state.tabs[state.tabs.length - 1]?.path;
          persistStates();
        } else {
          tab.loading = false;
        }
        if (currentSessionId === sessionId) revealInTree(res.path, true);
        return;
      }

      const duplicate = state.tabs.find((t) => t !== tab && t.path === res.path);
      if (duplicate) {
        const tempIdx = state.tabs.indexOf(tab);
        if (tempIdx >= 0) state.tabs.splice(tempIdx, 1);
        abortTabRequests(tab);
        fileControllers.get(duplicate)?.abort();
        fileControllers.delete(duplicate);
        duplicate.data = res;
        duplicate.name = res.name;
        duplicate.loading = false;
        duplicate.error = undefined;
        if (opts?.lineStart !== undefined) {
          duplicate.lineStart = opts.lineStart;
          duplicate.lineEnd = opts.lineEnd;
          duplicate.lineFocusSeq = ++lineFocusSeq;
          duplicate.viewMode = "raw";
        } else if (opts?.keepViewMode) {
          duplicate.viewMode = opts.keepViewMode;
        }
        state.activePath = duplicate.path;
      } else {
        tab.path = res.path;
        tab.name = res.name;
        tab.data = res;
        tab.loading = false;
        tab.error = undefined;
        state.activePath = res.path;
      }
      persistStates();
      if (currentSessionId === sessionId) syncLayout();
    } catch (err) {
      if (!isTabReqCurrent(fileControllers, sessionId, state, tab, controller)) {
        return;
      }
      fileControllers.delete(tab);
      tab.loading = false;
      tab.error = err instanceof Error ? err.message : String(err);
      if (currentSessionId === sessionId) syncLayout();
    }
  }

  function openFilePath(filePath: string, opts?: { baseDir?: string; lineStart?: number; lineEnd?: number }): void {
    if (!currentSessionId) return;
    void fetchIntoTab(currentSessionId, filePath, opts);
  }

  function openReference(href: string, baseDir?: string): void {
    if (!currentSessionId) return;
    const parsed = parseFileReference(href);
    if (!parsed) return;
    const resolvedBase = baseDir ?? currentCwd;
    if (parsed.trailingSlash) {
      const params = new URLSearchParams({ path: parsed.path });
      if (resolvedBase) params.set("baseDir", resolvedBase);
      if (currentNodeId) params.set("node", currentNodeId);
      void webApi<FileContentResponse>(`/api/files/content?${params.toString()}`)
        .then((res) => {
          if (res.kind === "dir") revealInTree(res.path, true);
          else openFilePath(res.path);
        })
        .catch(() => {
          revealInTree(parsed.path, true);
        });
      return;
    }
    openFilePath(parsed.path, {
      baseDir: resolvedBase,
      lineStart: parsed.lineStart,
      lineEnd: parsed.lineEnd,
    });
  }

  function attachResizer(
    el: HTMLElement,
    onDrag: (clientX: number) => void,
    onStep: (delta: number) => void,
    onReset: () => void,
  ): void {
    el.addEventListener("pointerdown", (ev) => {
      if (ev.button !== 0 || mobileQuery.matches) return;
      ev.preventDefault();
      el.setPointerCapture(ev.pointerId);
      el.classList.add("is-dragging");
      document.body.classList.add("is-resizing-panes");

      const onMove = (moveEv: PointerEvent) => onDrag(moveEv.clientX);
      const onUp = () => {
        el.classList.remove("is-dragging");
        document.body.classList.remove("is-resizing-panes");
        el.removeEventListener("pointermove", onMove);
        el.removeEventListener("pointerup", onUp);
        el.removeEventListener("pointercancel", onUp);
      };
      el.addEventListener("pointermove", onMove);
      el.addEventListener("pointerup", onUp);
      el.addEventListener("pointercancel", onUp);
    });

    el.addEventListener("dblclick", () => onReset());
    el.addEventListener("keydown", (ev) => {
      if (ev.key === "ArrowLeft") { ev.preventDefault(); onStep(-1); }
      else if (ev.key === "ArrowRight") { ev.preventDefault(); onStep(1); }
      else if (ev.key === "Home") { ev.preventDefault(); onReset(); }
    });
  }

  const currentExplorerWidthPx = () => explorerWidth ?? (els.explorerPanel.getBoundingClientRect().width || 280);

  attachResizer(
    els.explorerResizer,
    (clientX) => {
      const rect = els.workspace.getBoundingClientRect();
      explorerWidth = Math.min(MAX_EXPLORER_WIDTH, Math.max(MIN_EXPLORER_WIDTH, clientX - rect.left));
      applyDimensions();
    },
    (dir) => {
      explorerWidth = Math.min(MAX_EXPLORER_WIDTH, Math.max(MIN_EXPLORER_WIDTH, currentExplorerWidthPx() + dir * 20));
      applyDimensions();
    },
    () => {
      explorerWidth = undefined;
      applyDimensions();
    },
  );

  attachResizer(
    els.paneResizer,
    (clientX) => {
      const rect = els.conversationBody.getBoundingClientRect();
      if (rect.width <= 0) return;
      const pct = ((clientX - rect.left) / rect.width) * 100;
      viewerRatio = Math.min(MAX_VIEWER_RATIO, Math.max(MIN_VIEWER_RATIO, pct));
      applyDimensions();
    },
    (dir) => {
      viewerRatio = Math.min(MAX_VIEWER_RATIO, Math.max(MIN_VIEWER_RATIO, viewerRatio + dir * 5));
      applyDimensions();
    },
    () => {
      viewerRatio = DEFAULT_VIEWER_RATIO;
      applyDimensions();
    },
  );

  els.toggleExplorerBtn.addEventListener("click", () => {
    setExplorerOpen(!isExplorerVisible());
  });

  els.gitBtn?.addEventListener("click", () => {
    if (!currentSessionId) return;
    if (isExplorerVisible() && getExplorerMode() === "changes") {
      setExplorerOpen(false);
    } else {
      getState(currentSessionId).explorerMode = "changes";
      persistStates();
      setExplorerOpen(true);
      if (currentCwd) void fetchGitStatus(currentCwd, { silent: gitCache.has(gitCacheKey(currentCwd, currentNodeId)), skipDiffRefresh: true });
    }
  });

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") scheduleGitRefresh();
  });

  mobileQuery.addEventListener("change", () => {
    if (!mobileQuery.matches) mobileExplorerOpen = false;
    syncLayout();
  });

  window.addEventListener("keydown", (ev) => {
    if (!currentSessionId) return;
    if (document.querySelector("dialog[open]")) return;

    if ((ev.ctrlKey || ev.metaKey) && !ev.altKey && !ev.shiftKey) {
      const key = ev.key.toLowerCase();
      if (key === "b") {
        const targetEl = ev.target instanceof HTMLElement
          ? ev.target
          : (ev.target instanceof Node ? ev.target.parentElement : null);
        const isEditable = targetEl !== null && (
          targetEl.isContentEditable
          || targetEl.matches("input, textarea, select")
          || Boolean(targetEl.closest("[contenteditable]:not([contenteditable='false'])"))
        );
        if (isEditable) return;
        ev.preventDefault();
        setExplorerOpen(!isExplorerVisible());
        return;
      }
    }

    if (ev.key === "Escape" && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
      const active = document.activeElement;
      if (mobileQuery.matches && mobileExplorerOpen) {
        ev.preventDefault();
        setExplorerOpen(false);
        return;
      }
      if (active instanceof Node && els.explorerPanel.contains(active) && !(active instanceof HTMLInputElement)) {
        ev.preventDefault();
        setExplorerOpen(false);
      }
    }
  });

  return {
    setSession(sessionId, cwd, nodeId) {
      if (currentCwd !== cwd || currentNodeId !== nodeId) watchedExplorerDirs = [];
      if (gitRefreshTimer !== undefined) { window.clearTimeout(gitRefreshTimer); gitRefreshTimer = undefined; }
      currentSessionId = sessionId;
      currentCwd = cwd;
      currentNodeId = nodeId;
      gitError = undefined;
      if (sessionId) {
        const existing = sessionStates.get(sessionId);
        if (existing) {
          if (cwd) existing.cwd = cwd;
          existing.nodeId = nodeId;
        }
      }
      mobileExplorerOpen = false;
      viewerMaximized = false;
      syncLayout();
      if (sessionId && cwd) {
        void fetchGitStatus(cwd, { silent: gitCache.has(gitCacheKey(cwd, nodeId)), skipDiffRefresh: true });
      }
      if (sessionId) {
        const restored = sessionStates.get(sessionId);
        const activeTab = restored?.tabs.find((t) => t.path === restored.activePath) ?? restored?.tabs[0];
        if (activeTab?.viewMode === "diff") {
          if (!activeTab.diffData && !activeTab.diffLoading && !activeTab.diffError) {
            void fetchDiffIntoTab(sessionId, activeTab.path, {
              oldPath: activeTab.gitOldPath,
              gitStatus: activeTab.gitStatus,
            });
          }
        } else if (activeTab && !activeTab.data && !activeTab.loading && !activeTab.error) {
          void fetchIntoTab(sessionId, activeTab.path);
        }
      }
    },
    updateCwd(sessionId, cwd, nodeId) {
      const existing = sessionStates.get(sessionId);
      if (existing) {
        existing.cwd = cwd;
        if (nodeId !== undefined) existing.nodeId = nodeId;
      }
      const nextNodeId = nodeId !== undefined ? nodeId : currentNodeId;
      if (currentSessionId !== sessionId || (currentCwd === cwd && currentNodeId === nextNodeId)) return;
      currentCwd = cwd;
      currentNodeId = nextNodeId;
      gitError = undefined;
      syncLayout();
      if (cwd) void fetchGitStatus(cwd, { silent: gitCache.has(gitCacheKey(cwd, nextNodeId)), skipDiffRefresh: true });
    },
    dropSession,
    pruneSessions,
    openReference,
    scheduleGitRefresh,
    toggleExplorer() {
      setExplorerOpen(!isExplorerVisible());
    },
    closeMobileOverlays() {
      if (!mobileExplorerOpen) return;
      mobileExplorerOpen = false;
      syncLayout();
    },
  };
}
