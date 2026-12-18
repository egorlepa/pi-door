import { createContext } from "preact";
import { useContext } from "preact/hooks";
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

export const HostBridgeContext = createContext<HostBridge | undefined>(undefined);
export const ViewActiveContext = createContext(true);

let bridge: HostBridge | undefined;

export function configureHostBridge(host: HostBridge): void {
  bridge = host;
}

export function getHostBridge(): HostBridge {
  if (!bridge) throw new Error("Chat host is unavailable.");
  return bridge;
}

export function useHostBridge(): HostBridge {
  return useContext(HostBridgeContext) ?? getHostBridge();
}

export function useViewActive(): boolean {
  return useContext(ViewActiveContext);
}
