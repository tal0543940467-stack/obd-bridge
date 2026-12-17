// sw.js - keeps both apps working with no reception (garage). Cache first, refresh in the background.
const CACHE = 'punk-e4ffa68e79';
const FILES = [
"./",
"./assets/arrow.webp",
"./assets/bolt.webp",
"./assets/car.webp",
"./assets/car_side.webp",
"./assets/crown.webp",
"./assets/drips.webp",
"./assets/engine.webp",
"./assets/favicon_home.png",
"./assets/grain.png",
"./assets/ic_battery.webp",
"./assets/ic_fuel.webp",
"./assets/ic_link.webp",
"./assets/ic_live.webp",
"./assets/ic_record.webp",
"./assets/ic_scan.webp",
"./assets/ic_settings.webp",
"./assets/ic_terminal.webp",
"./assets/ic_thermo.webp",
"./assets/ic_trash.webp",
"./assets/icon_bt_180.png",
"./assets/icon_home_180.png",
"./assets/icon_obd_180.png",
"./assets/logo_bt.webp",
"./assets/logo_obd.webp",
"./assets/paper1.jpg",
"./assets/paper2.jpg",
"./assets/pin.webp",
"./assets/ring.webp",
"./assets/rune.webp",
"./assets/smiley.webp",
"./assets/splat1.webp",
"./assets/splat2.webp",
"./assets/star.webp",
"./assets/tape.webp",
"./assets/torn_corner.webp",
"./assets/torn_strip.webp",
"./assets/underline.webp",
"./assets/x.webp",
"./bt/app.js",
"./bt/index.html",
"./bt/manifest.json",
"./fonts/permanentmarker.woff2",
"./fonts/rubikspraypaint.woff2",
"./fonts/vga.woff",
"./index.html",
"./obd/analysis.js",
"./obd/app.js",
"./obd/core.js",
"./obd/dtc.js",
"./obd/index.html",
"./obd/manifest.json",
"./obd/sim.js",
"./shared/bridge.js",
"./shared/fx.js",
"./shared/punk.css",
"./shared/ui.js",
"./bt/",
"./obd/"
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return;
  e.respondWith(caches.open(CACHE).then(async (c) => {
    const hit = await c.match(req, { ignoreSearch: true });
    const net = fetch(req).then((res) => { if (res.ok) c.put(req, res.clone()); return res; }).catch(() => null);
    if (hit) { e.waitUntil(net); return hit; }
    return (await net) || new Response('offline', { status: 503 });
  }));
});
