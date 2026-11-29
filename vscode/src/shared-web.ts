import * as vscode from "vscode";
import { setTimeout as delay } from "node:timers/promises";
import { isSessionId, readWebEvents, webApi, type SessionSummary } from "../../web/client";
import { getWebviewHtml, openSessionFileLink } from "./panel";
import { sendDesktopNotification } from "./notifications";
import type { DialogResponse, SessionDialog, HostToWebviewMessage, WebviewToHostMessage } from "./protocol";

const VIEW_TYPE = "piDoor.session";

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

async function showDialog(dialog: SessionDialog, token: vscode.CancellationToken): Promise<DialogResponse> {
  const { title } = dialog;
  if (dialog.method === "confirm") {
    const picked = await vscode.window.showQuickPick(["Yes", "No"], { title, placeHolder: dialog.message }, token);
    return picked === undefined ? { cancelled: true } : { confirmed: picked === "Yes" };
  }
  if (dialog.method === "select") {
    const value = await vscode.window.showQuickPick(dialog.options ?? [], { title }, token);
    return value === undefined ? { cancelled: true } : { value };
  }
  const value = await vscode.window.showInputBox({ title, value: dialog.prefill, placeHolder: dialog.placeholder }, token);
  return value === undefined ? { cancelled: true } : { value };
}

export class SessionTabs implements vscode.Disposable {
  private readonly panels = new Map<string, vscode.WebviewPanel>();
  private dialogQueue = Promise.resolve();

  constructor(private readonly extensionUri: vscode.Uri, private readonly output: vscode.OutputChannel) {}

