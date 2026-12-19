import { render } from "preact";
import { pathBasename, webApi } from "../shared/client";
import { parseFileReference, type FileContentResponse, type FileWatchEvent } from "../shared/files";
import { dropExplorerCache, FileExplorer, type DirtyDirsEvent, type RevealRequest } from "./file-explorer";
import { FileViewer, type OpenFileTab } from "./file-viewer";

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
  viewMode?: "preview" | "raw";
}

interface PersistedSessionState {
  explorerOpen?: boolean;
  tabs?: PersistedTab[];
  activePath?: string;
}

interface SessionFileState {
  cwd?: string;
  explorerOpen: boolean;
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
  openWatch?: (url: string, handlers: { onMessage: (data: string) => void; onReconnect: () => void }) => { close(): void };
}

export interface FileWorkspaceController {
  setSession(sessionId: string | undefined, cwd: string | undefined): void;
  updateCwd(sessionId: string, cwd: string | undefined): void;
  dropSession(sessionId: string): void;
  pruneSessions(liveSessionIds: ReadonlySet<string>): void;
  openReference(href: string, baseDir?: string): void;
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
      const tabs: OpenFileTab[] = [];
      if (Array.isArray(obj.tabs)) {
        for (const item of obj.tabs.slice(0, MAX_OPEN_TABS)) {
          if (!item || typeof item !== "object" || typeof item.path !== "string" || !item.path) continue;
          tabs.push({
            path: item.path,
            name: pathBasename(item.path) || item.path,
            ...(typeof item.lineStart === "number" && item.lineStart >= 1 ? { lineStart: item.lineStart } : {}),
            ...(typeof item.lineEnd === "number" && item.lineEnd >= 1 ? { lineEnd: item.lineEnd } : {}),
            ...(item.viewMode === "preview" || item.viewMode === "raw" ? { viewMode: item.viewMode } : {}),
            loading: false,
          });
        }
      }
      if (!explorerOpen && tabs.length === 0) continue;
      const activePath = typeof obj.activePath === "string" && tabs.some((t) => t.path === obj.activePath)
        ? obj.activePath
        : tabs[0]?.path;
      result.set(id, { explorerOpen, tabs, activePath });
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
  let mobileExplorerOpen = false;
  let explorerWidth: number | undefined;
  let viewerRatio = DEFAULT_VIEWER_RATIO;
  let viewerMaximized = false;
  let focusSearchSeq = 0;
  let revealSeq = 0;
  let dirtyDirsSeq = 0;
  let lineFocusSeq = 0;
  let revealRequest: RevealRequest | undefined;
  let dirtyDirs: DirtyDirsEvent | undefined;
  let watchedExplorerDirs: string[] = [];
  let watchSource: { close(): void } | undefined;
  let watchTimer: number | undefined;
  let currentWatchUrl = "";
  let requestCounter = 0;
  const tabRequests = new Map<string, number>();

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
      state = { cwd: sessionId === currentSessionId ? currentCwd : undefined, explorerOpen: false, tabs: [] };
      sessionStates.set(sessionId, state);
    }
    return state;
  };

  const isExplorerVisible = (): boolean => {
    if (!currentSessionId) return false;
    if (mobileQuery.matches) return mobileExplorerOpen;
    return sessionStates.get(currentSessionId)?.explorerOpen === true;
  };


  const closeWatch = () => {
    if (watchTimer !== undefined) { window.clearTimeout(watchTimer); watchTimer = undefined; }
    watchSource?.close();
    watchSource = undefined;
    currentWatchUrl = "";
  };

  async function refreshTabSilently(sessionId: string, tabPath: string): Promise<void> {
    const state = sessionStates.get(sessionId);
    const tab = state?.tabs.find((t) => t.path === tabPath);
    if (!tab) return;
    const reqId = ++requestCounter;
    const reqKey = `${sessionId}\0${tab.path}`;
    tabRequests.set(reqKey, reqId);
    try {
      const res = await webApi<FileContentResponse>(`/api/files/content?${new URLSearchParams({ path: tab.path }).toString()}`);
      if (tabRequests.get(reqKey) !== reqId) return;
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
      if (tabRequests.get(reqKey) !== reqId) return;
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
    const files = currentSessionId
      ? [...new Set((sessionStates.get(currentSessionId)?.tabs ?? []).map((t) => t.path))].sort()
      : [];

    if (dirs.length === 0 && files.length === 0) {
      closeWatch();
      return;
    }

    const params = new URLSearchParams();
    for (const d of dirs) params.append("dir", d);
    for (const f of files) params.append("file", f);
    const nextUrl = `/api/files/watch?${params.toString()}`;
    if (nextUrl === currentWatchUrl) return;

    if (watchTimer !== undefined) window.clearTimeout(watchTimer);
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
          if (payload.dirs && payload.dirs.length > 0 && isExplorerVisible()) {
            dirtyDirs = { dirs: payload.dirs, seq: ++dirtyDirsSeq };
            syncLayout();
          }
          if (payload.files && payload.files.length > 0 && currentSessionId) {
            const sid = currentSessionId;
            for (const f of payload.files) void refreshTabSilently(sid, f);
          }
        },
        onReconnect() {
          if (isExplorerVisible() && watchedExplorerDirs.length > 0) {
            dirtyDirs = { dirs: [...watchedExplorerDirs], seq: ++dirtyDirsSeq };
            syncLayout();
          }
          if (currentSessionId) {
            const activePath = sessionStates.get(currentSessionId)?.activePath;
            if (activePath) void refreshTabSilently(currentSessionId, activePath);
          }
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

    els.toggleExplorerBtn.setAttribute("aria-pressed", String(explorerVisible));
    els.toggleExplorerBtn.classList.toggle("is-active", explorerVisible);

    if (explorerVisible) {
      render(
        <FileExplorer
          rootPath={currentCwd}
          activeFilePath={state?.activePath}
          focusSearchSeq={focusSearchSeq}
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
          maximized={viewerMaximized}
          onSelectTab={(path) => {
            const s = getState(sid);
            s.activePath = path;
            persistStates();
            const target = s.tabs.find((t) => t.path === path);
            if (target && !target.data && !target.loading && !target.error) {
              void fetchIntoTab(sid, path);
            } else {
              syncLayout();
            }
          }}
          onCloseTab={(path) => closeTab(sid, path)}
          onCloseAll={() => closeAllTabs(sid)}
          onRefresh={(path) => void fetchIntoTab(sid, path)}
          onSetViewMode={(path, mode) => {
            const s = getState(sid);
            const tab = s.tabs.find((t) => t.path === path);
            if (!tab) return;
            tab.viewMode = mode;
            persistStates();
            syncLayout();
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
    revealRequest = { path: targetPath, isDir, seq: ++revealSeq };
    setExplorerOpen(true);
  }

  function closeTab(sessionId: string, path: string): void {
    const state = sessionStates.get(sessionId);
    if (!state) return;
    const idx = state.tabs.findIndex((t) => t.path === path);
    if (idx < 0) return;
    state.tabs.splice(idx, 1);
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
    state.tabs = [];
    state.activePath = undefined;
    viewerMaximized = false;
    persistStates();
    if (currentSessionId === sessionId) syncLayout();
  }

  function dropSession(sessionId: string): void {
    const removed = sessionStates.get(sessionId);
    sessionStates.delete(sessionId);
    if (removed) persistStates();
    const prefix = `${sessionId}\0`;
    for (const key of tabRequests.keys()) {
      if (key.startsWith(prefix)) tabRequests.delete(key);
    }
    if (removed?.cwd) {
      let stillReferenced = false;
      for (const state of sessionStates.values()) {
        if (state.cwd === removed.cwd) { stillReferenced = true; break; }
      }
      if (!stillReferenced) dropExplorerCache(removed.cwd);
    }
    if (currentSessionId === sessionId) {
      currentSessionId = undefined;
      currentCwd = undefined;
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
    opts?: { baseDir?: string; lineStart?: number; lineEnd?: number },
  ): Promise<void> {
    const state = getState(sessionId);
    const guessedPath = resolveClientPath(requestedPath, opts?.baseDir);
    const existing = state.tabs.find((t) => t.path === guessedPath || t.path === requestedPath);
    const tab: OpenFileTab = existing ?? {
      path: guessedPath,
      name: pathBasename(guessedPath) || requestedPath,
      loading: true,
    };

    const reqId = ++requestCounter;
    const reqKey = `${sessionId}\0${tab.path}`;
    tabRequests.set(reqKey, reqId);

    if (!existing) {
      if (state.tabs.length >= MAX_OPEN_TABS) {
        const evictIdx = state.tabs.findIndex((t) => t.path !== state.activePath);
        state.tabs.splice(evictIdx >= 0 ? evictIdx : 0, 1);
      }
      state.tabs.push(tab);
    }

    if (opts?.lineStart !== undefined) {
      tab.lineStart = opts.lineStart;
      tab.lineEnd = opts.lineEnd;
      tab.lineFocusSeq = ++lineFocusSeq;
      tab.viewMode = "raw";
    }
    tab.loading = true;
    tab.error = undefined;
    state.activePath = tab.path;
    persistStates();
    if (mobileQuery.matches) mobileExplorerOpen = false;
    if (currentSessionId === sessionId) syncLayout();

    const params = new URLSearchParams({ path: requestedPath });
    if (opts?.baseDir) params.set("base", opts.baseDir);

    try {
      const res = await webApi<FileContentResponse>(`/api/files/content?${params.toString()}`);
      if (tabRequests.get(reqKey) !== reqId) return;

      if (res.kind === "dir") {
        if (!existing) {
          const tempIdx = state.tabs.indexOf(tab);
          if (tempIdx >= 0) state.tabs.splice(tempIdx, 1);
          if (state.activePath === tab.path) state.activePath = state.tabs[state.tabs.length - 1]?.path;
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
        duplicate.data = res;
        duplicate.name = res.name;
        duplicate.loading = false;
        duplicate.error = undefined;
        if (opts?.lineStart !== undefined) {
          duplicate.lineStart = opts.lineStart;
          duplicate.lineEnd = opts.lineEnd;
          duplicate.lineFocusSeq = ++lineFocusSeq;
          duplicate.viewMode = "raw";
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
      if (tabRequests.get(reqKey) !== reqId) return;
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
      if (resolvedBase) params.set("base", resolvedBase);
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
        ev.preventDefault();
        setExplorerOpen(!isExplorerVisible());
        return;
      }
      if (key === "p") {
        ev.preventDefault();
        focusSearchSeq++;
        setExplorerOpen(true);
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
    setSession(sessionId, cwd) {
      if (currentSessionId !== sessionId) watchedExplorerDirs = [];
      currentSessionId = sessionId;
      currentCwd = cwd;
      if (sessionId && cwd) {
        const existing = sessionStates.get(sessionId);
        if (existing) existing.cwd = cwd;
      }
      mobileExplorerOpen = false;
      viewerMaximized = false;
      syncLayout();
      if (sessionId) {
        const restored = sessionStates.get(sessionId);
        const activeTab = restored?.tabs.find((t) => t.path === restored.activePath) ?? restored?.tabs[0];
        if (activeTab && !activeTab.data && !activeTab.loading && !activeTab.error) {
          void fetchIntoTab(sessionId, activeTab.path);
        }
      }
    },
    updateCwd(sessionId, cwd) {
      const existing = sessionStates.get(sessionId);
      if (existing) existing.cwd = cwd;
      if (currentSessionId !== sessionId || currentCwd === cwd) return;
      currentCwd = cwd;
      syncLayout();
    },
    dropSession,
    pruneSessions,
    openReference,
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
