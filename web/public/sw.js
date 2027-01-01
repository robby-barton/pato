// Push-only Service Worker for `pato ui`. It deliberately has no fetch handler or caching,
// so UI updates can never get stuck behind a stale cache.

self.addEventListener("push", (event) => {
  let payload = {};
  try {
    payload = event.data?.json() ?? {};
  } catch {
    // Malformed payload: fall back to the defaults below (iOS requires a visible notification).
  }

  event.waitUntil(
    self.registration.showNotification(payload.title || "Pato", {
      body: payload.body || "Run update",
      tag: payload.tag,
      icon: "/icons/icon-192.png",
      data: { url: payload.url || "/#/" },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const targetUrl = new URL(event.notification.data?.url || "/#/", self.location.origin).href;
  event.waitUntil(openTarget(targetUrl));
});

async function openTarget(targetUrl) {
  const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  const client = windows.find((w) => new URL(w.url).origin === self.location.origin);
  if (!client) return self.clients.openWindow(targetUrl);

  await client.focus();
  // navigate() rejects for windows this worker does not control yet (loaded before it activated).
  await client.navigate?.(targetUrl).catch(() => self.clients.openWindow(targetUrl));
}
