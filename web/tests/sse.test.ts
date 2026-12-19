import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startWeb } from "../server";
import { getSessionDirForCwd } from "../sessions";
import { openResilientEventSource, type EventSourceLike, type ReconnectReason } from "../sse";

class FakeEventSource implements EventSourceLike {
  readyState = 0;
  closed = false;
  onopen: ((event: Event) => unknown) | null = null;
  onmessage: ((event: MessageEvent) => unknown) | null = null;
  onerror: ((event: Event) => unknown) | null = null;
  private listeners = new Map<string, Set<EventListenerOrEventListenerObject>>();

  constructor(readonly url: string) {}

  addEventListener(type: string, listener: EventListenerOrEventListenerObject): void {
    let set = this.listeners.get(type);
    if (!set) this.listeners.set(type, set = new Set());
    set.add(listener);
  }

  open(): void {
    this.readyState = 1;
    this.onopen?.(new Event("open"));
  }

  emitPing(): void {
    const event = new Event("ping");
    for (const listener of this.listeners.get("ping") ?? []) {
      if (typeof listener === "function") listener(event);
      else listener.handleEvent(event);
    }
  }

  emitMessage(data: string): void {
    this.onmessage?.(new MessageEvent("message", { data }));
  }

  emitError(closed = false): void {
    this.readyState = closed ? 2 : 0;
    this.onerror?.(new Event("error"));
  }

  close(): void {
    this.closed = true;
    this.readyState = 2;
  }
}

class FakeTarget {
  private listeners = new Map<string, Set<EventListenerOrEventListenerObject>>();
  visibilityState: DocumentVisibilityState = "visible";

  addEventListener(type: string, listener: EventListenerOrEventListenerObject): void {
    let set = this.listeners.get(type);
    if (!set) this.listeners.set(type, set = new Set());
    set.add(listener);
  }

  removeEventListener(type: string, listener: EventListenerOrEventListenerObject): void {
    this.listeners.get(type)?.delete(listener);
  }

  dispatch(type: string, event: Event = new Event(type)): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) {
      if (typeof listener === "function") listener(event);
      else listener.handleEvent(event);
    }
  }

  listenerCount(type: string): number {
    return this.listeners.get(type)?.size ?? 0;
  }
}

test("resilient SSE keeps alive on ping, reconnects when stale, and ignores hidden or closed sources", async () => {
  let clock = 1_000;
  const sources: FakeEventSource[] = [];
  const reasons: ReconnectReason[] = [];
  const messages: string[] = [];
  const doc = new FakeTarget();
  const win = new FakeTarget();

  const stream = openResilientEventSource({
    url: "/api/sessions/test/events",
    onMessage: (event) => { messages.push(String(event.data)); },
    onReconnect: (reason) => { reasons.push(reason); },
    staleTimeoutMs: 60,
    checkIntervalMs: 15,
    resumeCooldownMs: 50,
    now: () => clock,
    targetDocument: doc as unknown as Document,
    targetWindow: win as unknown as Window,
    createEventSource: (url) => {
      const next = new FakeEventSource(url);
      sources.push(next);
      return next;
    },
  });

  try {
    expect(sources).toHaveLength(1);
    sources[0].open();

    // Regular ping events prevent stale reconnects.
    clock += 40;
    sources[0].emitPing();
    clock += 40;
    await Bun.sleep(30);
    expect(sources).toHaveLength(1);

    // Silence while hidden does not churn connections.
    doc.visibilityState = "hidden";
    clock += 100;
    await Bun.sleep(30);
    expect(sources).toHaveLength(1);

    // Returning to visible reconnects immediately and closes the old source.
    doc.visibilityState = "visible";
    doc.dispatch("visibilitychange");
    expect(sources).toHaveLength(2);
    expect(sources[0].closed).toBe(true);
    expect(reasons).toEqual(["resume"]);

    // Simultaneous pageshow/online bursts within cooldown are coalesced.
    const persisted = new Event("pageshow") as Event & { persisted: boolean };
    persisted.persisted = true;
    win.dispatch("pageshow", persisted);
    win.dispatch("online");
    expect(sources).toHaveLength(2);

    // Messages from the closed old source are ignored.
    sources[0].emitMessage("stale");
    sources[1].emitMessage("fresh");
    expect(messages).toEqual(["fresh"]);

    // Watchdog reconnects a visible open source after staleTimeoutMs of silence.
    sources[1].open();
    clock += 100;
    await Bun.sleep(35);
    expect(sources).toHaveLength(3);
    expect(reasons).toEqual(["resume", "stale"]);

    // Watchdog does not hammer a permanently CLOSED source.
    sources[2].emitError(true);
    clock += 200;
    await Bun.sleep(35);
    expect(sources).toHaveLength(3);

    // Online event after cooldown recovers even from CLOSED.
    win.dispatch("online");
    expect(sources).toHaveLength(4);
    expect(reasons).toEqual(["resume", "stale", "online"]);

    // pause() suppresses automatic wake reconnects, while manual reconnect() resumes immediately.
    stream.pause();
    expect(sources[3].closed).toBe(true);
    clock += 200;
    doc.dispatch("visibilitychange");
    win.dispatch("online");
    expect(sources).toHaveLength(4);

    stream.reconnect();
    expect(sources).toHaveLength(5);
    expect(reasons).toEqual(["resume", "stale", "online", "manual"]);
  } finally {
    stream.close();
  }

  expect(sources[4].closed).toBe(true);
  expect(doc.listenerCount("visibilitychange")).toBe(0);
  expect(win.listenerCount("pageshow")).toBe(0);
  expect(win.listenerCount("online")).toBe(0);
});

