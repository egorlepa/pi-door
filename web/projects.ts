import { mountDraftComposer } from "../ui/index";
import { mountSessionList } from "../ui/session-list";
import type { HostToWebviewMessage, ImageContent, WebviewToHostMessage } from "../shared/protocol";
import {
  clampThinkingLevel,
  isAbsoluteFolderInput,
  normalizeComparePath,
  scoreScopeMatch,
  sessionScopeDisplay,
  shortenPath,
  WebApiError,
  webApi,
  type DraftModelOption,
  type DraftModelsResponse,
  type FolderEntry,
  type FolderListing,
  type FolderSearchResponse,
  type ScopePreset,
  type ScopesResponse,
  type SessionSummary,
  type WebBootstrapData,
} from "../shared/client";
import { createFolderPicker, folderName } from "./folder-picker";
import { openResilientEventSource } from "./sse";

const RECENT_KEY = "pi-door.recent-projects";
const LAST_SCOPE_KEY = "pi-door.last-scope";

function readStoredList(key: string): string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item.trim().length > 0) : [];
  } catch { return []; }
}

function readStoredString(key: string): string | undefined {
  try {
    const value = localStorage.getItem(key)?.trim();
    return value || undefined;
  } catch { return undefined; }
}

function confirmArchiveActive(sessionTitle: string): Promise<boolean> {
  return new Promise((resolve) => {
    const dialog = document.createElement("dialog");
    dialog.className = "confirm-dialog";
    const headingId = "list-archive-confirm-title";
    dialog.setAttribute("aria-labelledby", headingId);
    dialog.setAttribute("closedby", "closerequest");

    const form = document.createElement("form");
    form.method = "dialog";
    form.className = "confirm-dialog-form";

    const heading = document.createElement("h1");
    heading.id = headingId;
    heading.className = "confirm-dialog-title";
    heading.textContent = "Archive active session?";

    const body = document.createElement("p");
    body.className = "confirm-dialog-body";
    body.textContent = `"${sessionTitle}" still has active work running. Archiving will stop the Pi process and any active subagents or background tasks.`;

    const actions = document.createElement("div");
    actions.className = "confirm-dialog-actions";

    const cancel = document.createElement("button");
    cancel.type = "submit";
    cancel.value = "cancel";
    cancel.className = "confirm-dialog-btn";
    cancel.textContent = "Cancel";
    cancel.autofocus = true;

    const confirmBtn = document.createElement("button");
    confirmBtn.type = "submit";
    confirmBtn.value = "confirm";
    confirmBtn.className = "confirm-dialog-btn confirm-dialog-btn-danger";
    confirmBtn.textContent = "Archive & stop";

    actions.append(cancel, confirmBtn);
    form.append(heading, body, actions);
    dialog.append(form);
    dialog.addEventListener("close", () => {
      const ok = dialog.returnValue === "confirm";
      dialog.remove();
      resolve(ok);
    });
    document.body.append(dialog);
    dialog.showModal();
  });
}

function supportsAnchorPositioning(): boolean {
  try {
    return typeof CSS !== "undefined" && CSS.supports("position-area", "block-end");
  } catch {
    return false;
  }
}

export interface AppRoute {
  sessionId?: string;
  newDraft: boolean;
  folder?: string;
}

export interface NavigateOptions {
  replace?: boolean;
  state?: unknown;
}

export type NavigateFn = (to: string, options?: NavigateOptions) => void;

export interface ProjectsController {
  setRoute(route: AppRoute): void;
  getSession(id: string): SessionSummary | undefined;
  refresh(): Promise<void>;
  focusInitial(): void;
  closeOverlays(): void;
}

