import type { HostToWebviewMessage, WebviewToHostMessage } from "../protocol";

export interface HostBridge {
  kind: "browser" | "vscode";
  send(message: WebviewToHostMessage): void;
  setState?(state: unknown): void;
  onMessage(handler: (message: HostToWebviewMessage) => void): () => void;
}

let bridge: HostBridge | undefined;

export function configureHostBridge(host: HostBridge): void {
  bridge = host;
}

export function getHostBridge(): HostBridge {
  if (!bridge) throw new Error("Chat host is unavailable.");
  return bridge;
}
