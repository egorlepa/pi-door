import { mountDraftComposer } from "../../ui/index";
import { mountSessionList } from "../../ui/session-list";
import type { ImageContent, SessionUiMessage } from "../../shared/protocol";
import {
  clampThinkingLevel, isAbsoluteFolderInput, normalizeComparePath, scoreScopeMatch,
  sessionDisplayTitle, sessionScopeDisplay, shortenPath, WebApiError, webApi,
  type DraftModelOption, type DraftModelsResponse, type FolderEntry, type FolderListing,
  type FolderSearchResponse, type ScopePreset, type ScopesResponse, type SessionSummary,
  type WebBootstrapData,
} from "../../shared/client";
import { createFolderPicker, folderName } from "./folder-picker";
import { openResilientEventSource } from "./sse";

const RECENT_KEY = "pi-door.recent-projects";
const LAST_SCOPE_KEY = "pi-door.last-scope";
const errMsg = (err: unknown): string => err instanceof Error ? err.message : String(err);

function readStoredList(key: string): string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item.trim().length > 0) : [];
  } catch { return []; }
}

function readStoredString(key: string): string | undefined {
  try { return localStorage.getItem(key)?.trim() || undefined; }
  catch { return undefined; }
}

function writeStorage(key: string, value: string): void {
  try { localStorage.setItem(key, value); } catch { /* Storage can be blocked. */ }
}

const SVG_NS = "http://www.w3.org/2000/svg";

function createEl<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function createCheckIcon(className: string): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  for (const [k, v] of [["class", className], ["width", "13"], ["height", "13"], ["viewBox", "0 0 16 16"], ["fill", "none"], ["aria-hidden", "true"]] as const) {
    svg.setAttribute(k, v);
  }
  const path = document.createElementNS(SVG_NS, "path");
  for (const [k, v] of [["d", "M3.5 8.5L6.5 11.5L12.5 4.5"], ["stroke", "currentColor"], ["stroke-width", "1.7"], ["stroke-linecap", "round"], ["stroke-linejoin", "round"]] as const) {
    path.setAttribute(k, v);
  }
  svg.append(path);
  return svg;
}

const byId = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;

