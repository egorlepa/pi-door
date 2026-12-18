import * as crypto from "node:crypto";
import * as vscode from "vscode";
import { resolveFileLink } from "./file-links";

function createNonce(): string {
  return crypto.randomBytes(16).toString("hex");
}

export function getWebviewHtml(
  webview: vscode.Webview,
  extensionUri: vscode.Uri,
): string {
  const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, "dist", "webview.js"));
  const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, "dist", "webview.css"));
  const nonce = createNonce();

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} data:; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';" />
  <link href="${styleUri}" rel="stylesheet" />
  <title>Pi Door</title>
</head>
<body>
  <div id="app"></div>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
}

const EXTERNAL_LINK_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);

export async function openExternalLink(href: string): Promise<void> {
  if (typeof href !== "string") return;
  let url: URL;
  try {
    url = new URL(href.trim());
  } catch {
    return;
  }
  if (!EXTERNAL_LINK_PROTOCOLS.has(url.protocol)) return;
  await vscode.env.openExternal(vscode.Uri.parse(url.href));
}

export async function openSessionFileLink(href: string, cwd: string, viewColumn: vscode.ViewColumn): Promise<void> {
  if (typeof href !== "string" || !href.trim()) return;
  const workspaceDirs = (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri.fsPath);
  const resolved = await resolveFileLink(href, [cwd, ...workspaceDirs]);
  if (!resolved) {
    void vscode.window.showWarningMessage(`File not found: ${href.slice(0, 200)}`);
    return;
  }

  const uri = vscode.Uri.file(resolved.resolvedPath);
  if (resolved.isDirectory) {
    await vscode.commands.executeCommand("revealInExplorer", uri);
    return;
  }

  if (resolved.startLine !== undefined) {
    const doc = await vscode.workspace.openTextDocument(uri);
    const maxLine = Math.max(1, doc.lineCount);
    const startLineIdx = Math.min(resolved.startLine, maxLine) - 1;
    const startLineText = doc.lineAt(startLineIdx);
    const startColIdx = resolved.startCol !== undefined
      ? Math.min(Math.max(0, resolved.startCol - 1), startLineText.text.length)
      : 0;
    const startPos = new vscode.Position(startLineIdx, startColIdx);

    let endPos = startPos;
    if (resolved.endLine !== undefined) {
      const endLineIdx = Math.min(resolved.endLine, maxLine) - 1;
      const endLineText = doc.lineAt(endLineIdx);
      const endColIdx = resolved.endCol !== undefined
        ? Math.min(Math.max(0, resolved.endCol - 1), endLineText.text.length)
        : endLineText.text.length;
      endPos = new vscode.Position(endLineIdx, endColIdx);
    }

    await vscode.window.showTextDocument(doc, {
      viewColumn,
      selection: new vscode.Range(startPos, endPos),
      preview: true,
    });
    return;
  }

  await vscode.commands.executeCommand("vscode.open", uri, {
    viewColumn,
    preview: true,
  });
}
