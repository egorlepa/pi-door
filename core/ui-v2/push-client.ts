import { webApi } from "../../shared/client";

const PUSH_STATE_KEY = "pi-door.push-subscribed";
const PUSH_FINGERPRINT_KEY = "pi-door.push-fingerprint";
const errMsg = (error: unknown): string => error instanceof Error ? error.message : String(error);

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

export function initPushNotifications(): void {
  if (!window.isSecureContext || !("serviceWorker" in navigator)) return;

  const registrationPromise = navigator.serviceWorker
    .register("/sw.js", { scope: "/" })
    .then(() => navigator.serviceWorker.ready)
    .catch((error) => { console.warn("Service worker registration failed:", error); return undefined; });

  const button = document.getElementById("toggle-notifications") as HTMLButtonElement | null;
  const statusEl = document.getElementById("project-action-status");
  if (!button || !("PushManager" in window) || !("Notification" in window)) return;

  let subscribed = Notification.permission === "granted" && readStorage(PUSH_STATE_KEY) === "1";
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
      showStatus("Notifications enabled.");
    } catch (error) {
      showStatus(errMsg(error));
    } finally {
      busy = false;
      render();
    }
  });
}
