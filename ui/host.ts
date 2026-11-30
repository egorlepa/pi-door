import type { HostToWebviewMessage, WebviewToHostMessage } from "../shared/protocol";

export interface ResolvedHostFiles {
  files: File[];
  errors?: string[];
}

export interface HostBridge {
  send(message: WebviewToHostMessage): void;
  onMessage(handler: (message: HostToWebviewMessage) => void): () => void;
  resolveClipboardFiles?(): Promise<ResolvedHostFiles>;
}

let bridge: HostBridge | undefined;

export function configureHostBridge(host: HostBridge): void {
  bridge = host;
}

export function getHostBridge(): HostBridge {
  if (!bridge) throw new Error("Chat host is unavailable.");
  return bridge;
}
