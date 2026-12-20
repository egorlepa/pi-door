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

  event.waitUntil(
    self.registration.showNotification(data.title, {
      body: data.body,
      icon: "/icons/icon-192.png",
      badge: "/icons/badge-96.png",
      tag: data.tag,
      renotify: true,
      data: { url: data.url },
    }),
  );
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
