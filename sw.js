'use strict';
// Retire cached clients from older builds so old code cannot bypass the connector.
self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event => event.waitUntil((async()=>{
  const names = await caches.keys();
  await Promise.all(names.filter(name=>name.startsWith('aerial-shell-')).map(name=>caches.delete(name)));
  await self.clients.claim();
})()));