export function mountProjects(
  initialRoute: AppRoute,
  bootstrap: WebBootstrapData | undefined,
  navigate: NavigateFn,
  onSessionsUpdated?: (sessions: readonly SessionSummary[]) => void,
  onEvictSession?: (id: string) => void,
): ProjectsController {
  const shell = document.querySelector<HTMLElement>("#workspace")!;
  const title = document.querySelector<HTMLElement>("#session-title")!;
  const sessionScopeEl = document.querySelector<HTMLElement>("#session-scope")!;
  const back = document.querySelector<HTMLButtonElement>("#back-to-sessions")!;
  const backToInbox = document.querySelector<HTMLButtonElement>("#back-to-inbox")!;
  const list = document.querySelector<HTMLElement>("#project-sessions")!;
  const newButton = document.querySelector<HTMLButtonElement>("#new-session")!;
  const attentionBadge = document.querySelector<HTMLElement>("#inbox-attention-badge")!;
  const actionStatus = document.querySelector<HTMLElement>("#project-action-status")!;

  const draftStage = document.querySelector<HTMLElement>("#draft-stage");
  const draftComposerRoot = document.querySelector<HTMLElement>("#draft-composer")!;
  const draftOpenEmpty = document.querySelector<HTMLButtonElement>("#draft-open-empty")!;
  const draftError = document.querySelector<HTMLElement>("#draft-error")!;
  const draftScopeLabel = document.querySelector<HTMLElement>("#draft-scope-label")!;
  const draftScopePath = document.querySelector<HTMLElement>("#draft-scope-path")!;
  const chooseScopeBtn = document.querySelector<HTMLButtonElement>("#choose-scope")!;
  const scopeMenu = document.querySelector<HTMLElement>("#scope-menu")!;
  const scopeSearchInput = document.querySelector<HTMLInputElement>("#scope-search")!;
  const scopeSearchClear = document.querySelector<HTMLButtonElement>("#scope-search-clear")!;
  const scopeMenuList = document.querySelector<HTMLElement>("#scope-menu-list")!;
  const scopeMenuBrowse = document.querySelector<HTMLButtonElement>("#scope-menu-browse")!;
  const scopeSearchStatus = document.querySelector<HTMLElement>("#scope-search-status")!;

  let sessionId = initialRoute.sessionId;
  const initialQueryFolder = initialRoute.folder;
  let mobileDraftOpen = !sessionId && initialRoute.newDraft;

  let sessions: SessionSummary[] = bootstrap?.sessions ?? [];
  let scopesCatalog: ScopesResponse = bootstrap?.scopes ?? { home: "", presets: [], scopes: [] };
  let draftModels: DraftModelOption[] = [];
  let selectedModel: DraftModelOption | undefined;
  let selectedThinkingLevel = "off";
  let userPickedModel = false;
  let userPickedThinking = false;
  let remembered = readStoredList(RECENT_KEY);
  let selectedScopePath = initialQueryFolder
    ? normalizeComparePath(bootstrap?.queryFolder ?? initialQueryFolder)
    : (readStoredString(LAST_SCOPE_KEY) ?? scopesCatalog.presets[0]?.path ?? (scopesCatalog.home || undefined));
  let loaded = Boolean(bootstrap);
  let draftMounted = false;
  let modelsLoaded = Boolean(bootstrap?.models);
  let modelsLoading = false;
  let creating = false;
  let requestId = 0;
  let error: string | undefined;
  let detachFallbackListeners: (() => void) | undefined;
  let lastCatalogRevision: number | undefined = bootstrap?.sessionsRevision;
  let scopeQuery = "";
  let scopeActiveIndex = -1;
  let scopeRemoteEntries: FolderEntry[] = [];
  let scopeRemoteExactPath: string | undefined;
  let scopeRemoteLoading = false;
  let scopeRemotePending = false;
  let scopeRemoteError: string | undefined;
  let scopeSearchDebounce: ReturnType<typeof setTimeout> | undefined;
  let scopeSearchAbort: AbortController | undefined;
  let scopeStatusTimer: ReturnType<typeof setTimeout> | undefined;
  let scopeOpenedByTouch = false;

  const hasNativePopover = typeof scopeMenu.showPopover === "function";
  const draftListeners = new Set<(message: HostToWebviewMessage) => void>();
  const emitDraft = (message: HostToWebviewMessage) => {
    for (const listener of draftListeners) listener(message);
  };

  function focusDraftEditor(): void {
    const editor = draftComposerRoot.querySelector<HTMLTextAreaElement>("textarea.prompt-input");
    editor?.focus();
  }

  function currentDraftThinkingLevels(): string[] {
    return selectedModel?.thinkingLevels ?? [];
  }

  function applyDraftModelsCatalog(catalog: DraftModelsResponse): void {
    draftModels = catalog.models;
    if (!userPickedModel) {
      selectedModel = (catalog.defaultModel
        ? draftModels.find((m) => m.provider === catalog.defaultModel!.provider && m.id === catalog.defaultModel!.id)
        : undefined) ?? draftModels[0];
    } else if (selectedModel) {
      selectedModel = draftModels.find((m) => m.provider === selectedModel!.provider && m.id === selectedModel!.id) ?? selectedModel;
    }
    const levels = currentDraftThinkingLevels();
    if (!userPickedThinking) {
      const preferred = selectedModel?.defaultThinkingLevel ?? catalog.defaultThinkingLevel;
      selectedThinkingLevel = clampThinkingLevel(levels, preferred);
    } else {
      selectedThinkingLevel = clampThinkingLevel(levels, selectedThinkingLevel);
    }
  }

  if (bootstrap?.models) {
    applyDraftModelsCatalog(bootstrap.models);
  }

  function draftInitPayload(): HostToWebviewMessage {
    return {
      type: "init",
      state: {
        sessionId: "",
        messageCount: 0,
        pendingMessageCount: 0,
        isStreaming: false,
        isCompacting: false,
        model: selectedModel,
        thinkingLevel: selectedThinkingLevel,
      },
      messages: [],
      models: draftModels,
      thinkingLevels: currentDraftThinkingLevels(),
      statuses: [],
      widgets: [],
      subagents: [],
      backgroundTasks: [],
      skills: [],
      lifecycle: "active",
    };
  }

  function remember(path: string): void {
    const clean = normalizeComparePath(path);
    try { localStorage.setItem(LAST_SCOPE_KEY, clean); } catch { /* Storage can be blocked. */ }
    if (remembered[0] === clean) return;
    remembered = [clean, ...remembered.filter((item) => item !== clean)].slice(0, 24);
    try { localStorage.setItem(RECENT_KEY, JSON.stringify(remembered)); } catch { /* Storage can be blocked. */ }
  }

  function effectiveScopePath(): string {
    if (selectedScopePath) return selectedScopePath;
    if (scopesCatalog.presets[0]) return scopesCatalog.presets[0].path;
    if (scopesCatalog.home) return scopesCatalog.home;
    return "~";
  }

  function labelForPath(path: string): string {
    const clean = normalizeComparePath(path);
    const preset = scopesCatalog.scopes.find((item) => item.path === clean)
      ?? scopesCatalog.presets.find((item) => item.path === clean);
    if (preset) return preset.label;
    if (scopesCatalog.home && clean === scopesCatalog.home) return "General";
    if (clean === "~") return "General";
    return folderName(clean);
  }

  function allRecentFolders(limit = 8): string[] {
    const seen = new Set<string>();
    const result: string[] = [];
    const add = (p: string) => {
      const clean = normalizeComparePath(p);
      if (!clean || seen.has(clean)) return;
      seen.add(clean);
      result.push(clean);
    };
    for (const p of remembered) add(p);
    for (const session of sessions) add(session.cwd);
    return Number.isFinite(limit) ? result.slice(0, limit) : result;
  }

  function parentDirectory(value: string): string | undefined {
    const clean = normalizeComparePath(value);
    if (!clean || clean === "/" || clean === "~" || /^[A-Za-z]:\/$/.test(clean)) return undefined;
    const sepIdx = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
    if (sepIdx <= 0) return undefined;
    const parent = clean.slice(0, sepIdx);
    if (!parent || parent === "/" || /^[A-Za-z]:$/.test(parent)) return undefined;
    return parent;
  }

  function stopFallbackPositioning(): void {
    detachFallbackListeners?.();
    detachFallbackListeners = undefined;
    scopeMenu.style.position = "";
    scopeMenu.style.top = "";
    scopeMenu.style.bottom = "";
    scopeMenu.style.left = "";
    scopeMenu.style.right = "";
    scopeMenu.style.maxHeight = "";
    scopeMenu.style.margin = "";
  }

  function startFallbackPositioning(): void {
    if (supportsAnchorPositioning()) return;
    stopFallbackPositioning();
    positionScopeMenuFallback();
    const onMove = () => positionScopeMenuFallback();
    window.addEventListener("resize", onMove, { passive: true });
    draftStage?.addEventListener("scroll", onMove, { passive: true });
    detachFallbackListeners = () => {
      window.removeEventListener("resize", onMove);
      draftStage?.removeEventListener("scroll", onMove);
    };
  }

  function cancelScopeRemoteSearch(): void {
    clearTimeout(scopeSearchDebounce);
    scopeSearchDebounce = undefined;
    scopeSearchAbort?.abort();
    scopeSearchAbort = undefined;
    scopeRemoteLoading = false;
    scopeRemotePending = false;
  }

  function resetScopeMenuSearch(): void {
    cancelScopeRemoteSearch();
    clearTimeout(scopeStatusTimer);
    scopeStatusTimer = undefined;
    scopeQuery = "";
    scopeActiveIndex = -1;
    scopeRemoteEntries = [];
    scopeRemoteExactPath = undefined;
    scopeRemoteError = undefined;
    scopeSearchInput.value = "";
    scopeSearchClear.hidden = true;
    scopeSearchInput.removeAttribute("aria-activedescendant");
    scopeSearchStatus.textContent = "";
  }

  function isScopeMenuOpen(): boolean {
    return hasNativePopover
      ? scopeMenu.matches(":popover-open")
      : scopeMenu.classList.contains("is-open-fallback");
  }

  function closeScopeMenu(restoreFocus = false): void {
    stopFallbackPositioning();
    resetScopeMenuSearch();
    if (hasNativePopover) {
      if (scopeMenu.matches(":popover-open")) {
        try { scopeMenu.hidePopover(); } catch { /* ignore */ }
      }
    } else {
      scopeMenu.classList.remove("is-open-fallback");
      chooseScopeBtn.setAttribute("aria-expanded", "false");
    }
    if (restoreFocus) chooseScopeBtn.focus();
  }

  function positionScopeMenuFallback(): void {
    if (supportsAnchorPositioning()) return;
    const rect = chooseScopeBtn.getBoundingClientRect();
    const menuWidth = Math.min(340, window.innerWidth - 16);
    const maxMenuHeight = Math.min(380, window.innerHeight - 24);
    const spaceBelow = window.innerHeight - rect.bottom - 12;
    const spaceAbove = rect.top - 12;
    const openAbove = spaceBelow < 200 && spaceAbove > spaceBelow;
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - menuWidth - 8));
    scopeMenu.style.position = "fixed";
    scopeMenu.style.margin = "0";
    scopeMenu.style.left = `${left}px`;
    scopeMenu.style.right = "auto";
    scopeMenu.style.maxHeight = `${Math.max(140, Math.min(maxMenuHeight, openAbove ? spaceAbove : spaceBelow))}px`;
    if (openAbove) {
      scopeMenu.style.top = "auto";
      scopeMenu.style.bottom = `${window.innerHeight - rect.top + 6}px`;
    } else {
      scopeMenu.style.bottom = "auto";
      scopeMenu.style.top = `${rect.bottom + 6}px`;
    }
  }

  function focusScopeSearchOnOpen(): void {
    const skipAutoFocus = scopeOpenedByTouch;
    scopeOpenedByTouch = false;
    if (!skipAutoFocus) {
      scopeSearchInput.focus({ preventScroll: true });
    }
  }

  function openScopeMenuFallback(): void {
    resetScopeMenuSearch();
    renderScopeMenuList(false);
    scopeMenu.classList.add("is-open-fallback");
    chooseScopeBtn.setAttribute("aria-expanded", "true");
    startFallbackPositioning();
    focusScopeSearchOnOpen();
  }

  function openScopeMenu(): void {
    if (hasNativePopover) {
      if (!scopeMenu.matches(":popover-open")) {
        try { scopeMenu.showPopover(); } catch { /* ignore */ }
      }
    } else if (!scopeMenu.classList.contains("is-open-fallback")) {
      openScopeMenuFallback();
    }
  }

  function selectScope(path: string, focusPrompt = false): void {
    selectedScopePath = normalizeComparePath(path);
    remember(selectedScopePath);
    draftError.textContent = "";
    renderDraftControls();
    if (focusPrompt) focusDraftEditor();
  }

  const picker = createFolderPicker((path) => {
    selectScope(path, !sessionId);
  });

  function openFolderBrowser(): void {
    const startProject = scopeRemoteExactPath ?? effectiveScopePath();
    closeScopeMenu(false);
    picker.open({
      project: startProject,
      recent: allRecentFolders(),
      presets: scopesCatalog.presets,
      home: scopesCatalog.home || undefined,
    });
  }

  function getNavigableScopeItems(): HTMLButtonElement[] {
    return [
      ...scopeMenuList.querySelectorAll<HTMLButtonElement>(".scope-menu-item"),
      scopeMenuBrowse,
    ];
  }

  function setActiveScopeIndex(index: number, scroll = true): void {
    const items = getNavigableScopeItems();
    for (const item of items) {
      delete item.dataset.active;
      if (item.getAttribute("role") === "option") {
        item.setAttribute("aria-selected", "false");
      }
    }
    if (index < 0 || index >= items.length) {
      scopeActiveIndex = -1;
      scopeSearchInput.removeAttribute("aria-activedescendant");
      return;
    }
    scopeActiveIndex = index;
    const active = items[index]!;
    active.dataset.active = "true";
    if (active.getAttribute("role") === "option") {
      active.setAttribute("aria-selected", "true");
    }
    if (active.id) {
      scopeSearchInput.setAttribute("aria-activedescendant", active.id);
    }
    if (scroll) {
      active.scrollIntoView({ block: "nearest" });
    }
  }

  function announceScopeMatches(count: number, query: string): void {
    clearTimeout(scopeStatusTimer);
    if (!query) {
      scopeSearchStatus.textContent = "";
      return;
    }
    scopeStatusTimer = setTimeout(() => {
      if (!isScopeMenuOpen()) return;
      scopeSearchStatus.textContent = count === 0
        ? "No matching scopes or folders"
        : `${count} ${count === 1 ? "match" : "matches"}`;
    }, 250);
  }

  function renderScopeMenuList(preserveActive = false): void {
    const prevItems = preserveActive ? getNavigableScopeItems() : [];
    const prevActive = preserveActive && scopeActiveIndex >= 0 ? prevItems[scopeActiveIndex] : undefined;
    const prevHasOptions = prevItems.some((item) => item !== scopeMenuBrowse);
    const prevActiveKey = prevActive?.dataset.path
      ?? (prevActive === scopeMenuBrowse && prevHasOptions ? scopeMenuBrowse.id : undefined);

    const current = normalizeComparePath(effectiveScopePath());
    const trimmed = scopeQuery.trim();
    const isFiltering = trimmed.length > 0;
    const isPathQuery = isFiltering && isAbsoluteFolderInput(trimmed);

    const presets = scopesCatalog.presets.length
      ? scopesCatalog.presets
      : [{ id: "~", path: "~", label: "General", isGeneral: true } satisfies ScopePreset];
    const presetPaths = new Set(presets.map((item) => normalizeComparePath(item.path)));

    interface MenuEntry {
      path: string;
      label: string;
      detail?: string;
      badge?: string;
    }

    const seenPaths = new Set<string>();
    const toUnique = (items: MenuEntry[]): MenuEntry[] => {
      const out: MenuEntry[] = [];
      for (const item of items) {
        const key = normalizeComparePath(item.path);
        if (!key || seenPaths.has(key)) continue;
        seenPaths.add(key);
        out.push(item);
      }
      return out;
    };

    const allPresetEntries = presets.map((preset, idx) => {
      const detail = preset.isGeneral ? "~" : shortenPath(preset.path, scopesCatalog.home);
      return {
        path: preset.path,
        label: preset.label,
        detail,
        idx,
      };
    });

    const recentSource = allRecentFolders(isFiltering ? Infinity : 8)
      .filter((p) => !presetPaths.has(normalizeComparePath(p)));
    const allRecentEntries = (isFiltering ? recentSource : recentSource.slice(0, 5)).map((p, idx) => ({
      path: p,
      label: folderName(p),
      detail: shortenPath(p, scopesCatalog.home),
      idx,
    }));

    let visiblePresets: MenuEntry[];
    let visibleRecent: MenuEntry[];
    let visibleRemote: MenuEntry[] = [];

    if (!isFiltering) {
      visiblePresets = toUnique(allPresetEntries);
      visibleRecent = toUnique(allRecentEntries);
    } else {
      const rank = <T extends MenuEntry & { idx: number }>(list: T[]): MenuEntry[] =>
        list
          .map((item) => ({
            item,
            score: scoreScopeMatch(trimmed, item.label, item.path, item.detail),
          }))
          .filter((entry): entry is { item: T; score: number } => entry.score !== null)
          .sort((a, b) => a.score - b.score || a.item.idx - b.item.idx)
          .map((entry) => entry.item);

      visiblePresets = toUnique(rank(allPresetEntries));
      visibleRecent = toUnique(rank(allRecentEntries));

      const remoteCandidates: MenuEntry[] = [];
      if (isPathQuery && scopeRemoteExactPath) {
        remoteCandidates.push({
          path: scopeRemoteExactPath,
          label: folderName(scopeRemoteExactPath),
          detail: shortenPath(scopeRemoteExactPath, scopesCatalog.home),
        });
      }
      for (const entry of scopeRemoteEntries) {
        remoteCandidates.push({
          path: entry.path,
          label: entry.scopeLabel ?? entry.name,
          detail: shortenPath(entry.path, scopesCatalog.home),
          ...(entry.isGit ? { badge: "git" } : {}),
        });
      }
      visibleRemote = toUnique(remoteCandidates);
    }

    const nodes: HTMLElement[] = [];
    let optionCounter = 0;

    const addSection = (headingText: string, items: MenuEntry[]) => {
      if (!items.length) return;
      const heading = document.createElement("div");
      heading.className = "scope-menu-heading";
      heading.setAttribute("role", "presentation");
      heading.textContent = headingText;
      nodes.push(heading);
      for (const item of items) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.id = `scope-opt-${optionCounter++}`;
        btn.className = "scope-menu-item";
        btn.tabIndex = -1;
        btn.setAttribute("role", "option");
        btn.setAttribute("aria-selected", "false");
        btn.dataset.path = normalizeComparePath(item.path);
        if (normalizeComparePath(item.path) === current) {
          btn.dataset.current = "true";
        }
        const row = document.createElement("span");
        row.className = "scope-menu-row";
        const name = document.createElement("span");
        name.className = "scope-menu-label";
        name.textContent = item.label;
        row.append(name);
        if (item.badge) {
          const badge = document.createElement("span");
          badge.className = "scope-menu-badge";
          badge.textContent = item.badge;
          row.append(badge);
        }
        btn.append(row);
        if (item.detail) {
          const detail = document.createElement("span");
          detail.className = "scope-menu-detail";
          detail.textContent = item.detail;
          btn.append(detail);
        }
        btn.addEventListener("mousedown", (event) => {
          event.preventDefault();
        });
        btn.addEventListener("click", () => {
          closeScopeMenu(false);
          selectScope(item.path, true);
        });
        nodes.push(btn);
      }
    };

    addSection("Scopes", visiblePresets);
    addSection("Recent folders", visibleRecent);
    if (isFiltering) {
      addSection("Folders", visibleRemote);
    }

    const totalMatches = visiblePresets.length + visibleRecent.length + visibleRemote.length;
    if (isFiltering && totalMatches === 0) {
      const empty = document.createElement("div");
      empty.className = "scope-menu-empty";
      empty.textContent = scopeRemoteLoading
        ? "Searching folders…"
        : (scopeRemoteError ?? "No matching scopes or folders");
      nodes.push(empty);
    }

    scopeMenuList.replaceChildren(...nodes);

    const nextItems = getNavigableScopeItems();
    let nextActiveIndex = -1;
    if (preserveActive && prevActiveKey) {
      nextActiveIndex = nextItems.findIndex(
        (item) => item.dataset.path === prevActiveKey || item.id === prevActiveKey,
      );
    }
    if (nextActiveIndex === -1 && isFiltering && nextItems.length > 0) {
      nextActiveIndex = 0;
    }
    setActiveScopeIndex(nextActiveIndex, false);
    if (!scopeRemoteLoading) {
      announceScopeMatches(totalMatches, trimmed);
    }
  }

  function collectSearchRoots(): string[] {
    const roots = new Set<string>();
    const homeNorm = scopesCatalog.home ? normalizeComparePath(scopesCatalog.home) : "";
    for (const p of allRecentFolders(24)) {
      const parent = parentDirectory(p);
      if (!parent || parent === homeNorm) continue;
      roots.add(parent);
      if (roots.size >= 8) break;
    }
    return [...roots];
  }

  async function runScopeRemoteSearch(query: string): Promise<void> {
    scopeSearchAbort?.abort();
    const controller = new AbortController();
    scopeSearchAbort = controller;
    scopeRemoteLoading = true;
    scopeRemotePending = false;
    scopeRemoteError = undefined;
    if (scopeMenuList.querySelectorAll(".scope-menu-item").length === 0) {
      renderScopeMenuList(true);
    }

    try {
      if (isAbsoluteFolderInput(query)) {
        const params = new URLSearchParams({ path: query, complete: "1" });
        const listing = await webApi<FolderListing>(`/api/folders?${params}`, undefined, controller.signal);
        if (controller.signal.aborted || scopeQuery.trim() !== query) return;
        scopeRemoteEntries = listing.directories;
        scopeRemoteExactPath = listing.path;
        scopeRemoteError = undefined;
      } else {
        const params = new URLSearchParams({ search: query });
        for (const root of collectSearchRoots()) params.append("root", root);
        const result = await webApi<FolderSearchResponse>(`/api/folders?${params}`, undefined, controller.signal);
        if (controller.signal.aborted || scopeQuery.trim() !== query) return;
        scopeRemoteEntries = result.directories;
        scopeRemoteExactPath = undefined;
        scopeRemoteError = undefined;
      }
    } catch (cause) {
      if (controller.signal.aborted || scopeQuery.trim() !== query) return;
      scopeRemoteEntries = [];
      scopeRemoteExactPath = undefined;
      scopeRemoteError = cause instanceof Error ? cause.message : String(cause);
    } finally {
      if (scopeSearchAbort === controller) {
        scopeRemoteLoading = false;
        renderScopeMenuList(true);
      }
    }
  }

  async function selectTypedScopePath(rawPath: string): Promise<void> {
    cancelScopeRemoteSearch();
    const controller = new AbortController();
    scopeSearchAbort = controller;
    scopeRemoteLoading = true;
    scopeRemoteError = undefined;
    renderScopeMenuList(true);
    try {
      const params = new URLSearchParams({ path: rawPath, select: "1" });
      const selection = await webApi<Pick<FolderListing, "path">>(`/api/folders?${params}`, undefined, controller.signal);
      if (controller.signal.aborted) return;
      closeScopeMenu(false);
      selectScope(selection.path, true);
    } catch (cause) {
      if (controller.signal.aborted) return;
      scopeRemoteError = cause instanceof Error ? cause.message : String(cause);
      scopeRemoteLoading = false;
      renderScopeMenuList(true);
    }
  }

  function handleScopeSearchInput(): void {
    scopeQuery = scopeSearchInput.value;
    scopeSearchClear.hidden = scopeQuery.length === 0;
    cancelScopeRemoteSearch();
    scopeRemoteEntries = [];
    scopeRemoteExactPath = undefined;
    scopeRemoteError = undefined;

    const trimmed = scopeQuery.trim();
    if (!trimmed) {
      renderScopeMenuList(false);
      return;
    }

    scopeRemotePending = true;
    renderScopeMenuList(false);
    scopeSearchDebounce = setTimeout(() => {
      scopeSearchDebounce = undefined;
      void runScopeRemoteSearch(trimmed);
    }, 120);
  }

  function renderDraftControls(): void {
    const current = effectiveScopePath();
    const label = labelForPath(current);
    draftScopeLabel.textContent = label;
    chooseScopeBtn.title = current;
    draftScopePath.textContent = shortenPath(current, scopesCatalog.home);
    draftScopePath.title = current;

    draftOpenEmpty.disabled = creating;
    chooseScopeBtn.disabled = creating;
  }

  function render(): void {
    const activeSession = sessions.find((item) => item.id === sessionId);
    if (draftStage) draftStage.hidden = Boolean(sessionId);
    shell.classList.toggle("workspace-chat", Boolean(sessionId));
    shell.classList.toggle("workspace-draft", !sessionId && mobileDraftOpen);

    if (activeSession) {
      title.textContent = activeSession.title;
      title.title = activeSession.cwd;
      const scopeText = sessionScopeDisplay(activeSession);
      sessionScopeEl.textContent = scopeText;
      sessionScopeEl.title = activeSession.cwd;
      sessionScopeEl.hidden = false;
      document.title = `${activeSession.title} - Pi Door`;
    }

    const attentionCount = sessions.filter((item) => item.lifecycle !== "archived" && Boolean(item.attention)).length;
    if (attentionCount > 0) {
      attentionBadge.textContent = String(attentionCount);
      attentionBadge.setAttribute("aria-label", `${attentionCount} ${attentionCount === 1 ? "session" : "sessions"} needing attention`);
      attentionBadge.hidden = false;
    } else {
      attentionBadge.removeAttribute("aria-label");
      attentionBadge.hidden = true;
    }

    if (!sessionId) {
      document.title = attentionCount > 0 ? `(${attentionCount}) Pi Door` : "Pi Door";
    }

    newButton.disabled = creating;

    const emptyText = error
      ?? (!loaded ? "Loading sessions…"
        : sessions.length ? undefined : "No active sessions yet");

    mountSessionList(list, {
      items: sessions,
      selectedId: sessionId,
      showScope: true,
      sortByAttention: true,
      open: (id) => { navigate(`/sessions/${id}`); },
      archive: (item) => { void archiveFromList(item); },
      emptyText,
    });

    renderDraftControls();
  }

  async function archiveFromList(item: SessionSummary): Promise<void> {
    actionStatus.textContent = "";
    const archiveUrl = `/api/sessions/${encodeURIComponent(item.id)}/archive`;
    const finishArchive = () => {
      onEvictSession?.(item.id);
      sessions = sessions.filter((entry) => entry.id !== item.id);
      if (item.id === sessionId) {
        navigate("/", { replace: true });
      } else {
        render();
      }
    };
    try {
      await webApi(archiveUrl, {});
      finishArchive();
      await refresh();
    } catch (cause) {
      if (cause instanceof WebApiError && cause.status === 409 && cause.data?.activeWork === true) {
        const confirmed = await confirmArchiveActive(item.title);
        if (!confirmed) return;
        try {
          await webApi(archiveUrl, { force: true });
          finishArchive();
          await refresh();
        } catch (forceCause) {
          actionStatus.textContent = forceCause instanceof Error ? forceCause.message : String(forceCause);
        }
        return;
      }
      actionStatus.textContent = cause instanceof Error ? cause.message : String(cause);
    }
  }

  async function startSession(options: {
    prompt?: string;
    images?: ImageContent[];
    clientId?: string;
  } = {}): Promise<void> {
    if (creating) {
      if (options.clientId) {
        emitDraft({ type: "send_result", clientId: options.clientId, ok: false, error: "Session is already starting." });
      }
      return;
    }
    const cwd = effectiveScopePath();
    creating = true;
    draftError.textContent = "";
    actionStatus.textContent = "Starting Pi…";
    renderDraftControls();
    newButton.disabled = true;
    try {
      const payload: Record<string, unknown> = { cwd };
      if (selectedModel) payload.model = { provider: selectedModel.provider, modelId: selectedModel.id };
      if (selectedThinkingLevel) payload.thinkingLevel = selectedThinkingLevel;
      if (options.prompt !== undefined) payload.prompt = options.prompt;
      if (options.images?.length) payload.images = options.images;
      if (options.clientId) payload.clientId = options.clientId;
      const session = await webApi<SessionSummary>("/api/sessions", payload);
      remember(session.cwd);
      creating = false;
      actionStatus.textContent = "";
      newButton.disabled = false;
      if (options.clientId) {
        emitDraft({ type: "send_result", clientId: options.clientId, ok: true });
      }
      const fromNewDraft = !sessionId && new URLSearchParams(location.search).get("new") === "1";
      sessions = [session, ...sessions.filter((item) => item.id !== session.id)];
      renderDraftControls();
      navigate(`/sessions/${session.id}`, fromNewDraft ? { replace: true } : undefined);
      void refresh();
    } catch (cause) {
      creating = false;
      const message = cause instanceof Error ? cause.message : String(cause);
      actionStatus.textContent = "";
      if (options.clientId) {
        emitDraft({ type: "send_result", clientId: options.clientId, ok: false, error: message });
      } else {
        draftError.textContent = message;
      }
      renderDraftControls();
      newButton.disabled = false;
    }
  }

  function ensureDraftReady(): void {
    if (!draftMounted) {
      draftMounted = true;
      let needsReadySync = !modelsLoaded;
      mountDraftComposer(draftComposerRoot, {
      send(message: WebviewToHostMessage) {
        switch (message.type) {
          case "ready":
            if (needsReadySync) {
              needsReadySync = false;
              emitDraft(draftInitPayload());
            }
            return;
          case "set_model": {
            const next = draftModels.find((m) => m.provider === message.provider && m.id === message.modelId);
            if (!next) return;
            userPickedModel = true;
            selectedModel = next;
            const preferred = next.defaultThinkingLevel ?? selectedThinkingLevel;
            selectedThinkingLevel = clampThinkingLevel(next.thinkingLevels, preferred);
            emitDraft({
              type: "state_update",
              state: { sessionId: "", messageCount: 0, pendingMessageCount: 0, isStreaming: false, isCompacting: false, model: selectedModel, thinkingLevel: selectedThinkingLevel },
              thinkingLevels: next.thinkingLevels,
            });
            return;
          }
          case "set_thinking_level": {
            const levels = currentDraftThinkingLevels();
            userPickedThinking = true;
            selectedThinkingLevel = clampThinkingLevel(levels, message.level);
            emitDraft({
              type: "state_update",
              state: { sessionId: "", messageCount: 0, pendingMessageCount: 0, isStreaming: false, isCompacting: false, model: selectedModel, thinkingLevel: selectedThinkingLevel },
              thinkingLevels: levels,
            });
            return;
          }
          case "send":
            void startSession({ prompt: message.message, images: message.images, clientId: message.clientId });
            return;
          default:
            return;
        }
      },
      onMessage(listener) {
        draftListeners.add(listener);
        return () => draftListeners.delete(listener);
      },
    }, [draftInitPayload()]);
    }
    if (!modelsLoaded && !modelsLoading) {
      void loadModels();
    }
  }

  chooseScopeBtn.addEventListener("pointerdown", (event) => {
    scopeOpenedByTouch = event.pointerType === "touch";
  });

  chooseScopeBtn.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown" && !isScopeMenuOpen()) {
      event.preventDefault();
      scopeOpenedByTouch = false;
      openScopeMenu();
    }
  });

  scopeMenuBrowse.addEventListener("mousedown", (event) => {
    event.preventDefault();
  });
  scopeMenuBrowse.addEventListener("click", openFolderBrowser);

  scopeSearchInput.addEventListener("input", handleScopeSearchInput);

  scopeSearchClear.addEventListener("mousedown", (event) => {
    event.preventDefault();
  });
  scopeSearchClear.addEventListener("click", () => {
    scopeSearchInput.value = "";
    handleScopeSearchInput();
    scopeSearchInput.focus({ preventScroll: true });
  });

  if (hasNativePopover) {
    scopeMenu.addEventListener("beforetoggle", (event) => {
      if ((event as ToggleEvent).newState === "open") {
        resetScopeMenuSearch();
        renderScopeMenuList(false);
      }
    });
    scopeMenu.addEventListener("toggle", (event) => {
      const open = (event as ToggleEvent).newState === "open";
      chooseScopeBtn.setAttribute("aria-expanded", open ? "true" : "false");
      if (open) {
        startFallbackPositioning();
        focusScopeSearchOnOpen();
      } else {
        stopFallbackPositioning();
        resetScopeMenuSearch();
      }
    });
  } else {
    chooseScopeBtn.removeAttribute("popovertarget");
    chooseScopeBtn.addEventListener("click", () => {
      if (scopeMenu.classList.contains("is-open-fallback")) closeScopeMenu(true);
      else openScopeMenuFallback();
    });
    document.addEventListener("click", (event) => {
      if (!scopeMenu.classList.contains("is-open-fallback")) return;
      if (event.target instanceof Node && (scopeMenu.contains(event.target) || chooseScopeBtn.contains(event.target))) return;
      closeScopeMenu(false);
    });
    scopeMenu.addEventListener("focusout", (event) => {
      if (!scopeMenu.classList.contains("is-open-fallback")) return;
      const next = event.relatedTarget;
      if (next instanceof Node && (scopeMenu.contains(next) || chooseScopeBtn.contains(next))) return;
      closeScopeMenu(false);
    });
  }

  scopeMenu.addEventListener("keydown", (event) => {
    if (event.isComposing) return;
    const items = getNavigableScopeItems();
    if (event.key === "ArrowDown") {
      if (!items.length) return;
      event.preventDefault();
      const next = scopeActiveIndex < 0 ? 0 : (scopeActiveIndex + 1) % items.length;
      setActiveScopeIndex(next);
      return;
    }
    if (event.key === "ArrowUp") {
      if (!items.length) return;
      event.preventDefault();
      const prev = scopeActiveIndex < 0 ? items.length - 1 : (scopeActiveIndex - 1 + items.length) % items.length;
      setActiveScopeIndex(prev);
      return;
    }
    if (event.key === "Enter") {
      if (document.activeElement === scopeSearchClear || document.activeElement === scopeMenuBrowse) return;
      const activeItem = scopeActiveIndex >= 0 ? items[scopeActiveIndex] : undefined;
      const trimmed = scopeQuery.trim();
      if (
        isAbsoluteFolderInput(trimmed)
        && (scopeRemotePending || scopeRemoteLoading)
        && (!activeItem || activeItem === scopeMenuBrowse)
      ) {
        event.preventDefault();
        void selectTypedScopePath(trimmed);
        return;
      }
      if (activeItem) {
        event.preventDefault();
        activeItem.click();
      }
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      closeScopeMenu(true);
      return;
    }
    if (
      document.activeElement !== scopeSearchInput
      && !event.ctrlKey
      && !event.metaKey
      && !event.altKey
    ) {
      if (event.key.length === 1) {
        event.preventDefault();
        scopeSearchInput.focus({ preventScroll: true });
        scopeSearchInput.value += event.key;
        scopeSearchInput.setSelectionRange(scopeSearchInput.value.length, scopeSearchInput.value.length);
        handleScopeSearchInput();
      } else if (event.key === "Backspace" && scopeSearchInput.value.length > 0) {
        event.preventDefault();
        scopeSearchInput.focus({ preventScroll: true });
        scopeSearchInput.value = scopeSearchInput.value.slice(0, -1);
        handleScopeSearchInput();
      }
    }
  });

  draftOpenEmpty.addEventListener("click", () => {
    if (creating) return;
    void startSession();
  });

  newButton.addEventListener("click", () => {
    if (creating) return;
    const isMobile = window.matchMedia("(max-width: 900px)").matches;
    if (sessionId) {
      navigate(isMobile ? "/?new=1" : "/");
      focusDraftEditor();
      return;
    }
    if (!mobileDraftOpen && isMobile) {
      navigate("/?new=1", { state: { draftFromInbox: true } });
      focusDraftEditor();
      return;
    }
    mobileDraftOpen = true;
    render();
    focusDraftEditor();
  });

  back.addEventListener("click", () => {
    navigate("/");
  });

  backToInbox.addEventListener("click", () => {
    if ((history.state as { draftFromInbox?: boolean } | null)?.draftFromInbox === true) {
      history.back();
      return;
    }
    mobileDraftOpen = false;
    navigate("/", { replace: true });
  });

  async function refresh(): Promise<void> {
    const request = ++requestId;
    try {
      const response = await webApi<{ sessions: SessionSummary[] }>("/api/sessions");
      if (request !== requestId) return;
      sessions = response.sessions;
      error = undefined;
      loaded = true;
      onSessionsUpdated?.(sessions);
    } catch (cause) {
      if (request !== requestId) return;
      lastCatalogRevision = undefined;
      error = cause instanceof Error ? cause.message : String(cause);
    }
    render();
  }

  async function loadScopes(): Promise<void> {
    try {
      scopesCatalog = await webApi<ScopesResponse>("/api/scopes");
      if (!selectedScopePath) {
        selectedScopePath = scopesCatalog.presets[0]?.path ?? scopesCatalog.home;
      }
      render();
    } catch {
      // Fall back to default General (~) preset.
    }
  }

  async function loadModels(): Promise<void> {
    if (modelsLoading) return;
    modelsLoading = true;
    try {
      const catalog = await webApi<DraftModelsResponse>("/api/models");
      modelsLoaded = true;
      applyDraftModelsCatalog(catalog);
      emitDraft(draftInitPayload());
    } catch {
      // Composer stays usable with Pi defaults even if /api/models fails.
    } finally {
      modelsLoading = false;
    }
  }

  function resolveQueryFolder(folder: string): void {
    const requested = normalizeComparePath(folder);
    void webApi<{ path: string }>(`/api/folders?${new URLSearchParams({ path: folder, select: "1" })}`)
      .then(({ path }) => {
        if (selectedScopePath && requested === selectedScopePath && path !== selectedScopePath) {
          selectedScopePath = path;
          render();
        }
      }, () => {});
  }

  if (initialQueryFolder && !bootstrap) {
    resolveQueryFolder(initialQueryFolder);
  }

  if (!bootstrap?.scopes) void loadScopes();
  if (!sessionId) ensureDraftReady();

  openResilientEventSource({
    url: "/api/sessions/events",
    onMessage: (event) => {
      let revision: number | undefined;
      try {
        const payload = JSON.parse(event.data) as { revision?: unknown };
        if (typeof payload?.revision === "number") revision = payload.revision;
      } catch {
        // Non-JSON or malformed payload still triggers a refresh.
      }
      if (revision !== undefined && revision === lastCatalogRevision) return;
      lastCatalogRevision = revision;
      void refresh();
    },
    onError: () => { if (!loaded) void refresh(); },
  });

  render();

  return {
    setRoute(route: AppRoute) {
      sessionId = route.sessionId;
      mobileDraftOpen = !sessionId && route.newDraft;
      if (route.folder) {
        selectedScopePath = normalizeComparePath(route.folder);
        resolveQueryFolder(route.folder);
      }
      if (!sessionId) ensureDraftReady();
      render();
    },
    getSession(id: string) {
      return sessions.find((item) => item.id === id);
    },
    refresh,
    closeOverlays() {
      closeScopeMenu(false);
      picker.close();
    },
    focusInitial() {
      if (!sessionId && (!window.matchMedia("(max-width: 900px)").matches || mobileDraftOpen)) {
        focusDraftEditor();
      }
    },
  };
}
