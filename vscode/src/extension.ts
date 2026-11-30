import * as os from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import * as vscode from "vscode";
import { readWebEvents, type SessionSummary } from "../../shared/client";
import { getServiceUrl, listSessions, SessionTabs } from "./shared-web";
import { SessionsWebviewProvider } from "./sidebar";

function getWorkspaceCwd(): string | undefined {
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel("Pi Door");
  const tabs = new SessionTabs(context.extensionUri, output);
  const controller = new AbortController();
  const { signal } = controller;
  let listing = 0;
  let latest: SessionSummary[] = [];

  const refresh = async () => {
    const id = ++listing;
    try {
      const sessions = await listSessions(getServiceUrl(), AbortSignal.any([signal, AbortSignal.timeout(8_000)]));
      if (id === listing && !signal.aborted) sidebar.update(latest = sessions);
    } catch {
      if (id === listing && !signal.aborted) sidebar.update(latest, "Pi Door service unavailable");
    }
  };
  const sidebar = new SessionsWebviewProvider(context.extensionUri, getWorkspaceCwd, (session) => tabs.open(session), () => void refresh());
  tabs.register(context, () => getWorkspaceCwd() ?? os.homedir());
  context.subscriptions.push(
    output,
    { dispose: () => controller.abort() },
    vscode.window.registerWebviewViewProvider("piDoor.sessions", sidebar, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => sidebar.render()),
    vscode.commands.registerCommand("piDoor.refreshSessions", refresh),
  );
  void watchCatalogue(signal, refresh);
}

async function watchCatalogue(signal: AbortSignal, refresh: () => Promise<void>): Promise<void> {
  while (!signal.aborted) {
    try {
      const response = await fetch(new URL("api/sessions/events", getServiceUrl()), { signal });
      for await (const _ of readWebEvents<{ changed: boolean }>(response)) void refresh();
    } catch { if (!signal.aborted) await refresh(); }
    if (!signal.aborted) await delay(2_000, undefined, { signal }).catch(() => {});
  }
}
