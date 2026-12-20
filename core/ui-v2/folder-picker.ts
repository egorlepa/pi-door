import {
  isAbsoluteFolderInput, normalizeComparePath, pathBasename, shortenPath, webApi,
  type FolderEntry, type FolderListing, type ScopePreset,
} from "../../shared/client";
import { attachLightDismissFallback } from "../../ui/dialog";

export const folderName = (path: string): string => pathBasename(path);

export interface FolderPickerOpenOptions {
  project?: string;
  recent: string[];
  presets?: ScopePreset[];
  home?: string;
}

const SVG_NS = "http://www.w3.org/2000/svg";

function createSvg(paths: string[], size: number, strokeWidth = "1.35"): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  for (const [k, v] of [["width", String(size)], ["height", String(size)], ["viewBox", "0 0 16 16"], ["fill", "none"], ["aria-hidden", "true"]] as const) {
    svg.setAttribute(k, v);
  }
  for (const d of paths) {
    const p = document.createElementNS(SVG_NS, "path");
    for (const [k, v] of [["d", d], ["stroke", "currentColor"], ["stroke-width", strokeWidth], ["stroke-linecap", "round"], ["stroke-linejoin", "round"]] as const) {
      p.setAttribute(k, v);
    }
    svg.append(p);
  }
  return svg;
}

const ICON_CHEVRON = createSvg(["M6 4l4 4-4 4"], 12, "1.65");
const ICON_FOLDER_CLOSED = createSvg(["M2 4.25A1.25 1.25 0 0 1 3.25 3h3.1l1.3 1.4h5.1A1.25 1.25 0 0 1 14 5.65v6.1A1.25 1.25 0 0 1 12.75 13h-9.5A1.25 1.25 0 0 1 2 11.75v-7.5Z"], 15);
const ICON_FOLDER_OPEN = createSvg([
  "M2 4.5A1.25 1.25 0 0 1 3.25 3.25h2.9l1.2 1.25h5.4A1.25 1.25 0 0 1 14 5.75V7H4.2a1.2 1.2 0 0 0-1.14.82L2 11.2V4.5Z",
  "M2.3 12.25 3.55 7.7a.85.85 0 0 1 .82-.62h9.45a.65.65 0 0 1 .63.82l-1.15 4.25a1 1 0 0 1-.96.73H3.08a.8.8 0 0 1-.78-.63Z",
], 15);
const ICON_HOME = createSvg(["M2.5 7.5 8 3l5.5 4.5", "M4 6.5V13h3v-3.5h2V13h3V6.5"], 14);
const cloneIcon = (icon: SVGSVGElement): SVGSVGElement => icon.cloneNode(true) as SVGSVGElement;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function branchNote(text: string, depth: number, isError = false): HTMLDivElement {
  const note = el("div", isError ? "tree-branch-note tree-branch-error" : "tree-branch-note", text);
  note.style.setProperty("--tree-depth", String(depth));
  return note;
}

interface TreeNodeState {
  entry: FolderEntry;
  children?: FolderEntry[];
  truncated?: boolean;
  loading?: boolean;
  expanded: boolean;
  error?: string;
}

