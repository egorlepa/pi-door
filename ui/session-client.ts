import { createContext } from "preact";
import { useContext } from "preact/hooks";
import type { SessionAction, SessionUiMessage } from "../shared/protocol";

export type SessionUiAction = Exclude<SessionAction, { type: "respond_dialog" }>;

export interface SessionClient {
  sendAction(action: SessionUiAction): void;
  archive?(options?: { reason?: string; force?: boolean }): void;
  reopen?(): void;
  openFile?(href: string): void;
  openSubagent?(subagentId: string): void;
  openParent?(): void;
  onMessage(listener: (message: SessionUiMessage) => void): () => void;
}

export const SessionClientContext = createContext<SessionClient | undefined>(undefined);
export const ViewActiveContext = createContext(true);

export function useSessionClient(): SessionClient {
  const client = useContext(SessionClientContext);
  if (!client) throw new Error("Session client is unavailable.");
  return client;
}

export function useViewActive(): boolean {
  return useContext(ViewActiveContext);
}
