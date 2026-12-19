import { webApi } from "../shared/client";

const SOUND_RETRY_COOLDOWN_MS = 60_000;
const SOUND_LOAD_WAIT_MS = 150;
const PUSH_STATE_KEY = "pi-door.push-subscribed";
const PUSH_FINGERPRINT_KEY = "pi-door.push-fingerprint";
const errMsg = (error: unknown): string => error instanceof Error ? error.message : String(error);

let notificationSoundUrl: string | null | undefined;
let notificationSoundLoad: Promise<string | null> | undefined;
let notificationSoundRetryAfter = 0;
let notificationAudio: HTMLAudioElement | undefined;
let playAttempt = 0;

function readStorage(key: string): string | undefined {
  try { return localStorage.getItem(key) || undefined; }
  catch { return undefined; }
}

function writeStorage(key: string, value: string | undefined): void {
  try {
    if (value !== undefined) localStorage.setItem(key, value);
    else localStorage.removeItem(key);
  } catch { /* ignore storage errors */ }
}

function stopAudio(audio: HTMLAudioElement): void {
  try {
    audio.pause();
    audio.currentTime = 0;
  } catch { /* ignore audio state errors */ }
}

function loadNotificationSound(): Promise<string | null> {
  if (notificationSoundUrl !== undefined) return Promise.resolve(notificationSoundUrl);
  if (Date.now() < notificationSoundRetryAfter) return Promise.resolve(null);
  notificationSoundLoad ??= fetch("/notification-sound", { cache: "no-store" })
    .then(async (response) => {
      if (response.status === 404) return (notificationSoundUrl = null);
      if (!response.ok) { notificationSoundRetryAfter = Date.now() + SOUND_RETRY_COOLDOWN_MS; return null; }
      const blob = await response.blob();
      if (!blob.size) return (notificationSoundUrl = null);
      return (notificationSoundUrl = URL.createObjectURL(blob));
    })
    .catch(() => { notificationSoundRetryAfter = Date.now() + SOUND_RETRY_COOLDOWN_MS; return null; })
    .finally(() => { if (notificationSoundUrl === undefined) notificationSoundLoad = undefined; });
  return notificationSoundLoad;
}

