import { describe, expect, test } from "bun:test";
import { openResilientEventSource, type EventSourceLike, type ReconnectReason } from "./sse";

class FakeEventSource implements EventSourceLike {
  readyState = 0;
  onopen: ((event: Event) => unknown) | null = null;
  onmessage: ((event: MessageEvent) => unknown) | null = null;
  onerror: ((event: Event) => unknown) | null = null;
  closed = false;
  private listeners = new Map<string, Array<(event: Event) => void>>();

  constructor(readonly url: string) {}

  addEventListener(type: string, listener: EventListenerOrEventListenerObject): void {
    const fn = typeof listener === "function" ? listener : (ev: Event) => listener.handleEvent(ev);
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  close(): void {
    this.closed = true;
    this.readyState = 2;
  }

  emitOpen(): void {
    this.readyState = 1;
    this.onopen?.(new Event("open"));
  }

  emitNamed(type: string, data = ""): void {
    const ev = new MessageEvent(type, { data });
    for (const fn of this.listeners.get(type) ?? []) fn(ev);
  }

  emitError(nextReadyState: 0 | 2): void {
    this.readyState = nextReadyState;
    this.onerror?.(new Event("error"));
  }
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("openResilientEventSource", () => {
  test("retries CLOSED EventSource with backoff and resets backoff after open", async () => {
    const created: FakeEventSource[] = [];
    const reasons: ReconnectReason[] = [];
    let openCount = 0;

    const es = openResilientEventSource({
      url: "/api/sessions/s1/events",
      eventNames: ["snapshot", "session"],
      closedRetryInitialMs: 25,
      closedRetryMaxMs: 60,
      checkIntervalMs: 10_000,
      createEventSource: (url) => {
        const fake = new FakeEventSource(url);
        created.push(fake);
        return fake;
      },
      onOpen: () => { openCount++; },
      onMessage: () => {},
      onReconnect: (reason) => { reasons.push(reason); },
    });

    try {
      expect(created.length).toBe(1);
      // Initial CONNECTING handshake is not yet considered disconnected.
      expect(es.isDisconnected()).toBe(false);

      // Simulate 503/502 while peer node restarts -> browser sets readyState=CLOSED.
      created[0]!.emitError(2);
      expect(es.isDisconnected()).toBe(true);
      expect(es.readyState()).toBe(2);

      // First retry fires after ~25ms.
      await wait(45);
      expect(created.length).toBe(2);
      expect(reasons).toEqual(["closed"]);

      // Fail again with CLOSED -> next retry backs off to 50ms.
      created[1]!.emitError(2);
      await wait(25);
      expect(created.length).toBe(2);
      await wait(45);
      expect(created.length).toBe(3);
      expect(reasons).toEqual(["closed", "closed"]);

      // Peer comes back online -> EventSource opens cleanly.
      created[2]!.emitOpen();
      expect(openCount).toBe(1);
      expect(es.isDisconnected()).toBe(false);
      expect(es.readyState()).toBe(1);

      // Subsequent CLOSED should use initial 25ms backoff again (not 60ms).
      created[2]!.emitError(2);
      await wait(45);
      expect(created.length).toBe(4);
    } finally {
      es.close();
    }
  });

  test("pause cancels scheduled CLOSED retries (e.g. 404 not found)", async () => {
    const created: FakeEventSource[] = [];
    const es = openResilientEventSource({
      url: "/api/sessions/missing/events",
      closedRetryInitialMs: 20,
      closedRetryMaxMs: 40,
      checkIntervalMs: 10_000,
      createEventSource: (url) => {
        const fake = new FakeEventSource(url);
        created.push(fake);
        return fake;
      },
      onMessage: () => {},
    });

    try {
      created[0]!.emitError(2);
      es.pause();
      await wait(50);
      expect(created.length).toBe(1);
    } finally {
      es.close();
    }
  });

  test("tracks errored CONNECTING state, manual reconnect, and idleMs", () => {
    let clock = 1_000;
    const created: FakeEventSource[] = [];
    const es = openResilientEventSource({
      url: "/api/sessions/s1/events",
      eventNames: ["session"],
      now: () => clock,
      closedRetryInitialMs: 10_000,
      checkIntervalMs: 60_000,
      createEventSource: (url) => {
        const fake = new FakeEventSource(url);
        created.push(fake);
        return fake;
      },
      onMessage: () => {},
    });

    try {
      created[0]!.emitOpen();
      clock = 12_000;
      expect(es.idleMs()).toBe(11_000);

      // Ping resets idle timer.
      created[0]!.emitNamed("ping");
      expect(es.idleMs()).toBe(0);

      // Transient error keeps readyState=0 (browser native retry), marked disconnected.
      created[0]!.emitError(0);
      expect(es.isDisconnected()).toBe(true);

      // Manual reconnect immediately opens a fresh stream.
      es.reconnect();
      expect(created.length).toBe(2);
      expect(created[0]!.closed).toBe(true);
      expect(es.isDisconnected()).toBe(false);
    } finally {
      es.close();
    }
  });
});
