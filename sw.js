/* 股票投研看板 Service Worker — 分层缓存（版本化静态资源 Cache-First + 数据/导航超时 Network-First） */
const ASSET_VER = "202701021430";
const CACHE_NAME = "stockdash-shell-v" + ASSET_VER;
const NET_TIMEOUT_MS = 6000;
const SHELL_URLS = [
  "./",
  "./index.html",
  "./manifest.webmanifest",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./icons/apple-touch-icon.png",
  "./data/stocks.json",
  "./data/config.json",
  "./data/status.json",
  "./styles.css?v=" + ASSET_VER,
  "./kline.js?v=" + ASSET_VER,
  "./livequote.js?v=" + ASSET_VER,
  "./portfolio.js?v=" + ASSET_VER,
  "./notes.js?v=" + ASSET_VER,
  "./compare.js?v=" + ASSET_VER,
  "./app.js?v=" + ASSET_VER,
  "./search.js?v=" + ASSET_VER,
  "./sec.js?v=" + ASSET_VER,
  "./earnings.js?v=" + ASSET_VER,
  "./macro-charts.js?v=" + ASSET_VER,
  "./fomc.js?v=" + ASSET_VER,
  "./nfp.js?v=" + ASSET_VER,
  "./cpi.js?v=" + ASSET_VER,
  "./pce.js?v=" + ASSET_VER,
  "./screener.js?v=" + ASSET_VER,
  "./macro-calendar.js?v=" + ASSET_VER,
  "./today.js?v=" + ASSET_VER,
  "./backup.js?v=" + ASSET_VER,
  "./refresh.js?v=" + ASSET_VER,
  "./macro-refresh.js?v=" + ASSET_VER
];

const CORE_SHELL_URLS = [
  "./",
  "./index.html",
  "./manifest.webmanifest",
  "./styles.css?v=" + ASSET_VER,
  "./app.js?v=" + ASSET_VER
];
const EXTRA_SHELL_URLS = SHELL_URLS.filter(function (u) {
  return CORE_SHELL_URLS.indexOf(u) < 0;
});

function canonicalCacheKey(req, url) {
  // 对 data/*.json 和页面导航剥离随机缓存穿透参数 _t/_r，避免 Cache Storage 堆积多份副本且保证离线命中最新快照
  if (url.searchParams.has("_t") || url.searchParams.has("_r")) {
    var clean = new URL(url.href);
    clean.searchParams.delete("_t");
    clean.searchParams.delete("_r");
    return clean.href;
  }
  return req;
}

function isImmutableAsset(url) {
  if (url.searchParams.has("v") && /\.(js|css)$/i.test(url.pathname)) return true;
  if (/\/icons\/[^/]+\.png$/i.test(url.pathname) || /\/manifest\.webmanifest$/i.test(url.pathname)) return true;
  return false;
}

function fetchWithTimeout(req, timeoutMs) {
  var timer = null;
  var timeoutP = new Promise(function (_, rej) {
    timer = setTimeout(function () { rej(new Error("sw_timeout")); }, timeoutMs);
  });
  return Promise.race([fetch(req), timeoutP]).then(function (res) {
    if (timer) clearTimeout(timer);
    return res;
  }, function (err) {
    if (timer) clearTimeout(timer);
    throw err;
  });
}

self.addEventListener("install", function (event) {
  event.waitUntil(
    caches.open(CACHE_NAME).then(function (cache) {
      // 核心离线壳原子安装（失败则中止本次安装，保留旧版可用 SW）；其余模块与数据逐条尽力缓存，避免单文件抖动清空全量缓存
      return cache.addAll(CORE_SHELL_URLS).then(function () {
        return Promise.all(
          EXTRA_SHELL_URLS.map(function (u) {
            return cache.add(u).catch(function () {});
          })
        );
      });
    }).then(function () {
      return self.skipWaiting();
    })
  );
});

self.addEventListener("activate", function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(
        keys.filter(function (k) { return k !== CACHE_NAME; })
          .map(function (k) { return caches.delete(k); })
      );
    }).then(function () {
      return self.clients.claim();
    })
  );
});

self.addEventListener("fetch", function (event) {
  var req = event.request;
  if (req.method !== "GET") return;
  var url;
  try { url = new URL(req.url); } catch (e) { return; }
  // 绝不缓存跨域接口（qt.gtimg.cn、data.sec.gov、tradingview.com 等）
  if (url.origin !== self.location.origin) return;

  var cacheKey = canonicalCacheKey(req, url);

  // 版本化静态资源（?v=... JS/CSS、图标、manifest）：Cache-First，零网络阻塞
  if (isImmutableAsset(url)) {
    event.respondWith(
      caches.match(cacheKey).then(function (cached) {
        if (cached) return cached;
        return fetch(req).then(function (res) {
          if (res && res.ok && res.type === "basic") {
            var copy = res.clone();
            caches.open(CACHE_NAME).then(function (cache) {
              cache.put(cacheKey, copy).catch(function () {});
            });
          }
          return res;
        }).catch(function () {
          return new Response("Offline", { status: 503, statusText: "Offline" });
        });
      })
    );
    return;
  }

  // 数据 JSON 与 HTML 导航：Network-First（带超时自动回退缓存，弱网不卡死）
  event.respondWith(
    fetchWithTimeout(req, NET_TIMEOUT_MS).then(function (res) {
      if (res && res.ok && res.type === "basic") {
        var copy = res.clone();
        caches.open(CACHE_NAME).then(function (cache) {
          cache.put(cacheKey, copy).catch(function () {});
        });
      }
      return res;
    }).catch(function () {
      return caches.match(cacheKey).then(function (cached) {
        if (cached) return cached;
        if (req.mode === "navigate") {
          return caches.match("./index.html").then(function (idx) {
            return idx || caches.match("./");
          });
        }
        return new Response("Offline", { status: 503, statusText: "Offline" });
      });
    })
  );
});
