import { randomClientId } from "../../../shared/client-id";
import type { HostToWebviewMessage } from "../../../shared/protocol";
import type { ResolvedHostFiles } from "../../../ui/host";
import { mountChat } from "../../../ui/index";

interface ReadFilePayload {
  name: string;
  mimeType: string;
  data: string;
}

type VsCodeWebviewMessage =
  | HostToWebviewMessage
  | { type: "persist_meta"; sessionFile?: string; cwd: string; title: string; sessionId?: string }
  | { type: "read_files_result"; requestId: string; files: ReadFilePayload[]; errors?: string[] };

declare function acquireVsCodeApi(): {
  postMessage(message: unknown): void;
  setState(state: unknown): void;
};

const READ_FILES_TIMEOUT_MS = 10_000;

function base64ToFile(payload: ReadFilePayload): File {
  const binary = atob(payload.data);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new File([bytes], payload.name, { type: payload.mimeType });
}

const root = document.getElementById("app");
if (root) {
  const api = acquireVsCodeApi();
  const pendingReads = new Map<string, { resolve: (result: ResolvedHostFiles) => void; timer: number }>();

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
      return;
    }
    if (msg.type === "read_files_result") {
      const pending = pendingReads.get(msg.requestId);
      if (!pending) return;
      pendingReads.delete(msg.requestId);
      window.clearTimeout(pending.timer);
      pending.resolve({
        files: msg.files.map(base64ToFile),
        errors: msg.errors,
      });
    }
  });

  mountChat(root, {
    send: (message) => api.postMessage(message),
    onMessage(handler) {
      const listener = (event: MessageEvent) => {
        if (!event.data || typeof event.data !== "object") return;
        const msg = event.data as VsCodeWebviewMessage;
        if (msg.type === "persist_meta" || msg.type === "read_files_result") return;
        handler(msg);
      };
      window.addEventListener("message", listener);
      return () => window.removeEventListener("message", listener);
    },
    resolveClipboardFiles() {
      const requestId = randomClientId();
      return new Promise<ResolvedHostFiles>((resolve, reject) => {
        const timer = window.setTimeout(() => {
          pendingReads.delete(requestId);
          reject(new Error("Timed out reading clipboard files from VS Code."));
        }, READ_FILES_TIMEOUT_MS);
        pendingReads.set(requestId, { resolve, timer });
        api.postMessage({ type: "read_clipboard_files", requestId });
      });
    },
  });
}
