import { createContext } from "preact";
import { useContext } from "preact/hooks";
import type { SessionCommand, SessionUiMessage } from "../shared/protocol";

export interface SessionClient {
  send(command: SessionCommand): void;
  onMessage(handler: (message: SessionUiMessage) => void): () => void;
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
