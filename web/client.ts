import type { HostToWebviewMessage } from "../vscode/src/protocol";
export interface SessionRecord {
  id: string;
  cwd: string;
  createdAt: number;
  updatedAt?: number;
  sessionFile?: string;
}

export function isSessionId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

export interface SessionSummary extends SessionRecord {
  title: string;
  updatedAt: number;
  status: "saved" | "idle" | "running" | "stopped";
}

export interface FolderEntry {
  name: string;
  path: string;
}

export interface FolderListing {
  path: string;
  ancestors: FolderEntry[];
  directories: FolderEntry[];
  truncated: boolean;
}

export async function webApi<T>(url: URL | string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch(url, {
    signal,
    ...(body === undefined ? {} : {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status}).`);
  return data as T;
}

export async function* readWebEvents<T = HostToWebviewMessage>(response: Response): AsyncGenerator<T> {
  if (!response.ok || !response.body) throw new Error(`Unable to connect to the session (${response.status}).`);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      let boundary: number;
      while ((boundary = buffer.indexOf("\n\n")) >= 0) {
        const event = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        if (event.startsWith("data: ")) yield JSON.parse(event.slice(6)) as T;
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
