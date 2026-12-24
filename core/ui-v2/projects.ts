import { mountDraftComposer } from "../../ui/index";
import { describeRowState, mountSessionList } from "../../ui/session-list";
import type { CreateSessionRequest, ImageContent, SessionUiMessage, WireContentBlock } from "../../shared/protocol";
import {
  clampThinkingLevel, isAbsoluteFolderInput, mergeAnswered, normalizeComparePath, scoreScopeMatch,
  sessionAttention, sessionDisplayTitle, sessionScopeDisplay, shortenPath, webApi, WebApiError, withLifecycle,
  type DraftModelOption, type DraftModelsResponse, type FolderEntry, type FolderListing,
  type FolderSearchResponse, type NodeInfo, type NodesResponse, type ScopePreset,
  type ScopesResponse, type SessionSummary, type WebBootstrapData,
} from "../../shared/client";
import { createFolderPicker, folderName } from "./folder-picker";
import { byId, createCheckIcon, createEl, errMsg, readStoredList, readStoredString, setScopeText, writeStorage } from "./dom";
import { openResilientEventSource } from "./sse";

const RECENT_KEY = "pi-door.recent-projects";
const LAST_SCOPE_KEY = "pi-door.last-scope";
const LAST_NODE_KEY = "pi-door.last-node";
const NODE_LABEL_KEY = "pi-door.node-label";
/* Throwaway folders are offered again only when they were picked by hand. */
const TEMP_FOLDER = /^(?:\/private)?\/(?:tmp|var\/folders)(?:\/|$)/;

