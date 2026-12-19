self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

function safeSameOriginPath(raw) {
  if (typeof raw !== "string") return "/";
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("/\\")) return "/";
  if (trimmed.startsWith("/") && trimmed.includes("\\")) return "/";
  try {
    const parsed = new URL(trimmed, self.location.origin);
    if (parsed.origin !== self.location.origin) return "/";
    return parsed.pathname + parsed.search + parsed.hash;
  } catch {
    return "/";
  }
}

function orderByVisibility(clients) {
  return [...clients].sort(
    (a, b) => (b.visibilityState === "visible" ? 1 : 0) - (a.visibilityState === "visible" ? 1 : 0),
  );
}

async function playNotificationSound(clients) {
  if (!clients.length || typeof MessageChannel === "undefined") return false;
  const visible = clients.filter((client) => client.visibilityState === "visible");
  const ordered = visible.length > 0 ? visible : clients;
  const deadline = Date.now() + 450;
  for (const client of ordered) {
    const remaining = deadline - Date.now();
    if (remaining <= 20) break;
    const clientTimeoutMs = Math.min(300, remaining);
    const clientDeadline = Date.now() + clientTimeoutMs;
    const played = await new Promise((resolve) => {
      const channel = new MessageChannel();
      let settled = false;
      let timer;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { channel.port1.close(); } catch {}
        resolve(result);
      };
      timer = setTimeout(() => finish(false), clientTimeoutMs);
      channel.port1.onmessage = (msgEvent) => {
        finish(Boolean(msgEvent.data && msgEvent.data.played));
      };
      try {
        client.postMessage({ type: "play_notification_sound", deadline: clientDeadline }, [channel.port2]);
      } catch {
        finish(false);
      }
    });
    if (played) return true;
  }
  return false;
}

self.addEventListener("push", (event) => {
  let data = { title: "Pi Door", body: "Session update", url: "/", tag: "pi-door" };
  if (event.data) {
    try {
      const parsed = event.data.json();
      if (parsed && typeof parsed === "object") {
        if (typeof parsed.title === "string" && parsed.title.trim()) data.title = parsed.title;
        if (typeof parsed.body === "string" && parsed.body.trim()) data.body = parsed.body;
        if (typeof parsed.url === "string") data.url = safeSameOriginPath(parsed.url);
        if (typeof parsed.tag === "string" && parsed.tag.trim()) data.tag = parsed.tag;
      }
    } catch {
      const text = event.data.text();
      if (text) data.body = text;
    }
  }

  event.waitUntil((async () => {
    const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const playedInClient = await playNotificationSound(clients);
    await self.registration.showNotification(data.title, {
      body: data.body,
      icon: "/icons/icon-192.png",
      badge: "/icons/badge-96.png",
      tag: data.tag,
      renotify: true,
      silent: playedInClient,
      data: { url: data.url },
    });
  })());
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const rawUrl = event.notification.data && typeof event.notification.data.url === "string"
    ? event.notification.data.url
    : "/";
  const targetPath = safeSameOriginPath(rawUrl);
  const targetUrlObj = new URL(targetPath, self.location.origin);
  const targetCompare = targetUrlObj.pathname + targetUrlObj.search;
  const targetUrl = targetUrlObj.href;

  event.waitUntil((async () => {
    const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    let fallbackClient;
    for (const client of orderByVisibility(clients)) {
      if (!("focus" in client)) continue;
      try {
        const url = new URL(client.url);
        if (url.origin !== self.location.origin) continue;
        if (url.pathname + url.search === targetCompare) {
          await client.focus();
          return;
        }
        fallbackClient ??= client;
      } catch {
        // Ignore malformed client URLs.
      }
    }
    if (fallbackClient) {
      fallbackClient.postMessage({ type: "navigate", url: targetPath });
      await fallbackClient.focus();
      return;
    }
    if (self.clients.openWindow) {
      await self.clients.openWindow(targetUrl);
    }
  })());
});
