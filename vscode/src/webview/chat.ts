import type { HostToWebviewMessage } from "../../../shared/protocol";
import { mountChat } from "../../../ui/index";

type VsCodeWebviewMessage =
  | HostToWebviewMessage
  | { type: "persist_meta"; sessionFile?: string; cwd: string; title: string; sessionId?: string };

declare function acquireVsCodeApi(): {
  postMessage(message: unknown): void;
  setState(state: unknown): void;
};

const root = document.getElementById("app");
if (root) {
  const api = acquireVsCodeApi();
  window.addEventListener("message", (event: MessageEvent) => {
    if (!event.data || typeof event.data !== "object") return;
    const msg = event.data as VsCodeWebviewMessage;
    if (msg.type === "persist_meta") {
      api.setState({
        sessionFile: msg.sessionFile,
        cwd: msg.cwd,
        title: msg.title,
        ...(msg.sessionId ? { sessionId: msg.sessionId } : {}),
      });
    }
  });
  mountChat(root, {
    send: (message) => api.postMessage(message),
    onMessage(handler) {
      const listener = (event: MessageEvent) => {
        if (!event.data || typeof event.data !== "object") return;
        const msg = event.data as VsCodeWebviewMessage;
        if (msg.type === "persist_meta") return;
        handler(msg);
      };
      window.addEventListener("message", listener);
      return () => window.removeEventListener("message", listener);
    },
  });
}
