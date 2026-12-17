import { mountSessionList, type SessionListData } from "../../../ui/session-list";

declare function acquireVsCodeApi(): {
  postMessage(message: { type: "ready" } | { type: "open"; id: string } | { type: "archive"; id: string }): void;
};

const vscode = acquireVsCodeApi();
const root = document.getElementById("root")!;
window.addEventListener("message", (event: MessageEvent<SessionListData & { type: string }>) => {
  if (event.data?.type === "sessions") {
    mountSessionList(root, {
      ...event.data,
      open: (id) => vscode.postMessage({ type: "open", id }),
      archive: (item) => vscode.postMessage({ type: "archive", id: item.id }),
    });
  }
});
vscode.postMessage({ type: "ready" });
