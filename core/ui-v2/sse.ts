export type ReconnectReason = "resume" | "online" | "stale" | "closed" | "manual";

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
  onOpen?: () => void;
  onMessage: (event: MessageEvent) => void;
  onError?: (source: EventSourceLike) => void;
  onReconnect?: (reason: ReconnectReason) => void;
  staleTimeoutMs?: number;
  checkIntervalMs?: number;
  resumeCooldownMs?: number;
  closedRetryInitialMs?: number;
  closedRetryMaxMs?: number;
  createEventSource?: (url: string) => EventSourceLike;
  now?: () => number;
  targetWindow?: Pick<Window, "addEventListener" | "removeEventListener">;
  targetDocument?: Pick<Document, "visibilityState" | "addEventListener" | "removeEventListener">;
}

export interface ResilientEventSource {
  reconnect: () => void;
  pause: () => void;
  close: () => void;
  readyState: () => number;
  isDisconnected: () => boolean;
  idleMs: () => number;
}

const DEFAULT_STALE_TIMEOUT_MS = 45_000;
const DEFAULT_CHECK_INTERVAL_MS = 5_000;
const DEFAULT_RESUME_COOLDOWN_MS = 1_000;
const DEFAULT_CLOSED_RETRY_INITIAL_MS = 2_000;
const DEFAULT_CLOSED_RETRY_MAX_MS = 15_000;
const CONNECTING_READY_STATE = 0;
const CLOSED_READY_STATE = 2;

export function openResilientEventSource(options: ResilientEventSourceOptions): ResilientEventSource {
  const {
    url,
    eventNames,
    onOpen,
    onMessage,
    onError,
    onReconnect,
    staleTimeoutMs = DEFAULT_STALE_TIMEOUT_MS,
    checkIntervalMs = DEFAULT_CHECK_INTERVAL_MS,
    resumeCooldownMs = DEFAULT_RESUME_COOLDOWN_MS,
    closedRetryInitialMs = DEFAULT_CLOSED_RETRY_INITIAL_MS,
    closedRetryMaxMs = DEFAULT_CLOSED_RETRY_MAX_MS,
    createEventSource = (target) => new EventSource(target),
    now = () => Date.now(),
    targetWindow = typeof window === "undefined" ? undefined : window,
    targetDocument = typeof document === "undefined" ? undefined : document,
  } = options;

  let source: EventSourceLike | undefined;
  let closed = false;
  let paused = false;
  let hasError = false;
  let connectedAt = 0;
  let lastActivity = now();
  let closedRetryDelayMs = closedRetryInitialMs;
  let closedRetryTimer: ReturnType<typeof setTimeout> | undefined;

  const clearClosedRetry = () => {
    if (closedRetryTimer !== undefined) {
      clearTimeout(closedRetryTimer);
      closedRetryTimer = undefined;
    }
  };

  const closeCurrent = () => {
    const current = source;
    source = undefined;
    current?.close();
  };

  const scheduleClosedRetry = () => {
    if (closed || paused || closedRetryTimer !== undefined) return;
    const delay = closedRetryDelayMs;
    closedRetryDelayMs = Math.min(closedRetryDelayMs * 2, closedRetryMaxMs);
    closedRetryTimer = setTimeout(() => {
      closedRetryTimer = undefined;
      if (closed || paused) return;
      if (targetDocument?.visibilityState === "hidden") return;
      connect("closed");
    }, delay);
  };

  const connect = (reason?: ReconnectReason) => {
    if (closed) return;
    clearClosedRetry();
    if (reason === "manual" || reason === "online" || reason === "resume") {
      closedRetryDelayMs = closedRetryInitialMs;
    }
    closeCurrent();
    hasError = false;
    if (reason) onReconnect?.(reason);
    const timestamp = now();
    connectedAt = timestamp;
    lastActivity = timestamp;
    const targetUrl = typeof url === "function" ? url() : url;
    const current = createEventSource(targetUrl);
    source = current;
    const isCurrent = () => source === current && !closed && !paused;
    const markAlive = () => {
      if (!isCurrent()) return;
      hasError = false;
      closedRetryDelayMs = closedRetryInitialMs;
      clearClosedRetry();
      lastActivity = now();
    };
    const handleMessage = (event: MessageEvent) => {
      if (!isCurrent()) return;
      markAlive();
      onMessage(event);
    };
    current.onopen = () => {
      if (!isCurrent()) return;
      markAlive();
      onOpen?.();
    };
    current.addEventListener("ping", markAlive);
    current.onmessage = handleMessage;
    if (eventNames) {
      for (const name of eventNames) {
        current.addEventListener(name, (event) => handleMessage(event as MessageEvent));
      }
    }
    current.onerror = () => {
      if (!isCurrent()) return;
      hasError = true;
      onError?.(current);
      if (!isCurrent()) return;
      if (current.readyState === CLOSED_READY_STATE) scheduleClosedRetry();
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
      clearClosedRetry();
      closeCurrent();
    },
    close() {
      if (closed) return;
      closed = true;
      clearClosedRetry();
      clearInterval(watchdog);
      targetDocument?.removeEventListener("visibilitychange", onVisibilityChange);
      targetWindow?.removeEventListener("pageshow", onPageShow);
      targetWindow?.removeEventListener("online", onOnline);
      closeCurrent();
    },
    readyState() {
      return source ? source.readyState : CLOSED_READY_STATE;
    },
    isDisconnected() {
      if (!source) return true;
      return source.readyState === CLOSED_READY_STATE
        || (source.readyState === CONNECTING_READY_STATE && hasError);
    },
    idleMs() {
      return Math.max(0, now() - lastActivity);
    },
  };
}
