import { webApi, type FolderEntry, type FolderListing } from "../shared/client";

export function folderName(path: string): string {
  const separator = /^[A-Za-z]:[\\/]|^\\\\/.test(path) ? /[\\/]/ : "/";
  return path.split(separator).filter(Boolean).at(-1) || path;
}

export function createFolderPicker(onChoose: (path: string) => void) {
  const dialog = document.querySelector<HTMLDialogElement>("#folder-picker")!;
  const form = dialog.querySelector("form")!;
  const input = dialog.querySelector<HTMLInputElement>("#folder-path")!;
  const crumbs = dialog.querySelector<HTMLElement>("#folder-ancestors")!;
  const directories = dialog.querySelector<HTMLUListElement>("#folder-directories")!;
  const recentSection = dialog.querySelector<HTMLElement>("#recent-projects")!;
  const recentList = recentSection.querySelector("ul")!;
  const status = dialog.querySelector<HTMLElement>("#folder-status")!;
  const choose = dialog.querySelector<HTMLButtonElement>("[type=submit]")!;
  let request: AbortController | undefined;
  let debounce: ReturnType<typeof setTimeout> | undefined;

  function resetRequest(): void {
    clearTimeout(debounce);
    request?.abort();
  }

  function folderButton({ name, path }: FolderEntry, action: () => void): HTMLButtonElement {
    const button = document.createElement("button");
    button.type = "button";
    button.title = path;
    button.textContent = name;
    button.addEventListener("click", action);
    return button;
  }

  function show(listing: FolderListing): void {
    crumbs.replaceChildren(...listing.ancestors.map((entry) => folderButton(entry, () => browse(entry.path))));
    crumbs.lastElementChild?.setAttribute("aria-current", "location");
    crumbs.scrollLeft = crumbs.scrollWidth;
    directories.replaceChildren(...listing.directories.map((entry) => {
      const item = document.createElement("li");
      item.append(folderButton(entry, () => browse(entry.path)));
      return item;
    }));
    status.textContent = listing.truncated ? "Showing the first 100 folders. Type a name to narrow the list."
      : listing.directories.length ? "" : "No matching folders.";
  }

  async function load(path: string, mode: "browse" | "complete" | "choose"): Promise<void> {
    resetRequest();
    const current = request = new AbortController();
    const params = new URLSearchParams({ path });
    if (mode === "complete") params.set("complete", "1");
    if (mode === "browse") input.value = path;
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
      if (mode === "browse") input.value = listing.path;
      const focusWasInList = directories.contains(document.activeElement) || crumbs.contains(document.activeElement);
      show(listing);
      if (focusWasInList && crumbs.lastElementChild instanceof HTMLButtonElement) crumbs.lastElementChild.focus();
    } catch (error) {
      if (current.signal.aborted) return;
      crumbs.replaceChildren();
      directories.replaceChildren();
      status.textContent = error instanceof Error ? error.message : String(error);
    } finally {
      if (request === current) choose.disabled = false;
    }
  }

  function browse(path: string): void {
    recentSection.hidden = true;
    void load(path, "browse");
  }

  input.addEventListener("input", () => {
    resetRequest();
    recentSection.hidden = true;
    directories.replaceChildren();
    status.textContent = "";
    debounce = setTimeout(() => void load(input.value || "~", "complete"), 140);
  });
  input.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowDown") return;
    const first = directories.querySelector("button");
    if (!first) return;
    event.preventDefault();
    first.focus();
  });
  directories.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
    const target = event.target;
    if (!(target instanceof HTMLButtonElement)) return;
    const sibling = event.key === "ArrowUp" ? target.parentElement?.previousElementSibling : target.parentElement?.nextElementSibling;
    const next = sibling?.querySelector("button") ?? (event.key === "ArrowUp" ? input : target);
    event.preventDefault();
    next.focus();
  });
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (form.reportValidity()) void load(input.value, "choose");
  });
  dialog.querySelector("#close-folder-picker")!.addEventListener("click", () => dialog.close());
  dialog.addEventListener("close", resetRequest);

  return {
    open(project: string | undefined, recent: string[]) {
      recentList.replaceChildren(...recent.slice(0, 5).map((path) => {
        const item = document.createElement("li");
        const button = folderButton({ name: folderName(path), path }, () => void load(path, "choose"));
        const detail = document.createElement("small");
        detail.textContent = path;
        button.append(detail);
        item.append(button);
        return item;
      }));
      recentSection.hidden = !recent.length;
      crumbs.replaceChildren();
      directories.replaceChildren();
      dialog.showModal();
      void load(project ?? "~", "browse");
    },
  };
}
