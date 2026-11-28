import * as os from "node:os";
import * as vscode from "vscode";
import { SessionTabManager } from "./panel";
import { SessionsWebviewProvider } from "./sidebar";

let tabManager: SessionTabManager | undefined;
let outputChannel: vscode.OutputChannel | undefined;

function getWorkspaceCwd(): string | undefined {
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

export function activate(context: vscode.ExtensionContext): void {
  const output = outputChannel = vscode.window.createOutputChannel("Pi Door");
  let sidebarProvider: SessionsWebviewProvider | undefined;

  const tabs = tabManager = new SessionTabManager(context.extensionUri, output, () => {
    sidebarProvider?.refresh();
  });

  sidebarProvider = new SessionsWebviewProvider(
    () => getWorkspaceCwd(),
    () => tabs.getLiveSessions(),
    (sessionFile, title) => {
      const cwd = getWorkspaceCwd() ?? os.homedir();
      tabs.openExistingSession(cwd, sessionFile, title);
    },
  );

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider("piDoor.sessions", sidebarProvider, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.window.registerWebviewPanelSerializer("piDoor.session", {
      async deserializeWebviewPanel(webviewPanel: vscode.WebviewPanel, state: unknown) {
        const fallbackCwd = getWorkspaceCwd() ?? os.homedir();
        tabs.restorePanel(webviewPanel, state, fallbackCwd);
      },
    }),
    vscode.commands.registerCommand("piDoor.newSession", () => {
      const cwd = getWorkspaceCwd() ?? os.homedir();
      tabs.openNewSession(cwd);
    }),
    vscode.commands.registerCommand("piDoor.refreshSessions", () => {
      sidebarProvider?.refresh();
    }),
    vscode.commands.registerCommand(
      "piDoor.openSession",
      (sessionFile?: string, title?: string) => {
        if (!sessionFile) return;
        const cwd = getWorkspaceCwd() ?? os.homedir();
        tabs.openExistingSession(cwd, sessionFile, title);
      },
    ),
  );
}

export async function deactivate(): Promise<void> {
  const tabs = tabManager;
  const output = outputChannel;
  tabManager = undefined;
  outputChannel = undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (tabs) {
      await Promise.race([
        tabs.disposeAll(),
        new Promise<void>((resolve) => { timer = setTimeout(resolve, 6000); }),
      ]);
    }
  } finally {
    clearTimeout(timer);
    output?.dispose();
  }
}