  register(context: vscode.ExtensionContext, defaultFolder: () => string): void {
    const serializer: vscode.WebviewPanelSerializer = {
      deserializeWebviewPanel: async (panel, state: unknown) => {
        const saved = (state ?? {}) as Record<string, unknown>;
        const id = saved.sessionId ?? saved.sharedSessionId;
        if (isSessionId(id) && typeof saved.cwd === "string") {
          this.attach(getServiceUrl(), { id, cwd: saved.cwd, title: typeof saved.title === "string" ? saved.title : "Pi Session" }, panel);
          return;
        }
        await this.withService(async (url) => {
          if (typeof saved.sessionFile === "string") {
            const session = (await listSessions(url, AbortSignal.timeout(8_000))).find((item) => item.sessionFile === saved.sessionFile);
            if (!session) throw new Error("The saved Pi session file is unavailable.");
            this.attach(url, session, panel);
          } else {
            const session = await this.create(url, typeof saved.cwd === "string" ? saved.cwd : defaultFolder());
            this.attach(url, session, panel);
          }
        });
      },
    };
    context.subscriptions.push(
      this,
      vscode.window.registerWebviewPanelSerializer(VIEW_TYPE, serializer),
      vscode.window.registerWebviewPanelSerializer("piDoor.sharedSession", serializer),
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
          label: session.title, description: session.status, detail: session.cwd, session,
        })), { title: "Open Pi Session", matchOnDetail: true });
        if (picked) this.attach(url, picked.session);
      })),
    );
  }

  open(session: SessionSummary): void { this.attach(getServiceUrl(), session); }

  private create(url: URL, cwd: string): Promise<SessionSummary> {
    return webApi<SessionSummary>(new URL("api/sessions", url), { cwd }, AbortSignal.timeout(90_000));
  }

  private newSession(cwd: string): Promise<void> {
    return this.withService(async (url) => this.attach(url, await this.create(url, cwd)));
  }

  private async notify(title: string, failed: boolean): Promise<void> {
    if (!vscode.workspace.getConfiguration("piDoor").get("completionNotifications", true)) return;
    const status = failed ? "Сессия завершилась с ошибкой" : "Ответ готов";
    try {
      await sendDesktopNotification(title, status, this.extensionUri.fsPath, vscode.env.remoteName, (asset, error) => {
        this.output.appendLine(`[Pi Door] Notification ${asset} failed: ${errorMessage(error)}`);
      });
    } catch (error) {
      this.output.appendLine(`[Pi Door] Desktop notification failed: ${errorMessage(error)}`);
      const fallback = `${title} - ${status}`;
      if (failed) void vscode.window.showWarningMessage(fallback);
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

  private attach(url: URL, session: Pick<SessionSummary, "id" | "cwd" | "title">, restored?: vscode.WebviewPanel): void {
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
    const post = (message: HostToWebviewMessage) => {
      if (!signal.aborted) return panel.webview.postMessage(message);
    };
    const report = (error: unknown) => post({ type: "error", message: errorMessage(error) });
    const refreshTitle = async () => {
      try {
        const current = (await listSessions(url, signal)).find((item) => item.id === session.id);
        if (current && !signal.aborted) {
          panel.title = current.title;
          await post({ type: "persist_meta", cwd: current.cwd, title: current.title, sessionFile: current.sessionFile, sessionId: current.id });
        }
      } catch { /* The stream reports connection errors. */ }
    };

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
        if (signal.aborted || source.token.isCancellationRequested) return;
        await webApi(new URL("action", base), { type: "respond_dialog", id: dialog.id, response }, signal);
      }).catch((error) => { void report(error); }).finally(() => {
        if (dialogues.get(dialog.id) === source) dialogues.delete(dialog.id);
        source.dispose();
      });
    };

    let streaming = false;
    let failed = false;
    const connect = async (): Promise<void> => {
      let initialized = false;
      let reported = false;
      while (!signal.aborted) {
        try {
          const response = await fetch(new URL("events", base), { signal });
          if (response.status === 404) { await report("The shared session no longer exists."); return; }
          for await (const message of readWebEvents(response)) {
            if (message.type === "ui_dialog") { openDialog(message.dialog); continue; }
            if (message.type === "ui_dialog_closed") { closeDialog(message.id); continue; }
            if (message.type === "ui_notice") {
              if (message.level === "error") void vscode.window.showErrorMessage(message.message);
              else if (message.level === "warning") void vscode.window.showWarningMessage(message.message);
              else void vscode.window.showInformationMessage(message.message);
              continue;
            }
            if (message.type === "init") resetDialogs();
            await post(message);
            if (message.type === "init") {
              initialized = true;
              reported = false;
              void refreshTitle();
            }
            if (message.type === "rpc_event") {
              const event = message.event;
              if (event.type === "agent_start") failed = false;
              if (event.type === "message_end") {
                const result = event.message as { role?: string; stopReason?: string } | undefined;
                if (result?.role === "assistant") failed = result.stopReason === "error";
              }
              if (event.type === "agent_settled") {
                if (event.aborted !== true) void this.notify(panel.title, failed);
                void refreshTitle();
              }
            }
            if (message.type === "process_exit") return;
          }
          if (!reported && !signal.aborted) await report("Connection lost. Reconnecting to Pi Door Web…");
          reported = true;
        } catch (error) {
          if (!reported && !signal.aborted) await report(initialized ? "Connection lost. Reconnecting to Pi Door Web…" : error);
          reported = true;
        }
        if (!signal.aborted) await delay(1_000, undefined, { signal }).catch(() => {});
      }
    };

    const messages = panel.webview.onDidReceiveMessage(async (message: WebviewToHostMessage) => {
      try {
        switch (message.type) {
          case "ready":
            await post({ type: "persist_meta", cwd: session.cwd, title: panel.title, sessionId: session.id });
            if (!streaming) { streaming = true; void connect(); }
            return;
          case "copy_text": {
            const ok = await Promise.resolve(vscode.env.clipboard.writeText(message.text)).then(() => true, () => false);
            if (message.requestId !== undefined) await post({ type: "copy_result", requestId: message.requestId, ok });
            else if (!ok) await report("Unable to copy text.");
            return;
          }
          case "open_file":
            await openSessionFileLink(message.href, session.cwd, vscode.ViewColumn.Beside);
            return;
          case "save_markdown": {
            const target = await vscode.window.showSaveDialog({ defaultUri: vscode.Uri.joinPath(vscode.Uri.file(session.cwd), "pi-answer.md") });
            if (target) await vscode.workspace.fs.writeFile(target, new TextEncoder().encode(message.text));
            return;
          }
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
    panel.onDidDispose(() => {
      controller.abort();
      resetDialogs();
      messages.dispose();
      this.panels.delete(key);
    });
  }

  dispose(): void {
    for (const panel of this.panels.values()) panel.dispose();
  }
}
