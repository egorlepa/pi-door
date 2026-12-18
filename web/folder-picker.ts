import { webApi, type FolderEntry, type FolderListing, type ScopePreset } from "../shared/client";

export function folderName(path: string): string {
  const separator = /^[A-Za-z]:[\\/]|^\\\\/.test(path) ? /[\\/]/ : "/";
  return path.split(separator).filter(Boolean).at(-1) || path;
}

export interface FolderPickerOpenOptions {
  project?: string;
  recent: string[];
  presets?: ScopePreset[];
  home?: string;
}

const SVG_NS = "http://www.w3.org/2000/svg";

function svgIcon(paths: string[], size: number, viewBox = "0 0 16 16", strokeWidth = "1.35"): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("viewBox", viewBox);
  svg.setAttribute("fill", "none");
  svg.setAttribute("aria-hidden", "true");
  for (const d of paths) {
    const p = document.createElementNS(SVG_NS, "path");
    p.setAttribute("d", d);
    p.setAttribute("stroke", "currentColor");
    p.setAttribute("stroke-width", strokeWidth);
    p.setAttribute("stroke-linecap", "round");
    p.setAttribute("stroke-linejoin", "round");
    svg.append(p);
  }
  return svg;
}

function chevronSvg(): SVGSVGElement {
  return svgIcon(["M6 4l4 4-4 4"], 12, "0 0 16 16", "1.65");
}

function folderSvg(open: boolean): SVGSVGElement {
  return open
    ? svgIcon([
      "M2 4.5A1.25 1.25 0 0 1 3.25 3.25h2.9l1.2 1.25h5.4A1.25 1.25 0 0 1 14 5.75V7H4.2a1.2 1.2 0 0 0-1.14.82L2 11.2V4.5Z",
      "M2.3 12.25 3.55 7.7a.85.85 0 0 1 .82-.62h9.45a.65.65 0 0 1 .63.82l-1.15 4.25a1 1 0 0 1-.96.73H3.08a.8.8 0 0 1-.78-.63Z",
    ], 15)
    : svgIcon([
      "M2 4.25A1.25 1.25 0 0 1 3.25 3h3.1l1.3 1.4h5.1A1.25 1.25 0 0 1 14 5.65v6.1A1.25 1.25 0 0 1 12.75 13h-9.5A1.25 1.25 0 0 1 2 11.75v-7.5Z",
    ], 15);
}

function homeSvg(): SVGSVGElement {
  return svgIcon([
    "M2.5 7.5 8 3l5.5 4.5",
    "M4 6.5V13h3v-3.5h2V13h3V6.5",
  ], 14);
}

function isAbsoluteInput(value: string): boolean {
  const trimmed = value.trim();
  return trimmed === "~"
    || trimmed.startsWith("~/")
    || trimmed.startsWith("~\\")
    || trimmed.startsWith("/")
    || /^[A-Za-z]:[\\/]/.test(trimmed)
    || trimmed.startsWith("\\\\");
}

function trimSlash(value: string): string {
  if (/^[A-Za-z]:[\\/]+$/.test(value)) return `${value.slice(0, 2)}/`;
  return value.length > 1 ? value.replace(/[\\/]+$/, "") || "/" : value;
}