async function playNotificationSound(deadline?: number): Promise<boolean> {
  if (deadline !== undefined && Date.now() > deadline) return false;
  if (notificationSoundUrl === undefined) {
    const load = loadNotificationSound();
    const waitMs = deadline !== undefined ? Math.max(0, Math.min(SOUND_LOAD_WAIT_MS, deadline - Date.now())) : SOUND_LOAD_WAIT_MS;
    if (waitMs <= 0) return false;
    let loadTimer: ReturnType<typeof setTimeout> | undefined;
    const loaded = await Promise.race([
      load,
      new Promise<undefined>((resolve) => { loadTimer = setTimeout(() => resolve(undefined), waitMs); }),
    ]).finally(() => clearTimeout(loadTimer));
    if (loaded === undefined) return false;
  }
  if (deadline !== undefined && Date.now() > deadline) return false;
  const url = notificationSoundUrl;
  if (!url || typeof Audio === "undefined") return false;
  const audio = notificationAudio ??= new Audio(url);
  const attempt = ++playAttempt;
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let playPromise: Promise<void> | undefined;
  try {
    stopAudio(audio);
    playPromise = audio.play();
    await Promise.race([
      playPromise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => { timedOut = true; reject(new Error("timeout")); }, 250);
      }),
    ]);
    return true;
  } catch {
    if (timedOut) {
      if (attempt === playAttempt) stopAudio(audio);
      playPromise?.then(() => { if (attempt === playAttempt) stopAudio(audio); }, () => {});
    }
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function base64UrlToBytes(base64Url: string): Uint8Array<ArrayBuffer> {
  const padded = base64Url + "=".repeat((4 - (base64Url.length % 4)) % 4);
  const raw = atob(padded.replace(/-/g, "+").replace(/_/g, "/"));
  const bytes = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

function sameBytes(a: ArrayBuffer | null | undefined, b: Uint8Array): boolean {
  if (!a || a.byteLength !== b.byteLength) return false;
  const view = new Uint8Array(a);
  for (let i = 0; i < view.length; i++) if (view[i] !== b[i]) return false;
  return true;
}

const subscriptionFingerprint = (sub: PushSubscriptionJSON, publicKey: string): string =>
  `${publicKey}|${sub.endpoint ?? ""}|${sub.keys?.p256dh ?? ""}|${sub.keys?.auth ?? ""}`;

async function clearSubscription(sub: PushSubscription | null, throwOnUnsubError = false): Promise<void> {
  if (sub) {
    await webApi("/api/push/unsubscribe", { endpoint: sub.endpoint }).catch(() => {});
    if (throwOnUnsubError) await sub.unsubscribe();
    else await sub.unsubscribe().catch(() => {});
  }
  writeStorage(PUSH_FINGERPRINT_KEY, undefined);
}

export function initPushNotifications(hasNotificationSound?: boolean): void {
  if (hasNotificationSound === false) notificationSoundUrl = null;
  if (!window.isSecureContext || !("serviceWorker" in navigator)) return;

  navigator.serviceWorker.addEventListener("message", (event: MessageEvent) => {
    if (event.data?.type !== "play_notification_sound") return;
    const port = event.ports[0];
    const rawDeadline = event.data?.deadline;
    const deadline = typeof rawDeadline === "number" && Number.isFinite(rawDeadline) ? rawDeadline : undefined;
    const respond = (played: boolean) => {
      try { port?.postMessage({ played }); } catch { /* port closed */ }
      finally { try { port?.close(); } catch { /* port closed */ } }
    };
    if (deadline !== undefined && Date.now() > deadline) {
      respond(false);
      return;
    }
    void playNotificationSound(deadline).then(respond, () => respond(false));
  });

  const registrationPromise = navigator.serviceWorker
    .register("/sw.js", { scope: "/" })
    .then(() => navigator.serviceWorker.ready)
    .catch((error) => { console.warn("Service worker registration failed:", error); return undefined; });

  const button = document.getElementById("toggle-notifications") as HTMLButtonElement | null;
  const statusEl = document.getElementById("project-action-status");
  if (!button || !("PushManager" in window) || !("Notification" in window)) return;

  let subscribed = Notification.permission === "granted" && readStorage(PUSH_STATE_KEY) === "1";
  if (subscribed) void loadNotificationSound();
  let cachedSub: PushSubscription | null | undefined;
  let busy = false;
  let statusTimer: ReturnType<typeof setTimeout> | undefined;

  const showStatus = (message: string) => {
    if (!statusEl) return;
    clearTimeout(statusTimer);
    statusEl.textContent = message;
    statusTimer = setTimeout(() => { if (statusEl.textContent === message) statusEl.textContent = ""; }, 3_500);
  };

  const render = () => {
    const denied = Notification.permission === "denied";
    button.disabled = busy;
    button.setAttribute("aria-pressed", String(subscribed));
    button.dataset.state = subscribed ? "on" : denied ? "denied" : "off";
    const label = subscribed
      ? "Push notifications enabled (click to disable)"
      : denied ? "Notifications blocked in browser settings" : "Enable push notifications";
    button.title = label;
    button.setAttribute("aria-label", label);
  };

  button.hidden = false;
  render();

  const initSync = registrationPromise.then(async (reg) => {
    if (!reg) { button.hidden = true; return; }
    let nextSubscribed = false;
    try {
      const existing = await reg.pushManager.getSubscription().catch(() => null);
      cachedSub = existing;
      if (existing && Notification.permission === "granted") {
        const { publicKey } = await webApi<{ publicKey: string }>("/api/push/vapid-key");
        if (sameBytes(existing.options?.applicationServerKey, base64UrlToBytes(publicKey))) {
          const subJson = existing.toJSON();
          const fp = subscriptionFingerprint(subJson, publicKey);
          if (readStorage(PUSH_FINGERPRINT_KEY) !== fp) {
            await webApi("/api/push/subscribe", subJson);
            writeStorage(PUSH_FINGERPRINT_KEY, fp);
          }
          nextSubscribed = true;
          void loadNotificationSound();
        } else {
          await clearSubscription(existing);
          cachedSub = null;
        }
      } else {
        writeStorage(PUSH_FINGERPRINT_KEY, undefined);
      }
    } catch (error) {
      nextSubscribed = false;
      showStatus(errMsg(error));
    }
    subscribed = nextSubscribed;
    writeStorage(PUSH_STATE_KEY, subscribed ? "1" : "0");
    render();
  });

  button.addEventListener("click", async () => {
    if (busy) return;
    busy = true;
    render();
    try {
      const reg = await registrationPromise;
      if (!reg) { showStatus("Service worker unavailable."); return; }
      await initSync;
      const existing = cachedSub !== undefined ? cachedSub : await reg.pushManager.getSubscription();
      cachedSub = undefined;
      if (subscribed) {
        await clearSubscription(existing, true);
        subscribed = false;
        writeStorage(PUSH_STATE_KEY, "0");
        showStatus("Notifications disabled.");
        return;
      }
      if (Notification.permission === "denied") { showStatus("Notifications are blocked in browser settings."); return; }
      const permission = Notification.permission === "granted" ? "granted" : await Notification.requestPermission();
      if (permission !== "granted") { showStatus("Notification permission was not granted."); return; }
      const { publicKey } = await webApi<{ publicKey: string }>("/api/push/vapid-key");
      const keyBytes = base64UrlToBytes(publicKey);
      let current = existing;
      if (current?.options?.applicationServerKey && !sameBytes(current.options.applicationServerKey, keyBytes)) {
        await clearSubscription(current);
        current = null;
      }
      current ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes });
      const subJson = current.toJSON();
      await webApi("/api/push/subscribe", subJson);
      subscribed = true;
      writeStorage(PUSH_STATE_KEY, "1");
      writeStorage(PUSH_FINGERPRINT_KEY, subscriptionFingerprint(subJson, publicKey));
      void loadNotificationSound();
      showStatus("Notifications enabled.");
    } catch (error) {
      showStatus(errMsg(error));
    } finally {
      busy = false;
      render();
    }
  });
}
