import * as vscode from "vscode";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { realpath } from "node:fs/promises";
import { basename, extname, isAbsolute, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isSessionId, readWebEvents, webApi, type SessionSummary } from "../../shared/client";
import { getWebviewHtml, openExternalLink, openSessionFileLink } from "./panel";
import { sendDesktopNotification } from "./notifications";
import type { DialogResponse, SessionDialog, SessionLifecycle, SessionNotification, HostToWebviewMessage, WebviewToHostMessage } from "../../shared/protocol";
import { isRejectedBinaryType, MAX_IMAGE_BYTES, MAX_TEXT_FILE_BYTES } from "../../ui/attachments";

const VIEW_TYPE = "piDoor.session";
const IMAGE_MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

interface ReadFilePayload {
  name: string;
  mimeType: string;
  data: string;
}

type VsCodeHostMessage =
  | HostToWebviewMessage
  | { type: "persist_meta"; sessionFile?: string; cwd: string; title: string; sessionId?: string }
  | { type: "read_files_result"; requestId: string; files: ReadFilePayload[]; errors?: string[] };

type VsCodeInboundMessage =
  | WebviewToHostMessage
  | { type: "read_clipboard_files"; requestId: string };

function runClipboardTool(command: string, args: string[]): Promise<string | undefined> {
  return new Promise((done) => {
    execFile(command, args, { timeout: 1_500, maxBuffer: 256 * 1024, encoding: "utf8" }, (err, stdout) => {
      done(err ? undefined : stdout);
    });
  });
}

function parseClipboardFileLines(raw: string): vscode.Uri[] {
  const uris: vscode.Uri[] = [];
  const seen = new Set<string>();
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    let uri: vscode.Uri;
    try {
      if (trimmed.startsWith("file://")) uri = vscode.Uri.parse(trimmed, true);
      else if (isAbsolute(trimmed)) uri = vscode.Uri.file(trimmed);
      else continue;
    } catch {
      continue;
    }
    if (uri.scheme !== "file" || seen.has(uri.fsPath)) continue;
    seen.add(uri.fsPath);
    uris.push(uri);
    if (uris.length >= 10) break;
  }
  return uris;
}

async function readClipboardFileUris(): Promise<vscode.Uri[]> {
  if (process.platform === "linux") {
    if (process.env.WAYLAND_DISPLAY) {
      const typesRaw = await runClipboardTool("wl-paste", ["--list-types"]);
      if (!typesRaw) return [];
      const types = new Set(typesRaw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean));
      for (const mime of ["code/file-list", "text/uri-list"]) {
        if (!types.has(mime)) continue;
        const out = await runClipboardTool("wl-paste", ["--no-newline", "-t", mime]);
        if (out) {
          const parsed = parseClipboardFileLines(out);
          if (parsed.length > 0) return parsed;
        }
      }
      return [];
    }
    if (process.env.DISPLAY) {
      for (const mime of ["code/file-list", "text/uri-list"]) {
        const out = await runClipboardTool("xclip", ["-selection", "clipboard", "-o", "-t", mime]);
        if (out) {
          const parsed = parseClipboardFileLines(out);
          if (parsed.length > 0) return parsed;
        }
      }
    }
    return [];
  }
  if (process.platform === "darwin") {
    const out = await runClipboardTool("osascript", [
      "-e",
      'use framework "AppKit"',
      "-e",
      'set pb to current application\'s NSPasteboard\'s generalPasteboard()',
      "-e",
      'set urls to pb\'s readObjectsForClasses:{current application\'s NSURL} options:(missing value)',
      "-e",
      'if urls is missing value then return ""',
      "-e",
      'set out to {}',
      "-e",
      'repeat with u in urls',
      "-e",
      'if (u\'s isFileURL() as boolean) then set end of out to (u\'s |path|() as text)',
      "-e",
      'end repeat',
      "-e",
      'set AppleScript\'s text item delimiters to linefeed',
      "-e",
      'return out as text',
    ]);
    return out ? parseClipboardFileLines(out) : [];
  }
  if (process.platform === "win32") {
    const out = await runClipboardTool("powershell", [
      "-NoProfile",
      "-STA",
      "-Command",
      "Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Clipboard]::GetFileDropList() -join [Environment]::NewLine",
    ]);
    return out ? parseClipboardFileLines(out) : [];
  }
  return [];
}

