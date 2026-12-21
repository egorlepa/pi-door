export type ReconnectReason = "resume" | "online" | "stale" | "manual";

export interface EventSourceLike {
  readonly readyState: number;
  onopen: ((event: Event) => unknown) | null;
  onmessage: ((event: MessageEvent) => unknown) | null;
  onerror: ((event: Event) => unknown) | null;
  addEventListener(type: string, listener: EventListenerOrEventListenerObject): void;
  close(): void;
}

export interface ResilientEventSourceOptions {
  url: string | (() => string);
  eventNames?: readonly string[];
  onMessage: (event: MessageEvent) => void;
  onError?: (source: EventSourceLike) => void;
  onReconnect?: (reason: ReconnectReason) => void;
  staleTimeoutMs?: number;
  checkIntervalMs?: number;
  resumeCooldownMs?: number;
  createEventSource?: (url: string) => EventSourceLike;
  now?: () => number;
  targetWindow?: Pick<Window, "addEventListener" | "removeEventListener">;
  targetDocument?: Pick<Document, "visibilityState" | "addEventListener" | "removeEventListener">;
}

export interface ResilientEventSource {
  reconnect: () => void;
  pause: () => void;
  close: () => void;
}

const DEFAULT_STALE_TIMEOUT_MS = 45_000;
const DEFAULT_CHECK_INTERVAL_MS = 5_000;
const DEFAULT_RESUME_COOLDOWN_MS = 1_000;
const CLOSED_READY_STATE = 2;

export function openResilientEventSource(options: ResilientEventSourceOptions): ResilientEventSource {
  const {
    url,
    eventNames,
    onMessage,
    onError,
    onReconnect,
    staleTimeoutMs = DEFAULT_STALE_TIMEOUT_MS,
    checkIntervalMs = DEFAULT_CHECK_INTERVAL_MS,
    resumeCooldownMs = DEFAULT_RESUME_COOLDOWN_MS,
    createEventSource = (target) => new EventSource(target),
    now = () => Date.now(),
    targetWindow = typeof window === "undefined" ? undefined : window,
    targetDocument = typeof document === "undefined" ? undefined : document,
  } = options;

  let source: EventSourceLike | undefined;
  let closed = false;
  let paused = false;
  let connectedAt = 0;
  let lastActivity = now();

  const closeCurrent = () => {
    const current = source;
    source = undefined;
    current?.close();
  };

  const connect = (reason?: ReconnectReason) => {
    if (closed) return;
    closeCurrent();
    if (reason) onReconnect?.(reason);
    const timestamp = now();
    connectedAt = timestamp;
    lastActivity = timestamp;
    const targetUrl = typeof url === "function" ? url() : url;
    const current = createEventSource(targetUrl);
    source = current;
    const isCurrent = () => source === current && !closed && !paused;
    const markAlive = () => {
      if (isCurrent()) lastActivity = now();
    };
    const handleMessage = (event: MessageEvent) => {
      if (!isCurrent()) return;
      lastActivity = now();
      onMessage(event);
    };
    current.onopen = markAlive;
    current.addEventListener("ping", markAlive);
    current.onmessage = handleMessage;
    if (eventNames) {
      for (const name of eventNames) {
        current.addEventListener(name, (event) => handleMessage(event as MessageEvent));
      }
    }
    current.onerror = () => {
      if (!isCurrent()) return;
      onError?.(current);
    };
  };

  const reconnectOnWake = (reason: "resume" | "online") => {
    if (closed || paused) return;
    if (source && source.readyState !== CLOSED_READY_STATE && now() - connectedAt < resumeCooldownMs) return;
    connect(reason);
  };

  const onVisibilityChange = () => {
    if (targetDocument?.visibilityState === "visible") reconnectOnWake("resume");
  };
  const onPageShow = (event: Event) => {
    if ((event as PageTransitionEvent).persisted) reconnectOnWake("resume");
  };
  const onOnline = () => {
    reconnectOnWake("online");
  };

  targetDocument?.addEventListener("visibilitychange", onVisibilityChange);
  targetWindow?.addEventListener("pageshow", onPageShow);
  targetWindow?.addEventListener("online", onOnline);

  const watchdog = setInterval(() => {
    if (closed || paused) return;
    if (targetDocument?.visibilityState === "hidden") return;
    if (!source || source.readyState === CLOSED_READY_STATE) return;
    if (now() - lastActivity >= staleTimeoutMs) connect("stale");
  }, checkIntervalMs);

  connect();

  return {
    reconnect() {
      if (closed) return;
      paused = false;
      connect("manual");
    },
    pause() {
      if (closed) return;
      paused = true;
      closeCurrent();
    },
    close() {
      if (closed) return;
      closed = true;
      clearInterval(watchdog);
      targetDocument?.removeEventListener("visibilitychange", onVisibilityChange);
      targetWindow?.removeEventListener("pageshow", onPageShow);
      targetWindow?.removeEventListener("online", onOnline);
      closeCurrent();
    },
  };
}
