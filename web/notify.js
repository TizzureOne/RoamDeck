"use strict";
// Only handles notifications requested by a visible page. No network,
// credentials, cached chat content or background synchronization.
self.addEventListener("notificationclick", event => {
  event.notification.close();
  event.waitUntil((async () => {
    const pages = await self.clients.matchAll({type:"window",includeUncontrolled:true});
    const page = pages.find(c => new URL(c.url).pathname === "/");
    if (page) return page.focus();
    return self.clients.openWindow("/");
  })());
});
