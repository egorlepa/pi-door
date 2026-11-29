import type { HostToWebviewMessage } from "../protocol";
import { mountChat } from "./index";

declare function acquireVsCodeApi(): {
  postMessage(message: unknown): void;
  setState(state: unknown): void;
};

const root = document.getElementById("app");
if (root) {
  const api = acquireVsCodeApi();
  mountChat(root, {
    kind: "vscode",
    send: (message) => api.postMessage(message),
    setState: (state) => api.setState(state),
    onMessage(handler) {
      const listener = (event: MessageEvent) => {
        if (event.data && typeof event.data === "object") handler(event.data as HostToWebviewMessage);
      };
      window.addEventListener("message", listener);
      return () => window.removeEventListener("message", listener);
    },
  });
}