function confirmArchiveActive(sessionTitle: string): Promise<boolean> {
  return new Promise((resolve) => {
    const dialog = createEl("dialog", "confirm-dialog");
    const headingId = "list-archive-confirm-title";
    dialog.setAttribute("aria-labelledby", headingId);
    dialog.setAttribute("closedby", "closerequest");
    const form = Object.assign(createEl("form", "confirm-dialog-form"), { method: "dialog" });
    const heading = Object.assign(createEl("h1", "confirm-dialog-title", "Archive active session?"), { id: headingId });
    const body = createEl("p", "confirm-dialog-body", `"${sessionTitle}" still has active work running. Archiving will stop the Pi process and any active subagents or background tasks.`);
    const actions = createEl("div", "confirm-dialog-actions");
    const cancel = Object.assign(createEl("button", "confirm-dialog-btn", "Cancel"), { type: "submit", value: "cancel", autofocus: true });
    const confirmBtn = Object.assign(createEl("button", "confirm-dialog-btn confirm-dialog-btn-danger", "Archive & stop"), { type: "submit", value: "confirm" });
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

export interface AppRoute { sessionId?: string; subagentId?: string; newDraft: boolean; folder?: string }
export interface NavigateOptions { replace?: boolean; state?: unknown }
export type NavigateFn = (to: string, options?: NavigateOptions) => void;
export interface ProjectsController {
  setRoute(route: AppRoute): void;
  getSession(id: string): SessionSummary | undefined;
  refresh(): Promise<void>;
  focusInitial(): void;
  closeOverlays(): void;
}

interface MenuEntry { key: string; path: string; label: string; detail?: string; badge?: string }

export function mountProjects(
  initialRoute: AppRoute,
  bootstrap: WebBootstrapData | undefined,
  navigate: NavigateFn,
  onSessionsUpdated?: (sessions: readonly SessionSummary[]) => void,
  onEvictSession?: (id: string) => void,
): ProjectsController {
  const mobileQuery = window.matchMedia("(max-width: 900px)");
  const shell = byId("workspace");
  const title = byId("session-title");
  const sessionScopeEl = byId("session-scope");
  const back = byId<HTMLButtonElement>("back-to-sessions");
  const backToInbox = byId<HTMLButtonElement>("back-to-inbox");
  const list = byId("project-sessions");
  const newButton = byId<HTMLButtonElement>("new-session");
  const attentionBadge = byId("inbox-attention-badge");
  const actionStatus = byId("project-action-status");

  const draftStage = document.getElementById("draft-stage");
  const draftComposerRoot = byId("draft-composer");
  const draftOpenEmpty = byId<HTMLButtonElement>("draft-open-empty");
  const draftError = byId("draft-error");
  const draftScopeLabel = byId("draft-scope-label");
  const draftScopePath = byId("draft-scope-path");
  const chooseScopeBtn = byId<HTMLButtonElement>("choose-scope");
  const scopeMenu = byId("scope-menu");
  const scopeSearchInput = byId<HTMLInputElement>("scope-search");
  const scopeSearchClear = byId<HTMLButtonElement>("scope-search-clear");
  const scopeMenuList = byId("scope-menu-list");
  const scopeMenuBrowse = byId<HTMLButtonElement>("scope-menu-browse");
  const scopeSearchStatus = byId("scope-search-status");

  let sessionId = initialRoute.sessionId;
  let subagentId = initialRoute.subagentId;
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

  const draftListeners = new Set<(message: SessionUiMessage) => void>();
  const emitDraft = (message: SessionUiMessage) => { for (const listener of draftListeners) listener(message); };
  const focusDraftEditor = () => draftComposerRoot.querySelector<HTMLTextAreaElement>("textarea.prompt-input")?.focus();
  const currentDraftThinkingLevels = () => selectedModel?.thinkingLevels ?? [];
  const effectiveScopePath = () => selectedScopePath || scopesCatalog.presets[0]?.path || scopesCatalog.home || "~";

  function applyDraftModelsCatalog(catalog: DraftModelsResponse): void {
    draftModels = catalog.models;
    if (!userPickedModel) {
      selectedModel = (catalog.defaultModel
        ? draftModels.find((m) => m.provider === catalog.defaultModel!.provider && m.id === catalog.defaultModel!.id)
        : undefined) ?? draftModels[0];
    } else if (selectedModel) {
      selectedModel = draftModels.find((m) => m.provider === selectedModel!.provider && m.id === selectedModel!.id) ?? selectedModel;
    }
    const preferred = userPickedThinking ? selectedThinkingLevel : (selectedModel?.defaultThinkingLevel ?? catalog.defaultThinkingLevel);
    selectedThinkingLevel = clampThinkingLevel(currentDraftThinkingLevels(), preferred);
  }

  if (bootstrap?.models) applyDraftModelsCatalog(bootstrap.models);

  const draftSessionState = () => ({
    sessionId: "", messageCount: 0, pendingMessageCount: 0,
    isStreaming: false, isCompacting: false,
    model: selectedModel, thinkingLevel: selectedThinkingLevel,
  });

  const draftInitPayload = (): SessionUiMessage => ({
    type: "init", state: draftSessionState(), messages: [], models: draftModels,
    thinkingLevels: currentDraftThinkingLevels(), statuses: [], widgets: [],
    subagents: [], backgroundTasks: [], skills: [], lifecycle: "active",
  });

  function remember(path: string): void {
    const clean = normalizeComparePath(path);
    writeStorage(LAST_SCOPE_KEY, clean);
    if (remembered[0] === clean) return;
    remembered = [clean, ...remembered.filter((item) => item !== clean)].slice(0, 24);
    writeStorage(RECENT_KEY, JSON.stringify(remembered));
  }

  function labelForPath(path: string): string {
    const clean = normalizeComparePath(path);
    const preset = scopesCatalog.scopes.find((item) => item.path === clean)
      ?? scopesCatalog.presets.find((item) => item.path === clean);
    if (preset) return preset.label;
    return (scopesCatalog.home && clean === scopesCatalog.home) || clean === "~" ? "General" : folderName(clean);
  }

  function allRecentFolders(limit = 8): string[] {
    const seen = new Set<string>();
    const result: string[] = [];
    const add = (p: string) => {
      const clean = normalizeComparePath(p);
      if (clean && !seen.has(clean)) { seen.add(clean); result.push(clean); }
    };
    for (const p of remembered) add(p);
    for (const session of sessions) add(session.cwd);
    return Number.isFinite(limit) ? result.slice(0, limit) : result;
  }

  function parentDirectory(value: string): string | undefined {
    const clean = normalizeComparePath(value);
    const sepIdx = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
    if (sepIdx <= 0) return undefined;
    const parent = clean.slice(0, sepIdx);
    return !parent || parent === "/" || /^[A-Za-z]:$/.test(parent) ? undefined : parent;
  }

  function cancelScopeRemoteSearch(): void {
    clearTimeout(scopeSearchDebounce);
    scopeSearchDebounce = undefined;
    scopeSearchAbort?.abort();
    scopeSearchAbort = undefined;
    scopeRemoteLoading = false;
    scopeRemotePending = false;
  }

  function clearScopeRemoteResults(): void {
    scopeRemoteEntries = [];
    scopeRemoteExactPath = undefined;
    scopeRemoteError = undefined;
  }

  function resetScopeMenuSearch(): void {
    cancelScopeRemoteSearch();
    clearTimeout(scopeStatusTimer);
    scopeStatusTimer = undefined;
    scopeQuery = "";
    scopeActiveIndex = -1;
    clearScopeRemoteResults();
    scopeSearchInput.value = "";
    scopeSearchClear.hidden = true;
    scopeSearchInput.removeAttribute("aria-activedescendant");
    scopeSearchStatus.textContent = "";
  }

  const isScopeMenuOpen = (): boolean => scopeMenu.matches(":popover-open");

  function closeScopeMenu(restoreFocus = false): void {
    resetScopeMenuSearch();
    if (isScopeMenuOpen()) {
      try { scopeMenu.hidePopover(); } catch { /* ignore */ }
    }
    chooseScopeBtn.setAttribute("aria-expanded", "false");
    if (restoreFocus) chooseScopeBtn.focus();
  }

  function openScopeMenu(): void {
    if (!isScopeMenuOpen()) {
      try { scopeMenu.showPopover(); } catch { /* ignore */ }
    }
  }

  function focusScopeSearchOnOpen(): void {
    const skipAutoFocus = scopeOpenedByTouch;
    scopeOpenedByTouch = false;
    if (!skipAutoFocus) scopeSearchInput.focus({ preventScroll: true });
  }

  function selectScope(path: string, focusPrompt = false): void {
    selectedScopePath = normalizeComparePath(path);
    remember(selectedScopePath);
    draftError.textContent = "";
    emitDraft({ type: "error", message: "" });
    renderDraftControls();
    if (focusPrompt) focusDraftEditor();
  }

  const picker = createFolderPicker((path) => selectScope(path, !sessionId));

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

  const getNavigableScopeItems = (): HTMLButtonElement[] => [
    ...scopeMenuList.querySelectorAll<HTMLButtonElement>(".scope-menu-item"),
    scopeMenuBrowse,
  ];

  function setActiveScopeIndex(index: number, scroll = true): void {
    const items = getNavigableScopeItems();
    for (const item of items) {
      delete item.dataset.active;
      if (item.getAttribute("role") === "option") item.setAttribute("aria-selected", "false");
    }
    if (index < 0 || index >= items.length) {
      scopeActiveIndex = -1;
      scopeSearchInput.removeAttribute("aria-activedescendant");
      return;
    }
    scopeActiveIndex = index;
    const active = items[index]!;
    active.dataset.active = "true";
    if (active.getAttribute("role") === "option") active.setAttribute("aria-selected", "true");
    if (active.id) scopeSearchInput.setAttribute("aria-activedescendant", active.id);
    if (scroll) active.scrollIntoView({ block: "nearest" });
  }

  function announceScopeMatches(count: number, query: string): void {
    clearTimeout(scopeStatusTimer);
    if (!query) { scopeSearchStatus.textContent = ""; return; }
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
    const presets: ScopePreset[] = scopesCatalog.presets.length
      ? scopesCatalog.presets
      : [{ id: "~", path: "~", label: "General", isGeneral: true }];

    const seenPaths = new Set<string>();
    const toUnique = (items: MenuEntry[]): MenuEntry[] => items.filter((item) => {
      if (!item.key || seenPaths.has(item.key)) return false;
      seenPaths.add(item.key);
      return true;
    });
    const rank = <T extends MenuEntry & { idx: number }>(items: T[]): MenuEntry[] =>
      items
        .map((item) => ({ item, score: scoreScopeMatch(trimmed, item.label, item.path, item.detail) }))
        .filter((entry): entry is { item: T; score: number } => entry.score !== null)
        .sort((a, b) => a.score - b.score || a.item.idx - b.item.idx)
        .map((entry) => entry.item);

    const allPresetEntries = presets.map((preset, idx) => ({
      key: normalizeComparePath(preset.path),
      path: preset.path,
      label: preset.label,
      detail: preset.isGeneral ? "~" : shortenPath(preset.path, scopesCatalog.home),
      idx,
    }));
    const presetPaths = new Set(allPresetEntries.map((item) => item.key));
    const recentSource = allRecentFolders(isFiltering ? Infinity : 8).filter((p) => !presetPaths.has(p));
    const allRecentEntries = (isFiltering ? recentSource : recentSource.slice(0, 5)).map((p, idx) => ({
      key: p, path: p, label: folderName(p), detail: shortenPath(p, scopesCatalog.home), idx,
    }));

    const visiblePresets = toUnique(isFiltering ? rank(allPresetEntries) : allPresetEntries);
    const visibleRecent = toUnique(isFiltering ? rank(allRecentEntries) : allRecentEntries);
    const remoteCandidates: MenuEntry[] = [];
    if (isFiltering) {
      if (isAbsoluteFolderInput(trimmed) && scopeRemoteExactPath) {
        remoteCandidates.push({
          key: normalizeComparePath(scopeRemoteExactPath),
          path: scopeRemoteExactPath,
          label: folderName(scopeRemoteExactPath),
          detail: shortenPath(scopeRemoteExactPath, scopesCatalog.home),
        });
      }
      for (const entry of scopeRemoteEntries) {
        remoteCandidates.push({
          key: normalizeComparePath(entry.path),
          path: entry.path,
          label: entry.scopeLabel ?? entry.name,
          detail: shortenPath(entry.path, scopesCatalog.home),
          ...(entry.isGit ? { badge: "git" } : {}),
        });
      }
    }
    const visibleRemote = toUnique(remoteCandidates);

    const nodes: HTMLElement[] = [];
    let optionCounter = 0;
    const addSection = (headingText: string, items: MenuEntry[]) => {
      if (!items.length) return;
      const heading = createEl("div", "scope-menu-heading", headingText);
      heading.setAttribute("role", "presentation");
      nodes.push(heading);
      for (const item of items) {
        const btn = Object.assign(createEl("button", "scope-menu-item"), {
          type: "button" as const, id: `scope-opt-${optionCounter++}`, tabIndex: -1,
        });
        btn.setAttribute("role", "option");
        btn.setAttribute("aria-selected", "false");
        btn.dataset.path = item.key;
        const isCurrent = item.key === current;
        if (isCurrent) btn.dataset.current = "true";
        const row = createEl("span", "scope-menu-row");
        row.append(createEl("span", "scope-menu-label", item.label));
        if (item.badge) row.append(createEl("span", "scope-menu-badge", item.badge));
        if (isCurrent) row.append(createCheckIcon("scope-menu-check"));
        btn.append(row);
        if (item.detail) btn.append(createEl("span", "scope-menu-detail", item.detail));
        nodes.push(btn);
      }
    };

    addSection("Scopes", visiblePresets);
    addSection("Recent folders", visibleRecent);
    if (isFiltering) addSection("Folders", visibleRemote);

    const totalMatches = visiblePresets.length + visibleRecent.length + visibleRemote.length;
    if (isFiltering && totalMatches === 0) {
      nodes.push(createEl("div", "scope-menu-empty", scopeRemoteLoading ? "Searching folders…" : (scopeRemoteError ?? "No matching scopes or folders")));
    }

    scopeMenuList.replaceChildren(...nodes);
    const nextItems = getNavigableScopeItems();
    let nextActiveIndex = preserveActive && prevActiveKey
      ? nextItems.findIndex((item) => item.dataset.path === prevActiveKey || item.id === prevActiveKey)
      : -1;
    if (nextActiveIndex === -1 && isFiltering && nextItems.length > 0) nextActiveIndex = 0;
    setActiveScopeIndex(nextActiveIndex, false);
    if (!scopeRemoteLoading) announceScopeMatches(totalMatches, trimmed);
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

  function beginScopeRemote(): AbortController {
    cancelScopeRemoteSearch();
    const controller = new AbortController();
    scopeSearchAbort = controller;
    scopeRemoteLoading = true;
    scopeRemoteError = undefined;
    return controller;
  }

  async function runScopeRemoteSearch(query: string): Promise<void> {
    const controller = beginScopeRemote();
    if (scopeMenuList.querySelectorAll(".scope-menu-item").length === 0) renderScopeMenuList(true);
    try {
      if (isAbsoluteFolderInput(query)) {
        const listing = await webApi<FolderListing>(`/api/folders?${new URLSearchParams({ path: query, complete: "1" })}`, undefined, controller.signal);
        if (controller.signal.aborted || scopeQuery.trim() !== query) return;
        scopeRemoteEntries = listing.directories;
        scopeRemoteExactPath = listing.path;
      } else {
        const params = new URLSearchParams({ search: query });
        for (const root of collectSearchRoots()) params.append("root", root);
        const result = await webApi<FolderSearchResponse>(`/api/folders?${params}`, undefined, controller.signal);
        if (controller.signal.aborted || scopeQuery.trim() !== query) return;
        scopeRemoteEntries = result.directories;
        scopeRemoteExactPath = undefined;
      }
      scopeRemoteError = undefined;
    } catch (cause) {
      if (controller.signal.aborted || scopeQuery.trim() !== query) return;
      clearScopeRemoteResults();
      scopeRemoteError = errMsg(cause);
    } finally {
      if (scopeSearchAbort === controller) {
        scopeRemoteLoading = false;
        renderScopeMenuList(true);
      }
    }
  }

  async function selectTypedScopePath(rawPath: string): Promise<void> {
    const controller = beginScopeRemote();
    renderScopeMenuList(true);
    try {
      const params = new URLSearchParams({ path: rawPath, select: "1" });
      const selection = await webApi<Pick<FolderListing, "path">>(`/api/folders?${params}`, undefined, controller.signal);
      if (controller.signal.aborted) return;
      closeScopeMenu(false);
      selectScope(selection.path, true);
    } catch (cause) {
      if (controller.signal.aborted) return;
      scopeRemoteError = errMsg(cause);
      scopeRemoteLoading = false;
      renderScopeMenuList(true);
    }
  }

  function handleScopeSearchInput(): void {
    scopeQuery = scopeSearchInput.value;
    scopeSearchClear.hidden = scopeQuery.length === 0;
    cancelScopeRemoteSearch();
    clearScopeRemoteResults();
    const trimmed = scopeQuery.trim();
    if (!trimmed) { renderScopeMenuList(false); return; }
    scopeRemotePending = true;
    renderScopeMenuList(false);
    scopeSearchDebounce = setTimeout(() => {
      scopeSearchDebounce = undefined;
      void runScopeRemoteSearch(trimmed);
    }, 120);
  }

  function renderDraftControls(): void {
    const current = effectiveScopePath();
    draftScopeLabel.textContent = labelForPath(current);
    chooseScopeBtn.title = current;
    draftScopePath.textContent = shortenPath(current, scopesCatalog.home);
    draftScopePath.title = current;
    draftOpenEmpty.disabled = creating;
    chooseScopeBtn.disabled = creating;
  }

  function render(): void {
    const activeSession = sessions.find((item) => item.id === sessionId);
    const activeSubagent = subagentId ? activeSession?.subagents?.find((s) => s.id === subagentId) : undefined;
    if (draftStage) draftStage.hidden = Boolean(sessionId);
    shell.classList.toggle("workspace-chat", Boolean(sessionId));
    shell.classList.toggle("workspace-draft", !sessionId && mobileDraftOpen);

    if (activeSubagent && activeSession) {
      const subTitle = sessionDisplayTitle(activeSubagent.name, "Subagent");
      title.textContent = subTitle;
      title.title = activeSubagent.cwd ?? activeSession.cwd;
      sessionScopeEl.textContent = sessionDisplayTitle(activeSession.title);
      sessionScopeEl.title = activeSession.cwd;
      sessionScopeEl.hidden = false;
      document.title = `${subTitle} - Pi Door`;
    } else if (activeSession && !subagentId) {
      const displayTitle = sessionDisplayTitle(activeSession.title);
      title.textContent = displayTitle;
      title.title = activeSession.cwd;
      sessionScopeEl.textContent = sessionScopeDisplay(activeSession);
      sessionScopeEl.title = activeSession.cwd;
      sessionScopeEl.hidden = false;
      document.title = `${displayTitle} - Pi Door`;
    }

    const attentionCount = sessions.filter((item) => item.lifecycle !== "archived" && Boolean(item.attention)).length;
    attentionBadge.hidden = attentionCount === 0;
    if (attentionCount > 0) {
      attentionBadge.textContent = String(attentionCount);
      attentionBadge.setAttribute("aria-label", `${attentionCount} ${attentionCount === 1 ? "session" : "sessions"} needing attention`);
    } else {
      attentionBadge.removeAttribute("aria-label");
    }
    if (!sessionId) document.title = attentionCount > 0 ? `(${attentionCount}) Pi Door` : "Pi Door";

    newButton.disabled = creating;
    const emptyText = error ?? (!loaded ? "Loading sessions…" : sessions.length ? undefined : "No active sessions yet");
    mountSessionList(list, {
      items: sessions,
      selectedId: sessionId,
      selectedSubagentId: subagentId,
      open: (id) => navigate(`/sessions/${id}`),
      openSubagent: (parentId, sid) => navigate(`/sessions/${parentId}/subagents/${sid}`),
      archive: (item) => { void archiveFromList(item); },
      emptyText,
    });
    renderDraftControls();
  }

  async function archiveFromList(item: SessionSummary): Promise<void> {
    actionStatus.textContent = "";
    const archiveUrl = `/api/sessions/${encodeURIComponent(item.id)}/archive`;
    const runArchive = async (force: boolean) => {
      await webApi(archiveUrl, force ? { force: true } : {});
      onEvictSession?.(item.id);
      sessions = sessions.filter((entry) => entry.id !== item.id);
      if (item.id === sessionId) navigate("/", { replace: true });
      else render();
      await refresh();
    };
    try {
      await runArchive(false);
    } catch (cause) {
      if (cause instanceof WebApiError && cause.status === 409 && cause.data?.activeWork === true) {
        if (!(await confirmArchiveActive(item.title))) return;
        try { await runArchive(true); }
        catch (forceCause) { actionStatus.textContent = errMsg(forceCause); }
        return;
      }
      actionStatus.textContent = errMsg(cause);
    }
  }

  async function startSession(options: { prompt?: string; images?: ImageContent[]; clientId?: string } = {}): Promise<void> {
    if (creating) {
      if (options.clientId) emitDraft({ type: "send_result", clientId: options.clientId, ok: false, error: "Session is already starting." });
      return;
    }
    const cwd = effectiveScopePath();
    creating = true;
    draftError.textContent = "";
    if (!options.clientId) emitDraft({ type: "error", message: "" });
    actionStatus.textContent = "Starting Pi…";
    renderDraftControls();
    newButton.disabled = true;
    const finish = () => {
      creating = false;
      actionStatus.textContent = "";
      newButton.disabled = false;
      renderDraftControls();
    };
    try {
      const payload: Record<string, unknown> = { cwd };
      if (selectedModel) payload.model = { provider: selectedModel.provider, modelId: selectedModel.id };
      if (selectedThinkingLevel) payload.thinkingLevel = selectedThinkingLevel;
      if (options.prompt !== undefined) payload.prompt = options.prompt;
      if (options.images?.length) payload.images = options.images;
      if (options.clientId) payload.clientId = options.clientId;
      const session = await webApi<SessionSummary>("/api/sessions", payload);
      remember(session.cwd);
      if (options.clientId) emitDraft({ type: "send_result", clientId: options.clientId, ok: true });
      const fromNewDraft = !sessionId && new URLSearchParams(location.search).get("new") === "1";
      sessions = [session, ...sessions.filter((item) => item.id !== session.id)];
      finish();
      navigate(`/sessions/${session.id}`, fromNewDraft ? { replace: true } : undefined);
      void refresh();
    } catch (cause) {
      const message = errMsg(cause);
      if (options.clientId) {
        draftError.textContent = "";
        emitDraft({ type: "send_result", clientId: options.clientId, ok: false, error: message });
      } else {
        draftError.textContent = message;
      }
      finish();
    }
  }

  function ensureDraftReady(): void {
    if (!draftMounted) {
      draftMounted = true;
      mountDraftComposer(draftComposerRoot, {
        sendAction(action) {
          if (action.type === "set_model") {
            const next = draftModels.find((m) => m.provider === action.provider && m.id === action.modelId);
            if (!next) return;
            userPickedModel = true;
            selectedModel = next;
            selectedThinkingLevel = clampThinkingLevel(next.thinkingLevels, next.defaultThinkingLevel ?? selectedThinkingLevel);
            emitDraft({ type: "state_update", state: draftSessionState(), thinkingLevels: next.thinkingLevels });
          } else if (action.type === "set_thinking_level") {
            const levels = currentDraftThinkingLevels();
            userPickedThinking = true;
            selectedThinkingLevel = clampThinkingLevel(levels, action.level);
            emitDraft({ type: "state_update", state: draftSessionState(), thinkingLevels: levels });
          } else if (action.type === "send") {
            void startSession({ prompt: action.message, images: action.images, clientId: action.clientId });
          }
        },
        onMessage(listener) {
          draftListeners.add(listener);
          return () => draftListeners.delete(listener);
        },
      }, [draftInitPayload()]);
    }
    if (!modelsLoaded && !modelsLoading) void loadModels();
  }

  chooseScopeBtn.addEventListener("pointerdown", (event) => { scopeOpenedByTouch = event.pointerType === "touch"; });
  chooseScopeBtn.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown" && !isScopeMenuOpen()) {
      event.preventDefault();
      scopeOpenedByTouch = false;
      openScopeMenu();
    }
  });

  scopeMenuList.addEventListener("mousedown", (event) => {
    if (event.target instanceof Element && event.target.closest(".scope-menu-item")) event.preventDefault();
  });
  scopeMenuList.addEventListener("click", (event) => {
    const btn = event.target instanceof Element ? event.target.closest<HTMLButtonElement>(".scope-menu-item") : null;
    if (!btn?.dataset.path) return;
    closeScopeMenu(false);
    selectScope(btn.dataset.path, true);
  });

  scopeMenuBrowse.addEventListener("mousedown", (event) => event.preventDefault());
  scopeMenuBrowse.addEventListener("click", openFolderBrowser);
  scopeSearchInput.addEventListener("input", handleScopeSearchInput);
  scopeSearchClear.addEventListener("mousedown", (event) => event.preventDefault());
  scopeSearchClear.addEventListener("click", () => {
    scopeSearchInput.value = "";
    handleScopeSearchInput();
    scopeSearchInput.focus({ preventScroll: true });
  });

  scopeMenu.addEventListener("beforetoggle", (event) => {
    if ((event as ToggleEvent).newState === "open") {
      resetScopeMenuSearch();
      renderScopeMenuList(false);
    }
  });
  scopeMenu.addEventListener("toggle", (event) => {
    const open = (event as ToggleEvent).newState === "open";
    chooseScopeBtn.setAttribute("aria-expanded", open ? "true" : "false");
    if (open) focusScopeSearchOnOpen();
    else resetScopeMenuSearch();
  });

  scopeMenu.addEventListener("keydown", (event) => {
    if (event.isComposing) return;
    const items = getNavigableScopeItems();
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (!items.length) return;
      event.preventDefault();
      const delta = event.key === "ArrowDown" ? 1 : -1;
      const next = scopeActiveIndex < 0 ? (delta > 0 ? 0 : items.length - 1) : (scopeActiveIndex + delta + items.length) % items.length;
      setActiveScopeIndex(next);
      return;
    }
    if (event.key === "Enter") {
      if (document.activeElement === scopeSearchClear || document.activeElement === scopeMenuBrowse) return;
      const activeItem = scopeActiveIndex >= 0 ? items[scopeActiveIndex] : undefined;
      const trimmed = scopeQuery.trim();
      if (isAbsoluteFolderInput(trimmed) && (scopeRemotePending || scopeRemoteLoading) && (!activeItem || activeItem === scopeMenuBrowse)) {
        event.preventDefault();
        void selectTypedScopePath(trimmed);
      } else if (activeItem) {
        event.preventDefault();
        activeItem.click();
      }
      return;
    }
    if (event.key === "Escape") { event.preventDefault(); closeScopeMenu(true); return; }
    if (document.activeElement !== scopeSearchInput && !event.ctrlKey && !event.metaKey && !event.altKey) {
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

  draftOpenEmpty.addEventListener("click", () => { if (!creating) void startSession(); });
  newButton.addEventListener("click", () => {
    if (creating) return;
    const isMobile = mobileQuery.matches;
    if (sessionId) navigate(isMobile ? "/?new=1" : "/");
    else if (!mobileDraftOpen && isMobile) navigate("/?new=1", { state: { draftFromInbox: true } });
    else { mobileDraftOpen = true; render(); }
    focusDraftEditor();
  });
  back.addEventListener("click", () => navigate("/"));
  backToInbox.addEventListener("click", () => {
    if ((history.state as { draftFromInbox?: boolean } | null)?.draftFromInbox === true) { history.back(); return; }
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
      error = errMsg(cause);
    }
    render();
  }

  async function loadScopes(): Promise<void> {
    try {
      scopesCatalog = await webApi<ScopesResponse>("/api/scopes");
      if (!selectedScopePath) selectedScopePath = scopesCatalog.presets[0]?.path ?? scopesCatalog.home;
      render();
    } catch { /* Fall back to default General (~) preset. */ }
  }

  async function loadModels(): Promise<void> {
    if (modelsLoading) return;
    modelsLoading = true;
    try {
      applyDraftModelsCatalog(await webApi<DraftModelsResponse>("/api/models"));
      modelsLoaded = true;
      emitDraft(draftInitPayload());
    } catch { /* Composer stays usable with Pi defaults even if /api/models fails. */ }
    finally { modelsLoading = false; }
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

  if (initialQueryFolder && !bootstrap) resolveQueryFolder(initialQueryFolder);
  if (!bootstrap?.scopes) void loadScopes();
  if (!sessionId) ensureDraftReady();

  openResilientEventSource({
    url: "/api/sessions/events",
    onMessage: (event) => {
      let revision: number | undefined;
      try {
        const payload = JSON.parse(event.data) as { revision?: unknown };
        if (typeof payload?.revision === "number") revision = payload.revision;
      } catch { /* Non-JSON or malformed payload still triggers a refresh. */ }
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
      subagentId = route.subagentId;
      mobileDraftOpen = !sessionId && route.newDraft;
      if (route.folder) {
        selectedScopePath = normalizeComparePath(route.folder);
        resolveQueryFolder(route.folder);
      }
      if (!sessionId) ensureDraftReady();
      render();
    },
    getSession: (id: string) => sessions.find((item) => item.id === id),
    refresh,
    closeOverlays() { closeScopeMenu(false); picker.close(); },
    focusInitial() {
      if (!sessionId && (!mobileQuery.matches || mobileDraftOpen)) focusDraftEditor();
    },
  };
}
