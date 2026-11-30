self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("push", (event) => {
  let data = { title: "Pi Door", body: "Session update", url: "/", tag: "pi-door" };
  if (event.data) {
    try {
      const parsed = event.data.json();
      if (parsed && typeof parsed === "object") {
        if (typeof parsed.title === "string" && parsed.title.trim()) data.title = parsed.title;
        if (typeof parsed.body === "string" && parsed.body.trim()) data.body = parsed.body;
        if (typeof parsed.url === "string" && parsed.url.startsWith("/") && !parsed.url.startsWith("//")) data.url = parsed.url;
        if (typeof parsed.tag === "string" && parsed.tag.trim()) data.tag = parsed.tag;
      }
    } catch {
      const text = event.data.text();
      if (text) data.body = text;
    }
  }

  event.waitUntil((async () => {
    const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const client of clients) {
      if (client.visibilityState !== "visible") continue;
      try {
        if (new URL(client.url).pathname === data.url) return;
      } catch {
        // Ignore malformed client URLs.
      }
    }
    await self.registration.showNotification(data.title, {
      body: data.body,
      icon: "/icons/icon-192.png",
      badge: "/icons/badge-96.png",
      tag: data.tag,
      renotify: true,
      data: { url: data.url },
    });
  })());
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const rawUrl = event.notification.data && typeof event.notification.data.url === "string"
    ? event.notification.data.url
    : "/";
  const targetPath = rawUrl.startsWith("/") && !rawUrl.startsWith("//") ? rawUrl : "/";
  const targetUrl = new URL(targetPath, self.location.origin).href;

  event.waitUntil((async () => {
    const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const client of clients) {
      try {
        if (new URL(client.url).pathname === targetPath && "focus" in client) {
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
