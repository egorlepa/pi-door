import type { ServerEvent, SessionLifecycle } from "./protocol";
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
  lifecycle?: SessionLifecycle;
  archiveReason?: string;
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

export class WebApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly data?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export async function webApi<T>(url: URL | string, body?: unknown, signal?: AbortSignal): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, {
      signal,
      ...(body === undefined ? {} : {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
    });
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") throw error;
    throw new Error("Could not reach the Pi Door service. Check your connection and try again.");
  }
  const text = await response.text();
  let data: Record<string, unknown> | undefined;
  if (text) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        data = parsed as Record<string, unknown>;
      }
    } catch {
      // Fall back to HTTP status messaging for non-JSON responses (e.g. 413).
    }
  }
  if (!response.ok) {
    const message = typeof data?.error === "string" && data.error ? data.error : undefined;
    const textMessage = response.status === 413
      ? (message || "Message is too large to send.")
      : (message || `Request failed (${response.status}).`);
    throw new WebApiError(textMessage, response.status, data);
  }
  if (data === undefined) throw new Error("Unexpected response from the Pi Door service.");
  return data as T;
}

export async function* readWebEvents<T = ServerEvent>(response: Response): AsyncGenerator<T> {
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
