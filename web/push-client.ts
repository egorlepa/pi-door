import { webApi } from "../shared/client";

const SOUND_RETRY_COOLDOWN_MS = 60_000;
const PUSH_STATE_KEY = "pi-door.push-subscribed";
const PUSH_FINGERPRINT_KEY = "pi-door.push-fingerprint";

let notificationSoundUrl: string | null | undefined;
let notificationSoundLoad: Promise<string | null> | undefined;
let notificationSoundRetryAfter = 0;
let notificationAudio: HTMLAudioElement | undefined;
let playAttempt = 0;

function loadNotificationSound(): Promise<string | null> {
  if (notificationSoundUrl !== undefined) return Promise.resolve(notificationSoundUrl);
  if (Date.now() < notificationSoundRetryAfter) return Promise.resolve(null);
  notificationSoundLoad ??= fetch("/notification-sound", { cache: "no-store" })
    .then(async (response) => {
      if (response.status === 404) {
        notificationSoundUrl = null;
        return null;
      }
      if (!response.ok) {
        notificationSoundRetryAfter = Date.now() + SOUND_RETRY_COOLDOWN_MS;
        return null;
      }
      const blob = await response.blob();
      if (!blob.size) {
        notificationSoundUrl = null;
        return null;
      }
      notificationSoundUrl = URL.createObjectURL(blob);
      return notificationSoundUrl;
    })
    .catch(() => {
      notificationSoundRetryAfter = Date.now() + SOUND_RETRY_COOLDOWN_MS;
      return null;
    })
    .finally(() => {
      if (notificationSoundUrl === undefined) notificationSoundLoad = undefined;
    });
  return notificationSoundLoad;
}