test("server emits named ping heartbeats alongside data events", async () => {
  const web = await startWeb({ port: 0, heartbeatIntervalMs: 30 });
  const rawController = new AbortController();
  try {
    const rawResponse = await fetch(`${web.url}/api/sessions/events`, { signal: rawController.signal });
    expect(rawResponse.ok).toBe(true);
    const reader = rawResponse.body!.getReader();
    const decoder = new TextDecoder();
    let raw = "";
    const deadline = Date.now() + 2_000;
    while (!raw.includes("event: ping\ndata: \n\n") && Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      raw += decoder.decode(value, { stream: true });
    }
    rawController.abort();
    await reader.cancel().catch(() => {});
    expect(raw).toMatch(/data: \{"changed":true,"revision":\d+\}\n\n/);
    expect(raw).toContain("event: ping\ndata: \n\n");
  } finally {
    rawController.abort();
    await web.close();
  }
});

test("server delivers initial SSE payload larger than 5 MiB without disconnecting (raw and gzip)", async () => {
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const temp = await mkdtemp(join(tmpdir(), "pi-door-sse-large-"));
  const agentDir = join(temp, "agent");
  const cwd = join(temp, "repo");
  const sessionId = "large-sse-session";
  process.env.PI_CODING_AGENT_DIR = agentDir;
  let web: Awaited<ReturnType<typeof startWeb>> | undefined;
  try {
    await mkdir(cwd, { recursive: true });
    const sessionDir = getSessionDirForCwd(cwd);
    await mkdir(sessionDir, { recursive: true });
    const sessionFile = join(sessionDir, `${sessionId}.jsonl`);
    // Incompressible payload > 4 MiB even after gzip compression.
    const bigText = randomBytes(4 * 1024 * 1024 + 512 * 1024).toString("base64");
    const lines = [
      JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp: "2026-01-01T00:00:00.000Z", cwd }),
      JSON.stringify({ type: "message", id: "m1", parentId: null, timestamp: "2026-01-01T00:00:01.000Z", message: { role: "user", content: [{ type: "text", text: bigText }], timestamp: 1700000000000 } }),
      JSON.stringify({ type: "custom", customType: "pi-door:lifecycle", data: { state: "archived", by: "user", at: 1700000001000 }, id: "lc1", parentId: "m1", timestamp: "2026-01-01T00:00:02.000Z" }),
    ];
    await writeFile(sessionFile, `${lines.join("\n")}\n`, "utf8");

    web = await startWeb({ port: 0, heartbeatIntervalMs: 60_000 });
    for (const encoding of ["identity", "gzip"] as const) {
      const controller = new AbortController();
      try {
        const response = await fetch(`${web.url}/api/sessions/${sessionId}/events`, {
          headers: { "Accept-Encoding": encoding },
          signal: controller.signal,
        });
        expect(response.ok).toBe(true);
        if (encoding === "gzip") expect(response.headers.get("content-encoding")).toBe("gzip");
        else expect(response.headers.get("content-encoding")).toBeNull();

        const reader = response.body!.getReader();
        const decoder = new TextDecoder();
        let raw = "";
        let eventTypes: string[] = [];
        const deadline = Date.now() + 15_000;
        while (eventTypes.length < 2 && Date.now() < deadline) {
          const { value, done } = await reader.read();
          if (done) break;
          raw += decoder.decode(value, { stream: true });
          const frames = raw.split("\n\n");
          raw = frames.pop() ?? "";
          for (const frame of frames) {
            const dataLine = frame.split("\n").find((line) => line.startsWith("data: "));
            if (!dataLine) continue;
            const parsed = JSON.parse(dataLine.slice(6)) as { type?: string };
            if (parsed.type) eventTypes.push(parsed.type);
          }
        }
        expect(eventTypes).toEqual(["init", "session_meta"]);
      } finally {
        controller.abort();
      }
    }
  } finally {
    await web?.close();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(temp, { recursive: true, force: true });
  }
}, 30_000);
