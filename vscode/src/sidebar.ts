import * as crypto from "node:crypto";
import { realpathSync } from "node:fs";
import * as vscode from "vscode";
import { listSessionsForCwd, type SessionInfo } from "./sessions";

export type LiveStatus = "running" | "idle";

export interface LiveSessionSummary {
  id: string;
  sessionFile?: string;
  title: string;
  status: LiveStatus;
  reveal: () => void;
}

interface SidebarItemPayload {
  key: string;
  liveId?: string;
  sessionFile?: string;
  title: string;
  meta: string;
  status: "running" | "open" | "saved";
}

function formatRelativeTime(mtimeMs: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - mtimeMs) / 1000));
  if (diffSec < 60) return "now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h`;
  const diffDays = Math.floor(diffHr / 24);
  if (diffDays < 30) return `${diffDays}d`;
  return new Date(mtimeMs).toLocaleDateString();
}

function getSidebarHtml(webview: vscode.Webview): string {
  const nonce = crypto.randomBytes(16).toString("hex");
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';" />
  <style nonce="${nonce}">
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      width: 100%;
      height: 100%;
      background: transparent;
      color: var(--vscode-sideBar-foreground, var(--vscode-foreground));
      font-family: var(--vscode-font-family);
      font-size: var(--vscode-font-size);
    }
    .list {
      display: flex;
      flex-direction: column;
      padding: 6px;
      gap: 2px;
    }
    .item {
      width: 100%;
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 8px 10px;
      border: none;
      border-radius: 6px;
      background: transparent;
      color: inherit;
      font-family: inherit;
      font-size: inherit;
      text-align: left;
      cursor: pointer;
    }
    .item:hover {
      background: var(--vscode-list-hoverBackground);
    }
    .item:focus-visible {
      outline: 1px solid var(--vscode-focusBorder);
      outline-offset: -1px;
    }
    .dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      flex-shrink: 0;
    }
    .dot-running {
      background: var(--vscode-testing-iconPassed, #4ec9b0);
      animation: pi-pulse 1.1s ease-in-out infinite;
    }
    @keyframes pi-pulse {
      0%, 100% { opacity: 1; }
      50% { opacity: 0.2; }
    }
    .dot-open {
      background: var(--vscode-testing-iconPassed, #4ec9b0);
    }
    .dot-saved {
      border: 1px solid var(--vscode-descriptionForeground);
      opacity: 0.55;
    }
    .title {
      flex: 1;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      line-height: 1.35;
    }
    .item-saved .title {
      opacity: 0.85;
    }
    .meta {
      flex-shrink: 0;
      font-size: 0.82em;
      color: var(--vscode-descriptionForeground);
      white-space: nowrap;
    }
    .empty {
      padding: 16px 12px;
      color: var(--vscode-descriptionForeground);
      font-size: 0.92em;
    }
  </style>
</head>
<body>
  <div id="root" class="list"></div>
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const root = document.getElementById("root");

    function render(payload) {
      root.textContent = "";
      if (payload.emptyText) {
        const div = document.createElement("div");
        div.className = "empty";
        div.textContent = payload.emptyText;
        root.appendChild(div);
        return;
      }
      for (const item of payload.items || []) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "item item-" + item.status;
        btn.title = item.sessionFile ? item.title + "\\n" + item.sessionFile : item.title;

        const dot = document.createElement("span");
        dot.className = "dot dot-" + item.status;

        const title = document.createElement("span");
        title.className = "title";
        title.textContent = item.title;

        btn.appendChild(dot);
        btn.appendChild(title);

        if (item.meta) {
          const meta = document.createElement("span");
          meta.className = "meta";
          meta.textContent = item.meta;
          btn.appendChild(meta);
        }

        btn.addEventListener("click", () => {
          vscode.postMessage({
            type: "open",
            sessionFile: item.sessionFile,
            liveId: item.liveId,
          });
        });

        root.appendChild(btn);
      }
    }

    window.addEventListener("message", (ev) => {
      if (ev.data && ev.data.type === "sessions") {
        render(ev.data);
      }
    });

    vscode.postMessage({ type: "ready" });
  </script>
</body>
</html>`;
}

export class SessionsWebviewProvider implements vscode.WebviewViewProvider {
  private view?: vscode.WebviewView;
  private liveLookup = new Map<string, () => void>();
  private savedLookup = new Map<string, SessionInfo>();
  private refreshGen = 0;
  private refreshing = false;
  private listedCwd?: string;

  constructor(
    private readonly getCwd: () => string | undefined,
    private readonly getLiveSessions: () => LiveSessionSummary[],
    private readonly onOpenSession: (sessionFile: string, title?: string) => void,
  ) {}

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.view = webviewView;
    this.savedLookup.clear();
    this.liveLookup.clear();
    webviewView.webview.options = { enableScripts: true };
    webviewView.webview.html = getSidebarHtml(webviewView.webview);

    webviewView.webview.onDidReceiveMessage((msg: unknown) => {
      if (this.view !== webviewView || !msg || typeof msg !== "object") return;
      const m = msg as { type?: unknown; sessionFile?: unknown; liveId?: unknown };
      if (m.type === "ready") {
        this.refresh();
      } else if (m.type === "open") {
        const reveal = typeof m.liveId === "string" ? this.liveLookup.get(m.liveId) : undefined;
        if (reveal) {
          reveal();
          return;
        }
        const saved = typeof m.sessionFile === "string" ? this.savedLookup.get(m.sessionFile) : undefined;
        if (saved && this.listedCwd === this.getCwd()) {
          try {
            if (realpathSync(saved.filePath) === saved.filePath) {
              this.onOpenSession(saved.filePath, saved.title);
              return;
            }
          } catch {
            // The listed file may have moved since the last refresh.
          }
          this.refresh();
        }
      }
    });

    webviewView.onDidDispose(() => {
      if (this.view === webviewView) {
        this.view = undefined;
        this.refreshGen++;
        this.savedLookup.clear();
        this.liveLookup.clear();
      }
    });
  }

  refresh(): void {
    if (!this.view) return;
    this.refreshGen++;
    if (this.refreshing) return;
    void this.refreshLatest().catch(() => {});
  }

  private async refreshLatest(): Promise<void> {
    this.refreshing = true;
    try {
      let gen: number;
      do {
        gen = this.refreshGen;
        await this.pushItems(gen);
      } while (this.view && gen !== this.refreshGen);
    } finally {
      this.refreshing = false;
    }
  }

  private async pushItems(gen: number): Promise<void> {
    const cwd = this.getCwd();
    const saved = cwd ? await listSessionsForCwd(cwd) : [];
    if (!this.view || gen !== this.refreshGen) return;
    const live = this.getLiveSessions();
    this.listedCwd = cwd;
    this.savedLookup = new Map(saved.map((session) => [session.filePath, session]));
    this.liveLookup = new Map(live.map((session) => [session.id, session.reveal]));

    const liveByFile = new Map<string, LiveSessionSummary>();
    const unsavedLive: LiveSessionSummary[] = [];

    for (const item of live) {
      if (cwd && item.sessionFile) {
        liveByFile.set(item.sessionFile, item);
      } else {
        unsavedLive.push(item);
      }
    }

    const items: SidebarItemPayload[] = [];
    const seenFiles = new Set<string>();

    for (const item of unsavedLive) {
      items.push({
        key: item.id,
        liveId: item.id,
        sessionFile: item.sessionFile,
        title: item.title,
        meta: item.status === "running" ? "running" : "open",
        status: item.status === "running" ? "running" : "open",
      });
    }

    for (const s of saved) {
      seenFiles.add(s.filePath);
      const liveEntry = liveByFile.get(s.filePath);
      const title = liveEntry?.title || s.title;
      const status = liveEntry
        ? liveEntry.status === "running"
          ? "running"
          : "open"
        : "saved";
      const meta =
        status === "running"
          ? "running"
          : formatRelativeTime(s.mtimeMs);
      items.push({
        key: s.filePath,
        liveId: liveEntry?.id,
        sessionFile: s.filePath,
        title,
        meta,
        status,
      });
    }

    for (const [filePath, liveEntry] of liveByFile) {
      if (!seenFiles.has(filePath)) {
        items.unshift({
          key: filePath,
          liveId: liveEntry.id,
          sessionFile: filePath,
          title: liveEntry.title,
          meta: liveEntry.status === "running" ? "running" : "open",
          status: liveEntry.status === "running" ? "running" : "open",
        });
      }
    }

    if (items.length === 0) {
      void this.view.webview.postMessage({
        type: "sessions",
        items: [],
        emptyText: cwd ? "No sessions yet - click + to start" : "Open a folder to see sessions",
      });
      return;
    }

    void this.view.webview.postMessage({ type: "sessions", items });
  }
}