async function playNotificationSound(): Promise<boolean> {
  if (notificationSoundUrl === undefined) {
    void loadNotificationSound();
    return false;
  }
  const url = notificationSoundUrl;
  if (!url || typeof Audio === "undefined") return false;
  const audio = notificationAudio ??= new Audio(url);
  const attempt = ++playAttempt;
  audio.pause();
  audio.currentTime = 0;
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let playPromise: Promise<void> | undefined;
  try {
    playPromise = audio.play();
    await Promise.race([
      playPromise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(new Error("timeout"));
        }, 250);
      }),
    ]);
    return true;
  } catch {
    if (timedOut) {
      if (attempt === playAttempt) {
        audio.pause();
        audio.currentTime = 0;
      }
      if (playPromise) {
        void playPromise.then(() => {
          if (attempt === playAttempt) {
            audio.pause();
            audio.currentTime = 0;
          }
        }, () => {});
      }
    }
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function base64UrlToBytes(base64Url: string): Uint8Array<ArrayBuffer> {
  const padding = "=".repeat((4 - (base64Url.length % 4)) % 4);
  const base64 = (base64Url + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(base64);
  const bytes = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

function sameBytes(a: ArrayBuffer | null | undefined, b: Uint8Array): boolean {
  if (!a || a.byteLength !== b.byteLength) return false;
  const view = new Uint8Array(a);
  for (let i = 0; i < view.length; i++) {
    if (view[i] !== b[i]) return false;
  }
  return true;
}

function subscriptionFingerprint(sub: PushSubscriptionJSON, publicKey: string): string {
  return `${publicKey}|${sub.endpoint ?? ""}|${sub.keys?.p256dh ?? ""}|${sub.keys?.auth ?? ""}`;
}

export function initPushNotifications(): void {
  if (!window.isSecureContext || !("serviceWorker" in navigator)) return;

  navigator.serviceWorker.addEventListener("message", (event: MessageEvent) => {
    if (event.data?.type !== "play_notification_sound") return;
    const port = event.ports[0];
    void playNotificationSound().then((played) => {
      port?.postMessage({ played });
    });
  });

  const registrationPromise = navigator.serviceWorker
    .register("/sw.js", { scope: "/" })
    .then(() => navigator.serviceWorker.ready)
    .catch((error) => {
      console.warn("Service worker registration failed:", error);
      return undefined;
    });

  const button = document.getElementById("toggle-notifications") as HTMLButtonElement | null;
  const statusEl = document.getElementById("project-action-status");
  if (!button || !("PushManager" in window) || !("Notification" in window)) return;

  const readStoredPush = (): boolean => {
    try { return localStorage.getItem(PUSH_STATE_KEY) === "1"; }
    catch { return false; }
  };
  const writeStoredPush = (value: boolean) => {
    try { localStorage.setItem(PUSH_STATE_KEY, value ? "1" : "0"); }
    catch { /* ignore storage errors */ }
  };
  const readStoredFingerprint = (): string | undefined => {
    try { return localStorage.getItem(PUSH_FINGERPRINT_KEY) || undefined; }
    catch { return undefined; }
  };
  const writeStoredFingerprint = (value: string | undefined) => {
    try {
      if (value) localStorage.setItem(PUSH_FINGERPRINT_KEY, value);
      else localStorage.removeItem(PUSH_FINGERPRINT_KEY);
    } catch { /* ignore storage errors */ }
  };

  let subscribed = Notification.permission === "granted" && readStoredPush();
  if (subscribed) {
    void loadNotificationSound();
  }
  let busy = false;
  let statusTimer: ReturnType<typeof setTimeout> | undefined;

  const showStatus = (message: string) => {
    if (!statusEl) return;
    clearTimeout(statusTimer);
    statusEl.textContent = message;
    statusTimer = setTimeout(() => {
      if (statusEl.textContent === message) statusEl.textContent = "";
    }, 3_500);
  };

  const render = () => {
    const denied = Notification.permission === "denied";
    button.disabled = busy;
    button.setAttribute("aria-pressed", String(subscribed));
    button.dataset.state = subscribed ? "on" : denied ? "denied" : "off";
    const label = subscribed
      ? "Push notifications enabled (click to disable)"
      : denied
        ? "Notifications blocked in browser settings"
        : "Enable push notifications";
    button.title = label;
    button.setAttribute("aria-label", label);
  };

  button.hidden = false;
  render();

  const initSync = registrationPromise.then(async (reg) => {
    if (!reg) {
      button.hidden = true;
      return;
    }
    let nextSubscribed = false;
    try {
      const existing = await reg.pushManager.getSubscription().catch(() => null);
      if (existing && Notification.permission === "granted") {
        const { publicKey } = await webApi<{ publicKey: string }>("/api/push/vapid-key");
        if (sameBytes(existing.options?.applicationServerKey, base64UrlToBytes(publicKey))) {
          const subJson = existing.toJSON();
          const fp = subscriptionFingerprint(subJson, publicKey);
          if (readStoredFingerprint() !== fp) {
            await webApi("/api/push/subscribe", subJson);
            writeStoredFingerprint(fp);
          }
          nextSubscribed = true;
          void loadNotificationSound();
        } else {
          await webApi("/api/push/unsubscribe", { endpoint: existing.endpoint }).catch(() => {});
          await existing.unsubscribe().catch(() => {});
          writeStoredFingerprint(undefined);
        }
      } else {
        writeStoredFingerprint(undefined);
      }
    } catch (error) {
      nextSubscribed = false;
      showStatus(error instanceof Error ? error.message : String(error));
    }
    subscribed = nextSubscribed;
    writeStoredPush(subscribed);
    render();
  });

  button.addEventListener("click", async () => {
    if (busy) return;
    busy = true;
    render();
    try {
      const reg = await registrationPromise;
      if (!reg) {
        showStatus("Service worker unavailable.");
        return;
      }
      await initSync;
      if (subscribed) {
        const existing = await reg.pushManager.getSubscription();
        if (existing) {
          await webApi("/api/push/unsubscribe", { endpoint: existing.endpoint }).catch(() => {});
          await existing.unsubscribe();
        }
        subscribed = false;
        writeStoredPush(false);
        writeStoredFingerprint(undefined);
        showStatus("Notifications disabled.");
        return;
      }
      if (Notification.permission === "denied") {
        showStatus("Notifications are blocked in browser settings.");
        return;
      }
      const permission = Notification.permission === "granted"
        ? "granted"
        : await Notification.requestPermission();
      if (permission !== "granted") {
        showStatus("Notification permission was not granted.");
        return;
      }
      const { publicKey } = await webApi<{ publicKey: string }>("/api/push/vapid-key");
      const keyBytes = base64UrlToBytes(publicKey);
      let current = await reg.pushManager.getSubscription();
      if (current?.options?.applicationServerKey && !sameBytes(current.options.applicationServerKey, keyBytes)) {
        await webApi("/api/push/unsubscribe", { endpoint: current.endpoint }).catch(() => {});
        await current.unsubscribe().catch(() => {});
        writeStoredFingerprint(undefined);
        current = null;
      }
      current ??= await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: keyBytes,
      });
      const subJson = current.toJSON();
      await webApi("/api/push/subscribe", subJson);
      subscribed = true;
      writeStoredPush(true);
      writeStoredFingerprint(subscriptionFingerprint(subJson, publicKey));
      void loadNotificationSound();
      showStatus("Notifications enabled.");
    } catch (error) {
      showStatus(error instanceof Error ? error.message : String(error));
    } finally {
      busy = false;
      render();
    }
  });
}
