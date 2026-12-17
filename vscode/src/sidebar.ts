import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import type { SessionSummary } from "../../shared/client";

function getSidebarHtml(webview: vscode.Webview, extensionUri: vscode.Uri): string {
  const nonce = crypto.randomBytes(16).toString("hex");
  const script = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, "dist", "sidebar.js"));
  const style = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, "dist", "session-list.css"));
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';" />
  <link href="${style}" rel="stylesheet" />
</head>
<body class="session-list-host">
  <div id="root"></div>
  <script nonce="${nonce}" src="${script}"></script>
</body>
</html>`;
}

export class SessionsWebviewProvider implements vscode.WebviewViewProvider {
  private view?: vscode.WebviewView;
  private sessions = new Map<string, SessionSummary>();
  private error?: string;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly getCwd: () => string | undefined,
    private readonly openSession: (session: SessionSummary) => void,
    private readonly archiveSession: (session: SessionSummary) => void,
    private readonly refreshCatalogue: () => void,
  ) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.webview.options = { enableScripts: true };
    view.webview.html = getSidebarHtml(view.webview, this.extensionUri);
    view.webview.onDidReceiveMessage((message: { type?: string; id?: string }) => {
      if (this.view !== view) return;
      if (message.type === "ready") { this.render(); this.refreshCatalogue(); }
      if (message.type === "open" && message.id) {
        const session = this.sessions.get(message.id);
        if (session) this.openSession(session);
      }
      if (message.type === "archive" && message.id) {
        const session = this.sessions.get(message.id);
        if (session) this.archiveSession(session);
      }
    });
    view.onDidDispose(() => { if (this.view === view) this.view = undefined; });
  }

  update(sessions: SessionSummary[], error?: string): void {
    this.sessions = new Map(sessions.map((session) => [session.id, session]));
    this.error = error;
    this.render();
  }

  render(): void {
    if (!this.view) return;
    const rawCwd = this.getCwd();
    let cwd = rawCwd;
    if (rawCwd) {
      try { cwd = fs.realpathSync(rawCwd); }
      catch { cwd = path.resolve(rawCwd); }
    }
    const items = [...this.sessions.values()].filter((session) => {
      if (!cwd) return true;
      const relative = path.relative(cwd, session.cwd);
      return relative === "" || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`));
    });
    void this.view.webview.postMessage({
      type: "sessions", items,
      emptyText: this.error ?? (items.length ? undefined : "No sessions yet - click + to start"),
    });
  }
}