async function readClipboardFiles(): Promise<{ files: ReadFilePayload[]; errors: string[] }> {
  const uris = await readClipboardFileUris();
  const files: ReadFilePayload[] = [];
  const errors: string[] = [];
  for (const uri of uris) {
    const name = basename(uri.fsPath) || "file";
    try {
      const stat = await vscode.workspace.fs.stat(uri);
      if ((stat.type & vscode.FileType.Directory) !== 0) {
        errors.push(`${name}: folders cannot be attached.`);
        continue;
      }
      const mimeType = IMAGE_MIME_BY_EXT[extname(name).toLowerCase()] ?? "";
      if (!mimeType && isRejectedBinaryType({ name, type: "" })) {
        errors.push(`${name}: Unsupported file type (attach images or text files)`);
        continue;
      }
      const maxBytes = mimeType ? MAX_IMAGE_BYTES : MAX_TEXT_FILE_BYTES;
      if (stat.size > maxBytes) {
        errors.push(mimeType ? `${name}: Image too large (max 20 MB)` : `${name}: Text file too large (max 256 KB)`);
        continue;
      }
      const bytes = await vscode.workspace.fs.readFile(uri);
      files.push({ name, mimeType, data: Buffer.from(bytes).toString("base64") });
    } catch (error) {
      errors.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { files, errors };
}

interface SavedTab {
  cwd: string;
  title: string;
  sessionId?: string;
  sessionFile?: string;
}

interface RestoreView {
  message: string;
  retry?: boolean;
  startNew?: boolean;
}

function getRestoreHtml(): string {
  const nonce = randomBytes(16).toString("hex");
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
  <style nonce="${nonce}">
    body { padding: 24px; font-family: var(--vscode-font-family); }
    button { font: inherit; color: var(--vscode-button-foreground); background: var(--vscode-button-background); border: 0; padding: 4px 12px; }
    button:hover { background: var(--vscode-button-hoverBackground); }
    button:focus-visible { outline: 2px solid var(--vscode-focusBorder, #007fd4); outline-offset: 2px; }
  </style>
</head>
<body>
  <p id="status" role="status">Restoring Pi session…</p>
  <button id="retry" hidden>Retry</button>
  <button id="start" hidden>Start New Session</button>
  <script nonce="${nonce}">
    const api = acquireVsCodeApi();
    const retry = document.getElementById("retry");
    const start = document.getElementById("start");
    retry.onclick = () => api.postMessage({ type: "retry" });
    start.onclick = () => api.postMessage({ type: "start" });
    window.addEventListener("message", ({ data }) => {
      api.setState(data.saved);
      document.getElementById("status").textContent = data.message;
      retry.hidden = !data.retry;
      start.hidden = !data.startNew;
    });
    api.postMessage({ type: "ready" });
  </script>
</body>
</html>`;
}

export function getServiceUrl(): URL {
  const port = vscode.workspace.getConfiguration("piDoor").get<number>("webServicePort", 3737);
  return new URL(`http://127.0.0.1:${port}/`);
}

export async function listSessions(url: URL, signal?: AbortSignal): Promise<SessionSummary[]> {
  return (await webApi<{ sessions: SessionSummary[] }>(new URL("api/sessions", url), undefined, signal)).sessions;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function chooseSessionFolder(defaultFolder: string) {
  const selected = await vscode.window.showOpenDialog({
    defaultUri: vscode.Uri.file(defaultFolder), canSelectFolders: true,
    canSelectFiles: false, canSelectMany: false, openLabel: "Start Pi session",
  });
  return selected?.[0]?.fsPath;
}

function getTargetViewColumn(panelColumn?: vscode.ViewColumn): vscode.ViewColumn {
  const otherGroup = vscode.window.tabGroups?.all.find((group) => group.viewColumn !== panelColumn);
  if (otherGroup) return otherGroup.viewColumn;
  return panelColumn === vscode.ViewColumn.One ? vscode.ViewColumn.Beside : vscode.ViewColumn.One;
}

function showDialog(dialog: SessionDialog, token: vscode.CancellationToken): Promise<DialogResponse | undefined> {
  const cancel = { iconPath: new vscode.ThemeIcon("close"), tooltip: "Cancel Pi dialog" };
  return new Promise((resolve) => {
    const subscriptions: vscode.Disposable[] = [];
    let settled = false;
    let widget: vscode.QuickPick<vscode.QuickPickItem> | vscode.InputBox | undefined;
    const finish = (response?: DialogResponse) => {
      if (settled) return;
      settled = true;
      resolve(response);
      for (const subscription of subscriptions) subscription.dispose();
      widget?.dispose();
    };
    const show = (input: vscode.QuickPick<vscode.QuickPickItem> | vscode.InputBox) => {
      widget = input;
      input.title = dialog.title;
      input.ignoreFocusOut = true;
      input.buttons = [cancel];
      subscriptions.push(
        input.onDidTriggerButton(() => finish({ cancelled: true })),
        input.onDidHide(() => finish()),
        token.onCancellationRequested(() => finish()),
      );
      if (token.isCancellationRequested) finish();
      else input.show();
    };
    if (dialog.method === "confirm" || dialog.method === "select") {
      const picker = vscode.window.createQuickPick();
      const confirm = dialog.method === "confirm";
      picker.items = (confirm ? ["Yes", "No"] : dialog.options ?? []).map((label) => ({ label }));
      picker.placeholder = dialog.message;
      subscriptions.push(picker.onDidAccept(() => {
        const selected = picker.selectedItems[0];
        if (selected) finish(confirm ? { confirmed: selected.label === "Yes" } : { value: selected.label });
      }));
      show(picker);
    } else {
      const input = vscode.window.createInputBox();
      input.value = dialog.prefill ?? "";
      input.placeholder = dialog.placeholder;
      subscriptions.push(input.onDidAccept(() => finish({ value: input.value })));
      show(input);
    }
  });
}

export class SessionTabs implements vscode.Disposable {
  private readonly panels = new Map<string, vscode.WebviewPanel>();
  private readonly pendingPanels = new Set<vscode.WebviewPanel>();
  private dialogQueue = Promise.resolve();

  constructor(private readonly extensionUri: vscode.Uri, private readonly output: vscode.OutputChannel) {}

  register(context: vscode.ExtensionContext, defaultFolder: () => string): void {
    const serializer: vscode.WebviewPanelSerializer = {
      deserializeWebviewPanel: async (panel, state: unknown) => {
        const raw = (state ?? {}) as Record<string, unknown>;
        this.restore(panel, {
          cwd: typeof raw.cwd === "string" && raw.cwd ? raw.cwd : defaultFolder(),
          title: typeof raw.title === "string" ? raw.title : "Pi Session",
          sessionId: isSessionId(raw.sessionId) ? raw.sessionId : undefined,
          sessionFile: typeof raw.sessionFile === "string" && raw.sessionFile ? raw.sessionFile : undefined,
        });
      },
    };
    context.subscriptions.push(
      this,
      vscode.window.registerWebviewPanelSerializer(VIEW_TYPE, serializer),
      vscode.commands.registerCommand("piDoor.newSession", () => this.newSession(defaultFolder())),
      vscode.commands.registerCommand("piDoor.newSessionInFolder", async (folder?: vscode.Uri) => {
        const cwd = folder?.scheme === "file" ? folder.fsPath : await chooseSessionFolder(defaultFolder());
        if (cwd) await this.newSession(cwd);
      }),
      vscode.commands.registerCommand("piDoor.openSession", (reference?: string) => this.withService(async (url) => {
        const sessions = await listSessions(url, AbortSignal.timeout(8_000));
        if (reference) {
          const session = sessions.find((item) => item.id === reference || item.sessionFile === reference);
          if (!session) throw new Error("The Pi session is unavailable.");
          this.attach(url, session);
          return;
        }
        const picked = await vscode.window.showQuickPick(sessions.map((session) => ({
          label: session.title,
          description: session.lifecycle === "archived" ? "archived" : session.status,
          detail: session.cwd,
          session,
        })), { title: "Open Pi Session", matchOnDetail: true });
        if (picked) this.attach(url, picked.session);
      })),
    );
  }

  open(session: SessionSummary): void { this.attach(getServiceUrl(), session); }

  close(sessionId: string): void {
    const directKey = `${getServiceUrl().origin}/${sessionId}`;
    const direct = this.panels.get(directKey);
    if (direct) {
      direct.dispose();
      return;
    }
    const suffix = `/${sessionId}`;
    for (const [key, panel] of [...this.panels.entries()]) {
      if (key.endsWith(suffix)) panel.dispose();
    }
  }

  private create(url: URL, cwd: string, signal?: AbortSignal): Promise<SessionSummary> {
    const timeout = AbortSignal.timeout(90_000);
    return webApi<SessionSummary>(new URL("api/sessions", url), { cwd }, signal ? AbortSignal.any([signal, timeout]) : timeout);
  }

  private newSession(cwd: string): Promise<void> {
    return this.withService(async (url) => this.attach(url, await this.create(url, cwd)));
  }

  private async notify(notification: SessionNotification): Promise<void> {
    if (!vscode.workspace.getConfiguration("piDoor").get("completionNotifications", true)) return;
    try {
      await sendDesktopNotification(notification.title, notification.body, this.extensionUri.fsPath, vscode.env.remoteName, (asset, error) => {
        this.output.appendLine(`[Pi Door] Notification ${asset} failed: ${errorMessage(error)}`);
      });
    } catch (error) {
      this.output.appendLine(`[Pi Door] Desktop notification failed: ${errorMessage(error)}`);
      const fallback = `${notification.title} - ${notification.body}`;
      if (notification.kind === "error") void vscode.window.showWarningMessage(fallback);
      else void vscode.window.showInformationMessage(fallback);
    }
  }

  private async withService(action: (url: URL) => Promise<void>): Promise<void> {
    try {
      await action(getServiceUrl());
    } catch (error) {
      const message = errorMessage(error);
      void vscode.window.showErrorMessage(message === "fetch failed"
        ? "Pi Door service is unavailable. Check the local service and port."
        : `Pi Door: ${message}`);
    }
  }

  private restore(panel: vscode.WebviewPanel, saved: SavedTab): void {
    const url = getServiceUrl();
    if (saved.sessionId) {
      this.attach(url, { id: saved.sessionId, ...saved }, panel);
      return;
    }
    if (saved.sessionFile) {
      this.showRestorePage(panel, saved, { message: "Restoring Pi session…" }, resolve(saved.cwd, saved.sessionFile));
      return;
    }
    this.showRestorePage(panel, saved, { message: "This tab has no saved Pi session.", startNew: true });
  }

  private showRestorePage(panel: vscode.WebviewPanel, saved: SavedTab, view: RestoreView, history?: string): void {
    const controller = new AbortController();
    const { signal } = controller;
    this.pendingPanels.add(panel);
    let ready = false;
    const render = (next: RestoreView) => {
      view = next;
      if (ready && !signal.aborted) void panel.webview.postMessage({ ...view, saved });
    };
    const messages = panel.webview.onDidReceiveMessage(async (message: { type?: string }) => {
      if (message.type === "ready") {
        ready = true;
        render(view);
      } else if (message.type === "retry" && view.retry) {
        cleanup();
        this.restore(panel, saved);
      } else if (message.type === "start" && view.startNew) {
        render({ message: "Starting Pi session…" });
        try {
          const url = getServiceUrl();
          const session = await this.create(url, saved.cwd, signal);
          if (signal.aborted) return;
          cleanup();
          this.attach(url, session, panel);
        } catch (error) {
          if (!signal.aborted) render({ message: `Could not start a Pi session. ${errorMessage(error)}`, startNew: true });
        }
      }
    });
    const disposed = panel.onDidDispose(() => cleanup());
    const cleanup = () => {
      controller.abort();
      messages.dispose();
      disposed.dispose();
      this.pendingPanels.delete(panel);
    };
    panel.iconPath = vscode.Uri.joinPath(this.extensionUri, "media", "pi-icon.svg");
    panel.webview.options = { enableScripts: true, localResourceRoots: [] };
    panel.webview.html = getRestoreHtml();
    if (history) void lookupHistory();

    async function lookupHistory() {
      const path = await realpath(history!).catch(() => history);
      while (!signal.aborted) {
        try {
          const url = getServiceUrl();
          const sessions = await listSessions(url, AbortSignal.any([signal, AbortSignal.timeout(8_000)]));
          if (signal.aborted) return;
          const session = sessions.find((item) => item.sessionFile === path);
          if (!session) {
            render({ message: "The saved Pi session file is unavailable.", retry: true, startNew: true });
            return;
          }
          cleanup();
          attach(url, session);
          return;
        } catch {
          if (!signal.aborted) render({ message: "Pi Door service unavailable. Reconnecting…" });
        }
        await delay(1_000, undefined, { signal }).catch(() => {});
      }
    }
    const attach = (url: URL, session: SessionSummary) => this.attach(url, session, panel);
  }

  private attach(url: URL, session: Pick<SessionSummary, "id" | "cwd" | "title" | "sessionFile">, restored?: vscode.WebviewPanel): void {
    const key = `${url.origin}/${session.id}`;
    const existing = this.panels.get(key);
    if (existing) { restored?.dispose(); existing.reveal(); return; }
    const options = {
      enableScripts: true, retainContextWhenHidden: true,
      localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, "dist")],
    };
    const panel = restored ?? vscode.window.createWebviewPanel(VIEW_TYPE, session.title, vscode.ViewColumn.Active, options);
    if (restored) panel.webview.options = options;
    panel.iconPath = vscode.Uri.joinPath(this.extensionUri, "media", "pi-icon.svg");
    panel.webview.html = getWebviewHtml(panel.webview, this.extensionUri);
    this.panels.set(key, panel);

    const controller = new AbortController();
    const { signal } = controller;
    const base = new URL(`api/sessions/${session.id}/`, url);
    let closed = false;
    const closePanel = () => {
      if (closed) return;
      closed = true;
      panel.dispose();
    };
    const post = (message: VsCodeHostMessage) => {
      if (!signal.aborted) return panel.webview.postMessage(message);
    };
    const report = (error: unknown) => post({ type: "error", message: errorMessage(error) });
    let current = { ...session };

    const dialogues = new Map<string, vscode.CancellationTokenSource>();
    const closeDialog = (id: string) => {
      dialogues.get(id)?.cancel();
      dialogues.delete(id);
    };
    const resetDialogs = () => { for (const id of dialogues.keys()) closeDialog(id); };
    const openDialog = (dialog: SessionDialog) => {
      if (dialogues.has(dialog.id)) return;
      const source = new vscode.CancellationTokenSource();
      dialogues.set(dialog.id, source);
      this.dialogQueue = this.dialogQueue.then(async () => {
        if (signal.aborted || source.token.isCancellationRequested) return;
        const response = await showDialog(dialog, source.token);
        if (!response || signal.aborted || source.token.isCancellationRequested) return;
        await webApi(new URL("action", base), { type: "respond_dialog", id: dialog.id, response }, signal);
      }).catch((error) => { void report(error); }).finally(() => {
        if (dialogues.get(dialog.id) === source) dialogues.delete(dialog.id);
        source.dispose();
      });
    };

    let streaming = false;
    let lastLifecycle: SessionLifecycle | undefined;
    const connect = async (): Promise<void> => {
      let initialized = false;
      let reported = false;
      while (!signal.aborted) {
        try {
          const response = await fetch(new URL("events?inlineImages=1", base), { signal });
          if (response.status === 404) {
            if (!initialized && restored) {
              cleanup();
              this.showRestorePage(panel, { cwd: current.cwd, title: panel.title, sessionFile: current.sessionFile }, {
                message: "This Pi session is no longer available.", startNew: true,
              });
              return;
            }
            await report("The shared session no longer exists.");
            return;
          }
          for await (const message of readWebEvents(response)) {
            if (message.type === "session_meta") {
              current = { ...current, ...message.session };
              panel.title = current.title;
              await post({ type: "persist_meta", cwd: current.cwd, title: current.title, sessionFile: current.sessionFile, sessionId: current.id });
              continue;
            }
            if (message.type === "session_notification") { void this.notify(message.notification); continue; }
            if (message.type === "ui_dialog") { openDialog(message.dialog); continue; }
            if (message.type === "ui_dialog_closed") { closeDialog(message.id); continue; }
            if (message.type === "ui_notice") {
              if (message.level === "error") void vscode.window.showErrorMessage(message.message);
              else if (message.level === "warning") void vscode.window.showWarningMessage(message.message);
              else void vscode.window.showInformationMessage(message.message);
              continue;
            }
            if (message.type === "init") {
              resetDialogs();
              const nextLifecycle: SessionLifecycle = message.lifecycle ?? "active";
              if (lastLifecycle === "active" && nextLifecycle === "archived") {
                closePanel();
                return;
              }
              lastLifecycle = nextLifecycle;
            }
            if (message.type === "session_lifecycle") {
              resetDialogs();
              lastLifecycle = message.lifecycle;
              if (message.lifecycle === "archived") {
                closePanel();
                return;
              }
            }
            await post(message);
            if (message.type === "init") {
              initialized = true;
              reported = false;
            }
            if (message.type === "process_exit") {
              resetDialogs();
              return;
            }
          }
          resetDialogs();
          if (!reported && !signal.aborted) await report("Connection lost. Reconnecting to Pi Door Web…");
          reported = true;
        } catch (error) {
          resetDialogs();
          if (!reported && !signal.aborted) await report(initialized ? "Connection lost. Reconnecting to Pi Door Web…" : error);
          reported = true;
        }
        if (!signal.aborted) await delay(1_000, undefined, { signal }).catch(() => {});
      }
    };

    const messages = panel.webview.onDidReceiveMessage(async (message: VsCodeInboundMessage) => {
      try {
        switch (message.type) {
          case "ready":
            await post({ type: "persist_meta", cwd: current.cwd, title: panel.title, sessionFile: current.sessionFile, sessionId: current.id });
            if (!streaming) { streaming = true; void connect(); }
            return;
          case "copy_text": {
            const ok = await Promise.resolve(vscode.env.clipboard.writeText(message.text)).then(() => true, () => false);
            if (message.requestId !== undefined) await post({ type: "copy_result", requestId: message.requestId, ok });
            else if (!ok) await report("Unable to copy text.");
            return;
          }
          case "read_clipboard_files": {
            const { files, errors } = await readClipboardFiles();
            await post({
              type: "read_files_result",
              requestId: message.requestId,
              files,
              errors: errors.length > 0 ? errors : undefined,
            });
            return;
          }
          case "open_file":
            await openSessionFileLink(message.href, current.cwd, getTargetViewColumn(panel.viewColumn));
            return;
          case "open_external":
            await openExternalLink(message.href);
            return;
          case "save_markdown": {
            const target = await vscode.window.showSaveDialog({ defaultUri: vscode.Uri.joinPath(vscode.Uri.file(current.cwd), "pi-answer.md") });
            if (target) await vscode.workspace.fs.writeFile(target, new TextEncoder().encode(message.text));
            return;
          }
          case "archive":
            await webApi(new URL("archive", base), {
              ...(message.reason ? { reason: message.reason } : {}),
              ...(message.force ? { force: true } : {}),
            }, AbortSignal.timeout(30_000));
            closePanel();
            return;
          case "reopen":
            await webApi(new URL("reopen", base), {}, signal);
            return;
        }
        const answer = await webApi<{ message?: HostToWebviewMessage }>(new URL("action", base), message, signal);
        if (answer.message) await post(answer.message);
      } catch (error) {
        if (message.type === "send" && message.clientId) {
          await post({ type: "send_result", clientId: message.clientId, ok: false, error: errorMessage(error) });
        } else {
          await report(error);
        }
      }
    });
    const cleanup = () => {
      closed = true;
      controller.abort();
      resetDialogs();
      messages.dispose();
      disposed.dispose();
      this.panels.delete(key);
    };
    const disposed = panel.onDidDispose(cleanup);
  }

  dispose(): void {
    for (const panel of [...this.panels.values(), ...this.pendingPanels]) panel.dispose();
  }
}
