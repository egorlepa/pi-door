import { webApi } from "../shared/client";

let notificationSoundUrl: string | null | undefined;
let notificationSoundLoad: Promise<string | null> | undefined;
let notificationAudio: HTMLAudioElement | undefined;

function loadNotificationSound(): Promise<string | null> {
  if (notificationSoundUrl !== undefined) return Promise.resolve(notificationSoundUrl);
  notificationSoundLoad ??= fetch("/notification-sound", { cache: "no-store" })
    .then(async (response) => {
      if (response.status === 404) {
        notificationSoundUrl = null;
        return null;
      }
      if (!response.ok) return null;
      const blob = await response.blob();
      if (!blob.size) {
        notificationSoundUrl = null;
        return null;
      }
      notificationSoundUrl = URL.createObjectURL(blob);
      return notificationSoundUrl;
    })
    .catch(() => null)
    .finally(() => {
      if (notificationSoundUrl === undefined) notificationSoundLoad = undefined;
    });
  return notificationSoundLoad;
}

async function playNotificationSound(): Promise<boolean> {
  const url = await loadNotificationSound();
  if (!url || typeof Audio === "undefined") return false;
  notificationAudio ??= new Audio(url);
  notificationAudio.pause();
  notificationAudio.currentTime = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      notificationAudio.play(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("timeout")), 250);
      }),
    ]);
    return true;
  } catch {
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

  const PUSH_STATE_KEY = "pi-door.push-subscribed";
  const readStoredPush = (): boolean => {
    try { return localStorage.getItem(PUSH_STATE_KEY) === "1"; }
    catch { return false; }
  };
  const writeStoredPush = (value: boolean) => {
    try { localStorage.setItem(PUSH_STATE_KEY, value ? "1" : "0"); }
    catch { /* ignore storage errors */ }
  };

  let subscribed = Notification.permission === "granted" && readStoredPush();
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
          await webApi("/api/push/subscribe", existing.toJSON());
          nextSubscribed = true;
          void loadNotificationSound();
        }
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
        current = null;
      }
      current ??= await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: keyBytes,
      });
      await webApi("/api/push/subscribe", current.toJSON());
      subscribed = true;
      writeStoredPush(true);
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
