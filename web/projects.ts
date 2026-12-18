import { mountSessionList } from "../ui/session-list";
import { WebApiError, webApi, type SessionSummary } from "../shared/client";
import { createFolderPicker, folderName } from "./folder-picker";
import { openResilientEventSource } from "./sse";

const RECENT_KEY = "pi-door.recent-projects";

function recentProjects(): string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]");
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
  } catch { return []; }
}

function trimTrailingSlash(value: string): string {
  if (/^[A-Za-z]:[\\/]+$/.test(value)) return `${value.slice(0, 2)}/`;
  return value.length > 1 ? value.replace(/[\\/]+$/, "") || "/" : value;
}

function inProject(cwd: string, project: string): boolean {
  if (/^[A-Za-z]:[\\/]|^\\\\/.test(project)) {
    cwd = cwd.toLowerCase().replaceAll("\\", "/");
    project = project.toLowerCase().replaceAll("\\", "/");
  }
  cwd = trimTrailingSlash(cwd);
  project = trimTrailingSlash(project);
  return cwd === project || cwd.startsWith(project.endsWith("/") ? project : `${project}/`);
}

function projectLink(project?: string, sessionId?: string): string {
  const path = sessionId ? `/sessions/${sessionId}` : "/";
  return project ? `${path}?${new URLSearchParams({ folder: project })}` : path;
}

function confirmArchiveActive(sessionTitle: string): Promise<boolean> {
  return new Promise((resolve) => {
    const dialog = document.createElement("dialog");
    dialog.className = "confirm-dialog";
    const headingId = "list-archive-confirm-title";
    dialog.setAttribute("aria-labelledby", headingId);

    const form = document.createElement("form");
    form.method = "dialog";
    form.className = "confirm-dialog-form";

    const heading = document.createElement("h2");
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

export function mountProjects(sessionId?: string) {
  const shell = document.querySelector<HTMLElement>("#workspace")!;
  const title = document.querySelector<HTMLElement>("#session-title")!;
  const back = document.querySelector<HTMLAnchorElement>("#back-to-sessions")!;
  const list = document.querySelector<HTMLElement>("#project-sessions")!;
  const projectButton = document.querySelector<HTMLButtonElement>("#choose-project")!;
  const welcomeButton = document.querySelector<HTMLButtonElement>("#choose-first-project")!;
  const newButton = document.querySelector<HTMLButtonElement>("#new-session")!;
  const pageHeading = document.querySelector<HTMLElement>("#project-placeholder")!;
  const actionStatus = document.querySelector<HTMLElement>("#project-action-status")!;
  let sessions: SessionSummary[] = [];
  let remembered = recentProjects();
  const queryFolder = new URLSearchParams(location.search).get("folder")?.trim();
  let project = queryFolder ? trimTrailingSlash(queryFolder) : (sessionId ? undefined : remembered[0]);
  let loaded = false;
  let creating = false;
  let requestId = 0;
  let error: string | undefined;

  function remember(path: string): void {
    if (remembered[0] === path) return;
    remembered = [path, ...remembered.filter((item) => item !== path)].slice(0, 8);
    try { localStorage.setItem(RECENT_KEY, JSON.stringify(remembered)); } catch { /* Storage can be blocked. */ }
  }

  const picker = createFolderPicker((path) => {
    remember(path);
    location.assign(projectLink(path));
  });
  const openPicker = () => picker.open(project, [...new Set([...remembered, ...sessions.map((session) => session.cwd)])].slice(0, 8));
  projectButton.addEventListener("click", openPicker);
  welcomeButton.addEventListener("click", openPicker);

  function render(): void {
    const active = sessions.find((session) => session.id === sessionId);
    if (active && (!project || !inProject(active.cwd, project))) {
      project = remembered.find((folder) => inProject(active.cwd, folder)) ?? active.cwd;
    }
    if (project && (!sessionId || active)) remember(project);
    shell.classList.toggle("workspace-chat", Boolean(sessionId));
    projectButton.textContent = project ? folderName(project) : "Open folder…";
    projectButton.title = project ?? "Choose a project folder";
    newButton.disabled = !project || creating;
    welcomeButton.hidden = Boolean(project);
    pageHeading.textContent = project ? "Select a session or start a new one" : "Open a project folder";
    back.href = projectLink(project);
    if (active) {
      title.textContent = active.title;
      title.title = active.cwd;
    }
    const scope = project;
    const items = scope ? sessions.filter((session) => inProject(session.cwd, scope)) : [];
    mountSessionList(list, {
      items,
      selectedId: sessionId,
      href: (item) => projectLink(project, item.id),
      archive: (item) => { void archiveFromList(item); },
      emptyText: error ?? (project && !items.length ? loaded ? "No sessions in this project" : "Loading sessions…" : undefined),
    });
  }

  async function archiveFromList(item: SessionSummary): Promise<void> {
    actionStatus.textContent = "";
    try {
      await webApi(`/api/sessions/${encodeURIComponent(item.id)}/archive`, {});
      if (item.id === sessionId) {
        location.replace(projectLink(project));
        return;
      }
      void refresh();
    } catch (cause) {
      if (cause instanceof WebApiError && cause.status === 409 && cause.data?.activeWork === true) {
        const confirmed = await confirmArchiveActive(item.title);
        if (!confirmed) return;
        try {
          await webApi(`/api/sessions/${encodeURIComponent(item.id)}/archive`, { force: true });
          if (item.id === sessionId) {
            location.replace(projectLink(project));
            return;
          }
          void refresh();
        } catch (forceCause) {
          actionStatus.textContent = forceCause instanceof Error ? forceCause.message : String(forceCause);
        }
        return;
      }
      actionStatus.textContent = cause instanceof Error ? cause.message : String(cause);
    }
  }

  newButton.addEventListener("click", async () => {
    const cwd = project;
    if (!cwd || creating) return;
    creating = true;
    actionStatus.textContent = "Starting Pi…";
    render();
    try {
      const session = await webApi<SessionSummary>("/api/sessions", { cwd });
      remember(session.cwd);
      location.assign(projectLink(session.cwd, session.id));
    } catch (cause) {
      creating = false;
      actionStatus.textContent = cause instanceof Error ? cause.message : String(cause);
      render();
    }
  });

  async function refresh(): Promise<void> {
    const request = ++requestId;
    try {
      const response = await webApi<{ sessions: SessionSummary[] }>("/api/sessions");
      if (request !== requestId) return;
      sessions = response.sessions;
      error = undefined;
      loaded = true;
    } catch (cause) {
      if (request !== requestId) return;
      error = cause instanceof Error ? cause.message : String(cause);
    }
    render();
  }

  if (queryFolder) {
    void webApi<{ path: string }>(`/api/folders?${new URLSearchParams({ path: queryFolder, select: "1" })}`)
      .then(({ path }) => {
        if (project && trimTrailingSlash(queryFolder) === project && path !== project) {
          project = path;
          render();
        }
      }, () => {});
  }

  openResilientEventSource({
    url: "/api/sessions/events",
    onMessage: () => { void refresh(); },
    onError: () => { if (!loaded) void refresh(); },
  });
  render();
}
