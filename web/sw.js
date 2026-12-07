// OfferLib 手机端 Service Worker：缓存应用外壳，离线也能打开、继续复习。
// 策略：HTML / JS / CSS / manifest 网络优先（Cloudflare Pages 一发布，联网时立刻拿到新版），离线时回退缓存；
// 图片缓存优先。永不缓存 api.github.com 与本地服务的 /api/*（题库数据由 mobile.js 自己存在 localStorage）。

const VERSION = "offerlib-shell-v2";
const SHELL = [
  "/mobile/",
  "/mobile/index.html",
  "/mobile/mobile.css",
  "/mobile/mobile.js",
  "/mobile/github-sync.js",
  "/mobile/review-merge.js",
  "/parser.js",
  "/srs.js",
  "/md.js",
  "/icon.png",
  "/manifest.webmanifest",
  "/mobile/icon-192.png",
  "/mobile/icon-512.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(VERSION);
      // 逐个缓存：某个图标缺失不应让整个安装失败
      await Promise.allSettled(
        SHELL.map(async (url) => {
          const res = await fetch(url, { cache: "no-store" });
          if (res.ok) await cache.put(url, res);
        }),
      );
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(keys.filter((k) => k.startsWith("offerlib-") && k !== VERSION).map((k) => caches.delete(k)));
      await self.clients.claim();
    })(),
  );
});

const isShellPath = (path) => SHELL.includes(path) || path.startsWith("/mobile/");

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // 包括 api.github.com：直接走网络
  if (url.pathname.startsWith("/api/")) return;
  if (!isShellPath(url.pathname)) return; // 电脑端页面等其他资源不接管

  const isNav = req.mode === "navigate";
  const isStatic = /\.(png|jpe?g|svg|ico|webp)$/i.test(url.pathname);
  event.respondWith(isStatic ? cacheFirst(req) : networkFirst(req, isNav));
});

async function networkFirst(req, isNav) {
  const cache = await caches.open(VERSION);
  try {
    const res = await fetch(req, { cache: "no-store" });
    if (res.ok && res.type === "basic") cache.put(req, res.clone());
    return res;
  } catch {
    const hit = await cache.match(req, { ignoreSearch: true });
    if (hit) return hit;
    if (isNav) {
      const shell = (await cache.match("/mobile/")) || (await cache.match("/mobile/index.html"));
      if (shell) return shell;
    }
    return new Response("离线且没有缓存", { status: 503, headers: { "Content-Type": "text/plain; charset=utf-8" } });
  }
}

async function cacheFirst(req) {
  const cache = await caches.open(VERSION);
  const hit = await cache.match(req, { ignoreSearch: true });
  if (hit) return hit;
  try {
    const res = await fetch(req);
    if (res.ok) cache.put(req, res.clone());
    return res;
  } catch {
    return new Response("", { status: 504 });
  }
}