export function createFolderPicker(onChoose: (path: string) => void) {
  const dialog = document.querySelector<HTMLDialogElement>("#folder-picker")!;
  const form = dialog.querySelector("form")!;
  const input = dialog.querySelector<HTMLInputElement>("#folder-path")!;
  const crumbs = dialog.querySelector<HTMLElement>("#folder-ancestors")!;
  const treeRoot = dialog.querySelector<HTMLUListElement>("#folder-directories")!;
  const shortcutsAside = dialog.querySelector<HTMLElement>("#folder-shortcuts")!;
  const scopesSection = dialog.querySelector<HTMLElement>("#folder-scopes-section")!;
  const scopesList = dialog.querySelector<HTMLUListElement>("#folder-scopes-list")!;
  const recentSection = dialog.querySelector<HTMLElement>("#recent-projects")!;
  const recentList = recentSection.querySelector("ul")!;
  const status = dialog.querySelector<HTMLElement>("#folder-status")!;
  const preview = dialog.querySelector<HTMLElement>("#folder-selected-preview")!;
  const choose = dialog.querySelector<HTMLButtonElement>("[type=submit]")!;

  let request: AbortController | undefined;
  let debounce: ReturnType<typeof setTimeout> | undefined;
  let openGeneration = 0;
  let homeDir: string | undefined;
  let currentRootPath = "";
  let selectedPath = "";
  let filterQuery = "";
  let rootChildren: FolderEntry[] = [];
  let rootTruncated = false;
  const nodeStates = new Map<string, TreeNodeState>();
  const expandControllers = new Map<string, AbortController>();

  const resetRequest = () => { clearTimeout(debounce); request?.abort(); request = undefined; };
  function cancelPending(): void {
    openGeneration++;
    for (const controller of expandControllers.values()) controller.abort();
    expandControllers.clear();
    resetRequest();
  }

  function updateSelectionHighlight(): void {
    for (const row of treeRoot.querySelectorAll<HTMLButtonElement>(".tree-row")) {
      row.setAttribute("aria-selected", row.dataset.path === selectedPath ? "true" : "false");
    }
    for (const btn of shortcutsAside.querySelectorAll<HTMLButtonElement>(".shortcut-btn")) {
      btn.setAttribute("aria-current", btn.dataset.path === selectedPath ? "location" : "false");
    }
  }

  function updateSelected(path: string, syncInput = true): void {
    selectedPath = normalizeComparePath(path);
    if (syncInput) input.value = selectedPath;
    preview.textContent = shortenPath(selectedPath, homeDir);
    preview.title = selectedPath;
    updateSelectionHighlight();
  }

  function nodeMatchesFilter(node: FolderEntry, query: string): boolean {
    if (node.name.toLowerCase().includes(query) || node.scopeLabel?.toLowerCase().includes(query)) return true;
    return nodeStates.get(node.path)?.children?.some((child) => nodeMatchesFilter(child, query)) ?? false;
  }

  function ensureNodeState(entry: FolderEntry): TreeNodeState {
    let state = nodeStates.get(entry.path);
    if (!state) { state = { entry, expanded: false }; nodeStates.set(entry.path, state); }
    else state.entry = entry;
    return state;
  }

  async function toggleExpand(entry: FolderEntry, forceExpand?: boolean): Promise<void> {
    const state = ensureNodeState(entry);
    const nextExpanded = forceExpand ?? !state.expanded;
    if (!nextExpanded) {
      expandControllers.get(entry.path)?.abort();
      expandControllers.delete(entry.path);
      state.loading = false;
      state.expanded = false;
      renderTree();
      return;
    }
    state.expanded = true;
    state.error = undefined;
    if (state.children !== undefined || expandControllers.has(entry.path)) { renderTree(); return; }
    const controller = new AbortController();
    expandControllers.set(entry.path, controller);
    const gen = openGeneration;
    state.loading = true;
    renderTree();
    try {
      const listing = await webApi<FolderListing>(`/api/folders?${new URLSearchParams({ path: entry.path })}`, undefined, controller.signal);
      if (controller.signal.aborted || gen !== openGeneration) return;
      state.children = listing.directories;
      state.truncated = listing.truncated;
      state.error = undefined;
    } catch (err) {
      if (controller.signal.aborted || gen !== openGeneration) return;
      state.error = err instanceof Error ? err.message : String(err);
    } finally {
      if (expandControllers.get(entry.path) === controller) expandControllers.delete(entry.path);
      if (!controller.signal.aborted && gen === openGeneration) { state.loading = false; renderTree(); }
    }
  }

  function renderTreeBranch(entries: FolderEntry[], depth: number, query: string): DocumentFragment {
    const fragment = document.createDocumentFragment();
    for (const entry of entries) {
      if (query && !nodeMatchesFilter(entry, query)) continue;
      const state = ensureNodeState(entry);
      const li = el("li", "tree-item");
      li.setAttribute("role", "treeitem");
      li.setAttribute("aria-expanded", String(state.expanded));

      const line = el("div", "tree-line");
      line.style.setProperty("--tree-depth", String(depth));

      const toggle = Object.assign(el("button", `tree-chevron${state.expanded ? " is-expanded" : ""}`), { type: "button" as const, tabIndex: -1 });
      toggle.setAttribute("aria-label", `${state.expanded ? "Collapse" : "Expand"} ${entry.name}`);
      toggle.append(cloneIcon(ICON_CHEVRON));

      const row = Object.assign(el("button", "tree-row"), { type: "button" as const, title: entry.path });
      row.dataset.path = entry.path;
      row.setAttribute("aria-selected", String(entry.path === selectedPath));

      const iconWrap = el("span", `tree-folder-icon${state.expanded ? " is-open" : ""}${entry.isGit ? " is-git" : ""}`);
      iconWrap.append(cloneIcon(state.expanded ? ICON_FOLDER_OPEN : ICON_FOLDER_CLOSED));
      row.append(iconWrap, el("span", "tree-name", entry.name));
      if (entry.scopeLabel || entry.isGit) {
        row.append(el("span", `tree-badge ${entry.scopeLabel ? "tree-badge-scope" : "tree-badge-git"}`, entry.scopeLabel || "git"));
      }

      line.append(toggle, row);
      li.append(line);

      if (state.expanded) {
        if (state.loading) li.append(branchNote("Loading…", depth + 1));
        else if (state.error) li.append(branchNote(state.error, depth + 1, true));
        else if (state.children?.length) {
          const group = el("ul", "tree-group");
          group.setAttribute("role", "group");
          group.append(renderTreeBranch(state.children, depth + 1, query));
          if (group.childElementCount > 0) li.append(group);
          if (state.truncated) li.append(branchNote("Showing first 100 subfolders…", depth + 1));
        } else if (state.children) {
          li.append(branchNote("No subfolders", depth + 1));
        }
      }
      fragment.append(li);
    }
    return fragment;
  }

  function renderTree(): void {
    const focusedPath = (document.activeElement as HTMLElement | null)?.closest<HTMLButtonElement>(".tree-row")?.dataset.path;
    const trimmed = filterQuery.trim();
    treeRoot.replaceChildren(renderTreeBranch(rootChildren, 0, trimmed.toLowerCase()));
    status.textContent = rootTruncated
      ? "Showing the first 100 folders. Type a path or name to narrow the list."
      : treeRoot.childElementCount === 0
        ? (trimmed ? `No folders matching "${trimmed}".` : "No subfolders in this directory.")
        : "";
    if (focusedPath) {
      const target = [...treeRoot.querySelectorAll<HTMLButtonElement>(".tree-row")].find((btn) => btn.dataset.path === focusedPath);
      if (target && document.activeElement !== target) target.focus({ preventScroll: true });
    }
  }

  function show(listing: FolderListing): void {
    currentRootPath = listing.path;
    rootChildren = listing.directories;
    rootTruncated = listing.truncated;
    const crumbNodes: HTMLElement[] = [];
    listing.ancestors.forEach((entry, index) => {
      if (index > 0) {
        const sep = el("span", "crumb-sep", "/");
        sep.setAttribute("aria-hidden", "true");
        crumbNodes.push(sep);
      }
      const btn = Object.assign(el("button", undefined, homeDir && entry.path === homeDir ? "~" : entry.name), { type: "button" as const, title: entry.path });
      if (index === listing.ancestors.length - 1) btn.setAttribute("aria-current", "location");
      btn.addEventListener("click", () => void load(entry.path, "browse"));
      crumbNodes.push(btn);
    });
    crumbs.replaceChildren(...crumbNodes);
    crumbs.scrollLeft = crumbs.scrollWidth;
    renderTree();
  }

  async function load(path: string, mode: "browse" | "complete" | "choose"): Promise<void> {
    resetRequest();
    if (mode === "browse") { cancelPending(); filterQuery = ""; updateSelected(path, true); }
    const gen = openGeneration;
    const current = request = new AbortController();
    const params = new URLSearchParams({ path });
    if (mode === "complete") params.set("complete", "1");
    choose.disabled = mode === "choose";
    status.textContent = "Loading folders…";
    try {
      if (mode === "choose") {
        params.set("select", "1");
        const selection = await webApi<Pick<FolderListing, "path">>(`/api/folders?${params}`, undefined, current.signal);
        if (current.signal.aborted || gen !== openGeneration) return;
        dialog.close();
        onChoose(selection.path);
        return;
      }
      const listing = await webApi<FolderListing>(`/api/folders?${params}`, undefined, current.signal);
      if (current.signal.aborted || gen !== openGeneration) return;
      if (mode === "browse" && normalizeComparePath(listing.path) !== selectedPath) updateSelected(listing.path, true);
      show(listing);
    } catch (error) {
      if (current.signal.aborted || gen !== openGeneration) return;
      crumbs.replaceChildren();
      rootChildren = [];
      treeRoot.replaceChildren();
      status.textContent = error instanceof Error ? error.message : String(error);
    } finally {
      if (request === current) choose.disabled = false;
    }
  }

  function renderShortcuts(presets: ScopePreset[], recent: string[]): void {
    const presetPaths = new Set(presets.map((p) => normalizeComparePath(p.path)));
    const extraRecent = recent.filter((p) => !presetPaths.has(normalizeComparePath(p)));
    const makeShortcut = (label: string, path: string, isHome?: boolean): HTMLLIElement => {
      const li = el("li");
      const btn = Object.assign(el("button", "shortcut-btn"), { type: "button" as const, title: path });
      btn.dataset.path = normalizeComparePath(path);
      btn.append(cloneIcon(isHome ? ICON_HOME : ICON_FOLDER_CLOSED), el("span", "shortcut-label", label));
      btn.addEventListener("click", () => void load(path, "browse"));
      btn.addEventListener("dblclick", () => void load(path, "choose"));
      li.append(btn);
      return li;
    };
    scopesList.replaceChildren(...presets.map((preset) => makeShortcut(preset.label, preset.path, preset.isGeneral)));
    scopesSection.hidden = presets.length === 0;
    recentList.replaceChildren(...extraRecent.map((p) => makeShortcut(folderName(p), p, homeDir === p)));
    recentSection.hidden = extraRecent.length === 0;
    shortcutsAside.hidden = presets.length === 0 && extraRecent.length === 0;
    updateSelectionHighlight();
  }

  const stateForPath = (itemPath: string | undefined) => itemPath ? nodeStates.get(itemPath) : undefined;

  treeRoot.addEventListener("click", (event) => {
    const target = event.target instanceof HTMLElement ? event.target : null;
    if (!target) return;
    const toggle = target.closest<HTMLButtonElement>(".tree-chevron");
    if (toggle) {
      const state = stateForPath(toggle.closest(".tree-line")?.querySelector<HTMLButtonElement>(".tree-row")?.dataset.path);
      if (state) void toggleExpand(state.entry);
      return;
    }
    const state = stateForPath(target.closest<HTMLButtonElement>(".tree-row")?.dataset.path);
    if (!state) return;
    updateSelected(state.entry.path, true);
    if (!state.expanded) void toggleExpand(state.entry, true);
  });

  treeRoot.addEventListener("dblclick", (event) => {
    const itemPath = event.target instanceof HTMLElement ? event.target.closest<HTMLButtonElement>(".tree-row")?.dataset.path : undefined;
    if (itemPath) void load(itemPath, "choose");
  });

  input.addEventListener("input", () => {
    resetRequest();
    const raw = input.value;
    if (!raw.trim()) { filterQuery = ""; renderTree(); return; }
    if (isAbsoluteFolderInput(raw)) {
      filterQuery = "";
      debounce = setTimeout(() => void load(raw, "complete"), 140);
    } else {
      filterQuery = raw.trim();
      renderTree();
    }
  });

  input.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowDown") return;
    const first = treeRoot.querySelector<HTMLButtonElement>(".tree-row");
    if (!first) return;
    event.preventDefault();
    first.focus();
  });

  treeRoot.addEventListener("keydown", (event) => {
    const target = event.target instanceof HTMLElement ? event.target.closest<HTMLButtonElement>(".tree-row") : null;
    if (!target) return;
    const rows = [...treeRoot.querySelectorAll<HTMLButtonElement>(".tree-row")];
    const index = rows.indexOf(target);
    const itemPath = target.dataset.path;
    const state = stateForPath(itemPath);
    if (event.key === "ArrowDown") {
      event.preventDefault();
      rows[Math.min(rows.length - 1, index + 1)]?.focus();
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      if (index <= 0) input.focus();
      else rows[index - 1]?.focus();
    } else if (event.key === "ArrowRight" && state) {
      event.preventDefault();
      if (!state.expanded) void toggleExpand(state.entry, true);
      else if (rows[index + 1] && target.closest("li")?.contains(rows[index + 1]!)) rows[index + 1]!.focus();
    } else if (event.key === "ArrowLeft" && state) {
      event.preventDefault();
      if (state.expanded) void toggleExpand(state.entry, false);
      else target.closest("li")?.parentElement?.closest<HTMLLIElement>("li.tree-item")?.querySelector<HTMLButtonElement>(":scope > .tree-line > .tree-row")?.focus();
    } else if (event.key === "Enter" && itemPath) {
      event.preventDefault();
      void load(itemPath, "choose");
    }
  });

  form.addEventListener("submit", (event) => {
    if (event.submitter instanceof HTMLButtonElement && event.submitter.formMethod === "dialog") return;
    event.preventDefault();
    const typed = input.value.trim();
    void load(isAbsoluteFolderInput(typed) ? typed : (selectedPath || currentRootPath || "~"), "choose");
  });

  dialog.addEventListener("close", cancelPending);
  attachLightDismissFallback(dialog);

  return {
    close() { cancelPending(); if (dialog.open) dialog.close(); },
    open(options: FolderPickerOpenOptions) {
      cancelPending();
      homeDir = options.home;
      filterQuery = "";
      nodeStates.clear();
      renderShortcuts(options.presets ?? [], options.recent);
      crumbs.replaceChildren();
      treeRoot.replaceChildren();
      dialog.showModal();
      void load(options.project ?? options.home ?? "~", "browse");
    },
  };
}
