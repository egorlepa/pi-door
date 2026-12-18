import { mountDraftComposer } from "../ui/index";
import { mountSessionList } from "../ui/session-list";
import type { HostToWebviewMessage, ImageContent, WebviewToHostMessage } from "../shared/protocol";
import {
  clampThinkingLevel,
  normalizeComparePath,
  sessionScopeDisplay,
  shortenPath,
  WebApiError,
  webApi,
  type DraftModelOption,
  type DraftModelsResponse,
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
    remembered = [clean, ...remembered.filter((item) => item !== clean)].slice(0, 8);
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

  function allRecentFolders(): string[] {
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
    return result.slice(0, 8);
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

  function closeScopeMenu(restoreFocus = false): void {
    stopFallbackPositioning();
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
    const menuWidth = Math.min(300, window.innerWidth - 16);
    const maxMenuHeight = Math.min(320, window.innerHeight - 24);
    const spaceBelow = window.innerHeight - rect.bottom - 12;
    const spaceAbove = rect.top - 12;
    const openAbove = spaceBelow < 180 && spaceAbove > spaceBelow;
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - menuWidth - 8));
    scopeMenu.style.position = "fixed";
    scopeMenu.style.margin = "0";
    scopeMenu.style.left = `${left}px`;
    scopeMenu.style.right = "auto";
    scopeMenu.style.maxHeight = `${Math.max(120, Math.min(maxMenuHeight, openAbove ? spaceAbove : spaceBelow))}px`;
    if (openAbove) {
      scopeMenu.style.top = "auto";
      scopeMenu.style.bottom = `${window.innerHeight - rect.top + 6}px`;
    } else {
      scopeMenu.style.bottom = "auto";
      scopeMenu.style.top = `${rect.bottom + 6}px`;
    }
  }

  function openScopeMenuFallback(): void {
    renderScopeMenu();
    scopeMenu.classList.add("is-open-fallback");
    chooseScopeBtn.setAttribute("aria-expanded", "true");
    startFallbackPositioning();
    const first = scopeMenu.querySelector<HTMLButtonElement>("button[role='menuitemradio'], button[role='menuitem']");
    first?.focus();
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
    closeScopeMenu(false);
    picker.open({
      project: effectiveScopePath(),
      recent: allRecentFolders(),
      presets: scopesCatalog.presets,
      home: scopesCatalog.home || undefined,
    });
  }

  function renderScopeMenu(): void {
    const current = normalizeComparePath(effectiveScopePath());
    const presetPaths = new Set(scopesCatalog.presets.map((item) => item.path));
    const recentExtra = allRecentFolders().filter((p) => !presetPaths.has(p)).slice(0, 5);
    const nodes: HTMLElement[] = [];

    const addSection = (headingText: string, items: Array<{ path: string; label: string; detail?: string }>) => {
      if (!items.length) return;
      const heading = document.createElement("div");
      heading.className = "scope-menu-heading";
      heading.setAttribute("role", "presentation");
      heading.textContent = headingText;
      nodes.push(heading);
      for (const item of items) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "scope-menu-item";
        btn.setAttribute("role", "menuitemradio");
        btn.setAttribute("aria-checked", normalizeComparePath(item.path) === current ? "true" : "false");
        const name = document.createElement("span");
        name.className = "scope-menu-label";
        name.textContent = item.label;
        btn.append(name);
        if (item.detail) {
          const detail = document.createElement("span");
          detail.className = "scope-menu-detail";
          detail.textContent = item.detail;
          btn.append(detail);
        }
        btn.addEventListener("click", () => {
          closeScopeMenu(false);
          selectScope(item.path, true);
        });
        nodes.push(btn);
      }
    };

    const presets = scopesCatalog.presets.length
      ? scopesCatalog.presets
      : [{ id: "~", path: "~", label: "General", isGeneral: true } satisfies ScopePreset];

    addSection(
      "Scopes",
      presets.map((preset) => ({
        path: preset.path,
        label: preset.label,
        detail: preset.isGeneral ? "~" : shortenPath(preset.path, scopesCatalog.home),
      })),
    );
    addSection(
      "Recent folders",
      recentExtra.map((p) => ({
        path: p,
        label: folderName(p),
        detail: shortenPath(p, scopesCatalog.home),
      })),
    );

    const divider = document.createElement("div");
    divider.className = "scope-menu-divider";
    divider.setAttribute("role", "separator");
    nodes.push(divider);

    const browse = document.createElement("button");
    browse.type = "button";
    browse.className = "scope-menu-item scope-menu-browse";
    browse.setAttribute("role", "menuitem");
    browse.textContent = "Browse folder…";
    browse.addEventListener("click", openFolderBrowser);
    nodes.push(browse);

    scopeMenu.replaceChildren(...nodes);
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

  if (hasNativePopover) {
    scopeMenu.addEventListener("beforetoggle", (event) => {
      if ((event as ToggleEvent).newState === "open") {
        renderScopeMenu();
      }
    });
    scopeMenu.addEventListener("toggle", (event) => {
      const open = (event as ToggleEvent).newState === "open";
      chooseScopeBtn.setAttribute("aria-expanded", open ? "true" : "false");
      if (open) {
        startFallbackPositioning();
        const first = scopeMenu.querySelector<HTMLButtonElement>("button[role='menuitemradio'], button[role='menuitem']");
        first?.focus();
      } else {
        stopFallbackPositioning();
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
    const items = [...scopeMenu.querySelectorAll<HTMLButtonElement>("button[role='menuitemradio'], button[role='menuitem']")];
    if (!items.length) return;
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "ArrowDown") {
      event.preventDefault();
      items[(index + 1 + items.length) % items.length]?.focus();
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      items[(index - 1 + items.length) % items.length]?.focus();
    } else if (event.key === "Home") {
      event.preventDefault();
      items[0]?.focus();
    } else if (event.key === "End") {
      event.preventDefault();
      items[items.length - 1]?.focus();
    } else if (event.key === "Escape") {
      event.preventDefault();
      closeScopeMenu(true);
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