function displayShortPath(fullPath: string, home?: string): string {
  if (!home) return fullPath;
  const cleanHome = trimSlash(home);
  if (fullPath === cleanHome) return "~";
  if (fullPath.startsWith(`${cleanHome}/`)) return `~${fullPath.slice(cleanHome.length)}`;
  return fullPath;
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
  let homeDir: string | undefined;
  let currentRootPath = "";
  let selectedPath = "";
  let filterQuery = "";
  let rootChildren: FolderEntry[] = [];
  let rootTruncated = false;
  const nodeStates = new Map<string, TreeNodeState>();
  const childrenCache = new Map<string, { entries: FolderEntry[]; truncated: boolean }>();

  function resetRequest(): void {
    clearTimeout(debounce);
    request?.abort();
  }

  function updateSelected(path: string, syncInput = true): void {
    selectedPath = trimSlash(path);
    if (syncInput) input.value = selectedPath;
    preview.textContent = displayShortPath(selectedPath, homeDir);
    preview.title = selectedPath;
    updateSelectionHighlight();
  }

  function updateSelectionHighlight(): void {
    for (const row of treeRoot.querySelectorAll<HTMLButtonElement>(".tree-row")) {
      const selected = row.dataset.path === selectedPath;
      row.setAttribute("aria-selected", selected ? "true" : "false");
    }
    for (const btn of shortcutsAside.querySelectorAll<HTMLButtonElement>(".shortcut-btn")) {
      btn.setAttribute("aria-current", btn.dataset.path === selectedPath ? "location" : "false");
    }
  }

  function nodeMatchesFilter(node: FolderEntry, query: string): boolean {
    if (!query) return true;
    if (node.name.toLowerCase().includes(query)) return true;
    if (node.scopeLabel?.toLowerCase().includes(query)) return true;
    const state = nodeStates.get(node.path);
    if (state?.children?.some((child) => nodeMatchesFilter(child, query))) return true;
    return false;
  }

  function ensureNodeState(entry: FolderEntry): TreeNodeState {
    let state = nodeStates.get(entry.path);
    if (!state) {
      const cached = childrenCache.get(entry.path);
      state = {
        entry,
        children: cached?.entries,
        truncated: cached?.truncated,
        expanded: false,
      };
      nodeStates.set(entry.path, state);
    } else {
      state.entry = entry;
    }
    return state;
  }

  async function toggleExpand(entry: FolderEntry, forceExpand?: boolean): Promise<void> {
    const state = ensureNodeState(entry);
    const nextExpanded = forceExpand ?? !state.expanded;
    if (!nextExpanded) {
      state.expanded = false;
      renderTree();
      return;
    }
    state.expanded = true;
    state.error = undefined;
    if (state.children !== undefined) {
      renderTree();
      return;
    }
    state.loading = true;
    renderTree();
    try {
      const listing = await webApi<FolderListing>(`/api/folders?${new URLSearchParams({ path: entry.path })}`);
      childrenCache.set(entry.path, { entries: listing.directories, truncated: listing.truncated });
      state.children = listing.directories;
      state.truncated = listing.truncated;
      state.error = undefined;
    } catch (err) {
      state.error = err instanceof Error ? err.message : String(err);
    } finally {
      state.loading = false;
      renderTree();
    }
  }

  function renderTreeBranch(entries: FolderEntry[], depth: number): DocumentFragment {
    const fragment = document.createDocumentFragment();
    const query = filterQuery.trim().toLowerCase();

    for (const entry of entries) {
      if (query && !nodeMatchesFilter(entry, query)) continue;
      const state = ensureNodeState(entry);
      const li = document.createElement("li");
      li.className = "tree-item";
      li.setAttribute("role", "treeitem");
      li.setAttribute("aria-expanded", state.expanded ? "true" : "false");
      li.dataset.path = entry.path;

      const line = document.createElement("div");
      line.className = "tree-line";
      line.style.setProperty("--tree-depth", String(depth));

      const toggle = document.createElement("button");
      toggle.type = "button";
      toggle.className = `tree-chevron${state.expanded ? " is-expanded" : ""}${state.loading ? " is-loading" : ""}`;
      toggle.tabIndex = -1;
      toggle.setAttribute("aria-label", state.expanded ? `Collapse ${entry.name}` : `Expand ${entry.name}`);
      toggle.append(chevronSvg());
      toggle.addEventListener("click", (ev) => {
        ev.stopPropagation();
        void toggleExpand(entry);
      });

      const row = document.createElement("button");
      row.type = "button";
      row.className = "tree-row";
      row.dataset.path = entry.path;
      row.title = entry.path;
      row.setAttribute("aria-selected", entry.path === selectedPath ? "true" : "false");

      const iconWrap = document.createElement("span");
      iconWrap.className = `tree-folder-icon${state.expanded ? " is-open" : ""}${entry.isGit ? " is-git" : ""}`;
      iconWrap.append(folderSvg(state.expanded));

      const name = document.createElement("span");
      name.className = "tree-name";
      name.textContent = entry.name;

      row.append(iconWrap, name);

      if (entry.scopeLabel) {
        const badge = document.createElement("span");
        badge.className = "tree-badge tree-badge-scope";
        badge.textContent = entry.scopeLabel;
        row.append(badge);
      } else if (entry.isGit) {
        const badge = document.createElement("span");
        badge.className = "tree-badge tree-badge-git";
        badge.textContent = "git";
        row.append(badge);
      }

      row.addEventListener("click", () => {
        updateSelected(entry.path, true);
        if (!state.expanded) {
          void toggleExpand(entry, true);
        }
      });
      row.addEventListener("dblclick", () => {
        void load(entry.path, "choose");
      });

      line.append(toggle, row);
      li.append(line);

      if (state.expanded) {
        if (state.loading) {
          const msg = document.createElement("div");
          msg.className = "tree-branch-note";
          msg.style.setProperty("--tree-depth", String(depth + 1));
          msg.textContent = "Loading…";
          li.append(msg);
        } else if (state.error) {
          const msg = document.createElement("div");
          msg.className = "tree-branch-note tree-branch-error";
          msg.style.setProperty("--tree-depth", String(depth + 1));
          msg.textContent = state.error;
          li.append(msg);
        } else if (state.children && state.children.length > 0) {
          const group = document.createElement("ul");
          group.className = "tree-group";
          group.setAttribute("role", "group");
          group.append(renderTreeBranch(state.children, depth + 1));
          if (group.childElementCount > 0) li.append(group);
          if (state.truncated) {
            const note = document.createElement("div");
            note.className = "tree-branch-note";
            note.style.setProperty("--tree-depth", String(depth + 1));
            note.textContent = "Showing first 100 subfolders…";
            li.append(note);
          }
        } else if (state.children && state.children.length === 0) {
          const empty = document.createElement("div");
          empty.className = "tree-branch-note";
          empty.style.setProperty("--tree-depth", String(depth + 1));
          empty.textContent = "No subfolders";
          li.append(empty);
        }
      }

      fragment.append(li);
    }
    return fragment;
  }

  function renderTree(): void {
    const focusedPath = (document.activeElement as HTMLElement | null)?.closest<HTMLButtonElement>(".tree-row")?.dataset.path;
    const branch = renderTreeBranch(rootChildren, 0);
    treeRoot.replaceChildren(branch);

    if (rootTruncated) {
      status.textContent = "Showing the first 100 folders. Type a path or name to narrow the list.";
    } else if (treeRoot.childElementCount === 0) {
      status.textContent = filterQuery.trim() ? `No folders matching "${filterQuery.trim()}".` : "No subfolders in this directory.";
    } else {
      status.textContent = "";
    }

    if (focusedPath) {
      const target = [...treeRoot.querySelectorAll<HTMLButtonElement>(".tree-row")].find((btn) => btn.dataset.path === focusedPath);
      if (target && document.activeElement !== target) target.focus({ preventScroll: true });
    }
  }

  function show(listing: FolderListing): void {
    currentRootPath = listing.path;
    rootChildren = listing.directories;
    rootTruncated = listing.truncated;
    childrenCache.set(listing.path, { entries: listing.directories, truncated: listing.truncated });

    const crumbNodes: HTMLElement[] = [];
    listing.ancestors.forEach((entry, index) => {
      if (index > 0) {
        const sep = document.createElement("span");
        sep.className = "crumb-sep";
        sep.setAttribute("aria-hidden", "true");
        sep.textContent = "/";
        crumbNodes.push(sep);
      }
      const btn = document.createElement("button");
      btn.type = "button";
      btn.title = entry.path;
      btn.textContent = homeDir && entry.path === homeDir ? "~" : entry.name;
      if (index === listing.ancestors.length - 1) btn.setAttribute("aria-current", "location");
      btn.addEventListener("click", () => browse(entry.path));
      crumbNodes.push(btn);
    });
    crumbs.replaceChildren(...crumbNodes);
    crumbs.scrollLeft = crumbs.scrollWidth;

    renderTree();
  }

  async function load(path: string, mode: "browse" | "complete" | "choose"): Promise<void> {
    resetRequest();
    const current = request = new AbortController();
    const params = new URLSearchParams({ path });
    if (mode === "complete") params.set("complete", "1");
    if (mode === "browse") {
      filterQuery = "";
      updateSelected(path, true);
    }
    choose.disabled = mode === "choose";
    status.textContent = "Loading folders…";
    try {
      if (mode === "choose") {
        params.set("select", "1");
        const selection = await webApi<Pick<FolderListing, "path">>(`/api/folders?${params}`, undefined, current.signal);
        if (current.signal.aborted) return;
        dialog.close();
        onChoose(selection.path);
        return;
      }
      const listing = await webApi<FolderListing>(`/api/folders?${params}`, undefined, current.signal);
      if (current.signal.aborted) return;
      if (mode === "browse") {
        updateSelected(listing.path, true);
      }
      show(listing);
    } catch (error) {
      if (current.signal.aborted) return;
      crumbs.replaceChildren();
      rootChildren = [];
      treeRoot.replaceChildren();
      status.textContent = error instanceof Error ? error.message : String(error);
    } finally {
      if (request === current) choose.disabled = false;
    }
  }

  function browse(path: string): void {
    filterQuery = "";
    void load(path, "browse");
  }

  function renderShortcuts(presets: ScopePreset[], recent: string[]): void {
    const presetPaths = new Set(presets.map((p) => trimSlash(p.path)));
    const extraRecent = recent.map(trimSlash).filter((p) => p && !presetPaths.has(p)).slice(0, 6);

    const makeShortcut = (label: string, path: string, isHome = false): HTMLLIElement => {
      const li = document.createElement("li");
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "shortcut-btn";
      btn.dataset.path = trimSlash(path);
      btn.title = path;
      btn.append(isHome ? homeSvg() : folderSvg(false));
      const text = document.createElement("span");
      text.className = "shortcut-label";
      text.textContent = label;
      btn.append(text);
      btn.addEventListener("click", () => browse(path));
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

  input.addEventListener("input", () => {
    resetRequest();
    const raw = input.value;
    if (!raw.trim()) {
      filterQuery = "";
      renderTree();
      return;
    }
    if (isAbsoluteInput(raw)) {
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
    const state = itemPath ? nodeStates.get(itemPath) : undefined;

    if (event.key === "ArrowDown") {
      event.preventDefault();
      rows[Math.min(rows.length - 1, index + 1)]?.focus();
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      if (index <= 0) input.focus();
      else rows[index - 1]?.focus();
    } else if (event.key === "ArrowRight" && state) {
      event.preventDefault();
      if (!state.expanded) {
        void toggleExpand(state.entry, true);
      } else {
        const nextRow = rows[index + 1];
        if (nextRow && target.closest("li")?.contains(nextRow)) nextRow.focus();
      }
    } else if (event.key === "ArrowLeft" && state) {
      event.preventDefault();
      if (state.expanded) {
        void toggleExpand(state.entry, false);
      } else {
        const parentLi = target.closest("li")?.parentElement?.closest<HTMLLIElement>("li.tree-item");
        parentLi?.querySelector<HTMLButtonElement>(":scope > .tree-line > .tree-row")?.focus();
      }
    } else if (event.key === "Enter" && itemPath) {
      event.preventDefault();
      void load(itemPath, "choose");
    }
  });

  form.addEventListener("submit", (event) => {
    if (event.submitter instanceof HTMLButtonElement && event.submitter.formMethod === "dialog") return;
    event.preventDefault();
    const typed = input.value.trim();
    const target = isAbsoluteInput(typed) ? typed : (selectedPath || currentRootPath || "~");
    void load(target, "choose");
  });

  dialog.addEventListener("close", resetRequest);

  // Light-dismiss fallback for browsers without native <dialog closedby="any"> support (e.g. Safari).
  if (!("closedBy" in HTMLDialogElement.prototype)) {
    let pointerDownOutside = false;
    const isOutsideDialog = (event: PointerEvent) => {
      if (event.target !== dialog) return false;
      const rect = dialog.getBoundingClientRect();
      return event.clientY < rect.top || event.clientY > rect.bottom
        || event.clientX < rect.left || event.clientX > rect.right;
    };
    dialog.addEventListener("pointerdown", (event) => {
      pointerDownOutside = isOutsideDialog(event);
    });
    dialog.addEventListener("pointerup", (event) => {
      if (pointerDownOutside && isOutsideDialog(event)) dialog.close();
      pointerDownOutside = false;
    });
    dialog.addEventListener("pointercancel", () => {
      pointerDownOutside = false;
    });
  }

  return {
    close() {
      if (dialog.open) dialog.close();
    },
    open(options: FolderPickerOpenOptions | string | undefined, legacyRecent?: string[]) {
      const resolved: FolderPickerOpenOptions = typeof options === "object" && options !== null
        ? options
        : { project: options, recent: legacyRecent ?? [] };
      homeDir = resolved.home;
      filterQuery = "";
      nodeStates.clear();
      childrenCache.clear();
      renderShortcuts(resolved.presets ?? [], resolved.recent);
      crumbs.replaceChildren();
      treeRoot.replaceChildren();
      dialog.showModal();
      void load(resolved.project ?? resolved.home ?? "~", "browse");
    },
  };
}