function confirmArchiveActive(sessionTitle: string): Promise<boolean> {
  return new Promise((resolve) => {
    const dialog = createEl("dialog", "confirm-dialog");
    const headingId = "list-archive-confirm-title";
    dialog.setAttribute("aria-labelledby", headingId);
    dialog.setAttribute("closedby", "closerequest");
    const form = Object.assign(createEl("form", "confirm-dialog-form"), { method: "dialog" });
    const heading = Object.assign(createEl("h1", "confirm-dialog-title", "Archive active session?"), { id: headingId });
    const body = createEl("p", "confirm-dialog-body", `"${sessionTitle}" still has active work running. Archiving will stop the agent and any active subagents or background tasks.`);
    const actions = createEl("div", "confirm-dialog-actions");
    const cancel = Object.assign(createEl("button", "btn", "Cancel"), { type: "submit", value: "cancel", autofocus: true });
    const confirmBtn = Object.assign(createEl("button", "btn btn-danger", "Archive & stop"), { type: "submit", value: "confirm" });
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
  lifecycleChanged(session: SessionSummary): void;
  getNodes(): readonly NodeInfo[];
  getLocalNodeId(): string | undefined;
  getNodeLabel(nodeId: string): string;
  refresh(): Promise<void>;
  focusInitial(): void;
  closeOverlays(): void;
}

interface MenuEntry { key: string; path: string; label: string; detail?: string; badge?: string }

export function mountProjects(
  initialRoute: AppRoute,
  bootstrap: WebBootstrapData | undefined,
  navigate: NavigateFn,
  onSessionsUpdated?: (sessions: readonly SessionSummary[], raw?: readonly SessionSummary[], nodes?: readonly NodeInfo[]) => void,
  onEvictSession?: (id: string) => void,
): ProjectsController {
  const mobileQuery = window.matchMedia("(max-width: 900px)");
  const shell = byId("workspace");
  const title = byId("session-title");
  const sessionNodeEl = document.getElementById("session-node");
  const sessionScopeEl = byId("session-scope");
  const chooseNodeBtn = document.getElementById("choose-node") as HTMLButtonElement | null;
  const draftNodeDot = document.getElementById("draft-node-dot");
  const draftNodeLabel = document.getElementById("draft-node-label");
  const nodeMenu = document.getElementById("node-menu");
  const nodeMenuList = document.getElementById("node-menu-list");
  const inboxNodeBar = document.getElementById("inbox-node-bar");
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
  const draftStarted = byId<HTMLButtonElement>("draft-started");
  const draftStartedDot = byId("draft-started-dot");
  const draftStartedTitle = byId("draft-started-title");
  const draftStartedState = byId("draft-started-state");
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
  let nodes: NodeInfo[] = [];
  let localNodeId: string | undefined;
  let defaultNodeId: string | undefined;
  let selectedDraftNodeId: string | undefined = readStoredString(LAST_NODE_KEY);
  let inboxNodeFilter: string | undefined;
  let scopesCatalog: ScopesResponse = bootstrap?.scopes ?? { home: "", presets: [], scopes: [] };
  let draftFetchSeq = 0;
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
  /** The last session started without opening it. */
  let started: { id: string; prompt: string } | undefined;
  let staying = false;
  const answered = new Map<string, SessionSummary>();
  const created = new Set<string>();
  let glowTimer: ReturnType<typeof setTimeout> | undefined;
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
  const hasMultipleNodes = () => nodes.length > 1;
  const activeDraftNodeId = (): string | undefined => {
    if (!hasMultipleNodes()) return undefined;
    const picked = selectedDraftNodeId ? nodes.find((n) => n.id === selectedDraftNodeId && n.online) : undefined;
    if (picked) return picked.id;
    const configuredDefault = defaultNodeId ? nodes.find((n) => n.id === defaultNodeId && n.online) : undefined;
    if (configuredDefault) return configuredDefault.id;
    return nodes.find((n) => n.local)?.id ?? nodes.find((n) => n.online)?.id;
  };
  const remoteDraftNodeId = (): string | undefined => {
    const id = activeDraftNodeId();
    return id && id !== localNodeId ? id : undefined;
  };
  const nodeLabelMap = (): Record<string, string> => {
    const map: Record<string, string> = {};
    for (const n of nodes) map[n.id] = n.label || n.id;
    return map;
  };
  const scopeStorageKey = (nodeId?: string) => (nodeId && nodeId !== localNodeId ? `${LAST_SCOPE_KEY}.${nodeId}` : LAST_SCOPE_KEY);
  const recentStorageKey = (nodeId?: string) => (nodeId && nodeId !== localNodeId ? `${RECENT_KEY}.${nodeId}` : RECENT_KEY);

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
    const nodeKey = remoteDraftNodeId();
    writeStorage(scopeStorageKey(nodeKey), clean);
    if (remembered[0] === clean) return;
    remembered = [clean, ...remembered.filter((item) => item !== clean)].slice(0, 24);
    writeStorage(recentStorageKey(nodeKey), JSON.stringify(remembered));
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
    const targetNode = activeDraftNodeId();
    for (const session of sessions) {
      if (TEMP_FOLDER.test(session.cwd ?? "")) continue;
      if (!targetNode || !session.nodeId || session.nodeId === targetNode) add(session.cwd);
    }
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
      nodeId: remoteDraftNodeId(),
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
      const nodeParam = remoteDraftNodeId();
      if (isAbsoluteFolderInput(query)) {
        const params = new URLSearchParams({ path: query, complete: "1" });
        if (nodeParam) params.set("node", nodeParam);
        const listing = await webApi<FolderListing>(`/api/folders?${params}`, undefined, controller.signal);
        if (controller.signal.aborted || scopeQuery.trim() !== query) return;
        scopeRemoteEntries = listing.directories;
        scopeRemoteExactPath = listing.path;
      } else {
        const params = new URLSearchParams({ query });
        if (nodeParam) params.set("node", nodeParam);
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
      const nodeParam = remoteDraftNodeId();
      if (nodeParam) params.set("node", nodeParam);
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

  const isNodeMenuOpen = (): boolean => Boolean(nodeMenu?.matches(":popover-open"));

  function closeNodeMenu(restoreFocus = false): void {
    if (isNodeMenuOpen()) {
      try { nodeMenu?.hidePopover(); } catch { /* ignore */ }
    }
    chooseNodeBtn?.setAttribute("aria-expanded", "false");
    if (restoreFocus) chooseNodeBtn?.focus();
  }

  function renderNodeMenuList(): void {
    if (!nodeMenuList) return;
    const activeId = activeDraftNodeId();
    const items: HTMLElement[] = [];
    for (const node of nodes) {
      const isCurrent = node.id === activeId;
      const btn = Object.assign(createEl("button", "scope-menu-item"), {
        type: "button" as const,
        disabled: !node.online,
      });
      btn.setAttribute("role", "option");
      btn.setAttribute("aria-selected", String(isCurrent));
      btn.dataset.nodeId = node.id;
      if (isCurrent) btn.dataset.current = "true";
      btn.title = node.online
        ? (node.description ? `${node.label} (${node.id}) - ${node.description}` : `${node.label} (${node.id})`)
        : `${node.label} (${node.id}) - offline${node.lastError ? `: ${node.lastError}` : ""}`;

      const row = createEl("span", "scope-menu-row");
      const dot = createEl("span", `node-dot ${node.online ? "is-online" : "is-offline"}`);
      dot.setAttribute("aria-hidden", "true");
      row.append(dot, createEl("span", "scope-menu-label", node.label || node.id));
      if (!node.online) row.append(createEl("span", "scope-menu-badge", "offline"));
      if (isCurrent) row.append(createCheckIcon("scope-menu-check"));
      btn.append(row);
      if (node.description) {
        btn.append(createEl("span", "scope-menu-detail", node.description));
      }
      items.push(btn);
    }
    nodeMenuList.replaceChildren(...items);
  }

  function renderNodeBars(): void {
    const multi = hasMultipleNodes();
    /* Until the server answers, the button stands in its place with the last known name: the heading must not move. */
    const lastLabel = nodes.length === 0 ? readStoredString(NODE_LABEL_KEY) : undefined;
    if (chooseNodeBtn && lastLabel) {
      chooseNodeBtn.hidden = false;
      chooseNodeBtn.disabled = true;
      if (draftNodeLabel) draftNodeLabel.textContent = lastLabel;
    } else if (chooseNodeBtn) {
      chooseNodeBtn.hidden = !multi;
      if (nodes.length > 0) writeStorage(NODE_LABEL_KEY, "");
      if (multi) {
        const activeId = activeDraftNodeId();
        const activeNode = nodes.find((n) => n.id === activeId) ?? nodes[0];
        if (draftNodeLabel && activeNode) {
          draftNodeLabel.textContent = activeNode.label || activeNode.id;
          writeStorage(NODE_LABEL_KEY, draftNodeLabel.textContent);
        }
        if (draftNodeDot && activeNode) {
          draftNodeDot.className = `node-dot ${activeNode.online ? "is-online" : "is-offline"}`;
        }
        chooseNodeBtn.disabled = creating;
        chooseNodeBtn.title = activeNode
          ? (activeNode.description ? `${activeNode.label} - ${activeNode.description}` : activeNode.label || activeNode.id)
          : "Choose node";
        if (isNodeMenuOpen()) renderNodeMenuList();
      } else {
        closeNodeMenu(false);
      }
    }

    if (inboxNodeBar) {
      inboxNodeBar.hidden = !multi;
      if (multi) {
        const makeFilterBtn = (label: string, filterId: string | undefined, online?: boolean, titleText?: string) => {
          const active = inboxNodeFilter === filterId;
          const btn = createEl("button", `node-chip node-chip-compact${active ? " is-active" : ""}${online === false ? " is-offline" : ""}`);
          btn.type = "button";
          btn.setAttribute("aria-pressed", String(active));
          if (titleText) btn.title = titleText;
          if (online !== undefined) {
            const dot = createEl("span", `node-dot ${online ? "is-online" : "is-offline"}`);
            dot.setAttribute("aria-hidden", "true");
            btn.append(dot);
          }
          btn.append(createEl("span", "node-chip-label", label));
          btn.addEventListener("click", () => {
            inboxNodeFilter = filterId;
            render();
          });
          return btn;
        };
        const buttons = [
          makeFilterBtn("All", undefined, undefined, "Show sessions from all nodes"),
          ...nodes.map((node) => makeFilterBtn(
            node.label || node.id,
            node.id,
            node.online,
            node.online ? `${node.label} (${node.id}) - online` : `${node.label} (${node.id}) - offline`,
          )),
        ];
        inboxNodeBar.replaceChildren(...buttons);
      } else {
        inboxNodeBar.replaceChildren();
      }
    }
  }

  function selectDraftNode(nodeId: string): void {
    selectedDraftNodeId = nodeId;
    writeStorage(LAST_NODE_KEY, nodeId);
    const nodeKey = nodeId !== localNodeId ? nodeId : undefined;
    remembered = readStoredList(recentStorageKey(nodeKey));
    selectedScopePath = readStoredString(scopeStorageKey(nodeKey)) ?? "";
    userPickedModel = false;
    userPickedThinking = false;
    modelsLoaded = false;
    cancelScopeRemoteSearch();
    clearScopeRemoteResults();
    renderDraftControls();
    void loadScopes();
    void loadModels();
  }

  function renderDraftControls(): void {
    renderNodeBars();
    const current = effectiveScopePath();
    draftStage?.toggleAttribute("data-creating", creating && !staying);
    draftScopeLabel.textContent = labelForPath(current);
    chooseScopeBtn.title = current;
    draftScopePath.textContent = shortenPath(current, scopesCatalog.home);
    draftScopePath.title = current;
    draftOpenEmpty.disabled = creating;
    chooseScopeBtn.disabled = creating;
  }

  /** Phones show the draft without the inbox next to it, so the last started session gets a line of its own. */
  function renderStarted(): void {
    if (started && started.id === sessionId) started = undefined;
    const item = started && sessions.find((entry) => entry.id === started!.id && entry.lifecycle !== "archived");
    draftStarted.hidden = !item;
    if (!item) return;
    const state = describeRowState(item, false);
    draftStartedDot.className = `session-list-dot ${state.dotClass}`;
    draftStartedTitle.textContent = sessionDisplayTitle(item.title, started!.prompt || undefined);
    draftStartedState.className = `session-list-meta${state.tone ? ` session-list-meta-${state.tone}` : ""}`;
    if (draftStartedState.textContent !== state.text) draftStartedState.textContent = state.text;
  }

  function render(): void {
    const activeSession = sessions.find((item) => item.id === sessionId);
    const activeSubagent = subagentId ? activeSession?.subagents?.find((s) => s.id === subagentId) : undefined;
    if (draftStage) draftStage.hidden = Boolean(sessionId);
    shell.classList.toggle("workspace-chat", Boolean(sessionId));
    shell.classList.toggle("workspace-draft", !sessionId && mobileDraftOpen);

    const labels = nodeLabelMap();
    if (activeSubagent && activeSession) {
      const subTitle = sessionDisplayTitle(activeSubagent.name, "Subagent");
      title.textContent = subTitle;
      title.title = activeSubagent.cwd ?? activeSession.cwd;
      if (sessionNodeEl) {
        const subNode = activeSubagent.nodeId;
        const showNode = Boolean(hasMultipleNodes() && subNode);
        sessionNodeEl.hidden = !showNode;
        if (showNode && subNode) {
          sessionNodeEl.textContent = labels[subNode] ?? subNode;
          sessionNodeEl.title = `Node: ${subNode}`;
        }
      }
      sessionScopeEl.textContent = sessionDisplayTitle(activeSession.title);
      sessionScopeEl.title = activeSession.cwd;
      sessionScopeEl.hidden = false;
      document.title = `${subTitle} - Door`;
    } else if (activeSession && !subagentId) {
      const displayTitle = sessionDisplayTitle(activeSession.title);
      title.textContent = displayTitle;
      title.title = activeSession.cwd;
      if (sessionNodeEl) {
        const sNode = activeSession.nodeId;
        const showNode = Boolean(hasMultipleNodes() && sNode);
        sessionNodeEl.hidden = !showNode;
        if (showNode && sNode) {
          sessionNodeEl.textContent = labels[sNode] ?? sNode;
          sessionNodeEl.title = `Node: ${sNode}`;
        }
      }
      setScopeText(sessionScopeEl, sessionScopeDisplay(activeSession));
      sessionScopeEl.title = activeSession.cwd;
      sessionScopeEl.hidden = false;
      document.title = `${displayTitle} - Door`;
    }

    /* The session on the screen is being read right now: it does not jump up as "ready" until the server hears of it. */
    const reading = !subagentId && document.visibilityState === "visible" ? sessionId : undefined;
    const shown = sessions.map((item) => item.id === reading && item.attention === "done" ? { ...item, attention: undefined } : item);
    const attentionCount = shown.filter((item) => item.lifecycle !== "archived" && Boolean(sessionAttention(item))).length;
    attentionBadge.hidden = attentionCount === 0;
    if (attentionCount > 0) {
      attentionBadge.textContent = String(attentionCount);
      attentionBadge.setAttribute("aria-label", `${attentionCount} ${attentionCount === 1 ? "session" : "sessions"} needing attention`);
    } else {
      attentionBadge.removeAttribute("aria-label");
    }
    if (!sessionId) document.title = attentionCount > 0 ? `(${attentionCount}) Door` : "Door";

    newButton.disabled = creating;
    const visibleSessions = inboxNodeFilter
      ? shown.filter((item) => item.nodeId === inboxNodeFilter)
      : shown;
    const emptyText = error ?? (!loaded
      ? "Loading sessions…"
      : visibleSessions.length
        ? undefined
        : inboxNodeFilter
          ? `No sessions on ${labels[inboxNodeFilter] ?? inboxNodeFilter}`
          : "No active sessions yet");
    mountSessionList(list, {
      items: visibleSessions,
      selectedId: sessionId,
      selectedSubagentId: subagentId,
      view: inboxNodeFilter,
      showNodeBadges: hasMultipleNodes(),
      localNodeId,
      nodeLabels: labels,
      open: (id) => navigate(`/sessions/${id}`),
      openSubagent: (parentId, sid) => navigate(`/sessions/${parentId}/subagents/${sid}`),
      archive: (item) => { void archiveFromList(item); },
      emptyText,
    });
    renderStarted();
    renderDraftControls();
  }

  /** The server's answer to an archive or a reopen: shown right away, without waiting for the next list. */
  function takeLifecycle(session: SessionSummary): void {
    answered.set(session.id, session);
    created.delete(session.id);
    sessions = sessions.map((item) => item.id === session.id ? withLifecycle(item, session) : item);
  }

  async function archiveFromList(item: SessionSummary): Promise<void> {
    actionStatus.textContent = "";
    const archiveUrl = `/api/sessions/${encodeURIComponent(item.id)}/archive`;
    const runArchive = async (force: boolean) => {
      const { session } = await webApi<{ session: SessionSummary }>(archiveUrl, force ? { force: true } : {});
      onEvictSession?.(item.id);
      takeLifecycle(session);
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

  async function startSession(options: { prompt?: string; images?: ImageContent[]; clientId?: string; stay?: boolean } = {}): Promise<void> {
    if (creating) {
      if (options.clientId) emitDraft({ type: "send_result", clientId: options.clientId, ok: false, error: "Session is already starting." });
      return;
    }
    const cwd = effectiveScopePath();
    creating = true;
    staying = Boolean(options.stay);
    if (staying) {
      /* Nobody walks in, so the door is not flung open: the prompt only makes the light behind it flare up. */
      clearTimeout(glowTimer);
      draftStage?.setAttribute("data-sent", "");
      glowTimer = setTimeout(() => draftStage?.removeAttribute("data-sent"), 350);
    }
    draftError.textContent = "";
    if (!options.clientId) emitDraft({ type: "error", message: "" });
    actionStatus.textContent = "";
    renderDraftControls();
    newButton.disabled = true;
    const finish = () => {
      creating = false;
      actionStatus.textContent = "";
      newButton.disabled = false;
      renderDraftControls();
    };
    try {
      const payload: CreateSessionRequest = { cwd };
      const activeNode = activeDraftNodeId();
      if (activeNode) writeStorage(LAST_NODE_KEY, activeNode);
      const targetNode = remoteDraftNodeId();
      if (targetNode) payload.nodeId = targetNode;
      if (selectedModel) { payload.provider = selectedModel.provider; payload.modelId = selectedModel.id; }
      if (selectedThinkingLevel) payload.thinkingLevel = selectedThinkingLevel;
      if (options.prompt !== undefined) payload.initialMessage = options.prompt;
      if (options.images?.length) {
        payload.initialImages = options.images.map<WireContentBlock>((img) => ({
          type: "image",
          data: img.data,
          mimeType: img.mimeType,
          ...(img.url ? { url: img.url } : {}),
        }));
      }
      const answer = await webApi<{ session: SessionSummary } | SessionSummary>("/api/sessions", payload);
      const session = "session" in answer && answer.session ? answer.session : answer as SessionSummary;
      remember(session.cwd);
      if (options.clientId) emitDraft({ type: "send_result", clientId: options.clientId, ok: true });
      const fromNewDraft = !sessionId && new URLSearchParams(location.search).get("new") === "1";
      if (options.prompt !== undefined || (options.images?.length ?? 0) > 0) {
        answered.set(session.id, session);
        created.add(session.id);
        sessions = [session, ...sessions.filter((item) => item.id !== session.id)];
      }
      finish();
      if (options.stay) {
        started = { id: session.id, prompt: options.prompt?.trim().split("\n", 1)[0] ?? "" };
        render();
      } else {
        navigate(`/sessions/${session.id}`, fromNewDraft ? { replace: true } : undefined);
      }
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
            void startSession({ prompt: action.message, images: action.images, clientId: action.clientId, stay: action.stay });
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

  chooseNodeBtn?.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown" && !isNodeMenuOpen()) {
      event.preventDefault();
      try { nodeMenu?.showPopover(); } catch { /* ignore */ }
    }
  });
  nodeMenuList?.addEventListener("mousedown", (event) => {
    if (event.target instanceof Element && event.target.closest(".scope-menu-item")) event.preventDefault();
  });
  nodeMenuList?.addEventListener("click", (event) => {
    const btn = event.target instanceof Element ? event.target.closest<HTMLButtonElement>(".scope-menu-item") : null;
    const nodeId = btn?.dataset.nodeId;
    if (!nodeId || btn.disabled) return;
    closeNodeMenu(false);
    if (nodeId !== activeDraftNodeId()) selectDraftNode(nodeId);
    focusDraftEditor();
  });
  nodeMenu?.addEventListener("beforetoggle", (event) => {
    if ((event as ToggleEvent).newState === "open") renderNodeMenuList();
  });
  nodeMenu?.addEventListener("toggle", (event) => {
    const open = (event as ToggleEvent).newState === "open";
    chooseNodeBtn?.setAttribute("aria-expanded", open ? "true" : "false");
    if (open) {
      const current = nodeMenuList?.querySelector<HTMLButtonElement>('.scope-menu-item[data-current="true"]:not(:disabled)')
        ?? nodeMenuList?.querySelector<HTMLButtonElement>(".scope-menu-item:not(:disabled)");
      current?.focus({ preventScroll: true });
    }
  });
  nodeMenu?.addEventListener("keydown", (event) => {
    if (event.key === "Escape") { event.preventDefault(); closeNodeMenu(true); return; }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const items = [...(nodeMenuList?.querySelectorAll<HTMLButtonElement>(".scope-menu-item:not(:disabled)") ?? [])];
    if (!items.length) return;
    event.preventDefault();
    const curIdx = items.indexOf(document.activeElement as HTMLButtonElement);
    const delta = event.key === "ArrowDown" ? 1 : -1;
    const nextIdx = curIdx < 0 ? (delta > 0 ? 0 : items.length - 1) : (curIdx + delta + items.length) % items.length;
    items[nextIdx]?.focus({ preventScroll: true });
  });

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

  draftStarted.addEventListener("click", () => { if (started) navigate(`/sessions/${started.id}`); });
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

  function applyNodesUpdate(nextNodes: NodeInfo[], nextLocalId?: string, nextDefaultId?: string): boolean {
    const prevRemote = remoteDraftNodeId();
    if (nextLocalId) localNodeId = nextLocalId;
    else if (!localNodeId) localNodeId = nextNodes.find((n) => n.local)?.id;
    if (nextDefaultId) defaultNodeId = nextDefaultId;
    nodes = nextNodes;
    if (selectedDraftNodeId && !nodes.some((n) => n.id === selectedDraftNodeId && n.online)) {
      selectedDraftNodeId = undefined;
    }
    if (inboxNodeFilter && !nodes.some((n) => n.id === inboxNodeFilter)) {
      inboxNodeFilter = undefined;
    }
    const nextRemote = remoteDraftNodeId();
    return prevRemote !== nextRemote;
  }

  async function loadNodes(): Promise<void> {
    try {
      const res = await webApi<NodesResponse>("/api/nodes");
      if (Array.isArray(res.nodes)) {
        const draftNodeChanged = applyNodesUpdate(res.nodes, res.localNodeId, res.defaultNodeId);
        if (draftNodeChanged) {
          const nodeKey = remoteDraftNodeId();
          remembered = readStoredList(recentStorageKey(nodeKey));
          if (!initialQueryFolder) {
            selectedScopePath = readStoredString(scopeStorageKey(nodeKey)) ?? "";
          }
          userPickedModel = false;
          userPickedThinking = false;
          modelsLoaded = false;
          void loadScopes();
          if (!sessionId) void loadModels();
        }
        onSessionsUpdated?.(sessions, undefined, nodes);
        render();
      }
    } catch { /* Single-node fallback if /api/nodes is unavailable. */ }
  }

  function applySessions(raw: SessionSummary[]): void {
    sessions = mergeAnswered(raw.filter((item) => !item.parentSessionId), answered, created);
  }

  async function refresh(): Promise<void> {
    const request = ++requestId;
    try {
      const response = await webApi<{ sessions: SessionSummary[]; nodes?: NodeInfo[] }>("/api/sessions");
      if (request !== requestId) return;
      if (Array.isArray(response.nodes) && response.nodes.length > 0) {
        applyNodesUpdate(response.nodes);
      }
      const raw = Array.isArray(response.sessions) ? response.sessions : [];
      applySessions(raw);
      error = undefined;
      loaded = true;
      onSessionsUpdated?.(sessions, raw, nodes);
    } catch (cause) {
      if (request !== requestId) return;
      error = errMsg(cause);
    }
    render();
  }

  async function loadScopes(): Promise<void> {
    const seq = ++draftFetchSeq;
    const nodeParam = remoteDraftNodeId();
    const url = nodeParam ? `/api/scopes?${new URLSearchParams({ node: nodeParam })}` : "/api/scopes";
    try {
      const nextCatalog = await webApi<ScopesResponse>(url);
      if (seq !== draftFetchSeq && remoteDraftNodeId() !== nodeParam) return;
      scopesCatalog = nextCatalog;
      if (!selectedScopePath) selectedScopePath = scopesCatalog.presets[0]?.path ?? scopesCatalog.home;
      render();
    } catch { /* Fall back to default General (~) preset. */ }
  }

  async function loadModels(): Promise<void> {
    const nodeParam = remoteDraftNodeId();
    const url = nodeParam ? `/api/models?${new URLSearchParams({ node: nodeParam })}` : "/api/models";
    modelsLoading = true;
    try {
      const catalog = await webApi<DraftModelsResponse>(url);
      if (remoteDraftNodeId() !== nodeParam) return;
      applyDraftModelsCatalog(catalog);
      modelsLoaded = true;
      emitDraft(draftInitPayload());
    } catch { /* Composer stays usable with default settings even if /api/models fails. */ }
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

  void loadNodes();
  if (initialQueryFolder && !bootstrap) resolveQueryFolder(initialQueryFolder);
  if (!bootstrap?.scopes) void loadScopes();
  if (!sessionId) ensureDraftReady();

  openResilientEventSource({
    url: "/api/sessions/events",
    eventNames: ["catalog"],
    onMessage: (event) => {
      try {
        const payload = JSON.parse(String(event.data)) as { sessions?: SessionSummary[]; nodes?: NodeInfo[] };
        if (Array.isArray(payload?.nodes) && payload.nodes.length > 0) {
          applyNodesUpdate(payload.nodes);
        }
        if (Array.isArray(payload?.sessions)) {
          requestId++;
          const raw = payload.sessions;
          applySessions(raw);
          error = undefined;
          loaded = true;
          onSessionsUpdated?.(sessions, raw, nodes);
          render();
          return;
        }
      } catch { /* Non-JSON or malformed payload falls back to refresh. */ }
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
    lifecycleChanged(session: SessionSummary) { takeLifecycle(session); render(); },
    getNodes: () => nodes,
    getLocalNodeId: () => localNodeId,
    getNodeLabel: (id: string) => nodes.find((n) => n.id === id)?.label || id,
    refresh,
    closeOverlays() { closeNodeMenu(false); closeScopeMenu(false); picker.close(); },
    focusInitial() {
      if (!sessionId && (!mobileQuery.matches || mobileDraftOpen)) focusDraftEditor();
    },
  };
}
