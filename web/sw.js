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

async function playNotificationSound(clients) {
  if (!clients.length || typeof MessageChannel === "undefined") return false;
  const ordered = [...clients].sort((a, b) =>
    (b.visibilityState === "visible" ? 1 : 0) - (a.visibilityState === "visible" ? 1 : 0),
  );
  const deadline = Date.now() + 450;
  for (const client of ordered) {
    const remaining = deadline - Date.now();
    if (remaining <= 20) break;
    const played = await new Promise((resolve) => {
      const channel = new MessageChannel();
      const timer = setTimeout(() => {
        channel.port1.close();
        resolve(false);
      }, Math.min(300, remaining));
      channel.port1.onmessage = (msgEvent) => {
        clearTimeout(timer);
        channel.port1.close();
        resolve(Boolean(msgEvent.data && msgEvent.data.played));
      };
      try {
        client.postMessage({ type: "play_notification_sound" }, [channel.port2]);
      } catch {
        clearTimeout(timer);
        channel.port1.close();
        resolve(false);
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
    const ordered = [...clients].sort((a, b) =>
      (b.visibilityState === "visible" ? 1 : 0) - (a.visibilityState === "visible" ? 1 : 0),
    );
    for (const client of ordered) {
      try {
        const url = new URL(client.url);
        if (url.origin === self.location.origin && url.pathname + url.search === targetCompare && "focus" in client) {
          await client.focus();
          return;
        }
      } catch {
        // Ignore malformed client URLs.
      }
    }
    for (const client of ordered) {
      try {
        if (new URL(client.url).origin === self.location.origin && "focus" in client) {
          client.postMessage({ type: "navigate", url: targetPath });
          await client.focus();
          return;
        }
      } catch {
        // Ignore malformed client URLs.
      }
    }
    if (self.clients.openWindow) {
      await self.clients.openWindow(targetUrl);
    }
  })());
});
